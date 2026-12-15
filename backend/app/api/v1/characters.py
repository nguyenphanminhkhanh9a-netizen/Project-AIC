"""Authenticated character pack discovery & metadata endpoint (M0 Task 0.6)."""

from __future__ import annotations

import asyncio
import hashlib
import logging
import re
from io import BytesIO
from pathlib import Path
from typing import Annotated, Any, Literal

from fastapi import (
    APIRouter,
    Depends,
    File,
    Form,
    HTTPException,
    Query,
    Request,
    UploadFile,
    status,
)
from fastapi.responses import FileResponse
from PIL import Image
from pydantic import BaseModel, Field, ValidationError

from app.core import config as app_config
from app.core.security import verify_session_token
from app.domain.asset_resolver import CharacterAssetResolver
from app.domain.character import AssetDefinition, AssetStatus, CharacterManifest, FallbackConfig
from app.domain.events import EventEnvelope, EventType
from app.domain.vn_rig import VnRigManifest
from app.orchestrator.visual_engine import EmotionVisualEngine
from app.pipeline.custom_import import (
    MAX_IMPORT_IMAGE_BYTES,
    VALID_IMPORT_EMOTIONS,
    AutoBootstrapStatus,
    BgRemovalEngine,
    CharacterAssetBootstrapManager,
    CustomAssetImportError,
    CustomAssetImportResult,
    RotateVariantsResult,
    auto_discover_anime_asset,
    clear_discovery_candidate_cache,
    import_custom_anime_asset,
)
from app.pipeline.deduplication.phash import compute_dhash, compute_phash
from app.storage.character_pack import CharacterPackLoader
from app.storage.custom_asset_store import (
    DEFAULT_CUSTOM_SLOT,
    VARIANT_SLOTS,
    CustomAssetStore,
    resolve_custom_asset_id,
    validate_safe_identifier,
)
from app.storage.database import DatabaseManager, db_manager
from app.storage.migrations import run_migrations
from app.storage.repositories import AppSettingRepository
from app.storage.vn_pack_loader import (
    MAX_AICPACK_UPLOAD_BYTES,
    extract_and_validate_aicpack,
    get_vn_outfit_pref,
    set_configured_vn_pack_path,
    set_vn_outfit_pref,
    try_load_character_vn_rig,
)

logger = logging.getLogger(__name__)

router = APIRouter()


class CharacterAssetSummary(BaseModel):
    """Non-sensitive asset metadata exposed to Main Window and Character Overlay."""

    asset_id: str = Field(description="Unique asset identifier within the character pack")
    path: str = Field(description="Relative asset path inside the character pack")
    format: str = Field(description="Asset image format")
    state: str = Field(description="Character animation/interaction state")
    emotion: str = Field(description="Emotion classification label")
    intensity: float = Field(ge=0.0, le=1.0, description="Emotion intensity factor")
    outfit: str = Field(description="Outfit category identifier")
    pose: str = Field(description="Pose identifier")
    action: str = Field(description="Action gesture identifier")
    asset_type: str = Field(description="Asset rendering classification")
    is_core: bool = Field(description="Whether the asset is bundled in core pack")
    status: AssetStatus = Field(description="Asset readiness status")
    tags: list[str] = Field(default_factory=list, description="Asset tags")
    priority: int = Field(description="Selection priority")


class CharacterSummary(BaseModel):
    """Validated metadata summary for a discovered character pack."""

    character_id: str = Field(description="Unique character identifier")
    display_name: str = Field(description="Human-readable character name")
    schema_version: str = Field(description="Character manifest schema version")
    default_locale: str = Field(description="Default spoken output locale")
    default_outfit: str = Field(description="Default outfit identifier")
    description: str = Field(description="Character description")
    default_asset_id: str = Field(description="Default fallback asset identifier")
    asset_count: int = Field(ge=0, description="Total number of declared assets")
    outfits: list[str] = Field(default_factory=list, description="Available outfit identifiers")
    assets: list[CharacterAssetSummary] = Field(
        default_factory=list,
        description="Validated asset descriptors (pack-relative paths only)",
    )
    fallbacks: FallbackConfig = Field(description="Dynamic fallback rules")
    undo_count: int = Field(default=0, ge=0, description="Available LIFO undo snapshots (0..5)")
    auto_rotate_all: bool = Field(
        default=True,
        description="Whether background auto-discovery/rotation is enabled globally for this character",
    )
    paused_rotation_emotions: list[str] = Field(
        default_factory=list,
        description="Specific emotions paused from background auto-discovery/rotation",
    )
    render_mode: Literal["static", "vn_layered"] = Field(
        default="static",
        description="Active rendering mode for this character",
    )
    vn_pack_configured: bool = Field(
        default=False,
        description="Whether a valid external VN layered mod pack is configured",
    )
    vn_outfits: list[dict[str, str]] = Field(
        default_factory=list,
        description="Available VN outfits ([{'outfit_id': ..., 'label': ...}])",
    )
    vn_rig_summary: dict[str, Any] | None = Field(
        default=None,
        description="Non-sensitive summary metadata for active VN rig",
    )
    active_vn_outfit: str | None = Field(
        default=None,
        description="Selected VN outfit ID override (None uses rig default or schedule)",
    )
    vn_schedule_enabled: bool = Field(
        default=False,
        description="Whether time-based VN outfit schedule is enabled",
    )
    vn_pack_folder_name: str | None = Field(
        default=None,
        description="External VN pack folder basename only (never full host path)",
    )


class SetVnPackPathRequest(BaseModel):
    """Request body for PUT /api/v1/characters/{character_id}/vn-pack-path."""

    path: str | None = Field(default=None, max_length=1024)


class SetVnOutfitRequest(BaseModel):
    """Request body for PUT /api/v1/characters/{character_id}/vn-outfit."""

    outfit_id: str | None = Field(default=None, max_length=128)
    schedule_enabled: bool | None = None


class CharactersListResponse(BaseModel):
    """Schema for GET /api/v1/characters response."""

    characters: list[CharacterSummary] = Field(description="List of valid character packs")
    total: int = Field(ge=0, description="Number of valid character packs returned")


class CustomAssetImportResponse(BaseModel):
    """Response returned after importing or auto-discovering a custom anime sprite."""

    asset: CharacterAssetSummary
    bg_removal_engine: BgRemovalEngine
    width: int = Field(ge=1)
    height: int = Field(ge=1)
    can_undo: bool = False
    undo_count: int = Field(default=0, ge=0)


class AutoDiscoverAssetRequest(BaseModel):
    """Request body for POST /api/v1/characters/{character_id}/assets/auto-discover."""

    emotion: str = Field(min_length=1, max_length=32)
    remove_background: bool = True
    conversation_id: str | None = Field(default=None, max_length=128)
    slot: str = Field(default=DEFAULT_CUSTOM_SLOT, min_length=1, max_length=16)


_VALID_CUSTOM_SLOTS: frozenset[str] = frozenset({DEFAULT_CUSTOM_SLOT, *VARIANT_SLOTS})


def _validate_custom_slot(slot: str) -> str:
    """Validate and normalize a custom asset slot identifier (`default`, `v1`, `v2`)."""
    normalized = slot.strip().lower()
    if normalized not in _VALID_CUSTOM_SLOTS:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail={
                "code": "invalid_slot",
                "message": "Vị trí ảnh không hợp lệ (chỉ hỗ trợ default, v1, v2).",
            },
        )
    return normalized


def _record_existing_asset_history(
    store: CustomAssetStore,
    character_id: str,
    asset_id: str,
    *,
    status_kind: str,
    asset_snapshot: AssetDefinition | None = None,
    snapshot_bytes: bytes | None = None,
) -> None:
    """Record an existing custom asset into `discovery_history.json` as `seen` or `rejected`."""
    target = asset_snapshot
    if target is None:
        assets = store.load_custom_assets(character_id)
        target = next((a for a in assets if a.asset_id == asset_id), None)
    if target is None:
        return

    source = "custom"
    post_id = ""
    sha256 = ""
    dhash_val: int | None = None
    phash_val: int | None = None

    for tag in target.tags:
        if tag.startswith("source:"):
            source = tag[len("source:") :].strip() or source
        elif tag.startswith("booru_post:"):
            post_id = tag[len("booru_post:") :].strip()
        elif tag.startswith("source_sha256:"):
            sha256 = tag[len("source_sha256:") :].strip().lower()
        elif tag.startswith("dhash:"):
            try:
                dhash_val = int(tag[len("dhash:") :].strip(), 16)
            except ValueError:
                pass
        elif tag.startswith("phash:"):
            try:
                phash_val = int(tag[len("phash:") :].strip(), 16)
            except ValueError:
                pass

    raw_bytes = snapshot_bytes
    if raw_bytes is None and (not sha256 or dhash_val is None or phash_val is None):
        resolved = store.resolve_custom_asset_file(character_id, asset_id)
        if resolved is not None:
            try:
                raw_bytes = resolved[0].read_bytes()
            except OSError:
                raw_bytes = None

    if not sha256 and raw_bytes is not None:
        sha256 = hashlib.sha256(raw_bytes).hexdigest()

    if (dhash_val is None or phash_val is None) and raw_bytes is not None:
        try:
            with Image.open(BytesIO(raw_bytes)) as img:
                if dhash_val is None:
                    dhash_val = compute_dhash(img)
                if phash_val is None:
                    phash_val = compute_phash(img)
        except (OSError, ValueError):
            pass

    if not post_id and not sha256:
        return

    normalized_status: Literal["seen", "rejected"] = (
        "rejected" if status_kind == "rejected" else "seen"
    )
    store.record_discovery_history(
        character_id,
        source=source,
        post_id=post_id,
        sha256=sha256,
        dhash=dhash_val,
        phash=phash_val,
        emotion=target.emotion,
        status=normalized_status,
    )


def _collect_existing_custom_exclusions(character_id: str) -> tuple[set[str], set[str]]:
    """Collect existing custom asset post IDs and SHA-256 hashes to avoid duplicate discoveries."""
    store = CustomAssetStore()
    post_ids: set[str] = set()
    hashes: set[str] = set()
    for asset in store.load_custom_assets(character_id):
        for tag in asset.tags:
            if tag.startswith("booru_post:"):
                val = tag[len("booru_post:") :].strip()
                if val:
                    post_ids.add(val)
            elif tag.startswith("source_sha256:"):
                val = tag[len("source_sha256:") :].strip()
                if val:
                    hashes.add(val)
        resolved = store.resolve_custom_asset_file(character_id, asset.asset_id)
        if resolved is not None:
            try:
                hashes.add(hashlib.sha256(resolved[0].read_bytes()).hexdigest())
            except OSError:
                continue
    return post_ids, hashes


class DeleteCustomAssetResponse(BaseModel):
    """Response returned after deleting a custom character asset."""

    deleted: bool
    asset_id: str
    can_undo: bool = False
    undo_count: int = Field(default=0, ge=0)
    auto_refill_scheduled: bool = False


class UndoCustomAssetResponse(BaseModel):
    """Response returned after popping and restoring the latest undo snapshot."""

    restored: bool
    asset: CharacterAssetSummary
    remaining_undo_count: int = Field(default=0, ge=0)


class UpdateRotationSettingsRequest(BaseModel):
    """Request body for PATCH /api/v1/characters/{character_id}/assets/rotation-settings."""

    auto_rotate_all: bool | None = None
    paused_emotions: list[str] | None = None


class RotationSettingsResponse(BaseModel):
    """Persisted per-character auto-discovery/rotation lock settings."""

    character_id: str
    auto_rotate_all: bool
    paused_emotions: list[str]


class ResetDiscoveryHistoryResponse(BaseModel):
    """Response returned after clearing seen/rejected discovery history."""

    cleared_count: int = Field(default=0, ge=0)


class ActiveCharacterResponse(BaseModel):
    """Response payload for GET and POST /api/v1/characters/active."""

    character_id: str
    display_name: str
    default_asset_id: str


class SetActiveCharacterRequest(BaseModel):
    """Request payload for POST /api/v1/characters/active."""

    character_id: str = Field(min_length=1, max_length=64)
    conversation_id: str | None = Field(default=None, max_length=128)


def _get_db_manager(request: Request) -> DatabaseManager:
    manager = getattr(request.app.state, "db_manager", None)
    return manager if isinstance(manager, DatabaseManager) else db_manager


def _get_bootstrap_manager(request: Request) -> CharacterAssetBootstrapManager:
    manager = getattr(request.app.state, "asset_bootstrap_manager", None)
    if not isinstance(manager, CharacterAssetBootstrapManager):
        manager = CharacterAssetBootstrapManager()
        request.app.state.asset_bootstrap_manager = manager
    return manager


class AutoBootstrapAssetsRequest(BaseModel):
    """Request body for non-blocking per-character anime sprite auto-bootstrap."""

    remove_background: bool = True
    fill_variants: bool = True
    conversation_id: str | None = Field(default=None, max_length=128)


class AutoBootstrapAssetsResponse(BaseModel):
    """Response describing background auto-bootstrap status."""

    character_id: str
    status: AutoBootstrapStatus
    started: bool
    missing_emotions: list[str]
    missing_variant_slots: list[str] = Field(default_factory=list)
    existing_custom_emotions: list[str]


class RotateVariantsRequest(BaseModel):
    """Request body for idle-only variant pool fill/rotation."""

    max_age_hours: float = Field(default=24.0, ge=0.0, le=720.0)
    remove_background: bool = True
    conversation_id: str | None = Field(default=None, max_length=128)


def resolve_characters_dir() -> Path:
    """Resolve the characters directory from settings or default bundled resources."""
    configured = app_config.settings.characters_dir
    if configured:
        return Path(configured)
    return Path(__file__).resolve().parents[2] / "resources" / "characters"


def _load_valid_character_summaries(characters_dir: Path) -> list[CharacterSummary]:
    """Synchronously scan and validate character packs in deterministic order."""
    if not characters_dir.is_dir():
        return []

    try:
        candidates = sorted(
            (child for child in characters_dir.iterdir() if child.is_dir()),
            key=lambda p: p.name,
        )
    except OSError as exc:
        logger.warning("Failed to list characters directory: %s", exc)
        return []

    seen_ids: set[str] = set()
    summaries: list[CharacterSummary] = []
    for pack_dir in candidates:
        if not (pack_dir / "manifest.json").is_file():
            continue
        try:
            base_manifest = CharacterPackLoader.load_manifest(pack_dir, verify_files=True)
            manifest = CustomAssetStore().overlay_manifest(base_manifest)
        except (OSError, ValueError, KeyError) as exc:
            logger.warning("Skipping invalid character pack '%s': %s", pack_dir.name, exc)
            continue

        if manifest.character_id in seen_ids:
            logger.warning(
                "Skipping duplicate valid character pack '%s' for character_id '%s'.",
                pack_dir.name,
                manifest.character_id,
            )
            continue

        seen_ids.add(manifest.character_id)
        custom_store = CustomAssetStore()
        rotation_prefs = custom_store.load_rotation_prefs(manifest.character_id)
        summaries.append(
            CharacterSummary(
                character_id=manifest.character_id,
                display_name=manifest.display_name,
                schema_version=manifest.schema_version,
                default_locale=manifest.default_locale,
                default_outfit=manifest.default_outfit,
                description=manifest.description,
                default_asset_id=manifest.fallbacks.default_asset_id,
                asset_count=len(manifest.assets),
                outfits=sorted(manifest.compatibility_groups.keys()),
                assets=[
                    CharacterAssetSummary(
                        asset_id=asset.asset_id,
                        path=asset.path,
                        format=asset.format,
                        state=asset.state,
                        emotion=asset.emotion,
                        intensity=asset.intensity,
                        outfit=asset.outfit,
                        pose=asset.pose,
                        action=asset.action,
                        asset_type=asset.asset_type,
                        is_core=asset.is_core,
                        status=asset.status,
                        tags=list(asset.tags),
                        priority=asset.priority,
                    )
                    for asset in manifest.assets
                ],
                fallbacks=manifest.fallbacks,
                undo_count=custom_store.get_undo_stack_count(manifest.character_id),
                auto_rotate_all=rotation_prefs.auto_rotate_all,
                paused_rotation_emotions=list(rotation_prefs.paused_emotions),
            )
        )

    summaries.sort(key=lambda item: (0 if item.character_id == "miku_nakano" else 1, item.character_id))
    return summaries


def _build_vn_summary_fields(
    vn_rig: VnRigManifest | None,
    *,
    pack_root: Path | None = None,
    outfit_pref: tuple[str | None, bool | None] | None = None,
) -> dict[str, Any]:
    if vn_rig is None:
        return {
            "render_mode": "static",
            "vn_pack_configured": False,
            "vn_outfits": [],
            "vn_rig_summary": None,
            "active_vn_outfit": None,
            "vn_schedule_enabled": False,
            "vn_pack_folder_name": None,
        }
    raw_outfit, pref_schedule = outfit_pref if outfit_pref is not None else (None, None)
    sched_enabled = (
        pref_schedule if pref_schedule is not None else vn_rig.outfit_schedule.enabled
    )
    valid_outfit = raw_outfit if (raw_outfit and raw_outfit in vn_rig.outfits) else None
    return {
        "render_mode": "vn_layered",
        "vn_pack_configured": True,
        "vn_outfits": [
            {"outfit_id": outfit_id, "label": outfit_cfg.label}
            for outfit_id, outfit_cfg in vn_rig.outfits.items()
        ],
        "vn_rig_summary": {
            "schema_version": vn_rig.schema_version,
            "default_outfit": vn_rig.default_outfit,
            "idle_decay_seconds": vn_rig.idle_decay_seconds,
            "outfit_count": len(vn_rig.outfits),
            "pose_count": sum(len(outfit.poses) for outfit in vn_rig.outfits.values()),
        },
        "active_vn_outfit": valid_outfit,
        "vn_schedule_enabled": sched_enabled,
        "vn_pack_folder_name": pack_root.name if pack_root is not None else None,
    }


def _build_character_summary(
    manifest: CharacterManifest,
    *,
    vn_rig: VnRigManifest | None = None,
    pack_root: Path | None = None,
    outfit_pref: tuple[str | None, bool | None] | None = None,
) -> CharacterSummary:
    custom_store = CustomAssetStore()
    rotation_prefs = custom_store.load_rotation_prefs(manifest.character_id)
    vn_fields = _build_vn_summary_fields(
        vn_rig,
        pack_root=pack_root,
        outfit_pref=outfit_pref,
    )
    return CharacterSummary(
        character_id=manifest.character_id,
        display_name=manifest.display_name,
        schema_version=manifest.schema_version,
        default_locale=manifest.default_locale,
        default_outfit=manifest.default_outfit,
        description=manifest.description,
        default_asset_id=manifest.fallbacks.default_asset_id,
        asset_count=len(manifest.assets),
        outfits=sorted(manifest.compatibility_groups.keys()),
        assets=[
            CharacterAssetSummary(
                asset_id=asset.asset_id,
                path=asset.path,
                format=asset.format,
                state=asset.state,
                emotion=asset.emotion,
                intensity=asset.intensity,
                outfit=asset.outfit,
                pose=asset.pose,
                action=asset.action,
                asset_type=asset.asset_type,
                is_core=asset.is_core,
                status=asset.status,
                tags=list(asset.tags),
                priority=asset.priority,
            )
            for asset in manifest.assets
        ],
        fallbacks=manifest.fallbacks,
        undo_count=custom_store.get_undo_stack_count(manifest.character_id),
        auto_rotate_all=rotation_prefs.auto_rotate_all,
        paused_rotation_emotions=list(rotation_prefs.paused_emotions),
        **vn_fields,
    )


@router.get(
    "",
    response_model=CharactersListResponse,
    summary="List valid character packs",
    description=(
        "Discovers and validates character packs on local storage and returns "
        "non-sensitive manifest metadata for Main Window and Overlay."
    ),
)
async def list_characters(
    request: Request,
    _token: str = Depends(verify_session_token),
) -> CharactersListResponse:
    """Return metadata for all valid character packs."""
    characters_dir = resolve_characters_dir()
    summaries = await asyncio.to_thread(_load_valid_character_summaries, characters_dir)
    db = _get_db_manager(request)
    enriched: list[CharacterSummary] = []
    for item in summaries:
        loaded = await try_load_character_vn_rig(
            db,
            item.character_id,
            verify_files=True,
            builtin_pack_dir=characters_dir / item.character_id,
        )
        if loaded is not None:
            pack_root, vn_rig = loaded
            async with db.get_connection() as conn:
                await run_migrations(conn)
                outfit_pref = await get_vn_outfit_pref(conn, item.character_id)
            enriched.append(
                item.model_copy(
                    update=_build_vn_summary_fields(
                        vn_rig,
                        pack_root=pack_root,
                        outfit_pref=outfit_pref,
                    )
                )
            )
        else:
            enriched.append(item)
    return CharactersListResponse(characters=enriched, total=len(enriched))


@router.get(
    "/active",
    response_model=ActiveCharacterResponse,
    summary="Get active character pack",
)
async def get_active_character(
    request: Request,
    _token: str = Depends(verify_session_token),
) -> ActiveCharacterResponse:
    """Return the persisted active character (defaulting safely to `miku_nakano`)."""
    db = _get_db_manager(request)
    async with db.get_connection() as conn:
        await run_migrations(conn)
        persisted = await AppSettingRepository(conn).get("active_character_id")

    characters_dir = resolve_characters_dir()
    candidate_id = persisted.strip() if persisted and persisted.strip() else "miku_nakano"

    manifest: CharacterManifest | None = None
    try:
        manifest = await asyncio.to_thread(_load_base_manifest, characters_dir, candidate_id)
    except ValueError:
        manifest = None

    if manifest is None and candidate_id != "miku_nakano":
        manifest = await asyncio.to_thread(_load_base_manifest, characters_dir, "miku_nakano")

    if manifest is None:
        summaries = await asyncio.to_thread(_load_valid_character_summaries, characters_dir)
        if not summaries:
            raise HTTPException(
                status_code=status.HTTP_404_NOT_FOUND,
                detail={"code": "character_not_found", "message": "No valid character packs found."},
            )
        first = summaries[0]
        request.app.state.active_character_id = first.character_id
        return ActiveCharacterResponse(
            character_id=first.character_id,
            display_name=first.display_name,
            default_asset_id=first.default_asset_id,
        )

    request.app.state.active_character_id = manifest.character_id
    return ActiveCharacterResponse(
        character_id=manifest.character_id,
        display_name=manifest.display_name,
        default_asset_id=manifest.fallbacks.default_asset_id,
    )


@router.post(
    "/active",
    response_model=ActiveCharacterResponse,
    summary="Switch active character pack",
)
async def set_active_character(
    body: SetActiveCharacterRequest,
    request: Request,
    _token: str = Depends(verify_session_token),
) -> ActiveCharacterResponse:
    """Validate, persist, and broadcast active character switch to all windows."""
    try:
        validate_safe_identifier(body.character_id, "character_id")
    except ValueError as exc:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail={"code": "invalid_character_id", "message": str(exc)},
        ) from exc

    characters_dir = resolve_characters_dir()
    base_manifest = await asyncio.to_thread(_load_base_manifest, characters_dir, body.character_id)
    if base_manifest is None:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail={"code": "character_not_found", "message": "Character pack not found."},
        )

    db = _get_db_manager(request)
    async with db.get_connection() as conn:
        await run_migrations(conn)
        await AppSettingRepository(conn).set("active_character_id", base_manifest.character_id)

    request.app.state.active_character_id = base_manifest.character_id

    await _broadcast_updated_visual_state(
        request,
        character_id=base_manifest.character_id,
        base_manifest=base_manifest,
        emotion="neutral",
        conversation_id=None,
    )

    return ActiveCharacterResponse(
        character_id=base_manifest.character_id,
        display_name=base_manifest.display_name,
        default_asset_id=base_manifest.fallbacks.default_asset_id,
    )


_ASSET_MEDIA_TYPES: dict[str, str] = {
    "webp": "image/webp",
    "png": "image/png",
}


def _resolve_character_asset_file(
    characters_dir: Path,
    character_id: str,
    asset_id: str,
) -> tuple[Path, str, bool] | None:
    """Resolve and validate a declared character asset file inside custom store or core pack."""
    custom_resolved = CustomAssetStore().resolve_custom_asset_file(character_id, asset_id)
    if custom_resolved is not None:
        return custom_resolved[0], custom_resolved[1], True

    if not characters_dir.is_dir():
        return None

    try:
        candidates = sorted(
            (child for child in characters_dir.iterdir() if child.is_dir()),
            key=lambda p: p.name,
        )
    except OSError as exc:
        logger.warning("Failed to list characters directory: %s", exc)
        return None

    for pack_dir in candidates:
        if not (pack_dir / "manifest.json").is_file():
            continue
        try:
            manifest = CharacterPackLoader.load_manifest(pack_dir, verify_files=True)
        except (OSError, ValueError, KeyError):
            continue

        if manifest.character_id != character_id:
            continue

        for asset in manifest.assets:
            if asset.asset_id != asset_id:
                continue
            resolved_path = CharacterPackLoader.safe_resolve_path(pack_dir, asset.path)
            if not CharacterPackLoader.validate_image_file(resolved_path):
                return None
            media_type = _ASSET_MEDIA_TYPES.get(asset.format.lower(), "application/octet-stream")
            return resolved_path, media_type, False

        return None

    return None


def _load_base_manifest(characters_dir: Path, character_id: str) -> CharacterManifest | None:
    """Safely find and load the base manifest for `character_id`."""
    validate_safe_identifier(character_id, "character_id")
    if not characters_dir.is_dir():
        return None
    for pack_dir in sorted(
        (child for child in characters_dir.iterdir() if child.is_dir()),
        key=lambda p: p.name,
    ):
        if not (pack_dir / "manifest.json").is_file():
            continue
        try:
            manifest = CharacterPackLoader.load_manifest(pack_dir, verify_files=True)
        except (OSError, ValueError, KeyError):
            continue
        if manifest.character_id == character_id:
            return manifest
    return None


def _to_asset_summary(asset: AssetDefinition) -> CharacterAssetSummary:
    return CharacterAssetSummary(
        asset_id=asset.asset_id,
        path=asset.path,
        format=asset.format,
        state=asset.state,
        emotion=asset.emotion,
        intensity=asset.intensity,
        outfit=asset.outfit,
        pose=asset.pose,
        action=asset.action,
        asset_type=asset.asset_type,
        is_core=asset.is_core,
        status=asset.status,
        tags=list(asset.tags),
        priority=asset.priority,
    )


async def _broadcast_updated_visual_state(
    request: Request,
    *,
    character_id: str,
    base_manifest: CharacterManifest,
    emotion: str,
    conversation_id: str | None,
    turn_id: str | None = None,
) -> None:
    """Broadcast updated VisualState over SessionHub so Main Window and Overlay refresh immediately."""
    session_hub = getattr(request.app.state, "session_hub", None)
    if session_hub is None:
        return

    merged_manifest = await asyncio.to_thread(CustomAssetStore().overlay_manifest, base_manifest)
    visual_engine = EmotionVisualEngine(CharacterAssetResolver(merged_manifest))
    visual_state = visual_engine.resolve_visual_state(
        character_id=character_id,
        emotion=emotion,
        intensity=0.7,
    )
    payload: dict[str, Any] = visual_state.model_dump(mode="json")

    target_conversations: list[str]
    if conversation_id and conversation_id.strip():
        target_conversations = [conversation_id.strip()]
    else:
        target_conversations = await session_hub.list_active_conversation_ids()

    for conv_id in target_conversations:
        await session_hub.broadcast(
            conv_id,
            EventEnvelope.create(
                event_type=EventType.VISUAL_STATE,
                conversation_id=conv_id,
                turn_id=turn_id,
                payload=payload,
            ),
        )


@router.post(
    "/{character_id}/assets/import",
    response_model=CustomAssetImportResponse,
    summary="Import and AI-mat a custom anime sprite",
)
async def import_character_asset(
    request: Request,
    character_id: str,
    file: Annotated[UploadFile, File(...)],
    emotion: Annotated[str, Form(...)],
    remove_background: Annotated[bool, Form()] = True,
    conversation_id: Annotated[str | None, Form()] = None,
    slot: Annotated[str, Form()] = DEFAULT_CUSTOM_SLOT,
    _token: str = Depends(verify_session_token),
) -> CustomAssetImportResponse:
    """Upload a PNG/JPG/WebP anime image, run IS-Net/fallback matting + 1024x1536 normalization, and save."""
    try:
        validate_safe_identifier(character_id, "character_id")
    except ValueError as exc:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail={"code": "invalid_character_id", "message": str(exc)},
        ) from exc

    normalized_slot = _validate_custom_slot(slot)

    characters_dir = resolve_characters_dir()
    base_manifest = await asyncio.to_thread(_load_base_manifest, characters_dir, character_id)
    if base_manifest is None:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail={"code": "character_not_found", "message": "Character pack not found."},
        )

    raw_bytes = await file.read(MAX_IMPORT_IMAGE_BYTES + 1)
    if len(raw_bytes) > MAX_IMPORT_IMAGE_BYTES:
        raise HTTPException(
            status_code=status.HTTP_413_CONTENT_TOO_LARGE,
            detail={
                "code": "payload_too_large",
                "message": "Kích thước ảnh vượt quá giới hạn 15 MB.",
            },
        )

    store = CustomAssetStore()
    target_asset_id = resolve_custom_asset_id(emotion, normalized_slot)
    manager = _get_bootstrap_manager(request)
    manager.cancel_slot_refill(character_id, target_asset_id)
    pre_snapshot = None
    try:
        pre_snapshot = await asyncio.to_thread(
            store.capture_asset_snapshot,
            character_id,
            target_asset_id,
        )
    except ValueError:
        pre_snapshot = None

    try:
        result = await import_custom_anime_asset(
            raw_bytes,
            character_id=character_id,
            emotion=emotion,
            base_manifest=base_manifest,
            remove_background=remove_background,
            custom_store=store,
            extra_tags=["user_uploaded"],
            slot=normalized_slot,
        )
    except CustomAssetImportError as exc:
        raise HTTPException(
            status_code=exc.status_code,
            detail={"code": exc.code, "message": exc.message},
        ) from exc

    if pre_snapshot is not None:
        snap_asset, snap_bytes = pre_snapshot
        await asyncio.to_thread(
            store.push_undo_backup,
            character_id,
            target_asset_id,
            action_kind="replace",
            asset_snapshot=snap_asset,
            raw_bytes_snapshot=snap_bytes,
        )

    undo_count = await asyncio.to_thread(store.get_undo_stack_count, character_id)
    await _broadcast_updated_visual_state(
        request,
        character_id=character_id,
        base_manifest=base_manifest,
        emotion=result.asset.emotion,
        conversation_id=conversation_id,
    )
    return CustomAssetImportResponse(
        asset=_to_asset_summary(result.asset),
        bg_removal_engine=result.bg_removal_engine,
        width=result.width,
        height=result.height,
        can_undo=undo_count > 0,
        undo_count=undo_count,
    )


@router.post(
    "/{character_id}/assets/auto-discover",
    response_model=CustomAssetImportResponse,
    summary="Auto-discover and import an anime expression sprite",
)
async def auto_discover_character_asset(
    request: Request,
    character_id: str,
    body: AutoDiscoverAssetRequest,
    _token: str = Depends(verify_session_token),
) -> CustomAssetImportResponse:
    """Discover a safe anime image for `emotion`, run quality gate + matting, and save to custom store."""
    try:
        validate_safe_identifier(character_id, "character_id")
    except ValueError as exc:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail={"code": "invalid_character_id", "message": str(exc)},
        ) from exc

    normalized_slot = _validate_custom_slot(body.slot)

    characters_dir = resolve_characters_dir()
    base_manifest = await asyncio.to_thread(_load_base_manifest, characters_dir, character_id)
    if base_manifest is None:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail={"code": "character_not_found", "message": "Character pack not found."},
        )

    store = CustomAssetStore()
    target_asset_id = resolve_custom_asset_id(body.emotion, normalized_slot)
    manager = _get_bootstrap_manager(request)
    manager.cancel_slot_refill(character_id, target_asset_id)
    pre_snapshot = None
    try:
        pre_snapshot = await asyncio.to_thread(
            store.capture_asset_snapshot,
            character_id,
            target_asset_id,
        )
    except ValueError:
        pre_snapshot = None

    exclude_post_ids, exclude_hashes = await asyncio.to_thread(
        _collect_existing_custom_exclusions,
        character_id,
    )

    try:
        result = await auto_discover_anime_asset(
            character_id=character_id,
            emotion=body.emotion,
            base_manifest=base_manifest,
            remove_background=body.remove_background,
            custom_store=store,
            exclude_post_ids=exclude_post_ids,
            exclude_hashes=exclude_hashes,
            slot=normalized_slot,
        )
    except CustomAssetImportError as exc:
        raise HTTPException(
            status_code=exc.status_code,
            detail={"code": exc.code, "message": exc.message},
        ) from exc

    if pre_snapshot is not None:
        snap_asset, snap_bytes = pre_snapshot
        await asyncio.to_thread(
            _record_existing_asset_history,
            store,
            character_id,
            target_asset_id,
            status_kind="seen",
            asset_snapshot=snap_asset,
            snapshot_bytes=snap_bytes,
        )
        await asyncio.to_thread(
            store.push_undo_backup,
            character_id,
            target_asset_id,
            action_kind="replace",
            asset_snapshot=snap_asset,
            raw_bytes_snapshot=snap_bytes,
        )

    undo_count = await asyncio.to_thread(store.get_undo_stack_count, character_id)
    await _broadcast_updated_visual_state(
        request,
        character_id=character_id,
        base_manifest=base_manifest,
        emotion=result.asset.emotion,
        conversation_id=body.conversation_id,
    )
    return CustomAssetImportResponse(
        asset=_to_asset_summary(result.asset),
        bg_removal_engine=result.bg_removal_engine,
        width=result.width,
        height=result.height,
        can_undo=undo_count > 0,
        undo_count=undo_count,
    )


@router.post(
    "/{character_id}/assets/auto-bootstrap",
    response_model=AutoBootstrapAssetsResponse,
    summary="Auto-discover missing anime sprites in the background",
)
async def auto_bootstrap_character_assets(
    request: Request,
    character_id: str,
    body: AutoBootstrapAssetsRequest | None = None,
    _token: str = Depends(verify_session_token),
) -> AutoBootstrapAssetsResponse:
    """Idempotently schedule background discovery (`neutral` first) for missing custom sprites."""
    try:
        validate_safe_identifier(character_id, "character_id")
    except ValueError as exc:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail={"code": "invalid_character_id", "message": str(exc)},
        ) from exc

    characters_dir = resolve_characters_dir()
    base_manifest = await asyncio.to_thread(_load_base_manifest, characters_dir, character_id)
    if base_manifest is None:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail={"code": "character_not_found", "message": "Character pack not found."},
        )

    opts = body if body is not None else AutoBootstrapAssetsRequest()
    loaded_vn = await try_load_character_vn_rig(
        _get_db_manager(request),
        character_id,
        verify_files=True,
        builtin_pack_dir=characters_dir / character_id,
    )
    if loaded_vn is not None:
        return AutoBootstrapAssetsResponse(
            character_id=character_id,
            status="already_complete",
            started=False,
            missing_emotions=[],
            missing_variant_slots=[],
            existing_custom_emotions=[],
        )

    manager = _get_bootstrap_manager(request)

    async def _on_asset_ready(char_id: str, result: CustomAssetImportResult) -> None:
        is_variant = "variant" in result.asset.tags or result.asset.asset_id.endswith(("_v1", "_v2"))
        await _broadcast_updated_visual_state(
            request,
            character_id=char_id,
            base_manifest=base_manifest,
            emotion=result.asset.emotion,
            conversation_id=opts.conversation_id,
            turn_id="auto-bootstrap-variant" if is_variant else "auto-bootstrap",
        )

    plan = await manager.start_bootstrap(
        character_id=character_id,
        base_manifest=base_manifest,
        remove_background=opts.remove_background,
        fill_variants=opts.fill_variants,
        on_asset_ready=_on_asset_ready,
    )
    return AutoBootstrapAssetsResponse(
        character_id=plan.character_id,
        status=plan.status,
        started=plan.started,
        missing_emotions=plan.missing_emotions,
        missing_variant_slots=plan.missing_variant_slots,
        existing_custom_emotions=plan.existing_custom_emotions,
    )


@router.post(
    "/{character_id}/assets/rotate-variants",
    response_model=RotateVariantsResult,
    summary="Fill one missing variant or rotate the oldest stale variant during idle",
)
async def rotate_character_variants(
    request: Request,
    character_id: str,
    body: RotateVariantsRequest | None = None,
    _token: str = Depends(verify_session_token),
) -> RotateVariantsResult:
    """Fill or rotate at most one emotion variant slot (`v1`/`v2`) without touching default or user uploads."""
    try:
        validate_safe_identifier(character_id, "character_id")
    except ValueError as exc:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail={"code": "invalid_identifier", "message": str(exc)},
        ) from exc

    characters_dir = resolve_characters_dir()
    base_manifest = await asyncio.to_thread(_load_base_manifest, characters_dir, character_id)
    if base_manifest is None:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail={"code": "character_not_found", "message": "Character pack not found."},
        )

    payload = body if body is not None else RotateVariantsRequest()
    loaded_vn = await try_load_character_vn_rig(
        _get_db_manager(request),
        character_id,
        verify_files=True,
        builtin_pack_dir=characters_dir / character_id,
    )
    if loaded_vn is not None:
        return RotateVariantsResult(
            character_id=character_id,
            rotated=False,
            reason="vn_layered_mode",
        )

    manager = _get_bootstrap_manager(request)

    async def _on_variant_rotated(
        char_id: str,
        result: CustomAssetImportResult,
    ) -> None:
        await _broadcast_updated_visual_state(
            request,
            character_id=char_id,
            base_manifest=base_manifest,
            emotion=result.asset.emotion,
            conversation_id=payload.conversation_id,
            turn_id="auto-bootstrap-variant",
        )

    return await manager.rotate_stale_variant(
        character_id=character_id,
        base_manifest=base_manifest,
        max_age_hours=payload.max_age_hours,
        remove_background=payload.remove_background,
        on_asset_ready=_on_variant_rotated,
    )


@router.patch(
    "/{character_id}/assets/rotation-settings",
    response_model=RotationSettingsResponse,
    summary="Update per-character background auto-discovery/rotation lock settings",
)
async def update_character_rotation_settings(
    request: Request,
    character_id: str,
    body: UpdateRotationSettingsRequest,
    _token: str = Depends(verify_session_token),
) -> RotationSettingsResponse:
    """Persist global/per-emotion auto-discovery toggles and cancel paused background tasks."""
    try:
        validate_safe_identifier(character_id, "character_id")
    except ValueError as exc:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail={"code": "invalid_character_id", "message": str(exc)},
        ) from exc

    characters_dir = resolve_characters_dir()
    base_manifest = await asyncio.to_thread(_load_base_manifest, characters_dir, character_id)
    if base_manifest is None:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail={"code": "character_not_found", "message": "Character pack not found."},
        )

    normalized_paused: list[str] | None = None
    if body.paused_emotions is not None:
        cleaned: list[str] = []
        for item in body.paused_emotions:
            emo = item.strip().lower()
            if emo not in VALID_IMPORT_EMOTIONS:
                raise HTTPException(
                    status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
                    detail={
                        "code": "invalid_emotion",
                        "message": f"Cảm xúc '{item}' không hợp lệ.",
                    },
                )
            cleaned.append(emo)
        normalized_paused = cleaned

    store = CustomAssetStore()
    prefs = await asyncio.to_thread(
        store.save_rotation_prefs,
        character_id,
        auto_rotate_all=body.auto_rotate_all,
        paused_emotions=normalized_paused,
    )

    manager = _get_bootstrap_manager(request)
    for emo in VALID_IMPORT_EMOTIONS:
        if not prefs.is_emotion_enabled(emo):
            for slot_name in VARIANT_SLOTS:
                manager.cancel_slot_refill(character_id, resolve_custom_asset_id(emo, slot_name))

    return RotationSettingsResponse(
        character_id=prefs.character_id,
        auto_rotate_all=prefs.auto_rotate_all,
        paused_emotions=list(prefs.paused_emotions),
    )


@router.post(
    "/{character_id}/assets/custom/undo-last",
    response_model=UndoCustomAssetResponse,
    summary="Restore the latest replaced or deleted custom anime sprite",
)
async def undo_last_custom_asset(
    request: Request,
    character_id: str,
    conversation_id: str | None = None,
    _token: str = Depends(verify_session_token),
) -> UndoCustomAssetResponse:
    """Pop the latest snapshot from the 5-step undo ring buffer and broadcast `visual.state`."""
    try:
        validate_safe_identifier(character_id, "character_id")
    except ValueError as exc:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail={"code": "invalid_character_id", "message": str(exc)},
        ) from exc

    store = CustomAssetStore()
    manager = _get_bootstrap_manager(request)
    peeked_asset_id = await asyncio.to_thread(store.peek_last_undo_asset_id, character_id)
    if peeked_asset_id is not None:
        manager.cancel_slot_refill(character_id, peeked_asset_id)
    popped = await asyncio.to_thread(store.pop_undo_backup, character_id)
    if popped is None:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail={
                "code": "undo_backup_not_found",
                "message": "Không còn bước hoàn tác nào cho nhân vật này.",
            },
        )

    restored_asset, remaining_count = popped
    characters_dir = resolve_characters_dir()
    base_manifest = await asyncio.to_thread(_load_base_manifest, characters_dir, character_id)
    if base_manifest is not None:
        await _broadcast_updated_visual_state(
            request,
            character_id=character_id,
            base_manifest=base_manifest,
            emotion=restored_asset.emotion,
            conversation_id=conversation_id,
        )

    return UndoCustomAssetResponse(
        restored=True,
        asset=_to_asset_summary(restored_asset),
        remaining_undo_count=remaining_count,
    )


@router.delete(
    "/{character_id}/assets/discovery-history",
    response_model=ResetDiscoveryHistoryResponse,
    summary="Clear hidden/seen discovery history for a character",
)
async def reset_character_discovery_history(
    character_id: str,
    _token: str = Depends(verify_session_token),
) -> ResetDiscoveryHistoryResponse:
    """Clear `discovery_history.json` and RAM candidate cache so skipped/deleted images can reappear."""
    try:
        validate_safe_identifier(character_id, "character_id")
    except ValueError as exc:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail={"code": "invalid_character_id", "message": str(exc)},
        ) from exc

    cleared = await asyncio.to_thread(CustomAssetStore().reset_discovery_history, character_id)
    clear_discovery_candidate_cache(character_id)
    return ResetDiscoveryHistoryResponse(cleared_count=cleared)


@router.delete(
    "/{character_id}/assets/custom/{asset_id}",
    response_model=DeleteCustomAssetResponse,
    summary="Delete a custom anime sprite and revert to default placeholder",
)
async def delete_custom_character_asset(
    request: Request,
    character_id: str,
    asset_id: str,
    conversation_id: str | None = None,
    auto_refill: bool = False,
    remove_background: bool = True,
    _token: str = Depends(verify_session_token),
) -> DeleteCustomAssetResponse:
    """Delete a runtime custom asset for `character_id` without touching core pack files."""
    try:
        validate_safe_identifier(character_id, "character_id")
        validate_safe_identifier(asset_id, "asset_id")
    except ValueError as exc:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail={"code": "invalid_identifier", "message": str(exc)},
        ) from exc

    _get_bootstrap_manager(request).cancel_slot_refill(character_id, asset_id)
    store = CustomAssetStore()
    await asyncio.to_thread(
        _record_existing_asset_history,
        store,
        character_id,
        asset_id,
        status_kind="rejected",
    )
    await asyncio.to_thread(
        store.push_undo_backup,
        character_id,
        asset_id,
        action_kind="delete",
    )

    deleted = await asyncio.to_thread(store.delete_custom_asset, character_id, asset_id)
    if not deleted:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail={"code": "custom_asset_not_found", "message": "Custom asset not found."},
        )

    undo_count = await asyncio.to_thread(store.get_undo_stack_count, character_id)
    characters_dir = resolve_characters_dir()
    base_manifest = await asyncio.to_thread(_load_base_manifest, characters_dir, character_id)
    auto_refill_scheduled = False
    if base_manifest is not None:
        reverted_emotion = re.sub(r"_v\d+$", "", asset_id.removeprefix("custom_")) or "neutral"
        await _broadcast_updated_visual_state(
            request,
            character_id=character_id,
            base_manifest=base_manifest,
            emotion=reverted_emotion,
            conversation_id=conversation_id,
        )

        if auto_refill:
            variant_match = re.match(r"^custom_([a-z0-9_]+)_(v[12])$", asset_id)
            if variant_match is not None:
                target_emotion, target_slot = variant_match.group(1), variant_match.group(2)
                is_enabled = await asyncio.to_thread(
                    store.is_emotion_auto_discovery_enabled,
                    character_id,
                    target_emotion,
                )
                if is_enabled:
                    manager = _get_bootstrap_manager(request)

                    async def _on_refill_ready(
                        char_id: str,
                        refill_result: CustomAssetImportResult,
                    ) -> None:
                        await _broadcast_updated_visual_state(
                            request,
                            character_id=char_id,
                            base_manifest=base_manifest,
                            emotion=refill_result.asset.emotion,
                            conversation_id=conversation_id,
                            turn_id="auto-bootstrap-variant",
                        )

                    auto_refill_scheduled = manager.schedule_slot_refill(
                        character_id=character_id,
                        emotion=target_emotion,
                        slot=target_slot,
                        base_manifest=base_manifest,
                        remove_background=remove_background,
                        custom_store=store,
                        on_asset_ready=_on_refill_ready,
                        discover_fn=auto_discover_anime_asset,
                    )

    return DeleteCustomAssetResponse(
        deleted=True,
        asset_id=asset_id,
        can_undo=undo_count > 0,
        undo_count=undo_count,
        auto_refill_scheduled=auto_refill_scheduled,
    )


@router.get(
    "/{character_id}/assets/{asset_id}",
    summary="Fetch validated character asset image",
    description=(
        "Serves a validated image asset belonging to a discovered character pack "
        "without exposing filesystem paths."
    ),
)
async def get_character_asset(
    character_id: str,
    asset_id: str,
    _token: str = Depends(verify_session_token),
) -> FileResponse:
    """Return a validated character asset image by character_id and asset_id."""
    try:
        validate_safe_identifier(character_id, "character_id")
        validate_safe_identifier(asset_id, "asset_id")
    except ValueError as exc:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail={"code": "invalid_identifier", "message": str(exc)},
        ) from exc

    characters_dir = resolve_characters_dir()
    resolved = await asyncio.to_thread(
        _resolve_character_asset_file,
        characters_dir,
        character_id,
        asset_id,
    )
    if resolved is None:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail="Character or asset not found.",
        )

    asset_path, media_type, is_custom = resolved
    cache_control = "no-store" if is_custom else "private, max-age=300"
    return FileResponse(
        path=asset_path,
        media_type=media_type,
        headers={"Cache-Control": cache_control},
    )


@router.get(
    "/{character_id}/vn-rig",
    response_model=VnRigManifest,
    summary="Get normalized VN 3-layer rig metadata",
)
async def get_character_vn_rig(
    request: Request,
    character_id: str,
    _token: str = Depends(verify_session_token),
) -> VnRigManifest:
    """Return normalized `VnRigManifest` for `character_id` when configured and valid."""
    try:
        validate_safe_identifier(character_id, "character_id")
    except ValueError as exc:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail={"code": "invalid_character_id", "message": str(exc)},
        ) from exc

    loaded = await try_load_character_vn_rig(
        _get_db_manager(request),
        character_id,
        verify_files=True,
        builtin_pack_dir=resolve_characters_dir() / character_id,
    )
    if loaded is None:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail={
                "code": "vn_rig_not_configured",
                "message": "Nhân vật này chưa cấu hình gói Visual Novel hợp lệ.",
            },
        )
    return loaded[1]


@router.put(
    "/{character_id}/vn-pack-path",
    response_model=CharacterSummary,
    summary="Configure or clear external VN layered pack directory",
)
async def set_character_vn_pack_path(
    request: Request,
    character_id: str,
    body: SetVnPackPathRequest,
    _token: str = Depends(verify_session_token),
) -> CharacterSummary:
    """Validate an external VN pack folder, persist its path, and return updated CharacterSummary."""
    try:
        validate_safe_identifier(character_id, "character_id")
    except ValueError as exc:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail={"code": "invalid_character_id", "message": str(exc)},
        ) from exc

    characters_dir = resolve_characters_dir()
    base_manifest = await asyncio.to_thread(_load_base_manifest, characters_dir, character_id)
    if base_manifest is None:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail={"code": "character_not_found", "message": "Character pack not found."},
        )
    manifest = CustomAssetStore().overlay_manifest(base_manifest)

    db = _get_db_manager(request)
    try:
        async with db.get_connection() as conn:
            await run_migrations(conn)
            configured = await set_configured_vn_pack_path(conn, character_id, body.path)
            outfit_pref = await get_vn_outfit_pref(conn, character_id) if configured else (None, False)
    except (OSError, FileNotFoundError, ValueError, ValidationError) as exc:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail={
                "code": "invalid_vn_pack",
                "message": f"Gói Visual Novel không hợp lệ hoặc thiếu file ảnh: {exc}",
            },
        ) from exc

    pack_root = configured[0] if configured is not None else None
    vn_rig = configured[1] if configured is not None else None
    if configured is None:
        builtin_loaded = await try_load_character_vn_rig(
            db,
            character_id,
            verify_files=True,
            builtin_pack_dir=characters_dir / character_id,
        )
        if builtin_loaded is not None:
            pack_root, vn_rig = builtin_loaded
            async with db.get_connection() as conn:
                await run_migrations(conn)
                outfit_pref = await get_vn_outfit_pref(conn, character_id)
    return _build_character_summary(
        manifest,
        vn_rig=vn_rig,
        pack_root=pack_root,
        outfit_pref=outfit_pref,
    )


@router.put(
    "/{character_id}/vn-outfit",
    response_model=CharacterSummary,
    summary="Update active VN outfit and schedule preference",
)
async def set_character_vn_outfit(
    request: Request,
    character_id: str,
    body: SetVnOutfitRequest,
    _token: str = Depends(verify_session_token),
) -> CharacterSummary:
    """Persist selected VN outfit override / schedule toggle and return updated CharacterSummary."""
    try:
        validate_safe_identifier(character_id, "character_id")
    except ValueError as exc:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail={"code": "invalid_character_id", "message": str(exc)},
        ) from exc

    characters_dir = resolve_characters_dir()
    base_manifest = await asyncio.to_thread(_load_base_manifest, characters_dir, character_id)
    if base_manifest is None:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail={"code": "character_not_found", "message": "Character pack not found."},
        )
    manifest = CustomAssetStore().overlay_manifest(base_manifest)

    db = _get_db_manager(request)
    loaded = await try_load_character_vn_rig(
        db,
        character_id,
        verify_files=True,
        builtin_pack_dir=characters_dir / character_id,
    )
    if loaded is None:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail={
                "code": "vn_rig_not_configured",
                "message": "Nhân vật này chưa cấu hình gói Visual Novel hợp lệ.",
            },
        )

    pack_root, vn_rig = loaded
    req_outfit = (
        body.outfit_id.strip()
        if isinstance(body.outfit_id, str) and body.outfit_id.strip()
        else None
    )
    if req_outfit is not None and req_outfit not in vn_rig.outfits:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail={
                "code": "invalid_vn_outfit",
                "message": f"Trang phục '{req_outfit}' không tồn tại trong gói Visual Novel.",
            },
        )

    async with db.get_connection() as conn:
        await run_migrations(conn)
        outfit_pref = await set_vn_outfit_pref(
            conn,
            character_id,
            req_outfit,
            body.schedule_enabled,
        )

    return _build_character_summary(
        manifest,
        vn_rig=vn_rig,
        pack_root=pack_root,
        outfit_pref=outfit_pref,
    )


@router.post(
    "/{character_id}/vn-pack-import",
    response_model=CharacterSummary,
    summary="Import and validate a .aicpack / .zip VN layered pack",
)
async def import_character_vn_pack_archive(
    request: Request,
    character_id: str,
    file: Annotated[UploadFile, File(...)],
    _token: str = Depends(verify_session_token),
) -> CharacterSummary:
    """Safely extract, validate, and activate a `.aicpack`/`.zip` Visual Novel archive."""
    try:
        validate_safe_identifier(character_id, "character_id")
    except ValueError as exc:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail={"code": "invalid_character_id", "message": str(exc)},
        ) from exc

    characters_dir = resolve_characters_dir()
    base_manifest = await asyncio.to_thread(_load_base_manifest, characters_dir, character_id)
    if base_manifest is None:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail={"code": "character_not_found", "message": "Character pack not found."},
        )
    manifest = CustomAssetStore().overlay_manifest(base_manifest)

    filename = (file.filename or "").strip()
    suffix = Path(filename).suffix.lower() if filename else ".aicpack"
    if suffix not in {".aicpack", ".zip"}:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail={
                "code": "invalid_aicpack",
                "message": "Chỉ hỗ trợ tệp định dạng .aicpack hoặc .zip.",
            },
        )

    raw_bytes = await file.read(MAX_AICPACK_UPLOAD_BYTES + 1)
    if len(raw_bytes) > MAX_AICPACK_UPLOAD_BYTES:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail={
                "code": "invalid_aicpack",
                "message": "File .aicpack vượt quá dung lượng nén tối đa 150 MB.",
            },
        )

    dest_root = CustomAssetStore().root_dir / character_id / "vn_pack"
    try:
        installed_root, _vn_rig = await asyncio.to_thread(
            extract_and_validate_aicpack,
            raw_bytes,
            dest_root,
        )
        db = _get_db_manager(request)
        async with db.get_connection() as conn:
            await run_migrations(conn)
            configured = await set_configured_vn_pack_path(conn, character_id, str(installed_root))
            outfit_pref = await get_vn_outfit_pref(conn, character_id)
    except FileNotFoundError as exc:
        logger.warning("AICPACK import missing required file for %s: %s", character_id, exc)
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail={
                "code": "invalid_aicpack",
                "message": "Gói .aicpack thiếu vn_rig.json hoặc tệp ảnh được khai báo.",
            },
        ) from exc
    except OSError as exc:
        logger.warning("AICPACK import I/O failure for %s: %s", character_id, exc)
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail={
                "code": "invalid_aicpack",
                "message": "Không thể đọc hoặc giải nén gói .aicpack.",
            },
        ) from exc
    except (ValueError, ValidationError) as exc:
        raw_err = str(exc)
        if "escapes character pack root" in raw_err:
            safe_detail = "Đường dẫn ảnh trong vn_rig.json vượt ra ngoài thư mục gói .aicpack."
        else:
            safe_msg = raw_err
            for prefix in {
                str(dest_root.parent.resolve()),
                str(dest_root.parent),
                str(dest_root.parent.resolve()).replace("\\", "/"),
                str(dest_root.parent).replace("\\", "/"),
            }:
                if prefix:
                    safe_msg = safe_msg.replace(prefix, "<vn_pack>")
            safe_msg = re.sub(r"\.vn_pack_staging_[^\s'\"]+", "<vn_pack>", safe_msg)
            safe_msg = re.sub(r"[A-Za-z]:\\[^\s'\"]+", "<vn_pack>", safe_msg)
            safe_detail = f"Gói .aicpack không hợp lệ: {safe_msg}"
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail={
                "code": "invalid_aicpack",
                "message": safe_detail,
            },
        ) from exc

    vn_rig = configured[1] if configured is not None else None
    summary = _build_character_summary(
        manifest,
        vn_rig=vn_rig,
        pack_root=installed_root,
        outfit_pref=outfit_pref,
    )
    archive_label = Path(filename).stem.strip() if filename else ""
    if archive_label:
        summary = summary.model_copy(update={"vn_pack_folder_name": archive_label})
    return summary


@router.get(
    "/{character_id}/vn-asset",
    summary="Fetch validated VN layered sprite image",
)
async def get_character_vn_asset(
    request: Request,
    character_id: str,
    path: str = Query(default=""),
    _token: str = Depends(verify_session_token),
) -> FileResponse:
    """Serve a validated PNG/WebP file from the character's configured external VN pack."""
    try:
        validate_safe_identifier(character_id, "character_id")
    except ValueError as exc:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail={"code": "invalid_character_id", "message": str(exc)},
        ) from exc

    rel_path = path.strip()
    if not rel_path or Path(rel_path).is_absolute():
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail={"code": "invalid_asset_path", "message": "Đường dẫn ảnh VN không hợp lệ."},
        )

    loaded = await try_load_character_vn_rig(
        _get_db_manager(request),
        character_id,
        verify_files=False,
        builtin_pack_dir=resolve_characters_dir() / character_id,
    )
    if loaded is None:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail={
                "code": "vn_rig_not_configured",
                "message": "Nhân vật này chưa cấu hình gói Visual Novel hợp lệ.",
            },
        )

    pack_root = loaded[0]
    try:
        resolved = CharacterPackLoader.safe_resolve_path(pack_root, rel_path)
    except ValueError as exc:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail={"code": "path_traversal_blocked", "message": str(exc)},
        ) from exc

    if not resolved.is_file():
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail={"code": "vn_asset_not_found", "message": "Không tìm thấy file ảnh VN."},
        )
    if not CharacterPackLoader.validate_image_file(resolved):
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail={"code": "invalid_image_file", "message": "File ảnh VN không phải PNG/WebP hợp lệ."},
        )

    media_type = "image/webp" if resolved.suffix.lower() == ".webp" else "image/png"
    return FileResponse(
        path=resolved,
        media_type=media_type,
        headers={"Cache-Control": "public, max-age=31536000, immutable"},
    )
