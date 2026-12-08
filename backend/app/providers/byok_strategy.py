"""BYOK Direct execution strategy for `AIAccessRouter` (ADR-014 / M1 Task 1.2).

Bridges `AIAccessRouter` -> `ProviderProfileRepository` + `CredentialStore` -> `GeminiLLMProvider`
without ever exposing credentials or HTTP adapter details to `ConversationOrchestrator`.
"""

from __future__ import annotations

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
from app.providers.gemini import validate_provider_base_url
from app.providers.gemini_llm import GeminiLLMProvider, LLMProviderError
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
        resolve_dns: bool = True,
    ) -> None:
        self._db_manager = db_manager
        self._credential_store = credential_store
        self._transport = transport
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

    async def _load_active_llm_profile(self) -> ProviderProfileRecord | None:
        async with self._db_manager.get_connection() as conn:
            await run_migrations(conn)
            repo = ProviderProfileRepository(conn)
            preferred = await repo.get("llm_gemini_default")
            if preferred is not None:
                return preferred
            profiles = await repo.list_by_capability(AICapability.LLM.value)
            return profiles[0] if profiles else None

    async def execute(self, request: AIExecutionRequest) -> AIExecutionResult:
        """Execute an `AIExecutionRequest` using the configured BYOK profile & OS Vault secret."""
        if request.capability != AICapability.LLM:
            return self._error_result(
                request.capability,
                "unsupported_capability",
                f"Capability '{request.capability.value}' chưa được hỗ trợ ở Task 1.2.",
            )

        profile = await self._load_active_llm_profile()
        if profile is None:
            return self._error_result(
                request.capability,
                "provider_not_configured",
                "Chưa cấu hình Google Gemini API key. Vui lòng mở tab Cài đặt để nhập API key.",
            )

        if profile.access_mode != AIAccessMode.BYOK_DIRECT.value:
            return self._error_result(
                request.capability,
                "invalid_access_mode",
                f"Chế độ '{profile.access_mode}' không hợp lệ cho BYOK Direct.",
            )

        if profile.provider != "gemini":
            return self._error_result(
                request.capability,
                "unsupported_provider",
                f"Provider '{profile.provider}' chưa được hỗ trợ ở Task 1.2.",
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
