"""Authenticated character pack discovery & metadata endpoint (M0 Task 0.6)."""

from __future__ import annotations

import asyncio
import logging
from pathlib import Path

from fastapi import APIRouter, Depends, HTTPException, status
from fastapi.responses import FileResponse
from pydantic import BaseModel, Field

from app.core import config as app_config
from app.core.security import verify_session_token
from app.domain.character import AssetStatus, FallbackConfig
from app.storage.character_pack import CharacterPackLoader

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


class CharactersListResponse(BaseModel):
    """Schema for GET /api/v1/characters response."""

    characters: list[CharacterSummary] = Field(description="List of valid character packs")
    total: int = Field(ge=0, description="Number of valid character packs returned")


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
            manifest = CharacterPackLoader.load_manifest(pack_dir, verify_files=True)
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
            )
        )

    summaries.sort(key=lambda item: item.character_id)
    return summaries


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
    _token: str = Depends(verify_session_token),
) -> CharactersListResponse:
    """Return metadata for all valid character packs."""
    characters_dir = resolve_characters_dir()
    summaries = await asyncio.to_thread(_load_valid_character_summaries, characters_dir)
    return CharactersListResponse(characters=summaries, total=len(summaries))


_ASSET_MEDIA_TYPES: dict[str, str] = {
    "webp": "image/webp",
    "png": "image/png",
}


def _resolve_character_asset_file(
    characters_dir: Path,
    character_id: str,
    asset_id: str,
) -> tuple[Path, str] | None:
    """Resolve and validate a declared character asset file inside a valid pack."""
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
            return resolved_path, media_type

        return None

    return None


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

    asset_path, media_type = resolved
    return FileResponse(
        path=asset_path,
        media_type=media_type,
        headers={"Cache-Control": "private, max-age=300"},
    )
