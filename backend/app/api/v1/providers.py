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
from collections import OrderedDict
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
from app.pipeline.security.ssrf_guard import SSRFSecurityError, validate_local_loopback_url
from app.providers.gemini import (
    DEFAULT_GEMINI_BASE_URL,
    SUPPORTED_GEMINI_MODELS,
    ProbeResult,
    probe_gemini_connection,
    validate_provider_base_url,
)
from app.providers.groq_stt import SUPPORTED_GROQ_STT_MODELS
from app.providers.llm_routing import VALID_RESPONSE_MODES
from app.providers.local_whisper_stt import (
    ALLOWED_WHISPER_MODELS,
    probe_local_whisper_readiness,
)
from app.providers.model_health import ModelHealthRegistry
from app.providers.onnx_jp_bert import (
    DEBERTA_ONNX_MODEL_FILENAME,
    DEBERTA_ONNX_VOCAB_FILENAME,
    OnnxBertStatus,
    OnnxDebertaDownloader,
    OnnxJapaneseDebertaEngine,
    default_managed_deberta_dir,
    resolve_deberta_model_dir,
)
from app.providers.onnx_sbv2_tts import (
    OnnxStyleBertVits2TTSProvider,
    OnnxVoicePackInspection,
    OpenJTalkPhonemizer,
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
from app.providers.tts_errors import TTSProviderError
from app.storage.custom_asset_store import CustomAssetStore
from app.storage.database import DatabaseManager, db_manager, ensure_db_migrated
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
            "Local TTS (Character Pack ONNX) và Local STT (faster-whisper)."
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
        label="Character Pack ONNX (Style-Bert-VITS2)",
        status="available",
        description=(
            "Chạy giọng nói ONNX Style-Bert-VITS2 + DeBERTa Soul Engine 100% cục bộ trên máy bạn, không gửi audio ra ngoài."
        ),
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
    status_override: ProfileStatusLiteral | None = None,
) -> ProviderProfilePublic:
    return ProviderProfilePublic(
        profile_id=record.profile_id,
        capability=AICapability(record.capability),
        provider=record.provider,
        model_id=record.model_id,
        access_mode=AIAccessMode(record.access_mode),
        credential_ref=record.credential_ref,
        base_url=record.base_url,
        status=status_override if status_override is not None else record.status,  # type: ignore[arg-type]
        has_credential=has_credential,
        disclosure_accepted=record.disclosure_accepted,
        extra_config=dict(record.extra_config_json),
        created_at=record.created_at,
        updated_at=record.updated_at,
    )


def _has_shared_stt_llm_credential(
    records: list[ProviderProfileRecord],
    provider: str,
    extra_config: dict[str, Any],
    store: CredentialStore,
) -> bool:
    if provider not in ("groq", "gemini"):
        return False
    if provider == "groq" and extra_config.get("stt_shared_with_groq", True) is False:
        return False
    if provider == "gemini" and extra_config.get("stt_shared_with_gemini", True) is False:
        return False
    for item in records:
        if (
            item.capability == AICapability.LLM.value
            and item.access_mode == AIAccessMode.BYOK_DIRECT.value
            and item.provider == provider
        ):
            try:
                if store.exists(item.credential_ref):
                    return True
            except CredentialVaultUnavailableError:
                return False
    return False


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
    if capability == AICapability.TTS and access_mode != AIAccessMode.LOCAL:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail={
                "error": "unsupported_access_mode",
                "message": "Giọng nói TTS hiện chỉ hỗ trợ chế độ Local với Character Pack ONNX ('onnx_sbv2').",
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
        status_override: ProfileStatusLiteral | None = None
        if record.access_mode == AIAccessMode.BYOK_DIRECT.value and vault_available:
            try:
                has_cred = store.exists(record.credential_ref)
            except CredentialVaultUnavailableError as exc:
                vault_available = False
                vault_error = exc.detail
                has_cred = False
            if (
                not has_cred
                and vault_available
                and record.capability == AICapability.STT.value
                and _has_shared_stt_llm_credential(
                    records,
                    record.provider,
                    record.extra_config_json or {},
                    store,
                )
            ):
                has_cred = True
                if record.status == "missing":
                    status_override = "configured"
        public_profiles.append(
            _to_public_profile(
                record,
                has_credential=has_cred,
                status_override=status_override,
            )
        )

    supported_models: dict[str, list[str]] = {
        "gemini": list(SUPPORTED_GEMINI_MODELS),
        "groq": list(SUPPORTED_GROQ_MODELS),
        "openrouter": list(SUPPORTED_OPENROUTER_MODELS),
        "ollama": list(SUPPORTED_OLLAMA_MODELS),
        "groq_stt": list(SUPPORTED_GROQ_STT_MODELS),
        "onnx_sbv2": ["style-bert-vits2-onnx"],
        "faster_whisper": list(ALLOWED_WHISPER_MODELS),
    }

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
        if payload.access_mode != AIAccessMode.LOCAL or payload.provider != "onnx_sbv2":
            raise HTTPException(
                status_code=status.HTTP_400_BAD_REQUEST,
                detail={
                    "error": "unsupported_provider",
                    "message": "Giọng nói TTS hiện chỉ hỗ trợ chế độ Local với provider 'onnx_sbv2' (Character Pack ONNX).",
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
        existing_extra: dict[str, Any] = (
            dict(existing.extra_config_json or {}) if existing is not None else {}
        )
        if payload.capability == AICapability.LLM:
            merged_extra = {**existing_extra, **sanitized_extra}
            if "response_mode" in merged_extra and merged_extra["response_mode"] is not None:
                raw_rm = merged_extra["response_mode"]
                if not isinstance(raw_rm, str) or raw_rm not in VALID_RESPONSE_MODES:
                    raise HTTPException(
                        status_code=status.HTTP_400_BAD_REQUEST,
                        detail={
                            "error": "invalid_response_mode",
                            "message": "Chế độ nhịp phản hồi phải là 'auto', 'fast', hoặc 'deep'.",
                        },
                    )
            for mkey in ("fast_model_id", "deep_model_id"):
                raw_mid = merged_extra.get(mkey)
                if raw_mid is None or raw_mid == "":
                    merged_extra.pop(mkey, None)
                    continue
                if (
                    not isinstance(raw_mid, str)
                    or not _SAFE_MODEL_ID_RE.match(raw_mid.strip())
                    or ".." in raw_mid
                    or "//" in raw_mid
                ):
                    raise HTTPException(
                        status_code=status.HTTP_400_BAD_REQUEST,
                        detail={
                            "error": "invalid_model_id",
                            "message": f"Model '{raw_mid}' trong '{mkey}' chứa ký tự không hợp lệ.",
                        },
                    )
                merged_extra[mkey] = raw_mid.strip()
            sanitized_extra = merged_extra
        elif payload.capability == AICapability.STT:
            sanitized_extra = {**existing_extra, **sanitized_extra}
        shared_stt_configured = False
        if (
            payload.capability == AICapability.STT
            and payload.access_mode == AIAccessMode.BYOK_DIRECT
            and payload.api_key is None
            and not has_credential
        ):
            all_records = await repo.list_all()
            if _has_shared_stt_llm_credential(
                all_records,
                payload.provider,
                sanitized_extra,
                store,
            ):
                has_credential = True
                shared_stt_configured = True

        if payload.access_mode == AIAccessMode.LOCAL:
            next_status: ProfileStatusLiteral = (
                existing.status if existing is not None else "missing"  # type: ignore[assignment]
            )
        elif not has_credential:
            next_status = "missing"
        elif shared_stt_configured:
            if (
                existing is None
                or existing.status == "missing"
                or existing.provider != payload.provider
            ):
                next_status = "configured"
            else:
                next_status = existing.status  # type: ignore[assignment]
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
        char_id = str(sanitized_extra.get("character_id", "miku_nakano"))
        old_vpd = str(existing_extra.get("voice_pack_dir") or "").strip()
        new_vpd = str(sanitized_extra.get("voice_pack_dir") or "").strip()
        old_enabled = bool(existing_extra.get("tts_enabled", True)) if existing is not None else False
        new_enabled = bool(sanitized_extra.get("tts_enabled", True))
        should_unload_session = (old_vpd != new_vpd) or (old_enabled and not new_enabled)
        if should_unload_session:
            _invalidate_onnx_caches(request.app.state, char_id)
        else:
            # Keep warm ONNX session resident when only sliders/prosody/soul toggle changed
            wav_cache = getattr(request.app.state, "onnx_preview_wav_cache", None)
            if isinstance(wav_cache, OrderedDict):
                wav_cache.clear()

    ai_router = getattr(request.app.state, "ai_router", None)
    if ai_router is not None and hasattr(ai_router, "set_route"):
        ai_router.set_route(payload.capability, payload.access_mode)

    if payload.capability == AICapability.LLM:
        health_reg = _get_model_health_registry(request)
        if health_reg is not None:
            health_reg.invalidate_provider(payload.provider)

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
            health_reg = _get_model_health_registry(request)
            if health_reg is not None:
                if probe.ok and probe.available_models:
                    health_reg.set_discovered_models(
                        record.provider,
                        normalized_local,
                        probe.available_models,
                    )
                elif not probe.ok:
                    health_reg.invalidate_provider(record.provider)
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

        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail={
                "error": "unsupported_provider",
                "message": f"Provider '{record.provider}' không còn được hỗ trợ ở chế độ Local.",
            },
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
            and record.provider in ("groq", "gemini")
            and (record.extra_config_json or {}).get(
                f"stt_shared_with_{record.provider}", True
            )
            is not False
        ):
            share_flag = f"stt_shared_with_{record.provider}"
            async with db.get_connection() as conn:
                repo = ProviderProfileRepository(conn)
                llm_profiles = await repo.list_by_capability(AICapability.LLM.value)
                for item in llm_profiles:
                    if (
                        item.provider == record.provider
                        and item.access_mode == AIAccessMode.BYOK_DIRECT.value
                        and (item.extra_config_json or {}).get(share_flag, True) is not False
                    ):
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
        if record.provider in ("groq", "openrouter"):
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

    if capability == AICapability.LLM:
        health_reg = _get_model_health_registry(request)
        if health_reg is not None:
            if probe.ok and probe.available_models:
                health_reg.set_discovered_models(
                    record.provider,
                    normalized_base_url,
                    probe.available_models,
                )
            elif not probe.ok:
                health_reg.invalidate_provider(record.provider)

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

    health_reg = _get_model_health_registry(request)
    if health_reg is not None:
        health_reg.invalidate_provider(record.provider)

    assert updated is not None
    return _to_public_profile(updated, has_credential=False)


_ONNX_CHAR_ID_RE = re.compile(r"^[a-z0-9][a-z0-9_-]{0,63}$")


def _get_model_health_registry(request: Request) -> ModelHealthRegistry | None:
    reg = getattr(request.app.state, "model_health_registry", None)
    return reg if isinstance(reg, ModelHealthRegistry) else None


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


_PREVIEW_WAV_CACHE_MAX = 16


def _invalidate_onnx_caches(app_state: Any, character_id: str | None = None) -> None:
    """Unload warm ONNX TTS/preview sessions and clear LRU preview WAV cache."""
    for attr in ("onnx_tts_cache", "onnx_preview_provider_cache"):
        cache = getattr(app_state, attr, None)
        if not isinstance(cache, dict):
            continue
        if character_id is None:
            for cached in list(cache.values()):
                if cached is not None and hasattr(cached, "unload"):
                    with contextlib.suppress(Exception):
                        cached.unload()
            cache.clear()
        else:
            cached = cache.pop(character_id, None)
            if cached is not None and hasattr(cached, "unload"):
                with contextlib.suppress(Exception):
                    cached.unload()
    wav_cache = getattr(app_state, "onnx_preview_wav_cache", None)
    if isinstance(wav_cache, OrderedDict):
        wav_cache.clear()
    if character_id is None:
        preview_bert = getattr(app_state, "onnx_preview_bert_engine", None)
        if isinstance(preview_bert, OnnxJapaneseDebertaEngine):
            with contextlib.suppress(Exception):
                preview_bert.unload()
            app_state.onnx_preview_bert_engine = None


def _invalidate_onnx_tts_cache(app_state: Any, character_id: str) -> None:
    _invalidate_onnx_caches(app_state, character_id)


def _stat_onnx_pack_signature(pack_dir: Path) -> tuple[int, ...]:
    sig: list[int] = []
    for name in ("voice.onnx", "style_vectors.npy", "voice_manifest.json"):
        target = pack_dir / name
        try:
            st = target.stat()
            sig.append(st.st_mtime_ns)
        except OSError:
            sig.append(0)
    return tuple(sig)


def _stat_deberta_signature(bert_dir: Path | None) -> tuple[int, int, int, int]:
    if bert_dir is None:
        return (0, 0, 0, 0)
    try:
        m = (bert_dir / DEBERTA_ONNX_MODEL_FILENAME).stat()
        v = (bert_dir / DEBERTA_ONNX_VOCAB_FILENAME).stat()
        return (m.st_mtime_ns, m.st_size, v.st_mtime_ns, v.st_size)
    except OSError:
        return (0, 0, 0, 0)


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
    app_state = request.app.state

    def _on_bert_ready(_dest_dir: Path) -> None:
        wav_cache = getattr(app_state, "onnx_preview_wav_cache", None)
        if isinstance(wav_cache, OrderedDict):
            wav_cache.clear()

    downloader = OnnxDebertaDownloader(
        managed_dir=default_managed_deberta_dir(),
        transport=getattr(app_state, "onnx_bert_transport", None),
        on_download_complete=_on_bert_ready,
    )
    app_state.onnx_bert_downloader = downloader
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
    summary="Synthesize a quick WAV preview using warm ONNX Style-Bert-VITS2 session & LRU cache",
)
async def preview_onnx_voice_endpoint(
    payload: PreviewOnnxVoiceRequest,
    request: Request,
    _token: str = Depends(verify_session_token),
) -> Response:
    from app.providers.onnx_sbv2_tts import resolve_effective_voice_pack_dir

    clean_id = _validate_onnx_character_id(payload.character_id)
    chars_dir = _resolve_onnx_chars_dir(request)
    imported_dir = CustomAssetStore().root_dir / clean_id / "onnx_voice"
    effective_ext_dir = (payload.voice_pack_dir or "").strip() or None
    session_factory = getattr(request.app.state, "onnx_session_factory", None)
    phonemizer = getattr(request.app.state, "onnx_phonemizer", None)
    managed_bert_dir = default_managed_deberta_dir()
    try:
        resolved_bert_path, _ = resolve_deberta_model_dir(
            payload.bert_model_dir,
            managed_dir=managed_bert_dir,
        )
    except ValueError:
        resolved_bert_path = None

    live_bert = _get_onnx_bert_engine(request)
    if (
        live_bert.is_loaded
        and live_bert._loaded_dir is not None
        and resolved_bert_path != live_bert._loaded_dir
    ):
        preview_bert = getattr(request.app.state, "onnx_preview_bert_engine", None)
        if not isinstance(preview_bert, OnnxJapaneseDebertaEngine):
            preview_bert = OnnxJapaneseDebertaEngine(session_factory=live_bert._session_factory)
            request.app.state.onnx_preview_bert_engine = preview_bert
        preview_bert.configure_dir(
            external_dir=payload.bert_model_dir,
            managed_dir=managed_bert_dir,
        )
        bert_engine = preview_bert
    else:
        bert_engine = live_bert
        if not live_bert.is_loaded:
            live_bert.configure_dir(
                external_dir=payload.bert_model_dir,
                managed_dir=managed_bert_dir,
            )

    pronunciation_map: tuple[tuple[str, str], ...] = ()
    try:
        persona = PromptComposer.load_persona(chars_dir / clean_id)
        pronunciation_map = persona.tts_pronunciation_map
    except (FileNotFoundError, ValueError, TypeError, OSError):
        pronunciation_map = ()
    spoken_text = apply_tts_pronunciation_map(payload.text, pronunciation_map)

    tts_cache = getattr(request.app.state, "onnx_tts_cache", None)
    if not isinstance(tts_cache, dict):
        tts_cache = {}
        request.app.state.onnx_tts_cache = tts_cache

    preview_provider_cache = getattr(request.app.state, "onnx_preview_provider_cache", None)
    if not isinstance(preview_provider_cache, dict):
        preview_provider_cache = {}
        request.app.state.onnx_preview_provider_cache = preview_provider_cache

    preview_wav_cache = getattr(request.app.state, "onnx_preview_wav_cache", None)
    if not isinstance(preview_wav_cache, OrderedDict):
        preview_wav_cache = OrderedDict()
        request.app.state.onnx_preview_wav_cache = preview_wav_cache

    # Compute lightweight LRU key
    resolved_pack_dir_str = ""
    pack_mtime_sig: tuple[int, ...] = (0, 0, 0)
    try:
        resolved_pack_dir = resolve_effective_voice_pack_dir(
            chars_dir,
            clean_id,
            effective_ext_dir,
            imported_voice_dir=imported_dir,
        )
        resolved_pack_dir_str = str(resolved_pack_dir)
        pack_mtime_sig = _stat_onnx_pack_signature(resolved_pack_dir)
    except TTSProviderError:
        pass

    resolved_bert_dir_str = (
        str(resolved_bert_path)
        if payload.soul_engine_enabled and resolved_bert_path is not None
        else ""
    )
    bert_sig = (
        _stat_deberta_signature(resolved_bert_path)
        if payload.soul_engine_enabled
        else (0, 0, 0, 0)
    )

    wav_cache_key: tuple[Any, ...] = (
        clean_id,
        resolved_pack_dir_str,
        pack_mtime_sig,
        resolved_bert_dir_str,
        bert_sig,
        bool(payload.soul_engine_enabled),
        spoken_text,
        payload.emotion,
        round(float(payload.intensity), 3),
        payload.prosody_mode,
        payload.length_scale,
        payload.sdp_ratio,
        payload.noise_scale,
        payload.noise_scale_w,
        bool(payload.emotion_prosody_enabled),
        id(session_factory) if session_factory is not None else 0,
        id(phonemizer) if phonemizer is not None else 0,
        id(bert_engine) if payload.soul_engine_enabled else 0,
    )

    cached_wav = preview_wav_cache.get(wav_cache_key)
    if cached_wav is not None:
        preview_wav_cache.move_to_end(wav_cache_key)
        return Response(
            content=cached_wav,
            media_type="audio/wav",
            headers={"Cache-Control": "no-store"},
        )

    def _matches_provider(candidate: Any) -> bool:
        phonemizer_matches = (
            isinstance(candidate._phonemizer, OpenJTalkPhonemizer)
            if phonemizer is None
            else candidate._phonemizer is phonemizer
        )
        return (
            isinstance(candidate, OnnxStyleBertVits2TTSProvider)
            and candidate.voice_pack_dir == effective_ext_dir
            and candidate._characters_dir == chars_dir
            and candidate._imported_voice_dir == imported_dir
            and candidate._session_factory is session_factory
            and phonemizer_matches
        )

    existing_live = tts_cache.get(clean_id)
    provider: OnnxStyleBertVits2TTSProvider
    cache_target: Literal["live", "preview"] | None = None
    created_new_provider = False
    if isinstance(existing_live, OnnxStyleBertVits2TTSProvider) and _matches_provider(existing_live):
        provider = existing_live
        # Do NOT mutate _soul_engine_enabled on the live chat session
        provider.configure_soul_engine(bert_engine=bert_engine)
    elif existing_live is None:
        saved_voice_pack_dir: str | None = None
        active_db = _get_db_manager(request)
        with contextlib.suppress(Exception):
            async with active_db.get_connection() as conn:
                await ensure_db_migrated(active_db, conn)
                saved_profile = await ProviderProfileRepository(conn).get("tts_onnx_default")
                if saved_profile is not None:
                    raw_saved = str(
                        (saved_profile.extra_config_json or {}).get("voice_pack_dir") or ""
                    ).strip()
                    saved_voice_pack_dir = raw_saved or None

        if saved_voice_pack_dir == effective_ext_dir:
            provider = OnnxStyleBertVits2TTSProvider(
                characters_dir=chars_dir,
                character_id=clean_id,
                voice_pack_dir=effective_ext_dir,
                imported_voice_dir=imported_dir,
                session_factory=session_factory,
                phonemizer=phonemizer,
                bert_engine=bert_engine,
                soul_engine_enabled=payload.soul_engine_enabled,
                owns_bert_engine=False,
            )
            cache_target = "live"
            created_new_provider = True
        else:
            existing_preview = preview_provider_cache.get(clean_id)
            if (
                isinstance(existing_preview, OnnxStyleBertVits2TTSProvider)
                and _matches_provider(existing_preview)
            ):
                provider = existing_preview
                provider.configure_soul_engine(bert_engine=bert_engine)
            else:
                provider = OnnxStyleBertVits2TTSProvider(
                    characters_dir=chars_dir,
                    character_id=clean_id,
                    voice_pack_dir=effective_ext_dir,
                    imported_voice_dir=imported_dir,
                    session_factory=session_factory,
                    phonemizer=phonemizer,
                    bert_engine=bert_engine,
                    soul_engine_enabled=payload.soul_engine_enabled,
                    owns_bert_engine=False,
                )
                cache_target = "preview"
                created_new_provider = True
    else:
        existing_preview = preview_provider_cache.get(clean_id)
        if isinstance(existing_preview, OnnxStyleBertVits2TTSProvider) and _matches_provider(existing_preview):
            provider = existing_preview
            provider.configure_soul_engine(bert_engine=bert_engine)
        else:
            provider = OnnxStyleBertVits2TTSProvider(
                characters_dir=chars_dir,
                character_id=clean_id,
                voice_pack_dir=effective_ext_dir,
                imported_voice_dir=imported_dir,
                session_factory=session_factory,
                phonemizer=phonemizer,
                bert_engine=bert_engine,
                soul_engine_enabled=payload.soul_engine_enabled,
                owns_bert_engine=False,
            )
            cache_target = "preview"
            created_new_provider = True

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
            soul_engine_enabled=payload.soul_engine_enabled,
        )
    except TTSProviderError as exc:
        if created_new_provider:
            with contextlib.suppress(Exception):
                provider.unload()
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

    if cache_target == "live":
        tts_cache[clean_id] = provider
    elif cache_target == "preview":
        for old_key in list(preview_provider_cache.keys()):
            old_prov = preview_provider_cache.pop(old_key, None)
            if old_prov is not None and old_prov is not provider and hasattr(old_prov, "unload"):
                with contextlib.suppress(Exception):
                    old_prov.unload()
        preview_provider_cache[clean_id] = provider

    preview_wav_cache[wav_cache_key] = audio_bytes
    preview_wav_cache.move_to_end(wav_cache_key)
    while len(preview_wav_cache) > _PREVIEW_WAV_CACHE_MAX:
        preview_wav_cache.popitem(last=False)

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
