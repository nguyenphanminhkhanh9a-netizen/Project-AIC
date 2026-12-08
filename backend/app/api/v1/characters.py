"""Authenticated character pack discovery & metadata endpoint (M0 Task 0.6)."""

from __future__ import annotations

import logging
from pathlib import Path

from fastapi import APIRouter, Depends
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
    discovered = CharacterPackLoader.discover_character_packs(characters_dir)

    summaries: list[CharacterSummary] = []
    for character_id in sorted(discovered):
        pack_dir = discovered[character_id]
        try:
            manifest = CharacterPackLoader.load_manifest(pack_dir, verify_files=True)
        except (OSError, ValueError, KeyError) as exc:
            logger.warning("Skipping invalid character pack '%s': %s", character_id, exc)
            continue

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

    return CharactersListResponse(characters=summaries, total=len(summaries))
