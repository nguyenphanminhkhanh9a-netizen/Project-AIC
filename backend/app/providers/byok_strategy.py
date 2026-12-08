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
from app.providers.gpt_sovits_tts import TTSProviderError
from app.storage.database import DatabaseManager
from app.storage.migrations import run_migrations
from app.storage.repositories import ProviderProfileRecord, ProviderProfileRepository


class ByokDirectStrategy:
    """`AIAccessStrategy` executing capability calls directly with user BYOK credentials."""

    mode: AIAccessMode = AIAccessMode.BYOK_DIRECT

    def __init__(
        self,
        *,
        db_manager: DatabaseManager,
        credential_store: CredentialStore,
        transport: httpx.AsyncBaseTransport | None = None,
        tts_transport: httpx.AsyncBaseTransport | None = None,
        resolve_dns: bool = True,
    ) -> None:
        self._db_manager = db_manager
        self._credential_store = credential_store
        self._transport = transport
        self._tts_transport = tts_transport if tts_transport is not None else transport
        self._resolve_dns = resolve_dns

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
        preferred_id = (
            "llm_gemini_default" if capability == AICapability.LLM else "tts_byok_default"
        )
        async with self._db_manager.get_connection() as conn:
            await run_migrations(conn)
            repo = ProviderProfileRepository(conn)
            preferred = await repo.get(preferred_id)
            if preferred is not None and preferred.access_mode == AIAccessMode.BYOK_DIRECT.value:
                return preferred
            profiles = await repo.list_by_capability(capability.value)
            for item in profiles:
                if item.access_mode == AIAccessMode.BYOK_DIRECT.value:
                    return item
            return profiles[0] if profiles else None

    async def execute(self, request: AIExecutionRequest) -> AIExecutionResult:
        """Execute an `AIExecutionRequest` using the configured BYOK profile & OS Vault secret."""
        if request.capability not in (AICapability.LLM, AICapability.TTS):
            return self._error_result(
                request.capability,
                "unsupported_capability",
                f"Capability '{request.capability.value}' chưa được hỗ trợ ở Milestone M1.",
            )

        profile = await self._load_active_profile(request.capability)
        if profile is None:
            return self._error_result(
                request.capability,
                "provider_not_configured",
                (
                    "Chưa cấu hình Google Gemini API key. Vui lòng mở tab Cài đặt để nhập API key."
                    if request.capability == AICapability.LLM
                    else "Chưa cấu hình Cloud TTS API key trong tab Cài đặt."
                ),
            )

        if profile.access_mode != AIAccessMode.BYOK_DIRECT.value:
            return self._error_result(
                request.capability,
                "invalid_access_mode",
                f"Chế độ '{profile.access_mode}' không hợp lệ cho BYOK Direct.",
            )

        if request.capability == AICapability.LLM and profile.provider != "gemini":
            return self._error_result(
                request.capability,
                "unsupported_provider",
                f"Provider '{profile.provider}' chưa được hỗ trợ cho LLM.",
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

        prompt = str(request.payload.get("prompt", "")).strip()
        raw_context = request.payload.get("context")
        context: list[dict[str, Any]] | None = (
            list(raw_context) if isinstance(raw_context, list) else None
        )
        raw_sys = request.payload.get("system_instruction")
        system_instruction = str(raw_sys) if isinstance(raw_sys, str) else None

        try:
            adapter = GeminiLLMProvider(
                api_key=secret,
                model_id=profile.model_id,
                base_url=safe_base_url,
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
