"""Authenticated AI provider profile & BYOK/Local credential management endpoints (M1 Tasks 1.1 & 1.3).

Enforces:
- `X-AIC-Session-Token` on every route.
- Fail-closed OS Credential Vault storage (zero secrets in SQLite, responses, or logs).
- SSRF validation on cloud `base_url` and strict loopback validation on `local` TTS `base_url`.
- ADR-014 access mode boundaries (`managed_gateway` disabled, independent LLM vs TTS routing,
  no silent fallback on credential deletion or failure).
"""

from __future__ import annotations

import asyncio
import contextlib
import re
import tempfile
from pathlib import Path
from typing import Annotated, Any, Literal

import httpx
from fastapi import (
    APIRouter,
    Depends,
    File,
    Form,
    HTTPException,
    Query,
    Request,
    Response,
    UploadFile,
    status,
)
from pydantic import BaseModel, Field

from app.api.v1.characters import resolve_characters_dir
from app.core.credential_store import (
    CredentialStore,
    CredentialVaultUnavailableError,
    OSKeyringCredentialStore,
    build_byok_credential_ref,
)
from app.core.security import verify_session_token
from app.domain.contracts import AIAccessMode, AICapability
from app.orchestrator.prompt_composer import PromptComposer, apply_tts_pronunciation_map
from app.pipeline.security.ssrf_guard import SSRFSecurityError
from app.providers.cloud_tts import (
    CLOUD_TTS_DEFAULT_BASE_URLS,
    CLOUD_TTS_DEFAULT_MODELS,
    probe_cloud_tts_connection,
)
from app.providers.gemini import (
    DEFAULT_GEMINI_BASE_URL,
    SUPPORTED_GEMINI_MODELS,
    ProbeResult,
    probe_gemini_connection,
    validate_provider_base_url,
)
from app.providers.gpt_sovits_manager import (
    GPTSoVitsServerManager,
    GptSovitsServerStatus,
    VoicePackError,
    VoicePackInspectionResult,
    inspect_voice_pack,
)
from app.providers.gpt_sovits_tts import (
    DEFAULT_GPT_SOVITS_BASE_URL,
    LocalGPTSoVitsTTSProvider,
    TTSProviderError,
    probe_gpt_sovits_connection,
    resolve_emotion_prosody,
    validate_local_loopback_url,
)
from app.providers.groq_stt import SUPPORTED_GROQ_STT_MODELS
from app.providers.local_whisper_stt import (
    ALLOWED_WHISPER_MODELS,
    probe_local_whisper_readiness,
)
from app.providers.onnx_jp_bert import (
    OnnxBertStatus,
    OnnxDebertaDownloader,
    OnnxJapaneseDebertaEngine,
    default_managed_deberta_dir,
)
from app.providers.onnx_sbv2_tts import (
    OnnxStyleBertVits2TTSProvider,
    OnnxVoicePackInspection,
    inspect_onnx_voice_pack,
    probe_onnx_voice_pack,
)
from app.providers.onnx_voice_installer import (
    MAX_ONNX_ARCHIVE_UPLOAD_BYTES,
    OnnxCatalogEntryPublic,
    OnnxInstallStatus,
    OnnxVoiceCatalogDownloader,
    OnnxVoiceInstallerError,
    extract_and_validate_onnx_voice_pack,
    sanitize_installer_error,
)
from app.providers.openai_compatible_llm import (
    OLLAMA_DEFAULT_BASE_URL,
    OPENAI_COMPATIBLE_DEFAULT_BASE_URLS,
    SUPPORTED_GROQ_MODELS,
    SUPPORTED_OLLAMA_MODELS,
    SUPPORTED_OPENROUTER_MODELS,
    probe_openai_compatible_connection,
)
from app.storage.custom_asset_store import CustomAssetStore
from app.storage.database import DatabaseManager, db_manager
from app.storage.migrations import run_migrations
from app.storage.repositories import (
    AppSettingRepository,
    ProviderProfileRecord,
    ProviderProfileRepository,
)

router = APIRouter()

_SAFE_MODEL_ID_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$")
_BYOK_LLM_PROVIDERS = frozenset({"gemini", "groq", "openrouter"})
_BYOK_STT_PROVIDERS = frozenset({"gemini", "groq"})
ProfileStatusLiteral = Literal["missing", "configured", "connection_failed", "needs_reauth"]


class AccessModeDescriptor(BaseModel):
    """Availability descriptor for an ADR-014 AI access mode."""

    mode: AIAccessMode
    label: str
    status: Literal["available", "opt_in_planned", "disabled"]
    description: str


class ProviderProfilePublic(BaseModel):
    """Non-secret provider profile metadata returned to frontend."""

    profile_id: str
    capability: AICapability
    provider: str
    model_id: str
    access_mode: AIAccessMode
    credential_ref: str
    base_url: str
    status: ProfileStatusLiteral
    has_credential: bool
    disclosure_accepted: bool
    extra_config: dict[str, Any] = Field(default_factory=dict)
    created_at: str
    updated_at: str


class ProviderProfilesResponse(BaseModel):
    """Response payload for GET /api/v1/providers/profiles."""

    profiles: list[ProviderProfilePublic]
    access_modes: list[AccessModeDescriptor]
    capability_access_modes: dict[str, list[AccessModeDescriptor]] = Field(default_factory=dict)
    supported_models: dict[str, list[str]]
    vault_available: bool
    vault_error: str | None = None


class UpsertProviderProfileRequest(BaseModel):
    """Request payload for creating or updating a provider profile."""

    profile_id: str = Field(
        default="llm_gemini_default",
        pattern=r"^[a-z0-9][a-z0-9_-]{0,63}$",
    )
    capability: AICapability = AICapability.LLM
    provider: str = Field(
        default="gemini",
        pattern=r"^[a-z0-9][a-z0-9_-]{0,63}$",
    )
    model_id: str = Field(default="gemini-2.5-flash", min_length=1, max_length=128)
    access_mode: AIAccessMode = AIAccessMode.BYOK_DIRECT
    base_url: str = Field(default=DEFAULT_GEMINI_BASE_URL, min_length=1, max_length=512)
    disclosure_accepted: bool = False
    extra_config: dict[str, Any] = Field(default_factory=dict)
    api_key: str | None = Field(default=None, repr=False)


class ProviderTestResponse(BaseModel):
    """Response payload for POST /api/v1/providers/profiles/{profile_id}/test."""

    profile: ProviderProfilePublic
    probe: ProbeResult


ACCESS_MODE_DESCRIPTORS: list[AccessModeDescriptor] = [
    AccessModeDescriptor(
        mode=AIAccessMode.BYOK_DIRECT,
        label="BYOK Direct (Tự dùng API Key)",
        status="available",
        description=(
            "Ứng dụng kết nối trực tiếp từ máy bạn tới nhà cung cấp AI bằng API key "
            "lưu an toàn trong Windows Credential Vault."
        ),
    ),
    AccessModeDescriptor(
        mode=AIAccessMode.LOCAL,
        label="Local AI (Chạy trên máy · Ollama / ONNX / Whisper)",
        status="available",
        description=(
            "Chạy hoàn toàn trên máy bạn qua Ollama Local LLM (127.0.0.1), "
            "Local TTS (ONNX / GPT-SoVITS) và Local STT (faster-whisper)."
        ),
    ),
    AccessModeDescriptor(
        mode=AIAccessMode.MANAGED_GATEWAY,
        label="Managed Gateway (Gói đám mây)",
        status="disabled",
        description="Tương lai · Chưa mở ở Milestone M0/M1 (ADR-014).",
    ),
]

TTS_ACCESS_MODE_DESCRIPTORS: list[AccessModeDescriptor] = [
    AccessModeDescriptor(
        mode=AIAccessMode.LOCAL,
        label="Local GPU (GPT-SoVITS)",
        status="available",
        description=(
            "Chạy GPT-SoVITS trên GPU máy bạn qua loopback (127.0.0.1), không gửi audio ra ngoài."
        ),
    ),
    AccessModeDescriptor(
        mode=AIAccessMode.BYOK_DIRECT,
        label="Cloud TTS (BYOK)",
        status="available",
        description=(
            "Gọi Cloud TTS trực tiếp bằng API key riêng lưu trong Windows Credential Vault."
        ),
    ),
    AccessModeDescriptor(
        mode=AIAccessMode.MANAGED_GATEWAY,
        label="Managed Gateway (Gói đám mây)",
        status="disabled",
        description="Tương lai · Chưa mở ở Milestone M0/M1 (ADR-014).",
    ),
]


STT_ACCESS_MODE_DESCRIPTORS: list[AccessModeDescriptor] = [
    AccessModeDescriptor(
        mode=AIAccessMode.BYOK_DIRECT,
        label="Cloud STT (BYOK · Gemini / Groq Whisper)",
        status="available",
        description=(
            "Nhận diện giọng nói đa ngôn ngữ (Việt/Anh/Nhật) trực tiếp qua Google Gemini "
            "hoặc Groq Whisper bằng API key trong Windows Credential Vault."
        ),
    ),
    AccessModeDescriptor(
        mode=AIAccessMode.LOCAL,
        label="Local (faster-whisper Offline)",
        status="available",
        description="Chạy offline trên CPU/GPU máy bạn (tùy chọn cài `uv sync --extra stt-local`).",
    ),
    AccessModeDescriptor(
        mode=AIAccessMode.MANAGED_GATEWAY,
        label="Managed Gateway (Gói đám mây)",
        status="disabled",
        description="Tương lai · Chưa mở (ADR-014).",
    ),
]


def _get_db_manager(request: Request) -> DatabaseManager:
    manager = getattr(request.app.state, "db_manager", None)
    return manager if isinstance(manager, DatabaseManager) else db_manager


def _get_credential_store(request: Request) -> CredentialStore:
    store = getattr(request.app.state, "credential_store", None)
    if store is not None:
        return store  # type: ignore[no-any-return]
    return OSKeyringCredentialStore()


def _get_probe_transport(request: Request) -> httpx.AsyncBaseTransport | None:
    return getattr(request.app.state, "gemini_probe_transport", None)


def _get_tts_transport(request: Request) -> httpx.AsyncBaseTransport | None:
    return getattr(request.app.state, "tts_transport", None)


def _should_resolve_dns(request: Request) -> bool:
    flag = getattr(request.app.state, "resolve_provider_dns", True)
    return bool(flag)


def _sanitize_extra_config(raw: dict[str, Any]) -> dict[str, Any]:
    sanitized: dict[str, Any] = {}
    for key, value in raw.items():
        lowered = key.lower()
        if "api_key" in lowered or "secret" in lowered or "token" in lowered:
            continue
        sanitized[key] = value
    return sanitized


def _to_public_profile(
    record: ProviderProfileRecord,
    *,
    has_credential: bool,
) -> ProviderProfilePublic:
    return ProviderProfilePublic(
        profile_id=record.profile_id,
        capability=AICapability(record.capability),
        provider=record.provider,
        model_id=record.model_id,
        access_mode=AIAccessMode(record.access_mode),
        credential_ref=record.credential_ref,
        base_url=record.base_url,
        status=record.status,  # type: ignore[arg-type]
        has_credential=has_credential,
        disclosure_accepted=record.disclosure_accepted,
        extra_config=dict(record.extra_config_json),
        created_at=record.created_at,
        updated_at=record.updated_at,
    )


def _enforce_supported_access_mode(
    access_mode: AIAccessMode,
    capability: AICapability = AICapability.LLM,
) -> None:
    if access_mode == AIAccessMode.MANAGED_GATEWAY:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail={
                "error": "managed_gateway_disabled",
                "message": "Managed Gateway (gói đám mây) chưa được mở theo ADR-014.",
            },
        )
    if access_mode == AIAccessMode.LOCAL and capability not in (
        AICapability.LLM,
        AICapability.TTS,
        AICapability.STT,
    ):
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail={
                "error": "local_mode_not_yet_available",
                "message": "Chế độ Local hiện chỉ hỗ trợ LLM (Ollama), TTS và STT.",
            },
        )


@router.get(
    "/profiles",
    response_model=ProviderProfilesResponse,
    summary="List configured AI provider profiles (metadata only)",
)
async def list_provider_profiles(
    request: Request,
    _token: str = Depends(verify_session_token),
) -> ProviderProfilesResponse:
    """Return non-secret provider profile metadata, access modes, and OS Vault health."""
    db = _get_db_manager(request)
    store = _get_credential_store(request)

    vault_available = True
    vault_error: str | None = None
    if isinstance(store, OSKeyringCredentialStore):
        try:
            store.ensure_available()
        except CredentialVaultUnavailableError as exc:
            vault_available = False
            vault_error = exc.detail

    async with db.get_connection() as conn:
        await run_migrations(conn)
        repo = ProviderProfileRepository(conn)
        records = await repo.list_all()

    public_profiles: list[ProviderProfilePublic] = []
    for record in records:
        has_cred = False
        if record.access_mode == AIAccessMode.BYOK_DIRECT.value and vault_available:
            try:
                has_cred = store.exists(record.credential_ref)
            except CredentialVaultUnavailableError as exc:
                vault_available = False
                vault_error = exc.detail
                has_cred = False
        public_profiles.append(_to_public_profile(record, has_credential=has_cred))

    supported_models: dict[str, list[str]] = {
        "gemini": list(SUPPORTED_GEMINI_MODELS),
        "groq": list(SUPPORTED_GROQ_MODELS),
        "openrouter": list(SUPPORTED_OPENROUTER_MODELS),
        "ollama": list(SUPPORTED_OLLAMA_MODELS),
        "groq_stt": list(SUPPORTED_GROQ_STT_MODELS),
        "gpt_sovits": ["gpt-sovits-v2"],
        "onnx_sbv2": ["style-bert-vits2-onnx"],
        "faster_whisper": list(ALLOWED_WHISPER_MODELS),
    }
    for provider_id, default_model in CLOUD_TTS_DEFAULT_MODELS.items():
        supported_models[provider_id] = [default_model]

    return ProviderProfilesResponse(
        profiles=public_profiles,
        access_modes=list(ACCESS_MODE_DESCRIPTORS),
        capability_access_modes={
            "llm": list(ACCESS_MODE_DESCRIPTORS),
            "stt": list(STT_ACCESS_MODE_DESCRIPTORS),
            "tts": list(TTS_ACCESS_MODE_DESCRIPTORS),
        },
        supported_models=supported_models,
        vault_available=vault_available,
        vault_error=vault_error,
    )


@router.post(
    "/profiles",
    response_model=ProviderProfilePublic,
    summary="Create or update a provider profile and optionally store its BYOK secret",
)
async def upsert_provider_profile(
    payload: UpsertProviderProfileRequest,
    request: Request,
    _token: str = Depends(verify_session_token),
) -> ProviderProfilePublic:
    """Persist non-secret metadata to SQLite and secret (if provided) to OS Credential Vault."""
    _enforce_supported_access_mode(payload.access_mode, payload.capability)

    sanitized_extra = _sanitize_extra_config(payload.extra_config)

    if payload.capability == AICapability.LLM:
        if payload.access_mode == AIAccessMode.LOCAL and payload.provider != "ollama":
            raise HTTPException(
                status_code=status.HTTP_400_BAD_REQUEST,
                detail={
                    "error": "unsupported_provider",
                    "message": "Chế độ Local LLM chỉ hỗ trợ provider 'ollama'.",
                },
            )
        if (
            payload.access_mode == AIAccessMode.BYOK_DIRECT
            and payload.provider not in _BYOK_LLM_PROVIDERS
        ):
            raise HTTPException(
                status_code=status.HTTP_400_BAD_REQUEST,
                detail={
                    "error": "unsupported_provider",
                    "message": f"Provider '{payload.provider}' chưa được hỗ trợ cho LLM.",
                },
            )
    elif payload.capability == AICapability.STT:
        if payload.access_mode == AIAccessMode.LOCAL and payload.provider != "faster_whisper":
            raise HTTPException(
                status_code=status.HTTP_400_BAD_REQUEST,
                detail={
                    "error": "unsupported_provider",
                    "message": "Chế độ Local STT chỉ hỗ trợ provider 'faster_whisper'.",
                },
            )
        if (
            payload.access_mode == AIAccessMode.BYOK_DIRECT
            and payload.provider not in _BYOK_STT_PROVIDERS
        ):
            raise HTTPException(
                status_code=status.HTTP_400_BAD_REQUEST,
                detail={
                    "error": "unsupported_provider",
                    "message": f"Provider '{payload.provider}' chưa được hỗ trợ cho STT BYOK.",
                },
            )
    elif payload.capability == AICapability.TTS:
        if payload.access_mode == AIAccessMode.LOCAL and payload.provider not in (
            "gpt_sovits",
            "onnx_sbv2",
        ):
            raise HTTPException(
                status_code=status.HTTP_400_BAD_REQUEST,
                detail={
                    "error": "unsupported_provider",
                    "message": "Chế độ Local TTS chỉ hỗ trợ provider 'onnx_sbv2' hoặc 'gpt_sovits'.",
                },
            )
        if (
            payload.access_mode == AIAccessMode.BYOK_DIRECT
            and payload.provider not in CLOUD_TTS_DEFAULT_BASE_URLS
        ):
            raise HTTPException(
                status_code=status.HTTP_400_BAD_REQUEST,
                detail={
                    "error": "unsupported_provider",
                    "message": f"Provider '{payload.provider}' chưa được hỗ trợ cho Cloud TTS.",
                },
            )
    else:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail={
                "error": "unsupported_capability",
                "message": f"Capability '{payload.capability.value}' chưa được hỗ trợ.",
            },
        )

    clean_model_id = payload.model_id.strip()
    if (
        not _SAFE_MODEL_ID_RE.match(clean_model_id)
        or ".." in clean_model_id
        or "//" in clean_model_id
    ):
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail={
                "error": "invalid_model_id",
                "message": f"Model '{payload.model_id}' chứa ký tự không hợp lệ.",
            },
        )

    try:
        if payload.access_mode == AIAccessMode.LOCAL and payload.capability == AICapability.LLM:
            raw_ollama_url = payload.base_url.strip()
            if not raw_ollama_url or raw_ollama_url == DEFAULT_GEMINI_BASE_URL:
                raw_ollama_url = OLLAMA_DEFAULT_BASE_URL
            normalized_base_url = validate_local_loopback_url(raw_ollama_url)
        elif payload.access_mode == AIAccessMode.LOCAL and payload.capability == AICapability.STT:
            normalized_base_url = "local://faster-whisper"
        elif (
            payload.access_mode == AIAccessMode.LOCAL
            and payload.capability == AICapability.TTS
            and payload.provider == "onnx_sbv2"
        ):
            normalized_base_url = "local://onnx-sbv2"
        elif payload.access_mode == AIAccessMode.LOCAL:
            raw_local_url = payload.base_url.strip() or DEFAULT_GPT_SOVITS_BASE_URL
            normalized_base_url = validate_local_loopback_url(raw_local_url)
        else:
            raw_cloud_url = payload.base_url.strip()
            if (
                payload.provider in OPENAI_COMPATIBLE_DEFAULT_BASE_URLS
                and (not raw_cloud_url or raw_cloud_url == DEFAULT_GEMINI_BASE_URL)
            ):
                raw_cloud_url = OPENAI_COMPATIBLE_DEFAULT_BASE_URLS[payload.provider]
            normalized_base_url = validate_provider_base_url(
                raw_cloud_url,
                payload.access_mode,
                resolve_dns=_should_resolve_dns(request),
            )
    except SSRFSecurityError as exc:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail={
                "error": "invalid_base_url",
                "message": str(exc),
            },
        ) from exc

    credential_ref = build_byok_credential_ref(payload.provider, payload.profile_id)
    store = _get_credential_store(request)
    db = _get_db_manager(request)

    raw_key = payload.api_key
    has_credential = False

    if payload.access_mode == AIAccessMode.BYOK_DIRECT:
        if raw_key is not None:
            if not payload.disclosure_accepted:
                raise HTTPException(
                    status_code=status.HTTP_400_BAD_REQUEST,
                    detail={
                        "error": "disclosure_not_accepted",
                        "message": "Bạn cần xác nhận đồng ý với khung minh bạch dữ liệu & chi phí trước khi lưu API key.",
                    },
                )
            clean_key = raw_key.strip()
            raw_key = None
            if not clean_key:
                raise HTTPException(
                    status_code=status.HTTP_400_BAD_REQUEST,
                    detail={
                        "error": "invalid_api_key",
                        "message": "API key không được để trống.",
                    },
                )
            try:
                store.set(credential_ref, clean_key)
            except CredentialVaultUnavailableError as exc:
                raise HTTPException(
                    status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
                    detail={
                        "error": exc.error_code,
                        "message": exc.detail,
                    },
                ) from exc
            finally:
                clean_key = ""
            has_credential = True
        else:
            try:
                has_credential = store.exists(credential_ref)
            except CredentialVaultUnavailableError as exc:
                raise HTTPException(
                    status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
                    detail={
                        "error": exc.error_code,
                        "message": exc.detail,
                    },
                ) from exc

    async with db.get_connection() as conn:
        await run_migrations(conn)
        repo = ProviderProfileRepository(conn)
        existing = await repo.get(payload.profile_id)
        if payload.access_mode == AIAccessMode.LOCAL:
            next_status: ProfileStatusLiteral = (
                existing.status if existing is not None else "missing"  # type: ignore[assignment]
            )
        elif not has_credential:
            next_status = "missing"
        elif existing is not None and payload.api_key is None:
            next_status = existing.status  # type: ignore[assignment]
        else:
            next_status = "missing"

        effective_disclosure = payload.disclosure_accepted or (
            existing.disclosure_accepted if existing is not None else False
        )
        saved = await repo.upsert(
            ProviderProfileRecord(
                profile_id=payload.profile_id,
                capability=payload.capability.value,
                provider=payload.provider,
                model_id=clean_model_id,
                access_mode=payload.access_mode.value,
                credential_ref=credential_ref,
                base_url=normalized_base_url,
                status=next_status,
                disclosure_accepted=effective_disclosure,
                extra_config_json=sanitized_extra,
            )
        )
        # Ensure at most one LLM profile is active (llm_active=True) at a time
        if payload.capability == AICapability.LLM and sanitized_extra.get("llm_active", True):
            sanitized_extra["llm_active"] = True
            saved.extra_config_json = sanitized_extra
            saved = await repo.upsert(saved)
            sibling_llm = await repo.list_by_capability(AICapability.LLM.value)
            for sibling in sibling_llm:
                if sibling.profile_id == saved.profile_id:
                    continue
                sibling_extra = dict(sibling.extra_config_json or {})
                if sibling_extra.get("llm_active", False):
                    sibling_extra["llm_active"] = False
                    sibling.extra_config_json = sibling_extra
                    await repo.upsert(sibling)
        # Ensure at most one TTS profile is active (tts_enabled=True) at a time (M-1 fix)
        if payload.capability == AICapability.TTS and sanitized_extra.get("tts_enabled", True):
            sibling_tts = await repo.list_by_capability(AICapability.TTS.value)
            for sibling in sibling_tts:
                if sibling.profile_id == saved.profile_id:
                    continue
                sibling_extra = dict(sibling.extra_config_json or {})
                if sibling_extra.get("tts_enabled", True):
                    sibling_extra["tts_enabled"] = False
                    sibling.extra_config_json = sibling_extra
                    await repo.upsert(sibling)

        if payload.capability == AICapability.TTS and payload.provider == "onnx_sbv2":
            bert_engine = getattr(request.app.state, "onnx_bert_engine", None)
            if isinstance(bert_engine, OnnxJapaneseDebertaEngine):
                raw_bert_dir = sanitized_extra.get("bert_model_dir")
                bert_dir = str(raw_bert_dir).strip() if isinstance(raw_bert_dir, str) else ""
                bert_engine.configure_dir(
                    external_dir=bert_dir or None,
                    managed_dir=default_managed_deberta_dir(),
                )
            onnx_cache = getattr(request.app.state, "onnx_tts_cache", None)
            if isinstance(onnx_cache, dict):
                soul_enabled = bool(sanitized_extra.get("soul_engine_enabled", True))
                for cached in onnx_cache.values():
                    if isinstance(cached, OnnxStyleBertVits2TTSProvider):
                        cached.configure_soul_engine(
                            bert_engine=bert_engine
                            if isinstance(bert_engine, OnnxJapaneseDebertaEngine)
                            else None,
                            soul_engine_enabled=soul_enabled,
                        )

        # Ensure at most one STT profile is active (stt_active=True) at a time
        if payload.capability == AICapability.STT and sanitized_extra.get("stt_active", True):
            sibling_stt = await repo.list_by_capability(AICapability.STT.value)
            for sibling in sibling_stt:
                if sibling.profile_id == saved.profile_id:
                    continue
                sibling_extra = dict(sibling.extra_config_json or {})
                if sibling_extra.get("stt_active", True):
                    sibling_extra["stt_active"] = False
                    sibling.extra_config_json = sibling_extra
                    await repo.upsert(sibling)

    if payload.capability == AICapability.TTS and payload.provider == "onnx_sbv2":
        onnx_cache = getattr(request.app.state, "onnx_tts_cache", None)
        if isinstance(onnx_cache, dict):
            char_id = str(sanitized_extra.get("character_id", "miku_nakano"))
            cached = onnx_cache.pop(char_id, None)
            if cached is not None and hasattr(cached, "unload"):
                cached.unload()

    ai_router = getattr(request.app.state, "ai_router", None)
    if ai_router is not None and hasattr(ai_router, "set_route"):
        ai_router.set_route(payload.capability, payload.access_mode)

    return _to_public_profile(saved, has_credential=has_credential)


@router.post(
    "/profiles/{profile_id}/test",
    response_model=ProviderTestResponse,
    summary="Probe provider connectivity using stored OS Vault credential or local loopback",
)
async def test_provider_profile(
    profile_id: str,
    request: Request,
    _token: str = Depends(verify_session_token),
) -> ProviderTestResponse:
    """Test configured provider connectivity and update persisted profile status."""
    db = _get_db_manager(request)
    store = _get_credential_store(request)

    async with db.get_connection() as conn:
        await run_migrations(conn)
        repo = ProviderProfileRepository(conn)
        record = await repo.get(profile_id)

    if record is None:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail={
                "error": "profile_not_found",
                "message": f"Không tìm thấy provider profile '{profile_id}'.",
            },
        )

    capability = AICapability(record.capability)
    access_mode = AIAccessMode(record.access_mode)
    _enforce_supported_access_mode(access_mode, capability)

    if access_mode == AIAccessMode.LOCAL:
        if capability == AICapability.LLM:
            try:
                normalized_local = validate_local_loopback_url(
                    record.base_url or OLLAMA_DEFAULT_BASE_URL
                )
            except SSRFSecurityError as exc:
                raise HTTPException(
                    status_code=status.HTTP_400_BAD_REQUEST,
                    detail={"error": "invalid_base_url", "message": str(exc)},
                ) from exc

            probe = await probe_openai_compatible_connection(
                "ollama",
                normalized_local,
                api_key=None,
                transport=_get_probe_transport(request),
            )
            async with db.get_connection() as conn:
                repo = ProviderProfileRepository(conn)
                updated = await repo.update_status(profile_id, probe.status)
            assert updated is not None
            return ProviderTestResponse(
                profile=_to_public_profile(updated, has_credential=False),
                probe=probe,
            )

        if capability == AICapability.STT:
            extra = record.extra_config_json or {}
            device = str(extra.get("device", "auto"))
            installed_override = getattr(
                request.app.state,
                "faster_whisper_installed_override",
                None,
            )
            probe = probe_local_whisper_readiness(
                record.model_id,
                device,
                installed_override=installed_override,
            )
            async with db.get_connection() as conn:
                repo = ProviderProfileRepository(conn)
                updated = await repo.update_status(profile_id, probe.status)
            assert updated is not None
            return ProviderTestResponse(
                profile=_to_public_profile(updated, has_credential=False),
                probe=probe,
            )

        if capability == AICapability.TTS and record.provider == "onnx_sbv2":
            extra = record.extra_config_json or {}
            character_id = str(extra.get("character_id", "miku_nakano"))
            chars_dir_override = getattr(request.app.state, "characters_dir", None)
            chars_dir = (
                Path(chars_dir_override)
                if chars_dir_override is not None
                else resolve_characters_dir()
            )
            phonemizer_override = getattr(
                request.app.state,
                "onnx_phonemizer_installed_override",
                None,
            )
            raw_ext_dir = extra.get("voice_pack_dir")
            ext_dir = str(raw_ext_dir).strip() if isinstance(raw_ext_dir, str) else ""
            imported_dir = CustomAssetStore().root_dir / character_id / "onnx_voice"
            probe = probe_onnx_voice_pack(
                chars_dir,
                character_id,
                phonemizer_installed_override=phonemizer_override,
                voice_pack_dir=ext_dir or None,
                imported_voice_dir=imported_dir,
            )
            async with db.get_connection() as conn:
                repo = ProviderProfileRepository(conn)
                updated = await repo.update_status(profile_id, probe.status)
            assert updated is not None
            return ProviderTestResponse(
                profile=_to_public_profile(updated, has_credential=False),
                probe=probe,
            )

        try:
            normalized_local = validate_local_loopback_url(record.base_url)
        except SSRFSecurityError as exc:
            raise HTTPException(
                status_code=status.HTTP_400_BAD_REQUEST,
                detail={"error": "invalid_base_url", "message": str(exc)},
            ) from exc

        probe = await probe_gpt_sovits_connection(
            normalized_local,
            transport=_get_tts_transport(request),
        )
        async with db.get_connection() as conn:
            repo = ProviderProfileRepository(conn)
            updated = await repo.update_status(profile_id, probe.status)
        assert updated is not None
        return ProviderTestResponse(
            profile=_to_public_profile(updated, has_credential=False),
            probe=probe,
        )

    try:
        normalized_base_url = validate_provider_base_url(
            record.base_url,
            access_mode,
            resolve_dns=_should_resolve_dns(request),
        )
    except SSRFSecurityError as exc:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail={
                "error": "invalid_base_url",
                "message": str(exc),
            },
        ) from exc

    try:
        secret = store.get(record.credential_ref)
        if (
            (not secret or not secret.strip())
            and capability == AICapability.STT
            and record.provider == "groq"
            and (record.extra_config_json or {}).get("stt_shared_with_groq") is True
        ):
            async with db.get_connection() as conn:
                repo = ProviderProfileRepository(conn)
                llm_profiles = await repo.list_by_capability(AICapability.LLM.value)
                for item in llm_profiles:
                    if item.provider == "groq" and item.access_mode == AIAccessMode.BYOK_DIRECT.value:
                        secret = store.get(item.credential_ref)
                        if secret and secret.strip():
                            break
    except CredentialVaultUnavailableError as exc:
        raise HTTPException(
            status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
            detail={
                "error": exc.error_code,
                "message": exc.detail,
            },
        ) from exc

    if not secret or not secret.strip():
        async with db.get_connection() as conn:
            repo = ProviderProfileRepository(conn)
            await repo.update_status(profile_id, "missing")
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail={
                "error": "credential_missing",
                "message": "Chưa có API key trong OS Credential Vault để kiểm tra kết nối.",
            },
        )

    try:
        if capability == AICapability.TTS:
            probe = await probe_cloud_tts_connection(
                provider_id=record.provider,
                api_key=secret,
                model_id=record.model_id,
                base_url=normalized_base_url,
                transport=_get_tts_transport(request),
                resolve_dns=_should_resolve_dns(request),
            )
        elif record.provider in ("groq", "openrouter"):
            probe = await probe_openai_compatible_connection(
                record.provider,
                normalized_base_url,
                api_key=secret,
                transport=_get_probe_transport(request),
            )
        else:
            probe = await probe_gemini_connection(
                secret,
                base_url=normalized_base_url,
                transport=_get_probe_transport(request),
            )
    finally:
        secret = ""

    async with db.get_connection() as conn:
        repo = ProviderProfileRepository(conn)
        updated = await repo.update_status(profile_id, probe.status)

    assert updated is not None
    return ProviderTestResponse(
        profile=_to_public_profile(updated, has_credential=True),
        probe=probe,
    )


@router.delete(
    "/profiles/{profile_id}/credential",
    response_model=ProviderProfilePublic,
    summary="Delete stored credential from OS Vault and mark profile missing",
)
async def delete_provider_credential(
    profile_id: str,
    request: Request,
    _token: str = Depends(verify_session_token),
) -> ProviderProfilePublic:
    """Remove secret from OS Credential Vault immediately without fallback to other providers."""
    db = _get_db_manager(request)
    store = _get_credential_store(request)

    async with db.get_connection() as conn:
        await run_migrations(conn)
        repo = ProviderProfileRepository(conn)
        record = await repo.get(profile_id)

    if record is None:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail={
                "error": "profile_not_found",
                "message": f"Không tìm thấy provider profile '{profile_id}'.",
            },
        )

    try:
        store.delete(record.credential_ref)
    except CredentialVaultUnavailableError as exc:
        raise HTTPException(
            status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
            detail={
                "error": exc.error_code,
                "message": exc.detail,
            },
        ) from exc

    async with db.get_connection() as conn:
        repo = ProviderProfileRepository(conn)
        updated = await repo.update_status(profile_id, "missing")

    assert updated is not None
    return _to_public_profile(updated, has_credential=False)


class InspectGptSovitsPackRequest(BaseModel):
    """Request payload for inspecting a local BYOV GPT-SoVITS voice pack."""

    pack_dir: str = Field(min_length=1, max_length=1024)


class StartGptSovitsServerRequest(BaseModel):
    """Request payload for starting/reconfiguring the managed GPT-SoVITS server."""

    pack_dir: str = Field(min_length=1, max_length=1024)
    variant: str | None = Field(default=None, max_length=64)
    precision: Literal["fp32", "fp16"] = "fp32"
    device: Literal["cuda", "cpu"] = "cuda"
    port: int = Field(default=9880, ge=1024, le=65535)


class StopGptSovitsServerRequest(BaseModel):
    """Request payload for stopping the managed GPT-SoVITS server."""

    port: int | None = Field(default=None, ge=1024, le=65535)


class PreviewGptSovitsVoiceRequest(BaseModel):
    """Request payload for synthesizing a short Japanese voice preview."""

    base_url: str = Field(default=DEFAULT_GPT_SOVITS_BASE_URL, min_length=1, max_length=512)
    text: str = Field(
        default="こんにちは、中野三玖です。今日もよろしくね。",
        min_length=1,
        max_length=300,
    )
    ref_audio_path: str = Field(default="", max_length=1024)
    prompt_text: str = Field(default="", max_length=512)
    top_k: int = Field(default=20, ge=1, le=100)
    top_p: float = Field(default=0.85, ge=0.1, le=1.0)
    temperature: float = Field(default=0.75, ge=0.1, le=1.5)
    repetition_penalty: float = Field(default=1.35, ge=1.0, le=2.0)
    speed_factor: float = Field(default=1.0, ge=0.5, le=2.0)
    text_split_method: str = Field(default="cut0", pattern=r"^cut[0-5]$")
    emotion: Literal["neutral", "happy", "shy", "pout", "comforting"] = "neutral"
    intensity: float = Field(default=0.8, ge=0.0, le=1.0)
    emotion_prosody_enabled: bool = True


def _get_gpt_sovits_manager(request: Request) -> GPTSoVitsServerManager:
    manager = getattr(request.app.state, "gpt_sovits_manager", None)
    if isinstance(manager, GPTSoVitsServerManager):
        return manager
    manager = GPTSoVitsServerManager()
    request.app.state.gpt_sovits_manager = manager
    return manager


@router.post(
    "/tts/gpt-sovits/inspect-pack",
    response_model=VoicePackInspectionResult,
    summary="Inspect a local BYOV GPT-SoVITS voice pack directory",
)
async def inspect_gpt_sovits_voice_pack(
    payload: InspectGptSovitsPackRequest,
    _token: str = Depends(verify_session_token),
) -> VoicePackInspectionResult:
    """Validate and parse `manifest.json` inside a user-provided GPT-SoVITS voice pack."""
    try:
        return inspect_voice_pack(payload.pack_dir)
    except VoicePackError as exc:
        raise HTTPException(
            status_code=exc.status_code,
            detail={"error": exc.error_code, "message": exc.message},
        ) from exc


@router.get(
    "/tts/gpt-sovits/server/status",
    response_model=GptSovitsServerStatus,
    summary="Get managed local GPT-SoVITS server status",
)
async def get_gpt_sovits_server_status(
    request: Request,
    base_url: str | None = None,
    _token: str = Depends(verify_session_token),
) -> GptSovitsServerStatus:
    """Return runtime status of the managed or external GPT-SoVITS loopback server."""
    manager = _get_gpt_sovits_manager(request)
    try:
        return await manager.get_status(base_url=base_url)
    except SSRFSecurityError as exc:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail={"error": "invalid_base_url", "message": str(exc)},
        ) from exc


@router.post(
    "/tts/gpt-sovits/server/start",
    response_model=GptSovitsServerStatus,
    summary="Start or reconfigure local GPT-SoVITS loopback server",
)
async def start_gpt_sovits_server(
    payload: StartGptSovitsServerRequest,
    request: Request,
    _token: str = Depends(verify_session_token),
) -> GptSovitsServerStatus:
    """Launch or switch weights on the managed local GPT-SoVITS loopback server."""
    manager = _get_gpt_sovits_manager(request)
    try:
        return await manager.start_server(
            pack_dir=payload.pack_dir,
            variant=payload.variant,
            precision=payload.precision,
            device=payload.device,
            port=payload.port,
        )
    except VoicePackError as exc:
        raise HTTPException(
            status_code=exc.status_code,
            detail={"error": exc.error_code, "message": exc.message},
        ) from exc


@router.post(
    "/tts/gpt-sovits/server/stop",
    response_model=GptSovitsServerStatus,
    summary="Stop managed local GPT-SoVITS loopback server",
)
async def stop_gpt_sovits_server(
    request: Request,
    payload: StopGptSovitsServerRequest | None = None,
    _token: str = Depends(verify_session_token),
) -> GptSovitsServerStatus:
    """Gracefully stop the managed local GPT-SoVITS loopback server and free VRAM."""
    manager = _get_gpt_sovits_manager(request)
    try:
        return await manager.stop_server(port=payload.port if payload else None)
    except VoicePackError as exc:
        raise HTTPException(
            status_code=exc.status_code,
            detail={"error": exc.error_code, "message": exc.message},
        ) from exc


@router.post(
    "/tts/gpt-sovits/preview",
    summary="Synthesize a quick WAV preview using local GPT-SoVITS settings",
)
async def preview_gpt_sovits_voice(
    payload: PreviewGptSovitsVoiceRequest,
    request: Request,
    _token: str = Depends(verify_session_token),
) -> Response:
    """Synthesize a short Japanese sample via local GPT-SoVITS and return WAV audio."""
    try:
        safe_base_url = validate_local_loopback_url(payload.base_url)
    except SSRFSecurityError as exc:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail={"error": "invalid_base_url", "message": str(exc)},
        ) from exc

    http_client = getattr(request.app.state, "provider_http_client", None)
    tts_transport = _get_tts_transport(request)
    effective_speed, effective_temp, effective_top_p = resolve_emotion_prosody(
        emotion=payload.emotion,
        intensity=payload.intensity,
        base_speed_factor=payload.speed_factor,
        base_temperature=payload.temperature,
        base_top_p=payload.top_p,
        enabled=payload.emotion_prosody_enabled,
    )
    try:
        provider = LocalGPTSoVitsTTSProvider(
            base_url=safe_base_url,
            ref_audio_path=payload.ref_audio_path,
            prompt_text=payload.prompt_text,
            top_k=payload.top_k,
            top_p=effective_top_p,
            temperature=effective_temp,
            repetition_penalty=payload.repetition_penalty,
            speed_factor=effective_speed,
            text_split_method=payload.text_split_method,
            client=http_client if tts_transport is None and isinstance(http_client, httpx.AsyncClient) else None,
            transport=tts_transport,
        )
        audio_bytes = await provider.synthesize(payload.text, "preview")
    except TTSProviderError as exc:
        status_code = (
            status.HTTP_400_BAD_REQUEST
            if exc.error_code == "invalid_config"
            else status.HTTP_502_BAD_GATEWAY
        )
        raise HTTPException(
            status_code=status_code,
            detail={"error": exc.error_code, "message": exc.message},
        ) from exc

    return Response(
        content=audio_bytes,
        media_type="audio/wav",
        headers={"Cache-Control": "no-store"},
    )


_ONNX_CHAR_ID_RE = re.compile(r"^[a-z0-9][a-z0-9_-]{0,63}$")


def _resolve_onnx_chars_dir(request: Request) -> Path:
    override = getattr(request.app.state, "characters_dir", None)
    return Path(override) if override is not None else resolve_characters_dir()


def _validate_onnx_character_id(character_id: str) -> str:
    clean_id = character_id.strip() if isinstance(character_id, str) else ""
    if not _ONNX_CHAR_ID_RE.match(clean_id):
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail={
                "error": "invalid_character_id",
                "message": "Character ID không hợp lệ cho Voice Pack ONNX.",
            },
        )
    return clean_id


def _invalidate_onnx_tts_cache(app_state: Any, character_id: str) -> None:
    onnx_cache = getattr(app_state, "onnx_tts_cache", None)
    if isinstance(onnx_cache, dict):
        cached = onnx_cache.pop(character_id, None)
        if cached is not None and hasattr(cached, "unload"):
            cached.unload()


def _get_onnx_downloader(request: Request) -> OnnxVoiceCatalogDownloader:
    existing = getattr(request.app.state, "onnx_voice_downloader", None)
    if isinstance(existing, OnnxVoiceCatalogDownloader):
        return existing
    app_state = request.app.state
    downloader = OnnxVoiceCatalogDownloader(
        install_root=CustomAssetStore().root_dir,
        on_install_complete=lambda char_id: _invalidate_onnx_tts_cache(app_state, char_id),
    )
    app_state.onnx_voice_downloader = downloader
    return downloader


class PreviewOnnxVoiceRequest(BaseModel):
    character_id: str = Field(default="miku_nakano", min_length=1, max_length=64)
    voice_pack_dir: str | None = Field(default=None, max_length=512)
    bert_model_dir: str | None = Field(default=None, max_length=512)
    soul_engine_enabled: bool = True
    text: str = Field(default="こんにちは！今日も一緒に頑張ろうね！", min_length=1, max_length=300)
    emotion: Literal[
        "neutral",
        "happy",
        "shy",
        "pout",
        "comforting",
        "sad",
        "surprised",
        "thinking",
        "angry",
    ] = "neutral"
    intensity: float = Field(default=0.8, ge=0.0, le=1.0)
    prosody_mode: Literal["auto", "custom"] | None = None
    length_scale: float | None = Field(default=None, ge=0.75, le=1.35)
    sdp_ratio: float | None = Field(default=None, ge=0.0, le=0.8)
    noise_scale: float | None = Field(default=None, ge=0.1, le=1.0)
    noise_scale_w: float | None = Field(default=None, ge=0.2, le=1.2)
    emotion_prosody_enabled: bool = True


class OnnxSoulSetupState(BaseModel):
    """Persisted dismissal state for the first-run DeBERTa Soul Engine setup prompt."""

    dismissed: bool = False


class OnnxCatalogResponse(BaseModel):
    items: list[OnnxCatalogEntryPublic] = Field(default_factory=list)


class InstallOnnxVoiceRequest(BaseModel):
    character_id: str = Field(..., min_length=1, max_length=64)
    target_dir: str | None = Field(default=None, max_length=512)


class CancelOnnxInstallRequest(BaseModel):
    character_id: str = Field(..., min_length=1, max_length=64)


class DownloadOnnxBertRequest(BaseModel):
    target_dir: str | None = Field(default=None, max_length=512)


def _get_onnx_bert_engine(request: Request) -> OnnxJapaneseDebertaEngine:
    existing = getattr(request.app.state, "onnx_bert_engine", None)
    if isinstance(existing, OnnxJapaneseDebertaEngine):
        return existing
    engine = OnnxJapaneseDebertaEngine()
    request.app.state.onnx_bert_engine = engine
    return engine


def _get_onnx_bert_downloader(request: Request) -> OnnxDebertaDownloader:
    existing = getattr(request.app.state, "onnx_bert_downloader", None)
    if isinstance(existing, OnnxDebertaDownloader):
        return existing
    downloader = OnnxDebertaDownloader(
        managed_dir=default_managed_deberta_dir(),
        transport=getattr(request.app.state, "onnx_bert_transport", None),
    )
    request.app.state.onnx_bert_downloader = downloader
    return downloader


@router.get(
    "/tts/onnx/inspect",
    response_model=OnnxVoicePackInspection,
    summary="Inspect external, imported, or built-in ONNX Voice Pack readiness",
)
async def inspect_onnx_voice_pack_endpoint(
    request: Request,
    character_id: str = Query(default="miku_nakano", max_length=64),
    voice_pack_dir: str | None = Query(default=None, max_length=512),
    bert_model_dir: str | None = Query(default=None, max_length=512),
    _token: str = Depends(verify_session_token),
) -> OnnxVoicePackInspection:
    clean_id = _validate_onnx_character_id(character_id)
    chars_dir = _resolve_onnx_chars_dir(request)
    imported_dir = CustomAssetStore().root_dir / clean_id / "onnx_voice"
    phonemizer_override = getattr(
        request.app.state,
        "onnx_phonemizer_installed_override",
        None,
    )
    return inspect_onnx_voice_pack(
        chars_dir,
        clean_id,
        voice_pack_dir=voice_pack_dir,
        imported_voice_dir=imported_dir,
        phonemizer_installed_override=phonemizer_override,
        bert_model_dir=bert_model_dir,
        managed_bert_dir=default_managed_deberta_dir(),
    )


@router.post(
    "/tts/onnx/import",
    response_model=OnnxVoicePackInspection,
    summary="Import a .zip or .aicvoice ONNX Voice Pack safely into local runtime storage",
)
async def import_onnx_voice_pack_endpoint(
    request: Request,
    file: Annotated[UploadFile, File(...)],
    character_id: Annotated[str, Form()] = "miku_nakano",
    _token: str = Depends(verify_session_token),
) -> OnnxVoicePackInspection:
    clean_id = _validate_onnx_character_id(character_id)
    filename = (file.filename or "").strip().lower()
    if not filename.endswith((".zip", ".aicvoice")):
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail={
                "error": "invalid_onnx_archive",
                "message": "Chỉ hỗ trợ tệp gói giọng định dạng .zip hoặc .aicvoice.",
            },
        )

    asset_root = CustomAssetStore().root_dir
    dest_dir = asset_root / clean_id / "onnx_voice"
    tmp_path: Path | None = None
    try:
        with tempfile.NamedTemporaryFile(delete=False, suffix=".zip") as tmp_fh:
            tmp_path = Path(tmp_fh.name)
            total_bytes = 0
            while True:
                chunk = await file.read(1024 * 1024)
                if not chunk:
                    break
                total_bytes += len(chunk)
                if total_bytes > MAX_ONNX_ARCHIVE_UPLOAD_BYTES:
                    raise HTTPException(
                        status_code=status.HTTP_400_BAD_REQUEST,
                        detail={
                            "error": "archive_too_large",
                            "message": "Tệp gói giọng ONNX vượt quá giới hạn tối đa 350 MB.",
                        },
                    )
                tmp_fh.write(chunk)

        await asyncio.to_thread(extract_and_validate_onnx_voice_pack, tmp_path, dest_dir)
    except OnnxVoiceInstallerError as exc:
        safe_msg = sanitize_installer_error(exc.message, asset_root, dest_dir)
        raise HTTPException(
            status_code=exc.status_code,
            detail={"error": exc.error_code, "message": safe_msg},
        ) from exc
    except TTSProviderError as exc:
        safe_msg = sanitize_installer_error(exc.message, asset_root, dest_dir)
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail={"error": exc.error_code, "message": safe_msg},
        ) from exc
    finally:
        if tmp_path is not None:
            with contextlib.suppress(OSError):
                tmp_path.unlink()

    _invalidate_onnx_tts_cache(request.app.state, clean_id)

    db = _get_db_manager(request)
    saved_bert_dir: str | None = None
    async with db.get_connection() as conn:
        await run_migrations(conn)
        repo = ProviderProfileRepository(conn)
        existing = await repo.get("tts_onnx_default")
        next_extra: dict[str, Any] = dict(existing.extra_config_json or {}) if existing else {}
        next_extra["character_id"] = clean_id
        next_extra["voice_pack_dir"] = ""
        if "tts_enabled" not in next_extra:
            next_extra["tts_enabled"] = False
        raw_bert_dir = next_extra.get("bert_model_dir")
        if isinstance(raw_bert_dir, str) and raw_bert_dir.strip():
            saved_bert_dir = raw_bert_dir.strip()
        await repo.upsert(
            ProviderProfileRecord(
                profile_id="tts_onnx_default",
                capability=AICapability.TTS.value,
                provider="onnx_sbv2",
                model_id="style-bert-vits2-onnx",
                access_mode=AIAccessMode.LOCAL.value,
                credential_ref="byok:onnx_sbv2:tts_onnx_default",
                base_url="local://onnx-sbv2",
                status="configured",
                disclosure_accepted=True,
                extra_config_json=next_extra,
            )
        )

    chars_dir = _resolve_onnx_chars_dir(request)
    phonemizer_override = getattr(
        request.app.state,
        "onnx_phonemizer_installed_override",
        None,
    )
    return inspect_onnx_voice_pack(
        chars_dir,
        clean_id,
        voice_pack_dir=None,
        imported_voice_dir=dest_dir,
        phonemizer_installed_override=phonemizer_override,
        bert_model_dir=saved_bert_dir,
        managed_bert_dir=default_managed_deberta_dir(),
    )


@router.post(
    "/tts/onnx/preview",
    summary="Synthesize a quick WAV preview using ONNX Style-Bert-VITS2 and emotion prosody",
)
async def preview_onnx_voice_endpoint(
    payload: PreviewOnnxVoiceRequest,
    request: Request,
    _token: str = Depends(verify_session_token),
) -> Response:
    clean_id = _validate_onnx_character_id(payload.character_id)
    chars_dir = _resolve_onnx_chars_dir(request)
    imported_dir = CustomAssetStore().root_dir / clean_id / "onnx_voice"
    session_factory = getattr(request.app.state, "onnx_session_factory", None)
    phonemizer = getattr(request.app.state, "onnx_phonemizer", None)
    bert_engine = _get_onnx_bert_engine(request)
    bert_engine.configure_dir(
        external_dir=payload.bert_model_dir,
        managed_dir=default_managed_deberta_dir(),
    )

    provider = OnnxStyleBertVits2TTSProvider(
        characters_dir=chars_dir,
        character_id=clean_id,
        voice_pack_dir=payload.voice_pack_dir,
        imported_voice_dir=imported_dir,
        session_factory=session_factory,
        phonemizer=phonemizer,
        bert_engine=bert_engine,
        soul_engine_enabled=payload.soul_engine_enabled,
        owns_bert_engine=False,
    )
    pronunciation_map: tuple[tuple[str, str], ...] = ()
    try:
        persona = PromptComposer.load_persona(chars_dir / clean_id)
        pronunciation_map = persona.tts_pronunciation_map
    except (FileNotFoundError, ValueError, TypeError, OSError):
        pronunciation_map = ()
    spoken_text = apply_tts_pronunciation_map(payload.text, pronunciation_map)

    try:
        audio_bytes = await provider.synthesize(
            spoken_text,
            "preview",
            emotion=payload.emotion,
            intensity=payload.intensity,
            prosody_mode=payload.prosody_mode,
            length_scale=payload.length_scale,
            sdp_ratio=payload.sdp_ratio,
            noise_scale=payload.noise_scale,
            noise_scale_w=payload.noise_scale_w,
            emotion_prosody_enabled=payload.emotion_prosody_enabled,
        )
    except TTSProviderError as exc:
        safe_msg = sanitize_installer_error(exc.message, chars_dir, imported_dir)
        status_code = (
            status.HTTP_400_BAD_REQUEST
            if exc.error_code in ("invalid_config", "voice_pack_missing", "voice_pack_integrity_error")
            else status.HTTP_502_BAD_GATEWAY
        )
        raise HTTPException(
            status_code=status_code,
            detail={"error": exc.error_code, "message": safe_msg},
        ) from exc
    finally:
        provider.unload()

    return Response(
        content=audio_bytes,
        media_type="audio/wav",
        headers={"Cache-Control": "no-store"},
    )


@router.get(
    "/tts/onnx/catalog",
    response_model=OnnxCatalogResponse,
    summary="List official open-licensed ONNX Voice Packs available for download",
)
async def list_onnx_voice_catalog_endpoint(
    request: Request,
    _token: str = Depends(verify_session_token),
) -> OnnxCatalogResponse:
    downloader = _get_onnx_downloader(request)
    return OnnxCatalogResponse(items=downloader.list_catalog())


@router.post(
    "/tts/onnx/install",
    response_model=OnnxInstallStatus,
    summary="Start resumable download and installation of an official ONNX Voice Pack",
)
async def install_onnx_voice_pack_endpoint(
    payload: InstallOnnxVoiceRequest,
    request: Request,
    _token: str = Depends(verify_session_token),
) -> OnnxInstallStatus:
    clean_id = _validate_onnx_character_id(payload.character_id)
    downloader = _get_onnx_downloader(request)
    try:
        return await downloader.start_install(clean_id, target_dir=payload.target_dir)
    except OnnxVoiceInstallerError as exc:
        raise HTTPException(
            status_code=exc.status_code,
            detail={"error": exc.error_code, "message": exc.message},
        ) from exc


@router.get(
    "/tts/onnx/install/status",
    response_model=OnnxInstallStatus,
    summary="Get download & installation progress for an official ONNX Voice Pack",
)
async def get_onnx_install_status_endpoint(
    request: Request,
    character_id: str = Query(default="miku_nakano", max_length=64),
    _token: str = Depends(verify_session_token),
) -> OnnxInstallStatus:
    clean_id = _validate_onnx_character_id(character_id)
    downloader = _get_onnx_downloader(request)
    return downloader.get_status(clean_id)


@router.post(
    "/tts/onnx/install/cancel",
    response_model=OnnxInstallStatus,
    summary="Cancel active ONNX Voice Pack download and clean up partial files",
)
async def cancel_onnx_install_endpoint(
    payload: CancelOnnxInstallRequest,
    request: Request,
    _token: str = Depends(verify_session_token),
) -> OnnxInstallStatus:
    clean_id = _validate_onnx_character_id(payload.character_id)
    downloader = _get_onnx_downloader(request)
    return await downloader.cancel_install(clean_id)


@router.get(
    "/tts/onnx/bert/status",
    response_model=OnnxBertStatus,
    summary="Get readiness & download progress for shared DeBERTa ONNX Soul Engine",
)
async def get_onnx_bert_status_endpoint(
    request: Request,
    bert_model_dir: str | None = Query(default=None, max_length=512),
    _token: str = Depends(verify_session_token),
) -> OnnxBertStatus:
    downloader = _get_onnx_bert_downloader(request)
    return downloader.get_status(
        external_dir=bert_model_dir,
        managed_dir=default_managed_deberta_dir(),
    )


@router.post(
    "/tts/onnx/bert/download",
    response_model=OnnxBertStatus,
    summary="Start resumable download of shared DeBERTa-v2-large JP ONNX Soul Engine",
)
async def download_onnx_bert_endpoint(
    payload: DownloadOnnxBertRequest,
    request: Request,
    _token: str = Depends(verify_session_token),
) -> OnnxBertStatus:
    downloader = _get_onnx_bert_downloader(request)
    try:
        return await downloader.start_download(target_dir=payload.target_dir)
    except OnnxVoiceInstallerError as exc:
        raise HTTPException(
            status_code=exc.status_code,
            detail={"error": exc.error_code, "message": exc.message},
        ) from exc


@router.post(
    "/tts/onnx/bert/download/cancel",
    response_model=OnnxBertStatus,
    summary="Cancel active DeBERTa ONNX Soul Engine download and clean partial files",
)
async def cancel_onnx_bert_download_endpoint(
    request: Request,
    _token: str = Depends(verify_session_token),
) -> OnnxBertStatus:
    downloader = _get_onnx_bert_downloader(request)
    return await downloader.cancel_download()


@router.get(
    "/tts/onnx/setup-state",
    response_model=OnnxSoulSetupState,
    summary="Get first-run DeBERTa Soul Engine setup dismissal state",
)
async def get_onnx_soul_setup_state_endpoint(
    request: Request,
    _token: str = Depends(verify_session_token),
) -> OnnxSoulSetupState:
    db = _get_db_manager(request)
    async with db.get_connection() as conn:
        await run_migrations(conn)
        repo = AppSettingRepository(conn)
        raw_val = await repo.get("onnx_soul_setup_dismissed")
    return OnnxSoulSetupState(dismissed=(raw_val == "true"))


@router.put(
    "/tts/onnx/setup-state",
    response_model=OnnxSoulSetupState,
    summary="Persist first-run DeBERTa Soul Engine setup dismissal state",
)
async def put_onnx_soul_setup_state_endpoint(
    payload: OnnxSoulSetupState,
    request: Request,
    _token: str = Depends(verify_session_token),
) -> OnnxSoulSetupState:
    db = _get_db_manager(request)
    async with db.get_connection() as conn:
        await run_migrations(conn)
        repo = AppSettingRepository(conn)
        await repo.set(
            "onnx_soul_setup_dismissed",
            "true" if payload.dismissed else "false",
        )
    return OnnxSoulSetupState(dismissed=payload.dismissed)
