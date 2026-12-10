"""Runtime custom character asset storage (gitignored, non-destructive overlay).

Stores user-imported and AI-matted anime character sprites under `data/characters/`
(or `AIC_CUSTOM_CHARACTERS_DIR`) without ever modifying bundled core pack files
in `app/resources/characters/`.
"""

from __future__ import annotations

import json
import logging
import os
import re
import threading
from datetime import UTC, datetime
from pathlib import Path
from tempfile import NamedTemporaryFile

from pydantic import BaseModel, Field

from app.core import config as app_config
from app.domain.character import (
    AssetDefinition,
    CharacterManifest,
    Resolution,
    SpriteAlignment,
)
from app.storage.character_pack import CharacterPackLoader

logger = logging.getLogger(__name__)

_SAFE_ID_RE = re.compile(r"^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$")
CUSTOM_ASSET_PRIORITY = 200
VARIANT_ASSET_PRIORITY = 195
DEFAULT_CUSTOM_SLOT = "default"
VARIANT_SLOTS: tuple[str, str] = ("v1", "v2")
VALID_CUSTOM_SLOTS: frozenset[str] = frozenset({DEFAULT_CUSTOM_SLOT, *VARIANT_SLOTS})
MAX_VARIANTS_PER_EMOTION = len(VARIANT_SLOTS)
_MANIFEST_WRITE_LOCK = threading.Lock()


class _CustomManifestFile(BaseModel):
    """Schema for runtime `custom_manifest.json`."""

    character_id: str
    assets: list[AssetDefinition] = Field(default_factory=list)


def validate_safe_identifier(value: str, label: str = "identifier") -> str:
    """Reject empty, oversized, or path-traversal identifiers."""
    if not isinstance(value, str) or not _SAFE_ID_RE.match(value):
        raise ValueError(f"Invalid {label}: '{value}'")
    return value


def resolve_custom_characters_dir() -> Path:
    """Resolve runtime directory for custom character assets."""
    configured = app_config.settings.custom_characters_dir
    if configured:
        return Path(configured)
    db_path = app_config.settings.database_path
    if db_path and db_path != ":memory:":
        return Path(db_path).parent / "characters"
    return Path("data/characters")


def _atomic_write_bytes(target_path: Path, data: bytes) -> None:
    """Write bytes to a sibling temp file and atomically replace `target_path`."""
    target_path.parent.mkdir(parents=True, exist_ok=True)
    tmp_path: Path | None = None
    try:
        with NamedTemporaryFile(
            mode="wb",
            dir=target_path.parent,
            prefix=f".{target_path.name}.",
            suffix=".tmp",
            delete=False,
        ) as tmp_file:
            tmp_file.write(data)
            tmp_file.flush()
            os.fsync(tmp_file.fileno())
            tmp_path = Path(tmp_file.name)
        os.replace(tmp_path, target_path)
    finally:
        if tmp_path is not None and tmp_path.exists():
            try:
                tmp_path.unlink()
            except OSError:
                pass


class CustomAssetStore:
    """Manages runtime custom anime sprites and overlays them onto base manifests."""

    def __init__(self, custom_root: Path | None = None) -> None:
        self._custom_root = custom_root

    @property
    def root_dir(self) -> Path:
        return self._custom_root if self._custom_root is not None else resolve_custom_characters_dir()

    def _character_dir(self, character_id: str) -> Path:
        safe_char_id = validate_safe_identifier(character_id, "character_id")
        return CharacterPackLoader.safe_resolve_path(self.root_dir, safe_char_id)

    def _manifest_path(self, character_id: str) -> Path:
        char_dir = self._character_dir(character_id)
        return CharacterPackLoader.safe_resolve_path(char_dir, "custom_manifest.json")

    def load_custom_assets(self, character_id: str) -> list[AssetDefinition]:
        """Load and validate all custom assets for `character_id`."""
        try:
            char_dir = self._character_dir(character_id)
            manifest_path = self._manifest_path(character_id)
        except ValueError:
            return []

        if not manifest_path.is_file():
            return []

        try:
            raw = manifest_path.read_text(encoding="utf-8")
            parsed = _CustomManifestFile.model_validate_json(raw)
        except (OSError, ValueError) as exc:
            logger.warning("Ignoring invalid custom_manifest.json for '%s': %s", character_id, exc)
            return []

        valid_assets: list[AssetDefinition] = []
        for asset in parsed.assets:
            try:
                validate_safe_identifier(asset.asset_id, "asset_id")
                resolved = CharacterPackLoader.safe_resolve_path(char_dir, asset.path)
            except ValueError:
                continue
            if CharacterPackLoader.validate_image_file(resolved):
                valid_assets.append(asset)
        return valid_assets

    def save_custom_asset(
        self,
        character_id: str,
        emotion: str,
        webp_bytes: bytes,
        *,
        state: str = "idle",
        outfit: str = "default",
        width: int = 1024,
        height: int = 1536,
        alignment: SpriteAlignment | None = None,
        tags: list[str] | None = None,
        slot: str = DEFAULT_CUSTOM_SLOT,
    ) -> AssetDefinition:
        """Persist a normalized WebP sprite and atomically update `custom_manifest.json`."""
        safe_char_id = validate_safe_identifier(character_id, "character_id")
        safe_emotion = validate_safe_identifier(emotion, "emotion")
        normalized_slot = slot.strip().lower()
        if normalized_slot not in VALID_CUSTOM_SLOTS:
            raise ValueError(
                f"Invalid custom slot '{slot}'. Expected one of: {', '.join(sorted(VALID_CUSTOM_SLOTS))}."
            )

        raw_asset_id = (
            f"custom_{safe_emotion}"
            if normalized_slot == DEFAULT_CUSTOM_SLOT
            else f"custom_{safe_emotion}_{normalized_slot}"
        )
        asset_id = validate_safe_identifier(raw_asset_id, "asset_id")
        priority = (
            CUSTOM_ASSET_PRIORITY if normalized_slot == DEFAULT_CUSTOM_SLOT else VARIANT_ASSET_PRIORITY
        )

        char_dir = self._character_dir(safe_char_id)
        rel_path = f"custom_assets/{asset_id}.webp"
        target_image_path = CharacterPackLoader.safe_resolve_path(char_dir, rel_path)
        with _MANIFEST_WRITE_LOCK:
            _atomic_write_bytes(target_image_path, webp_bytes)

            if not CharacterPackLoader.validate_image_file(target_image_path):
                target_image_path.unlink(missing_ok=True)
                raise ValueError("Saved custom asset failed WebP magic byte validation.")

            existing = [a for a in self.load_custom_assets(safe_char_id) if a.asset_id != asset_id]
            merged_tags = ["custom", safe_emotion, f"slot:{normalized_slot}"]
            if normalized_slot in VARIANT_SLOTS:
                merged_tags.append("variant")
            has_fetched_at = False
            if tags:
                for tag in tags:
                    if tag.startswith("fetched_at:"):
                        has_fetched_at = True
                    if tag not in merged_tags:
                        merged_tags.append(tag)
            if not has_fetched_at:
                merged_tags.append(f"fetched_at:{datetime.now(UTC).isoformat()}")

            new_asset = AssetDefinition(
                asset_id=asset_id,
                path=rel_path,
                format="webp",
                state=state,
                emotion=safe_emotion,
                intensity=0.7,
                outfit=outfit,
                pose="standing",
                action=state,
                asset_type="sprite_full",
                resolution=Resolution(width=width, height=height),
                anchor=alignment if alignment is not None else SpriteAlignment(),
                is_core=False,
                status="ready",
                tags=merged_tags,
                priority=priority,
            )
            existing.append(new_asset)

            # Enforce hard cap: at most 1 default + MAX_VARIANTS_PER_EMOTION per emotion
            allowed_for_emotion = {
                f"custom_{safe_emotion}",
                *(f"custom_{safe_emotion}_{s}" for s in VARIANT_SLOTS),
            }
            existing = [
                a
                for a in existing
                if a.emotion != safe_emotion or a.asset_id in allowed_for_emotion
            ]

            manifest_payload = _CustomManifestFile(character_id=safe_char_id, assets=existing)
            manifest_path = self._manifest_path(safe_char_id)
            _atomic_write_bytes(
                manifest_path,
                json.dumps(manifest_payload.model_dump(mode="json"), indent=2).encode("utf-8"),
            )
        return new_asset

    def delete_custom_asset(self, character_id: str, asset_id: str) -> bool:
        """Delete a custom asset image and remove its entry from `custom_manifest.json`."""
        safe_char_id = validate_safe_identifier(character_id, "character_id")
        safe_asset_id = validate_safe_identifier(asset_id, "asset_id")
        char_dir = self._character_dir(safe_char_id)

        with _MANIFEST_WRITE_LOCK:
            existing = self.load_custom_assets(safe_char_id)
            target_asset = next((a for a in existing if a.asset_id == safe_asset_id), None)
            if target_asset is None:
                return False

            try:
                target_path = CharacterPackLoader.safe_resolve_path(char_dir, target_asset.path)
                target_path.unlink(missing_ok=True)
            except (ValueError, OSError) as exc:
                logger.warning("Failed to unlink custom asset '%s': %s", safe_asset_id, exc)

            remaining = [a for a in existing if a.asset_id != safe_asset_id]
            manifest_payload = _CustomManifestFile(character_id=safe_char_id, assets=remaining)
            manifest_path = self._manifest_path(safe_char_id)
            _atomic_write_bytes(
                manifest_path,
                json.dumps(manifest_payload.model_dump(mode="json"), indent=2).encode("utf-8"),
            )
        return True

    def resolve_custom_asset_file(self, character_id: str, asset_id: str) -> tuple[Path, str] | None:
        """Resolve and validate a custom asset file path and media type."""
        try:
            safe_char_id = validate_safe_identifier(character_id, "character_id")
            safe_asset_id = validate_safe_identifier(asset_id, "asset_id")
            char_dir = self._character_dir(safe_char_id)
        except ValueError:
            return None

        for asset in self.load_custom_assets(safe_char_id):
            if asset.asset_id != safe_asset_id:
                continue
            resolved = CharacterPackLoader.safe_resolve_path(char_dir, asset.path)
            if not CharacterPackLoader.validate_image_file(resolved):
                return None
            media_type = "image/png" if asset.format.lower() == "png" else "image/webp"
            return resolved, media_type
        return None

    def overlay_manifest(self, base_manifest: CharacterManifest) -> CharacterManifest:
        """Return a copy of `base_manifest` merged with higher-priority custom assets."""
        custom_assets = self.load_custom_assets(base_manifest.character_id)
        if not custom_assets:
            return base_manifest

        custom_by_id = {asset.asset_id: asset for asset in custom_assets}
        merged: list[AssetDefinition] = [
            asset for asset in base_manifest.assets if asset.asset_id not in custom_by_id
        ]
        merged.extend(custom_assets)
        return base_manifest.model_copy(update={"assets": merged})
