"""Local execution strategy for `AIAccessRouter` (ADR-014 / M1 Task 1.3).

Executes `AICapability.TTS` strictly on loopback (`LocalGPTSoVitsTTSProvider`).
Never falls back silently to Cloud BYOK or paid providers.
"""

from __future__ import annotations

import base64

import httpx

from app.domain.contracts import (
    AIAccessMode,
    AICapability,
    AIExecutionRequest,
    AIExecutionResult,
)
from app.pipeline.security.ssrf_guard import SSRFSecurityError
from app.providers.gpt_sovits_tts import (
    DEFAULT_GPT_SOVITS_BASE_URL,
    LocalGPTSoVitsTTSProvider,
    TTSProviderError,
    validate_local_loopback_url,
)
from app.storage.database import DatabaseManager
from app.storage.migrations import run_migrations
from app.storage.repositories import ProviderProfileRecord, ProviderProfileRepository


class LocalAccessStrategy:
    """`AIAccessStrategy` executing local GPU inference (GPT-SoVITS TTS on loopback)."""

    mode: AIAccessMode = AIAccessMode.LOCAL

    def __init__(
        self,
        *,
        db_manager: DatabaseManager,
        transport: httpx.AsyncBaseTransport | None = None,
    ) -> None:
        self._db_manager = db_manager
        self._transport = transport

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

    async def _load_active_local_tts_profile(self) -> ProviderProfileRecord | None:
        async with self._db_manager.get_connection() as conn:
            await run_migrations(conn)
            repo = ProviderProfileRepository(conn)
            preferred = await repo.get("tts_local_default")
            if preferred is not None and preferred.access_mode == AIAccessMode.LOCAL.value:
                return preferred
            profiles = await repo.list_by_capability(AICapability.TTS.value)
            for profile in profiles:
                if profile.access_mode == AIAccessMode.LOCAL.value:
                    return profile
            return None

    async def execute(self, request: AIExecutionRequest) -> AIExecutionResult:
        """Execute local capability request without ever falling back to Cloud."""
        if request.capability != AICapability.TTS:
            return self._error_result(
                request.capability,
                "unsupported_capability",
                f"Local mode hiện chỉ hỗ trợ TTS (GPT-SoVITS), không hỗ trợ '{request.capability.value}'.",
            )

        profile = await self._load_active_local_tts_profile()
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
