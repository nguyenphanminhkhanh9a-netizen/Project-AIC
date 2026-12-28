"""BYOK Direct execution strategy for `AIAccessRouter` (ADR-014 / M1 Task 1.2).

Bridges `AIAccessRouter` -> `ProviderProfileRepository` + `CredentialStore` -> `GeminiLLMProvider`
without ever exposing credentials or HTTP adapter details to `ConversationOrchestrator`.
"""

from __future__ import annotations

import base64
import logging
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
from app.providers.gemini import (
    DEFAULT_GEMINI_BASE_URL,
    probe_gemini_connection,
    validate_provider_base_url,
)
from app.providers.gemini_llm import GeminiLLMProvider, LLMProviderError
from app.providers.gemini_stt import (
    DEFAULT_GEMINI_STT_MODEL,
    FALLBACK_GEMINI_STT_MODELS,
    GeminiSTTProvider,
    STTProviderError,
)
from app.providers.groq_stt import DEFAULT_GROQ_STT_MODEL, GroqWhisperSTTProvider
from app.providers.llm_routing import (
    resolve_candidate_execution_params,
    resolve_llm_execution_plan,
)
from app.providers.model_health import (
    ModelHealthRegistry,
    classify_chat_model_tier,
    rank_chat_models,
)
from app.providers.openai_compatible_llm import (
    GROQ_DEFAULT_BASE_URL,
    OpenAICompatibleLLMProvider,
    probe_openai_compatible_connection,
)
from app.providers.streaming_turn_parser import active_first_clause_callback
from app.providers.stt_noise_filter import resolve_stt_language
from app.storage.database import DatabaseManager, ensure_db_migrated
from app.storage.repositories import ProviderProfileRecord, ProviderProfileRepository

BYOK_LLM_PROVIDERS: frozenset[str] = frozenset({"gemini", "groq", "openrouter"})
BYOK_STT_PROVIDERS: frozenset[str] = frozenset({"gemini", "groq"})
MAX_LLM_FALLBACK_ATTEMPTS = 3
_LLM_FAILOVER_ERROR_CODES: frozenset[str] = frozenset(
    {"quota_exceeded", "model_not_found", "network_error"}
)


def _extract_extra_model_ids(extra_config: dict[str, Any] | None) -> list[str]:
    if not isinstance(extra_config, dict):
        return []
    out: list[str] = []
    for key in ("fast_model_id", "deep_model_id"):
        raw = extra_config.get(key)
        if isinstance(raw, str) and raw.strip():
            out.append(raw.strip())
    return out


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
        stt_transport: httpx.AsyncBaseTransport | None = None,
        resolve_dns: bool = True,
        health_registry: ModelHealthRegistry | None = None,
    ) -> None:
        self._db_manager = db_manager
        self._credential_store = credential_store
        self._http_client = http_client
        self._owns_http_client = False
        self._transport = transport
        self._stt_transport = stt_transport if stt_transport is not None else transport
        self._resolve_dns = resolve_dns
        self._health_registry = (
            health_registry if health_registry is not None else ModelHealthRegistry()
        )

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
            await ensure_db_migrated(self._db_manager, conn)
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
        """Resolve STT BYOK profile: dedicated STT first, then prefer keyed Gemini LLM over Groq."""
        dedicated = await self._load_active_profile(AICapability.STT)
        if dedicated is not None:
            return dedicated, False

        async with self._db_manager.get_connection() as conn:
            await ensure_db_migrated(self._db_manager, conn)
            llm_profiles = await ProviderProfileRepository(conn).list_by_capability(
                AICapability.LLM.value
            )

        for item in llm_profiles:
            if (
                item.provider == "gemini"
                and item.access_mode == AIAccessMode.BYOK_DIRECT.value
                and (item.extra_config_json or {}).get("stt_shared_with_gemini", True) is not False
            ):
                try:
                    secret = self._credential_store.get(item.credential_ref)
                except CredentialVaultUnavailableError:
                    secret = None
                if secret and secret.strip():
                    return item, True

        llm_profile = await self._load_active_profile(AICapability.LLM)
        if llm_profile is not None and llm_profile.access_mode == AIAccessMode.BYOK_DIRECT.value:
            extra = llm_profile.extra_config_json or {}
            if llm_profile.provider == "gemini" and extra.get("stt_shared_with_gemini", True) is not False:
                return llm_profile, True
            if llm_profile.provider == "groq" and extra.get("stt_shared_with_groq", True) is not False:
                return llm_profile, True

        return None, False

    async def _find_shared_llm_credential_ref(self, provider: str) -> str | None:
        share_flag = f"stt_shared_with_{provider}"
        async with self._db_manager.get_connection() as conn:
            await ensure_db_migrated(self._db_manager, conn)
            repo = ProviderProfileRepository(conn)
            profiles = await repo.list_by_capability(AICapability.LLM.value)
            for item in profiles:
                if item.provider == provider and item.access_mode == AIAccessMode.BYOK_DIRECT.value:
                    extra = item.extra_config_json or {}
                    if extra.get(share_flag, True) is not False:
                        return item.credential_ref
        return None

    async def _load_fallback_stt_candidate(
        self,
        primary_provider: str,
    ) -> tuple[str, str, str, str] | None:
        """Return `(provider, model_id, base_url, secret)` for 1-hop failover if a 2nd key exists."""
        target_provider = "groq" if primary_provider == "gemini" else "gemini"
        share_flag = f"stt_shared_with_{target_provider}"
        default_model = (
            DEFAULT_GROQ_STT_MODEL if target_provider == "groq" else DEFAULT_GEMINI_STT_MODEL
        )
        default_base = (
            GROQ_DEFAULT_BASE_URL if target_provider == "groq" else DEFAULT_GEMINI_BASE_URL
        )

        async with self._db_manager.get_connection() as conn:
            await ensure_db_migrated(self._db_manager, conn)
            repo = ProviderProfileRepository(conn)
            all_profiles = await repo.list_all()

        stt_profile: ProviderProfileRecord | None = None
        llm_profile: ProviderProfileRecord | None = None
        for item in all_profiles:
            if (
                item.provider == target_provider
                and item.access_mode == AIAccessMode.BYOK_DIRECT.value
            ):
                if item.capability == AICapability.STT.value:
                    stt_profile = item
                elif item.capability == AICapability.LLM.value:
                    llm_profile = item

        # Respect explicit share-disable on either dedicated STT or LLM profile
        if stt_profile is not None and (stt_profile.extra_config_json or {}).get(share_flag, True) is False:
            return None
        if llm_profile is not None and (llm_profile.extra_config_json or {}).get(share_flag, True) is False:
            return None

        secret = ""
        base_url = default_base
        model_id = default_model
        if stt_profile is not None:
            base_url = stt_profile.base_url or default_base
            try:
                candidate = self._credential_store.get(stt_profile.credential_ref)
                if candidate and candidate.strip():
                    secret = candidate.strip()
            except CredentialVaultUnavailableError:
                return None

        if not secret and llm_profile is not None:
            base_url = llm_profile.base_url or base_url
            try:
                candidate = self._credential_store.get(llm_profile.credential_ref)
                if candidate and candidate.strip():
                    secret = candidate.strip()
            except CredentialVaultUnavailableError:
                return None

        if not secret:
            return None

        try:
            safe_url = validate_provider_base_url(
                base_url,
                AIAccessMode.BYOK_DIRECT,
                resolve_dns=self._resolve_dns,
            )
        except SSRFSecurityError:
            secret = ""
            return None

        return target_provider, model_id, safe_url, secret

    async def _discover_models_safe(
        self,
        provider: str,
        base_url: str,
        api_key: str,
    ) -> list[str]:
        cached = self._health_registry.get_discovered_models(provider, base_url)
        if cached is not None:
            return cached
        try:
            if provider == "gemini":
                probe = await probe_gemini_connection(
                    api_key,
                    base_url=base_url,
                    timeout_seconds=8.0,
                    transport=self._transport,
                )
            else:
                probe = await probe_openai_compatible_connection(
                    provider,
                    base_url,
                    api_key=api_key,
                    timeout_seconds=8.0,
                    client=self._http_client if self._transport is None else None,
                    transport=self._transport,
                )
        except Exception:  # noqa: BLE001 - discovery must never break chat or mock transports
            return []
        if probe.ok and probe.available_models:
            self._health_registry.set_discovered_models(
                provider,
                base_url,
                probe.available_models,
                clear_not_found_cooldowns=False,
            )
            return list(probe.available_models)
        return []

    async def _load_fallback_llm_profiles(
        self,
        primary_profile_id: str,
    ) -> list[tuple[ProviderProfileRecord, str, str]]:
        """Load eligible BYOK-only LLM fallback profiles (FR-41: never Ollama)."""
        async with self._db_manager.get_connection() as conn:
            await ensure_db_migrated(self._db_manager, conn)
            profiles = await ProviderProfileRepository(conn).list_by_capability(
                AICapability.LLM.value
            )

        eligible: list[tuple[ProviderProfileRecord, str, str]] = []
        for item in profiles:
            if item.profile_id == primary_profile_id:
                continue
            if item.access_mode != AIAccessMode.BYOK_DIRECT.value:
                continue
            if item.provider not in BYOK_LLM_PROVIDERS:
                continue
            if not item.disclosure_accepted:
                continue
            try:
                safe_url = validate_provider_base_url(
                    item.base_url,
                    AIAccessMode.BYOK_DIRECT,
                    resolve_dns=self._resolve_dns,
                )
            except SSRFSecurityError:
                continue
            try:
                raw_secret = self._credential_store.get(item.credential_ref)
            except CredentialVaultUnavailableError:
                continue
            if not raw_secret or not raw_secret.strip():
                continue
            eligible.append((item, safe_url, raw_secret.strip()))
        return eligible

    async def _invoke_llm_candidate(
        self,
        *,
        provider: str,
        api_key: str,
        model_id: str,
        base_url: str,
        prompt: str,
        context: list[dict[str, Any]] | None,
        system_instruction: str | None,
        lane: str,
        on_first_clause: Any,
        is_fallback: bool,
    ) -> Any:
        cand_thinking, cand_reasoning = resolve_candidate_execution_params(
            provider,
            model_id,
            lane,  # type: ignore[arg-type]
        )
        shared_client = self._http_client if self._transport is None else None
        effective_timeout = 25.0 if lane == "deep" else (18.0 if is_fallback else 20.0)
        if provider == "gemini":
            gemini_adapter = GeminiLLMProvider(
                api_key=api_key,
                model_id=model_id,
                base_url=base_url,
                timeout_seconds=effective_timeout,
                max_retries=0 if is_fallback else 1,
                client=shared_client,
                transport=self._transport,
            )
            return await gemini_adapter.generate_turn(
                prompt=prompt,
                context=context,
                system_instruction=system_instruction,
                on_first_clause=None if is_fallback else on_first_clause,
                thinking_budget=cand_thinking,
                is_deep_lane=(lane == "deep"),
            )
        oai_adapter = OpenAICompatibleLLMProvider(
            provider_id=provider,
            api_key=api_key,
            model_id=model_id,
            base_url=base_url,
            timeout_seconds=effective_timeout,
            max_retries=0 if is_fallback else 1,
            client=shared_client,
            transport=self._transport,
        )
        return await oai_adapter.generate_turn(
            prompt=prompt,
            context=context,
            system_instruction=system_instruction,
            on_first_clause=None if is_fallback else on_first_clause,
            reasoning_effort_override=cand_reasoning,
            is_deep_lane=(lane == "deep"),
        )

    async def execute(self, request: AIExecutionRequest) -> AIExecutionResult:
        """Execute an `AIExecutionRequest` using the configured BYOK profile & OS Vault secret."""
        if request.capability == AICapability.TTS:
            return self._error_result(
                request.capability,
                "unsupported_capability",
                "Giọng nói TTS hiện chạy 100% cục bộ bằng Character Pack ONNX.",
            )
        if request.capability not in (AICapability.LLM, AICapability.STT):
            return self._error_result(
                request.capability,
                "unsupported_capability",
                f"Capability '{request.capability.value}' chưa được hỗ trợ ở chế độ BYOK.",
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
            else:
                missing_msg = (
                    "Chưa cấu hình Nhận diện Giọng nói (Groq Whisper / Gemini STT / Local Whisper). "
                    "Vui lòng mở tab Cài đặt để nhập API key hoặc chọn STT."
                )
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
                and profile.provider in ("groq", "gemini")
                and (profile.extra_config_json or {}).get(
                    f"stt_shared_with_{profile.provider}", True
                )
                is not False
            ):
                shared_llm_ref = await self._find_shared_llm_credential_ref(profile.provider)
                if shared_llm_ref:
                    secret = self._credential_store.get(shared_llm_ref)
                    shared_from_llm_profile = True
        except CredentialVaultUnavailableError as exc:
            return self._error_result(request.capability, exc.error_code, exc.detail)

        if not secret or not secret.strip():
            return self._error_result(
                request.capability,
                "missing_credential",
                "Chưa có API key trong Windows Credential Vault. Vui lòng nhập API key ở tab Cài đặt.",
            )

        if request.capability == AICapability.STT:
            raw_b64 = request.payload.get("audio_bytes_b64")
            mime_type = str(request.payload.get("mime_type", "audio/webm"))
            raw_req_lang = request.payload.get("language")
            extra_stt = profile.extra_config_json or {}
            if (
                profile.provider == "gemini"
                and (not isinstance(raw_req_lang, str) or not raw_req_lang.strip())
                and "stt_language" not in extra_stt
            ):
                language_hint: str | None = None
            else:
                language_hint = resolve_stt_language(raw_req_lang, extra_stt)
            raw_duration = request.payload.get("duration_ms", 0)
            duration_ms = int(raw_duration) if isinstance(raw_duration, (int, float)) else 0
            if profile.provider == "groq" and (
                profile.capability == AICapability.LLM.value
                or (
                    profile.profile_id == "stt_groq_default"
                    and profile.model_id == "whisper-large-v3-turbo"
                )
            ):
                effective_model_id = DEFAULT_GROQ_STT_MODEL
            elif profile.provider == "gemini" and profile.capability == AICapability.LLM.value:
                effective_model_id = DEFAULT_GEMINI_STT_MODEL
            else:
                effective_model_id = profile.model_id
            audio_bytes = b""
            fallback_from: str | None = None
            result_provider = profile.provider
            shared_client = self._http_client if self._stt_transport is None else None
            try:
                if not isinstance(raw_b64, str) or not raw_b64:
                    raise STTProviderError("empty_audio", "Dữ liệu âm thanh STT bị thiếu.")
                audio_bytes = base64.b64decode(raw_b64)
                try:
                    if profile.provider == "groq":
                        stt_adapter: GeminiSTTProvider | GroqWhisperSTTProvider = (
                            GroqWhisperSTTProvider(
                                api_key=secret,
                                model_id=effective_model_id,
                                base_url=safe_base_url,
                                client=shared_client,
                                transport=self._stt_transport,
                            )
                        )
                    else:
                        stt_adapter = GeminiSTTProvider(
                            api_key=secret,
                            model_id=effective_model_id,
                            base_url=safe_base_url,
                            client=shared_client,
                            transport=self._stt_transport,
                        )
                    transcript = await stt_adapter.transcribe(
                        audio_bytes,
                        language=language_hint,
                        mime_type=mime_type,
                        duration_ms=duration_ms,
                    )
                except STTProviderError as primary_exc:
                    recovered_transcript = None
                    # 1. Gemini 404 model recovery (legacy DB profiles like gemini-2.5-flash)
                    if (
                        profile.provider == "gemini"
                        and primary_exc.error_code == "model_not_found"
                    ):
                        for fb_model in FALLBACK_GEMINI_STT_MODELS:
                            if fb_model == effective_model_id:
                                continue
                            try:
                                fb_gemini = GeminiSTTProvider(
                                    api_key=secret,
                                    model_id=fb_model,
                                    base_url=safe_base_url,
                                    client=shared_client,
                                    transport=self._stt_transport,
                                )
                                recovered_transcript = await fb_gemini.transcribe(
                                    audio_bytes,
                                    language=language_hint,
                                    mime_type=mime_type,
                                    duration_ms=duration_ms,
                                )
                                effective_model_id = fb_model
                                break
                            except STTProviderError as fb_exc:
                                if fb_exc.error_code == "invalid_api_key":
                                    break
                                continue

                    # 2. 1-hop cross-provider auto-fallback if a 2nd key exists in Vault
                    if (
                        recovered_transcript is None
                        and primary_exc.error_code
                        in ("quota_exceeded", "network_error", "model_not_found")
                    ):
                        fb_candidate = await self._load_fallback_stt_candidate(profile.provider)
                        if fb_candidate is not None:
                            fb_prov, fb_model_id, fb_base_url, fb_secret = fb_candidate
                            try:
                                fb_adapter: GeminiSTTProvider | GroqWhisperSTTProvider = (
                                    GroqWhisperSTTProvider(
                                        api_key=fb_secret,
                                        model_id=fb_model_id,
                                        base_url=fb_base_url,
                                        client=shared_client,
                                        transport=self._stt_transport,
                                    )
                                    if fb_prov == "groq"
                                    else GeminiSTTProvider(
                                        api_key=fb_secret,
                                        model_id=fb_model_id,
                                        base_url=fb_base_url,
                                        client=shared_client,
                                        transport=self._stt_transport,
                                    )
                                )
                                fb_lang_hint = (
                                    resolve_stt_language(raw_req_lang, None)
                                    if fb_prov == "groq" and language_hint is None and raw_req_lang
                                    else language_hint
                                )
                                recovered_transcript = await fb_adapter.transcribe(
                                    audio_bytes,
                                    language=fb_lang_hint,
                                    mime_type=mime_type,
                                    duration_ms=duration_ms,
                                )
                                fallback_from = profile.provider
                                result_provider = fb_prov
                                effective_model_id = fb_model_id
                            except STTProviderError:
                                recovered_transcript = None
                            finally:
                                fb_secret = ""

                    if recovered_transcript is None:
                        raise
                    transcript = recovered_transcript
            except STTProviderError as exc:
                return self._error_result(request.capability, exc.error_code, exc.message)
            finally:
                secret = ""
                audio_bytes = b""

            result_data: dict[str, Any] = {
                "transcript": transcript.model_dump(mode="json"),
                "provider": result_provider,
                "model_id": effective_model_id,
                "shared_from_llm_profile": shared_from_llm_profile,
            }
            if fallback_from is not None:
                result_data["fallback_from"] = fallback_from

            return AIExecutionResult(
                capability=request.capability,
                success=True,
                data=result_data,
                route_used=AIAccessMode.BYOK_DIRECT,
            )

        prompt = str(request.payload.get("prompt", "")).strip()
        raw_context = request.payload.get("context")
        context: list[dict[str, Any]] | None = (
            list(raw_context) if isinstance(raw_context, list) else None
        )
        raw_sys = request.payload.get("system_instruction")
        system_instruction = str(raw_sys) if isinstance(raw_sys, str) else None

        plan = resolve_llm_execution_plan(
            provider=profile.provider,
            model_id=profile.model_id,
            extra_config=profile.extra_config_json,
            prompt=prompt,
            context=context,
        )
        primary_secret = secret.strip()
        primary_model = plan.effective_model_id
        first_clause_cb = active_first_clause_callback.get()
        primary_cooldown_reason = self._health_registry.get_cooldown_reason(
            profile.provider,
            primary_model,
        )

        async def _try_failover_chain(
            *,
            reason_code: str,
            already_tried: set[tuple[str, str]],
        ) -> tuple[Any, str, str] | None:
            attempts = 0
            # 1. Same-provider static configured fallbacks (profile.model_id FIRST)
            same_static: list[str] = []
            if profile.model_id and profile.model_id != primary_model:
                same_static.append(profile.model_id)
            for mid in _extract_extra_model_ids(profile.extra_config_json):
                if mid not in same_static:
                    same_static.append(mid)

            for cand_model in same_static:
                if attempts >= MAX_LLM_FALLBACK_ATTEMPTS:
                    return None
                pair = (profile.provider, cand_model)
                if pair in already_tried or self._health_registry.is_in_cooldown(*pair):
                    continue
                already_tried.add(pair)
                attempts += 1
                try:
                    fb_turn = await self._invoke_llm_candidate(
                        provider=profile.provider,
                        api_key=primary_secret,
                        model_id=cand_model,
                        base_url=safe_base_url,
                        prompt=prompt,
                        context=context,
                        system_instruction=system_instruction,
                        lane=plan.lane,
                        on_first_clause=None,
                        is_fallback=True,
                    )
                    self._health_registry.mark_healthy(*pair)
                    return fb_turn, profile.provider, cand_model
                except LLMProviderError as fb_exc:
                    if fb_exc.error_code == "invalid_api_key":
                        return None
                    if fb_exc.error_code in _LLM_FAILOVER_ERROR_CODES:
                        self._health_registry.mark_unhealthy(
                            pair[0],
                            pair[1],
                            reason=fb_exc.error_code,
                            retry_after_seconds=fb_exc.retry_after_seconds,
                            is_daily_exhausted=fb_exc.is_daily_exhausted,
                        )
                    continue

            # 2. Same-provider live discovered models (ranked for current lane)
            if attempts < MAX_LLM_FALLBACK_ATTEMPTS:
                discovered = await self._discover_models_safe(
                    profile.provider,
                    safe_base_url,
                    primary_secret,
                )
                ranked_live = rank_chat_models(profile.provider, discovered, lane=plan.lane)
                for cand_model in ranked_live:
                    if attempts >= MAX_LLM_FALLBACK_ATTEMPTS:
                        return None
                    pair = (profile.provider, cand_model)
                    if pair in already_tried or self._health_registry.is_in_cooldown(*pair):
                        continue
                    already_tried.add(pair)
                    attempts += 1
                    try:
                        fb_turn = await self._invoke_llm_candidate(
                            provider=profile.provider,
                            api_key=primary_secret,
                            model_id=cand_model,
                            base_url=safe_base_url,
                            prompt=prompt,
                            context=context,
                            system_instruction=system_instruction,
                            lane=plan.lane,
                            on_first_clause=None,
                            is_fallback=True,
                        )
                        self._health_registry.mark_healthy(*pair)
                        return fb_turn, profile.provider, cand_model
                    except LLMProviderError as fb_exc:
                        if fb_exc.error_code == "invalid_api_key":
                            return None
                        if fb_exc.error_code in _LLM_FAILOVER_ERROR_CODES:
                            self._health_registry.mark_unhealthy(
                                pair[0],
                                pair[1],
                                reason=fb_exc.error_code,
                                retry_after_seconds=fb_exc.retry_after_seconds,
                                is_daily_exhausted=fb_exc.is_daily_exhausted,
                            )
                        continue

            # 3. Cross-provider BYOK fallback (never Ollama per FR-41)
            if attempts < MAX_LLM_FALLBACK_ATTEMPTS and reason_code in _LLM_FAILOVER_ERROR_CODES:
                fb_profiles = await self._load_fallback_llm_profiles(profile.profile_id)
                for fb_profile, fb_url, fb_secret in fb_profiles:
                    try:
                        if attempts >= MAX_LLM_FALLBACK_ATTEMPTS:
                            return None
                        fb_live = await self._discover_models_safe(
                            fb_profile.provider,
                            fb_url,
                            fb_secret,
                        )
                        fb_candidates: list[str] = []
                        if fb_live:
                            ranked_fb = rank_chat_models(
                                fb_profile.provider,
                                fb_live,
                                lane=plan.lane,
                            )
                            if (
                                fb_profile.model_id in ranked_fb
                                and ranked_fb
                                and classify_chat_model_tier(
                                    fb_profile.provider,
                                    fb_profile.model_id,
                                )
                                == classify_chat_model_tier(
                                    fb_profile.provider,
                                    ranked_fb[0],
                                )
                            ):
                                fb_candidates = [
                                    fb_profile.model_id,
                                    *[m for m in ranked_fb if m != fb_profile.model_id],
                                ]
                            else:
                                fb_candidates = ranked_fb
                        else:
                            for m in [
                                fb_profile.model_id,
                                *_extract_extra_model_ids(fb_profile.extra_config_json),
                            ]:
                                if m and m not in fb_candidates:
                                    fb_candidates.append(m)

                        for cand_model in fb_candidates:
                            if attempts >= MAX_LLM_FALLBACK_ATTEMPTS:
                                return None
                            pair = (fb_profile.provider, cand_model)
                            if pair in already_tried or self._health_registry.is_in_cooldown(*pair):
                                continue
                            already_tried.add(pair)
                            attempts += 1
                            try:
                                fb_turn = await self._invoke_llm_candidate(
                                    provider=fb_profile.provider,
                                    api_key=fb_secret,
                                    model_id=cand_model,
                                    base_url=fb_url,
                                    prompt=prompt,
                                    context=context,
                                    system_instruction=system_instruction,
                                    lane=plan.lane,
                                    on_first_clause=None,
                                    is_fallback=True,
                                )
                                self._health_registry.mark_healthy(*pair)
                                return fb_turn, fb_profile.provider, cand_model
                            except LLMProviderError as fb_exc:
                                if fb_exc.error_code == "invalid_api_key":
                                    break  # Skip remaining models for this broken key
                                if fb_exc.error_code in _LLM_FAILOVER_ERROR_CODES:
                                    self._health_registry.mark_unhealthy(
                                        pair[0],
                                        pair[1],
                                        reason=fb_exc.error_code,
                                        retry_after_seconds=fb_exc.retry_after_seconds,
                                        is_daily_exhausted=fb_exc.is_daily_exhausted,
                                    )
                                continue
                    finally:
                        fb_secret = ""
            return None

        used_provider = profile.provider
        used_model = primary_model
        failover_meta: dict[str, str] | None = None
        turn: Any = None

        try:
            # 0ms cooldown skip when primary is already marked unhealthy
            if primary_cooldown_reason is not None:
                skipped_res = await _try_failover_chain(
                    reason_code=primary_cooldown_reason,
                    already_tried={(profile.provider, primary_model)},
                )
                if skipped_res is not None:
                    turn, used_provider, used_model = skipped_res
                    failover_meta = {
                        "from_provider": profile.provider,
                        "from_model": primary_model,
                        "to_provider": used_provider,
                        "to_model": used_model,
                        "reason_code": primary_cooldown_reason,
                    }

            if turn is None:
                try:
                    turn = await self._invoke_llm_candidate(
                        provider=profile.provider,
                        api_key=primary_secret,
                        model_id=primary_model,
                        base_url=safe_base_url,
                        prompt=prompt,
                        context=context,
                        system_instruction=system_instruction,
                        lane=plan.lane,
                        on_first_clause=first_clause_cb,
                        is_fallback=False,
                    )
                    self._health_registry.mark_healthy(profile.provider, primary_model)
                except LLMProviderError as primary_exc:
                    if primary_exc.error_code not in _LLM_FAILOVER_ERROR_CODES:
                        raise
                    self._health_registry.mark_unhealthy(
                        profile.provider,
                        primary_model,
                        reason=primary_exc.error_code,
                        retry_after_seconds=primary_exc.retry_after_seconds,
                        is_daily_exhausted=primary_exc.is_daily_exhausted,
                    )
                    recovered = await _try_failover_chain(
                        reason_code=primary_exc.error_code,
                        already_tried={(profile.provider, primary_model)},
                    )
                    if recovered is None:
                        raise
                    turn, used_provider, used_model = recovered
                    failover_meta = {
                        "from_provider": profile.provider,
                        "from_model": primary_model,
                        "to_provider": used_provider,
                        "to_model": used_model,
                        "reason_code": primary_exc.error_code,
                    }
        except LLMProviderError as exc:
            return self._error_result(request.capability, exc.error_code, exc.message)
        finally:
            secret = ""
            primary_secret = ""

        if (
            failover_meta is not None
            and failover_meta["reason_code"] == "model_not_found"
            and used_provider == profile.provider
        ):
            try:
                updated_extra = dict(profile.extra_config_json or {})
                if plan.lane == "deep":
                    updated_extra["deep_model_id"] = used_model
                else:
                    updated_extra["fast_model_id"] = used_model
                resp_mode = updated_extra.get("response_mode")
                should_replace_primary = (
                    profile.model_id == primary_model
                    or (resp_mode == "deep" and plan.lane == "deep")
                    or (resp_mode != "deep" and plan.lane == "fast")
                )
                next_model_id = used_model if should_replace_primary else profile.model_id
                async with self._db_manager.get_connection() as conn:
                    await ensure_db_migrated(self._db_manager, conn)
                    await ProviderProfileRepository(conn).upsert(
                        ProviderProfileRecord(
                            profile_id=profile.profile_id,
                            capability=profile.capability,
                            provider=profile.provider,
                            model_id=next_model_id,
                            access_mode=profile.access_mode,
                            credential_ref=profile.credential_ref,
                            base_url=profile.base_url,
                            status=profile.status,
                            disclosure_accepted=profile.disclosure_accepted,
                            extra_config_json=updated_extra,
                        )
                    )
            except Exception as exc:  # noqa: BLE001 - persisting recovered model must never fail a succeeded turn
                logging.getLogger("project_aic.byok_strategy").warning(
                    "Non-fatal failed to persist recovered model '%s' for '%s' (%s)",
                    used_model,
                    profile.profile_id,
                    type(exc).__name__,
                )

        result_payload: dict[str, Any] = {
            "assistant_turn": turn.model_dump(mode="json"),
            "provider": used_provider,
            "model_id": used_model,
            "llm_lane": plan.lane,
        }
        if failover_meta is not None:
            result_payload["failover"] = failover_meta

        return AIExecutionResult(
            capability=request.capability,
            success=True,
            data=result_payload,
            route_used=AIAccessMode.BYOK_DIRECT,
        )
