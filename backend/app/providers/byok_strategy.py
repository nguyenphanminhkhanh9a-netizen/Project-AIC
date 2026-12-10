"""BYOK Direct execution strategy for `AIAccessRouter` (ADR-014 / M1 Task 1.2).

Bridges `AIAccessRouter` -> `ProviderProfileRepository` + `CredentialStore` -> `GeminiLLMProvider`
without ever exposing credentials or HTTP adapter details to `ConversationOrchestrator`.
"""

from __future__ import annotations

import base64
from typing import Any

import httpx

from app.core.credential_store import CredentialStore, CredentialVaultUnavailableError
from app.domain.contracts import (
    AIAccessMode,
    AICapability,
    AIExecutionRequest,
    AIExecutionResult,
)
from app.pipeline.security.ssrf_guard import SSRFSecurityError
from app.providers.cloud_tts import CLOUD_TTS_DEFAULT_BASE_URLS, CloudTTSProvider
from app.providers.gemini import validate_provider_base_url
from app.providers.gemini_llm import GeminiLLMProvider, LLMProviderError
from app.providers.gemini_stt import GeminiSTTProvider, STTProviderError
from app.providers.gpt_sovits_tts import TTSProviderError
from app.providers.groq_stt import DEFAULT_GROQ_STT_MODEL, GroqWhisperSTTProvider
from app.providers.openai_compatible_llm import OpenAICompatibleLLMProvider
from app.providers.stt_noise_filter import resolve_stt_language
from app.storage.database import DatabaseManager
from app.storage.migrations import run_migrations
from app.storage.repositories import ProviderProfileRecord, ProviderProfileRepository

BYOK_LLM_PROVIDERS: frozenset[str] = frozenset({"gemini", "groq", "openrouter"})
BYOK_STT_PROVIDERS: frozenset[str] = frozenset({"gemini", "groq"})


class ByokDirectStrategy:
    """`AIAccessStrategy` executing capability calls directly with user BYOK credentials."""

    mode: AIAccessMode = AIAccessMode.BYOK_DIRECT

    def __init__(
        self,
        *,
        db_manager: DatabaseManager,
        credential_store: CredentialStore,
        http_client: httpx.AsyncClient | None = None,
        transport: httpx.AsyncBaseTransport | None = None,
        tts_transport: httpx.AsyncBaseTransport | None = None,
        stt_transport: httpx.AsyncBaseTransport | None = None,
        resolve_dns: bool = True,
    ) -> None:
        self._db_manager = db_manager
        self._credential_store = credential_store
        self._http_client = http_client
        self._owns_http_client = False
        self._transport = transport
        self._tts_transport = tts_transport if tts_transport is not None else transport
        self._stt_transport = stt_transport if stt_transport is not None else transport
        self._resolve_dns = resolve_dns

    async def aclose(self) -> None:
        """Close internally-owned Keep-Alive client if created."""
        if self._owns_http_client and self._http_client is not None:
            await self._http_client.aclose()
            self._http_client = None
            self._owns_http_client = False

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
            route_used=AIAccessMode.BYOK_DIRECT,
        )

    async def _load_active_profile(self, capability: AICapability) -> ProviderProfileRecord | None:
        async with self._db_manager.get_connection() as conn:
            await run_migrations(conn)
            repo = ProviderProfileRepository(conn)
            profiles = await repo.list_by_capability(capability.value)
            if not profiles:
                return None

            active_flag = (
                "llm_active"
                if capability == AICapability.LLM
                else "stt_active"
                if capability == AICapability.STT
                else "tts_enabled"
            )
            for item in profiles:
                extra = item.extra_config_json or {}
                if extra.get(active_flag) is True:
                    return item

            if capability == AICapability.LLM:
                # Backward-compatible tie-break when no explicit llm_active flag is set
                byok_profiles = [
                    p for p in profiles if p.access_mode == AIAccessMode.BYOK_DIRECT.value
                ]
                ordered = sorted(
                    byok_profiles or profiles,
                    key=lambda p: (p.updated_at, 1 if p.profile_id == "llm_gemini_default" else 0),
                    reverse=True,
                )
                return ordered[0]

            for item in profiles:
                if item.access_mode == AIAccessMode.BYOK_DIRECT.value:
                    return item
            return profiles[0]

    async def _load_active_stt_profile(self) -> tuple[ProviderProfileRecord | None, bool]:
        """Resolve STT BYOK profile: dedicated STT first, or explicitly-shared LLM profile."""
        dedicated = await self._load_active_profile(AICapability.STT)
        if dedicated is not None:
            return dedicated, False

        llm_profile = await self._load_active_profile(AICapability.LLM)
        if llm_profile is not None and llm_profile.access_mode == AIAccessMode.BYOK_DIRECT.value:
            extra = llm_profile.extra_config_json or {}
            if llm_profile.provider == "gemini" and extra.get("stt_shared_with_gemini", True) is not False:
                return llm_profile, True
            if llm_profile.provider == "groq" and extra.get("stt_shared_with_groq", True) is not False:
                return llm_profile, True

        return None, False

    async def _find_groq_llm_credential_ref(self) -> str | None:
        async with self._db_manager.get_connection() as conn:
            await run_migrations(conn)
            repo = ProviderProfileRepository(conn)
            profiles = await repo.list_by_capability(AICapability.LLM.value)
            for item in profiles:
                if item.provider == "groq" and item.access_mode == AIAccessMode.BYOK_DIRECT.value:
                    return item.credential_ref
        return None

    async def execute(self, request: AIExecutionRequest) -> AIExecutionResult:
        """Execute an `AIExecutionRequest` using the configured BYOK profile & OS Vault secret."""
        if request.capability not in (AICapability.LLM, AICapability.TTS, AICapability.STT):
            return self._error_result(
                request.capability,
                "unsupported_capability",
                f"Capability '{request.capability.value}' chưa được hỗ trợ ở Milestone M2.",
            )

        shared_from_llm_profile = False
        if request.capability == AICapability.STT:
            profile, shared_from_llm_profile = await self._load_active_stt_profile()
        else:
            profile = await self._load_active_profile(request.capability)

        if profile is None:
            if request.capability == AICapability.LLM:
                missing_msg = (
                    "Chưa cấu hình AI Provider (Groq / Gemini / OpenRouter / Ollama). "
                    "Vui lòng mở tab Cài đặt để thiết lập."
                )
            elif request.capability == AICapability.STT:
                missing_msg = (
                    "Chưa cấu hình Nhận diện Giọng nói (Groq Whisper / Gemini STT / Local Whisper). "
                    "Vui lòng mở tab Cài đặt để nhập API key hoặc chọn STT."
                )
            else:
                missing_msg = "Chưa cấu hình Cloud TTS API key trong tab Cài đặt."
            return self._error_result(
                request.capability,
                "provider_not_configured",
                missing_msg,
            )

        if profile.access_mode != AIAccessMode.BYOK_DIRECT.value:
            return self._error_result(
                request.capability,
                "invalid_access_mode",
                f"Chế độ '{profile.access_mode}' không hợp lệ cho BYOK Direct.",
            )

        if request.capability == AICapability.LLM and profile.provider not in BYOK_LLM_PROVIDERS:
            return self._error_result(
                request.capability,
                "unsupported_provider",
                f"Provider '{profile.provider}' chưa được hỗ trợ cho LLM.",
            )
        if request.capability == AICapability.STT and profile.provider not in BYOK_STT_PROVIDERS:
            return self._error_result(
                request.capability,
                "unsupported_provider",
                f"Provider '{profile.provider}' chưa được hỗ trợ cho STT.",
            )
        if (
            request.capability == AICapability.TTS
            and profile.provider not in CLOUD_TTS_DEFAULT_BASE_URLS
        ):
            return self._error_result(
                request.capability,
                "unsupported_provider",
                f"Provider '{profile.provider}' chưa được hỗ trợ cho Cloud TTS.",
            )

        try:
            safe_base_url = validate_provider_base_url(
                profile.base_url,
                AIAccessMode.BYOK_DIRECT,
                resolve_dns=self._resolve_dns,
            )
        except SSRFSecurityError as exc:
            return self._error_result(request.capability, "invalid_base_url", str(exc))

        try:
            secret = self._credential_store.get(profile.credential_ref)
            if (
                (not secret or not secret.strip())
                and request.capability == AICapability.STT
                and profile.provider == "groq"
                and (profile.extra_config_json or {}).get("stt_shared_with_groq", True) is not False
            ):
                groq_llm_ref = await self._find_groq_llm_credential_ref()
                if groq_llm_ref:
                    secret = self._credential_store.get(groq_llm_ref)
                    shared_from_llm_profile = True
        except CredentialVaultUnavailableError as exc:
            return self._error_result(request.capability, exc.error_code, exc.detail)

        if not secret or not secret.strip():
            return self._error_result(
                request.capability,
                "missing_credential",
                "Chưa có API key trong Windows Credential Vault. Vui lòng nhập API key ở tab Cài đặt.",
            )

        if request.capability == AICapability.TTS:
            text_to_speak = str(request.payload.get("text", "")).strip()
            voice_profile_id = str(request.payload.get("voice_profile_id", "alloy"))
            try:
                tts_adapter = CloudTTSProvider(
                    provider_id=profile.provider,
                    api_key=secret,
                    model_id=profile.model_id,
                    base_url=safe_base_url,
                    transport=self._tts_transport,
                    resolve_dns=self._resolve_dns,
                )
                audio_bytes = await tts_adapter.synthesize(text_to_speak, voice_profile_id)
            except TTSProviderError as exc:
                return self._error_result(request.capability, exc.error_code, exc.message)
            finally:
                secret = ""

            return AIExecutionResult(
                capability=request.capability,
                success=True,
                data={
                    "audio_bytes_b64": base64.b64encode(audio_bytes).decode("ascii"),
                    "mime_type": tts_adapter.mime_type,
                    "provider": profile.provider,
                    "model_id": profile.model_id,
                },
                route_used=AIAccessMode.BYOK_DIRECT,
            )

        if request.capability == AICapability.STT:
            raw_b64 = request.payload.get("audio_bytes_b64")
            mime_type = str(request.payload.get("mime_type", "audio/webm"))
            language_hint = resolve_stt_language(
                request.payload.get("language"),
                profile.extra_config_json,
            )
            raw_duration = request.payload.get("duration_ms", 0)
            duration_ms = int(raw_duration) if isinstance(raw_duration, (int, float)) else 0
            effective_model_id = (
                DEFAULT_GROQ_STT_MODEL
                if (
                    profile.provider == "groq"
                    and (shared_from_llm_profile or profile.capability == AICapability.LLM.value)
                )
                else profile.model_id
            )
            audio_bytes = b""
            try:
                if not isinstance(raw_b64, str) or not raw_b64:
                    raise STTProviderError("empty_audio", "Dữ liệu âm thanh STT bị thiếu.")
                audio_bytes = base64.b64decode(raw_b64)
                if profile.provider == "groq":
                    stt_adapter: GeminiSTTProvider | GroqWhisperSTTProvider = GroqWhisperSTTProvider(
                        api_key=secret,
                        model_id=effective_model_id,
                        base_url=safe_base_url,
                        client=self._http_client if self._stt_transport is None else None,
                        transport=self._stt_transport,
                    )
                else:
                    stt_adapter = GeminiSTTProvider(
                        api_key=secret,
                        model_id=effective_model_id,
                        base_url=safe_base_url,
                        transport=self._stt_transport,
                    )
                transcript = await stt_adapter.transcribe(
                    audio_bytes,
                    language=language_hint,
                    mime_type=mime_type,
                    duration_ms=duration_ms,
                )
            except STTProviderError as exc:
                return self._error_result(request.capability, exc.error_code, exc.message)
            finally:
                secret = ""
                audio_bytes = b""

            return AIExecutionResult(
                capability=request.capability,
                success=True,
                data={
                    "transcript": transcript.model_dump(mode="json"),
                    "provider": profile.provider,
                    "model_id": effective_model_id,
                    "shared_from_llm_profile": shared_from_llm_profile,
                },
                route_used=AIAccessMode.BYOK_DIRECT,
            )

        prompt = str(request.payload.get("prompt", "")).strip()
        raw_context = request.payload.get("context")
        context: list[dict[str, Any]] | None = (
            list(raw_context) if isinstance(raw_context, list) else None
        )
        raw_sys = request.payload.get("system_instruction")
        system_instruction = str(raw_sys) if isinstance(raw_sys, str) else None

        try:
            if profile.provider == "gemini":
                adapter: GeminiLLMProvider | OpenAICompatibleLLMProvider = GeminiLLMProvider(
                    api_key=secret,
                    model_id=profile.model_id,
                    base_url=safe_base_url,
                    client=self._http_client if self._transport is None else None,
                    transport=self._transport,
                )
            else:
                adapter = OpenAICompatibleLLMProvider(
                    provider_id=profile.provider,
                    api_key=secret,
                    model_id=profile.model_id,
                    base_url=safe_base_url,
                    client=self._http_client if self._transport is None else None,
                    transport=self._transport,
                )
            turn = await adapter.generate_turn(
                prompt=prompt,
                context=context,
                system_instruction=system_instruction,
            )
        except LLMProviderError as exc:
            return self._error_result(request.capability, exc.error_code, exc.message)
        finally:
            secret = ""

        return AIExecutionResult(
            capability=request.capability,
            success=True,
            data={
                "assistant_turn": turn.model_dump(mode="json"),
                "provider": profile.provider,
                "model_id": profile.model_id,
            },
            route_used=AIAccessMode.BYOK_DIRECT,
        )
