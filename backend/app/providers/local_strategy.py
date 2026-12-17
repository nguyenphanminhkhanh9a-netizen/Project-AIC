"""Local execution strategy for `AIAccessRouter` (ADR-014 / M1 Task 1.3).

Executes `AICapability.TTS` strictly on loopback (`LocalGPTSoVitsTTSProvider`).
Never falls back silently to Cloud BYOK or paid providers.
"""

from __future__ import annotations

import base64
from collections.abc import Callable
from pathlib import Path
from typing import Any

import httpx

from app.domain.contracts import (
    AIAccessMode,
    AICapability,
    AIExecutionRequest,
    AIExecutionResult,
)
from app.pipeline.security.ssrf_guard import SSRFSecurityError
from app.providers.gemini_llm import LLMProviderError
from app.providers.gemini_stt import STTProviderError
from app.providers.gpt_sovits_manager import GPTSoVitsServerManager
from app.providers.gpt_sovits_tts import (
    DEFAULT_GPT_SOVITS_BASE_URL,
    LocalGPTSoVitsTTSProvider,
    TTSProviderError,
    resolve_emotion_prosody,
    validate_local_loopback_url,
)
from app.providers.local_whisper_stt import DEFAULT_WHISPER_MODEL, LocalWhisperSTTProvider
from app.providers.onnx_jp_bert import (
    OnnxJapaneseDebertaEngine,
    default_managed_deberta_dir,
)
from app.providers.onnx_sbv2_tts import (
    JapanesePhonemizer,
    OnnxStyleBertVits2TTSProvider,
    infer_onnx_prosody_mode,
)
from app.providers.openai_compatible_llm import (
    OLLAMA_DEFAULT_BASE_URL,
    OpenAICompatibleLLMProvider,
)
from app.providers.stt_noise_filter import resolve_stt_language
from app.storage.custom_asset_store import CustomAssetStore
from app.storage.database import DatabaseManager
from app.storage.migrations import run_migrations
from app.storage.repositories import ProviderProfileRecord, ProviderProfileRepository


class LocalAccessStrategy:
    """`AIAccessStrategy` executing local inference (ONNX SBV2 / GPT-SoVITS TTS & faster-whisper STT)."""

    mode: AIAccessMode = AIAccessMode.LOCAL

    def __init__(
        self,
        *,
        db_manager: DatabaseManager,
        http_client: httpx.AsyncClient | None = None,
        transport: httpx.AsyncBaseTransport | None = None,
        whisper_model_factory: Callable[[str, str, str], Any] | None = None,
        whisper_cache: dict[tuple[str, str, str | None], LocalWhisperSTTProvider] | None = None,
        characters_dir: Path | None = None,
        onnx_tts_cache: dict[str, OnnxStyleBertVits2TTSProvider] | None = None,
        onnx_session_factory: Callable[[Path], Any] | None = None,
        onnx_phonemizer: JapanesePhonemizer | None = None,
        onnx_bert_engine: OnnxJapaneseDebertaEngine | None = None,
        gpt_sovits_manager: GPTSoVitsServerManager | None = None,
    ) -> None:
        self._db_manager = db_manager
        self._http_client = http_client
        self._owns_http_client = False
        self._transport = transport
        self._whisper_model_factory = whisper_model_factory
        self._whisper_cache: dict[tuple[str, str, str | None], LocalWhisperSTTProvider] = (
            whisper_cache if whisper_cache is not None else {}
        )
        self._characters_dir = characters_dir
        self._onnx_tts_cache: dict[str, OnnxStyleBertVits2TTSProvider] = (
            onnx_tts_cache if onnx_tts_cache is not None else {}
        )
        self._onnx_session_factory = onnx_session_factory
        self._onnx_phonemizer = onnx_phonemizer
        self._onnx_bert_engine = onnx_bert_engine
        self._gpt_sovits_manager = gpt_sovits_manager

    @staticmethod
    def _error_result(
        capability: AICapability,
        error_code: str,
        message: str,
    ) -> AIExecutionResult:
        return AIExecutionResult(
            capability=capability,
            success=False,
            data={"error_code": error_code},
            error_message=message,
            route_used=AIAccessMode.LOCAL,
        )

    async def _load_active_local_profile(
        self,
        capability: AICapability,
        preferred_id: str,
    ) -> ProviderProfileRecord | None:
        async with self._db_manager.get_connection() as conn:
            await run_migrations(conn)
            repo = ProviderProfileRepository(conn)
            profiles = await repo.list_by_capability(capability.value)
            local_profiles = [p for p in profiles if p.access_mode == AIAccessMode.LOCAL.value]
            if capability == AICapability.TTS:
                for p in local_profiles:
                    if (p.extra_config_json or {}).get("tts_enabled", True):
                        return p
            if capability == AICapability.STT:
                for p in local_profiles:
                    if (p.extra_config_json or {}).get("stt_active", True):
                        return p
            if capability == AICapability.LLM:
                for p in local_profiles:
                    if (p.extra_config_json or {}).get("llm_active", True):
                        return p
            for p in local_profiles:
                if p.profile_id == preferred_id:
                    return p
            return local_profiles[0] if local_profiles else None

    async def aclose(self) -> None:
        """Close internally-owned Keep-Alive client if created."""
        if self._owns_http_client and self._http_client is not None:
            await self._http_client.aclose()
            self._http_client = None
            self._owns_http_client = False

    async def _execute_local_llm(self, request: AIExecutionRequest) -> AIExecutionResult:
        profile = await self._load_active_local_profile(AICapability.LLM, "llm_ollama_default")
        if profile is None:
            return self._error_result(
                AICapability.LLM,
                "provider_not_configured",
                "Chưa cấu hình Ollama Local LLM trong tab Cài đặt.",
            )
        if profile.provider != "ollama":
            return self._error_result(
                AICapability.LLM,
                "unsupported_provider",
                f"Local LLM hiện chỉ hỗ trợ 'ollama', không hỗ trợ '{profile.provider}'.",
            )
        try:
            safe_base_url = validate_local_loopback_url(
                profile.base_url or OLLAMA_DEFAULT_BASE_URL
            )
        except SSRFSecurityError as exc:
            return self._error_result(AICapability.LLM, "invalid_base_url", str(exc))

        prompt = str(request.payload.get("prompt", "")).strip()
        raw_context = request.payload.get("context")
        context: list[dict[str, Any]] | None = (
            list(raw_context) if isinstance(raw_context, list) else None
        )
        raw_sys = request.payload.get("system_instruction")
        system_instruction = str(raw_sys) if isinstance(raw_sys, str) else None

        try:
            adapter = OpenAICompatibleLLMProvider(
                provider_id="ollama",
                model_id=profile.model_id,
                base_url=safe_base_url,
                api_key=None,
                client=self._http_client if self._transport is None else None,
                transport=self._transport,
            )
            turn = await adapter.generate_turn(
                prompt=prompt,
                context=context,
                system_instruction=system_instruction,
            )
        except LLMProviderError as exc:
            return self._error_result(AICapability.LLM, exc.error_code, exc.message)

        return AIExecutionResult(
            capability=AICapability.LLM,
            success=True,
            data={
                "assistant_turn": turn.model_dump(mode="json"),
                "provider": profile.provider,
                "model_id": profile.model_id,
            },
            route_used=AIAccessMode.LOCAL,
        )

    async def _execute_local_stt(self, request: AIExecutionRequest) -> AIExecutionResult:
        profile = await self._load_active_local_profile(AICapability.STT, "stt_local_default")
        if profile is None:
            return self._error_result(
                AICapability.STT,
                "provider_not_configured",
                "Chưa cấu hình Local faster-whisper STT trong tab Cài đặt.",
            )

        extra = profile.extra_config_json or {}
        model_size = profile.model_id or DEFAULT_WHISPER_MODEL
        device = str(extra.get("device", "auto"))
        raw_compute = extra.get("compute_type")
        compute_type = str(raw_compute) if isinstance(raw_compute, str) and raw_compute.strip() else None

        cache_key = (model_size, device, compute_type)
        provider = self._whisper_cache.get(cache_key)
        if provider is None:
            provider = LocalWhisperSTTProvider(
                model_size=model_size,
                device=device,
                compute_type=compute_type,
                model_factory=self._whisper_model_factory,
            )
            self._whisper_cache[cache_key] = provider

        raw_b64 = request.payload.get("audio_bytes_b64")
        mime_type = str(request.payload.get("mime_type", "audio/webm"))
        language_hint = resolve_stt_language(request.payload.get("language"), extra)
        raw_duration = request.payload.get("duration_ms", 0)
        duration_ms = int(raw_duration) if isinstance(raw_duration, (int, float)) else 0

        audio_bytes = b""
        try:
            if not isinstance(raw_b64, str) or not raw_b64:
                raise STTProviderError("empty_audio", "Dữ liệu âm thanh STT bị thiếu.")
            audio_bytes = base64.b64decode(raw_b64)
            transcript = await provider.transcribe(
                audio_bytes,
                language=language_hint,
                mime_type=mime_type,
                duration_ms=duration_ms,
            )
        except STTProviderError as exc:
            return self._error_result(AICapability.STT, exc.error_code, exc.message)
        finally:
            audio_bytes = b""

        return AIExecutionResult(
            capability=AICapability.STT,
            success=True,
            data={
                "transcript": transcript.model_dump(mode="json"),
                "provider": profile.provider,
                "model_id": model_size,
            },
            route_used=AIAccessMode.LOCAL,
        )

    async def execute(self, request: AIExecutionRequest) -> AIExecutionResult:
        """Execute local capability request without ever falling back to Cloud."""
        if request.capability == AICapability.LLM:
            return await self._execute_local_llm(request)
        if request.capability == AICapability.STT:
            return await self._execute_local_stt(request)
        if request.capability != AICapability.TTS:
            return self._error_result(
                request.capability,
                "unsupported_capability",
                f"Local mode chỉ hỗ trợ LLM (Ollama), TTS (ONNX/GPT-SoVITS) và STT (faster-whisper), không hỗ trợ '{request.capability.value}'.",
            )

        profile = await self._load_active_local_profile(AICapability.TTS, "tts_local_default")
        if profile is None:
            return self._error_result(
                request.capability,
                "provider_not_configured",
                "Chưa cấu hình Local TTS (Character Pack ONNX hoặc GPT-SoVITS) trong tab Cài đặt.",
            )

        extra = profile.extra_config_json or {}
        text_to_speak = str(request.payload.get("text", "")).strip()
        voice_profile_id = str(request.payload.get("voice_profile_id", "miku_ja_default"))

        if profile.provider == "onnx_sbv2":
            if self._characters_dir is None:
                return self._error_result(
                    request.capability,
                    "invalid_config",
                    "Chưa cấu hình thư mục characters cho Character Pack ONNX.",
                )
            character_id = str(
                request.payload.get("character_id") or extra.get("character_id") or "miku_nakano"
            )
            emotion = str(request.payload.get("emotion", "neutral"))
            raw_intensity = request.payload.get("intensity", 0.5)
            intensity = float(raw_intensity) if isinstance(raw_intensity, (int, float)) else 0.5
            raw_pack_dir = extra.get("voice_pack_dir")
            voice_pack_dir = str(raw_pack_dir).strip() if isinstance(raw_pack_dir, str) else ""
            effective_ext_dir = voice_pack_dir or None
            imported_voice_dir = CustomAssetStore().root_dir / character_id / "onnx_voice"

            def _read_optional_float(key: str) -> float | None:
                val = extra.get(key)
                return float(val) if isinstance(val, (int, float)) and not isinstance(val, bool) else None

            emotion_prosody_enabled = bool(extra.get("emotion_prosody_enabled", True))
            prosody_mode = infer_onnx_prosody_mode(extra)
            length_scale = _read_optional_float("length_scale") if prosody_mode == "custom" else None
            sdp_ratio = _read_optional_float("sdp_ratio") if prosody_mode == "custom" else None
            noise_scale = _read_optional_float("noise_scale") if prosody_mode == "custom" else None
            noise_scale_w = _read_optional_float("noise_scale_w") if prosody_mode == "custom" else None
            raw_bert_dir = extra.get("bert_model_dir")
            bert_model_dir = (
                str(raw_bert_dir).strip() if isinstance(raw_bert_dir, str) else ""
            ) or None
            soul_engine_enabled = bool(extra.get("soul_engine_enabled", True))

            if self._onnx_bert_engine is not None:
                self._onnx_bert_engine.configure_dir(
                    external_dir=bert_model_dir,
                    managed_dir=default_managed_deberta_dir(),
                )

            provider = self._onnx_tts_cache.get(character_id)
            if provider is not None and provider.voice_pack_dir != effective_ext_dir:
                provider.unload()
                provider = None
            if provider is None:
                provider = OnnxStyleBertVits2TTSProvider(
                    characters_dir=self._characters_dir,
                    character_id=character_id,
                    voice_pack_dir=effective_ext_dir,
                    imported_voice_dir=imported_voice_dir,
                    session_factory=self._onnx_session_factory,
                    phonemizer=self._onnx_phonemizer,
                    bert_engine=self._onnx_bert_engine,
                    soul_engine_enabled=soul_engine_enabled,
                    owns_bert_engine=False,
                )
                self._onnx_tts_cache[character_id] = provider
            else:
                if hasattr(provider, "configure_soul_engine"):
                    provider.configure_soul_engine(
                        bert_engine=self._onnx_bert_engine,
                        soul_engine_enabled=soul_engine_enabled,
                    )
            try:
                audio_bytes = await provider.synthesize(
                    text_to_speak,
                    voice_profile_id,
                    emotion=emotion,
                    intensity=intensity,
                    prosody_mode=prosody_mode,
                    length_scale=length_scale,
                    sdp_ratio=sdp_ratio,
                    noise_scale=noise_scale,
                    noise_scale_w=noise_scale_w,
                    emotion_prosody_enabled=emotion_prosody_enabled,
                )
            except TTSProviderError as exc:
                return self._error_result(request.capability, exc.error_code, exc.message)

            return AIExecutionResult(
                capability=request.capability,
                success=True,
                data={
                    "audio_bytes_b64": base64.b64encode(audio_bytes).decode("ascii"),
                    "mime_type": provider.mime_type,
                    "provider": profile.provider,
                    "model_id": profile.model_id,
                    "soul_engine_degraded": bool(
                        getattr(provider, "last_soul_engine_degraded", False)
                    ),
                    "soul_engine_degraded_reason": getattr(
                        provider, "last_soul_engine_degraded_reason", None
                    ),
                },
                route_used=AIAccessMode.LOCAL,
            )

        try:
            safe_base_url = validate_local_loopback_url(
                profile.base_url or DEFAULT_GPT_SOVITS_BASE_URL
            )
        except SSRFSecurityError as exc:
            return self._error_result(request.capability, "invalid_base_url", str(exc))

        ref_audio_path = str(extra.get("ref_audio_path", "")).strip()
        prompt_text = str(extra.get("prompt_text", "")).strip()
        emotion = str(request.payload.get("emotion", "")).strip().lower()
        emotion_refs = extra.get("emotion_refs")
        if emotion and isinstance(emotion_refs, dict):
            emotion_entry = emotion_refs.get(emotion)
            if isinstance(emotion_entry, dict):
                emo_ref_path = str(emotion_entry.get("ref_audio_path", "")).strip()
                if emo_ref_path:
                    ref_audio_path = emo_ref_path
                    emo_prompt = str(emotion_entry.get("prompt_text", "")).strip()
                    prompt_text = emo_prompt or prompt_text

        raw_top_k = extra.get("top_k", 20)
        top_k = (
            int(raw_top_k)
            if isinstance(raw_top_k, (int, float)) and not isinstance(raw_top_k, bool)
            else 20
        )
        raw_top_p = extra.get("top_p", 0.85)
        top_p = (
            float(raw_top_p)
            if isinstance(raw_top_p, (int, float)) and not isinstance(raw_top_p, bool)
            else 0.85
        )
        raw_temp = extra.get("temperature", 0.75)
        temperature = (
            float(raw_temp)
            if isinstance(raw_temp, (int, float)) and not isinstance(raw_temp, bool)
            else 0.75
        )
        raw_rep = extra.get("repetition_penalty", 1.35)
        repetition_penalty = (
            float(raw_rep)
            if isinstance(raw_rep, (int, float)) and not isinstance(raw_rep, bool)
            else 1.35
        )
        raw_speed = extra.get("speed_factor", 1.0)
        speed_factor = (
            float(raw_speed)
            if isinstance(raw_speed, (int, float)) and not isinstance(raw_speed, bool)
            else 1.0
        )
        text_split_method = str(extra.get("text_split_method", "cut0")).strip() or "cut0"
        emotion_prosody_enabled = bool(extra.get("emotion_prosody_enabled", True))
        raw_intensity = request.payload.get("intensity", 0.7)
        intensity = (
            float(raw_intensity)
            if isinstance(raw_intensity, (int, float)) and not isinstance(raw_intensity, bool)
            else 0.7
        )
        effective_speed, effective_temp, effective_top_p = resolve_emotion_prosody(
            emotion=emotion,
            intensity=intensity,
            base_speed_factor=speed_factor,
            base_temperature=temperature,
            base_top_p=top_p,
            enabled=emotion_prosody_enabled,
        )

        try:
            adapter = LocalGPTSoVitsTTSProvider(
                base_url=safe_base_url,
                ref_audio_path=ref_audio_path,
                prompt_text=prompt_text,
                top_k=top_k,
                top_p=effective_top_p,
                temperature=effective_temp,
                repetition_penalty=repetition_penalty,
                speed_factor=effective_speed,
                text_split_method=text_split_method,
                client=self._http_client if self._transport is None else None,
                transport=self._transport,
            )
            audio_bytes = await adapter.synthesize(text_to_speak, voice_profile_id)
        except TTSProviderError as exc:
            if (
                exc.error_code == "network_error"
                and self._gpt_sovits_manager is not None
                and self._gpt_sovits_manager.is_starting()
            ):
                return self._error_result(
                    request.capability,
                    "tts_server_starting",
                    "Máy chủ giọng nói đang khởi động (khoảng 10 giây), Miku sẽ cất tiếng ở câu tiếp theo.",
                )
            return self._error_result(request.capability, exc.error_code, exc.message)

        return AIExecutionResult(
            capability=request.capability,
            success=True,
            data={
                "audio_bytes_b64": base64.b64encode(audio_bytes).decode("ascii"),
                "mime_type": adapter.mime_type,
                "provider": profile.provider,
                "model_id": profile.model_id,
            },
            route_used=AIAccessMode.LOCAL,
        )
