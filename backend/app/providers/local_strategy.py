"""Local execution strategy for `AIAccessRouter` (ADR-014 / M1 Task 1.3).

Executes `AICapability.TTS` strictly on loopback (`LocalGPTSoVitsTTSProvider`).
Never falls back silently to Cloud BYOK or paid providers.
"""

from __future__ import annotations

import base64
from collections.abc import Callable
from typing import Any

import httpx

from app.domain.contracts import (
    AIAccessMode,
    AICapability,
    AIExecutionRequest,
    AIExecutionResult,
)
from app.pipeline.security.ssrf_guard import SSRFSecurityError
from app.providers.gemini_stt import STTProviderError
from app.providers.gpt_sovits_tts import (
    DEFAULT_GPT_SOVITS_BASE_URL,
    LocalGPTSoVitsTTSProvider,
    TTSProviderError,
    validate_local_loopback_url,
)
from app.providers.local_whisper_stt import DEFAULT_WHISPER_MODEL, LocalWhisperSTTProvider
from app.storage.database import DatabaseManager
from app.storage.migrations import run_migrations
from app.storage.repositories import ProviderProfileRecord, ProviderProfileRepository


class LocalAccessStrategy:
    """`AIAccessStrategy` executing local inference (GPT-SoVITS TTS & faster-whisper STT)."""

    mode: AIAccessMode = AIAccessMode.LOCAL

    def __init__(
        self,
        *,
        db_manager: DatabaseManager,
        transport: httpx.AsyncBaseTransport | None = None,
        whisper_model_factory: Callable[[str, str, str], Any] | None = None,
        whisper_cache: dict[tuple[str, str, str | None], LocalWhisperSTTProvider] | None = None,
    ) -> None:
        self._db_manager = db_manager
        self._transport = transport
        self._whisper_model_factory = whisper_model_factory
        self._whisper_cache: dict[tuple[str, str, str | None], LocalWhisperSTTProvider] = (
            whisper_cache if whisper_cache is not None else {}
        )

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
            preferred = await repo.get(preferred_id)
            if preferred is not None and preferred.access_mode == AIAccessMode.LOCAL.value:
                return preferred
            profiles = await repo.list_by_capability(capability.value)
            for profile in profiles:
                if profile.access_mode == AIAccessMode.LOCAL.value:
                    return profile
            return None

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
        raw_lang = request.payload.get("language")
        language_hint = str(raw_lang) if isinstance(raw_lang, str) and raw_lang.strip() else None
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
        if request.capability == AICapability.STT:
            return await self._execute_local_stt(request)
        if request.capability != AICapability.TTS:
            return self._error_result(
                request.capability,
                "unsupported_capability",
                f"Local mode chỉ hỗ trợ TTS (GPT-SoVITS) và STT (faster-whisper), không hỗ trợ '{request.capability.value}'.",
            )

        profile = await self._load_active_local_profile(AICapability.TTS, "tts_local_default")
        if profile is None:
            return self._error_result(
                request.capability,
                "provider_not_configured",
                "Chưa cấu hình Local GPT-SoVITS TTS trong tab Cài đặt.",
            )

        try:
            safe_base_url = validate_local_loopback_url(
                profile.base_url or DEFAULT_GPT_SOVITS_BASE_URL
            )
        except SSRFSecurityError as exc:
            return self._error_result(request.capability, "invalid_base_url", str(exc))

        extra = profile.extra_config_json or {}
        ref_audio_path = str(extra.get("ref_audio_path", "")).strip()
        prompt_text = str(extra.get("prompt_text", "")).strip()
        text_to_speak = str(request.payload.get("text", "")).strip()
        voice_profile_id = str(request.payload.get("voice_profile_id", "miku_ja_default"))

        try:
            adapter = LocalGPTSoVitsTTSProvider(
                base_url=safe_base_url,
                ref_audio_path=ref_audio_path,
                prompt_text=prompt_text,
                transport=self._transport,
            )
            audio_bytes = await adapter.synthesize(text_to_speak, voice_profile_id)
        except TTSProviderError as exc:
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
