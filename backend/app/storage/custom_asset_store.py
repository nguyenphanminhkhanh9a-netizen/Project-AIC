"""Runtime custom character asset storage (gitignored, non-destructive overlay).

Stores user-imported and AI-matted anime character sprites under `data/characters/`
(or `AIC_CUSTOM_CHARACTERS_DIR`) without ever modifying bundled core pack files
in `app/resources/characters/`.
"""

from __future__ import annotations

import io
import json
import logging
import os
import re
import threading
import uuid
from collections import OrderedDict
from datetime import UTC, datetime, timedelta
from pathlib import Path
from tempfile import NamedTemporaryFile
from typing import Literal

from PIL import Image, ImageOps, UnidentifiedImageError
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
SEEN_COOLDOWN_DAYS = 30
REJECTED_COOLDOWN_DAYS = 180
MAX_DISCOVERY_HISTORY_ENTRIES = 300
MAX_UNDO_HISTORY = 5
MAX_AVATAR_UPLOAD_BYTES = 10 * 1024 * 1024
AVATAR_MAX_DIMENSION = 512
MAX_AVATAR_PIXELS = 25_000_000
AVATAR_FILENAME = "avatar.webp"
_MANIFEST_WRITE_LOCK = threading.Lock()
_CUSTOM_ASSETS_CACHE_MAX = 16
_CUSTOM_ASSETS_CACHE: OrderedDict[
    str,
    tuple[tuple[int, int] | None, tuple[tuple[str, int, int], ...], list[AssetDefinition]],
] = OrderedDict()


class _CustomManifestFile(BaseModel):
    """Schema for runtime `custom_manifest.json`."""

    character_id: str
    assets: list[AssetDefinition] = Field(default_factory=list)


class DiscoveryHistoryEntry(BaseModel):
    """Persisted seen/rejected discovery entry for 30/180-day cooldown deduplication."""

    source: str
    post_id: str
    sha256: str = ""
    dhash: int | None = None
    phash: int | None = None
    emotion: str = "neutral"
    status: Literal["seen", "rejected"] = "seen"
    recorded_at: str


class _DiscoveryHistoryFile(BaseModel):
    """Schema for runtime `discovery_history.json`."""

    character_id: str
    entries: list[DiscoveryHistoryEntry] = Field(default_factory=list)


class UndoBackupEntry(BaseModel):
    """Metadata for a single snapshot in the 5-step LIFO undo ring buffer."""

    backup_id: str
    file_name: str
    asset_id: str
    emotion: str
    slot: str
    state: str = "idle"
    outfit: str = "default"
    width: int = 1024
    height: int = 1536
    alignment: SpriteAlignment = Field(default_factory=SpriteAlignment)
    tags: list[str] = Field(default_factory=list)
    action_kind: Literal["replace", "delete"] = "replace"
    saved_at: str


class _UndoStackFile(BaseModel):
    """Schema for runtime `undo_history/undo_stack.json`."""

    character_id: str
    entries: list[UndoBackupEntry] = Field(default_factory=list)


class RotationPrefs(BaseModel):
    """Per-character preferences controlling background auto-discovery/rotation."""

    character_id: str
    auto_rotate_all: bool = True
    paused_emotions: list[str] = Field(default_factory=list)

    def is_emotion_enabled(self, emotion: str) -> bool:
        """Return True iff background auto-discovery is enabled for `emotion`."""
        if not self.auto_rotate_all:
            return False
        return emotion.strip().lower() not in set(self.paused_emotions)


def resolve_custom_asset_id(emotion: str, slot: str = DEFAULT_CUSTOM_SLOT) -> str:
    """Resolve canonical custom asset ID for `(emotion, slot)`."""
    safe_emotion = validate_safe_identifier(emotion.strip().lower(), "emotion")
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
    return validate_safe_identifier(raw_asset_id, "asset_id")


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

    def _discovery_history_path(self, character_id: str) -> Path:
        char_dir = self._character_dir(character_id)
        return CharacterPackLoader.safe_resolve_path(char_dir, "discovery_history.json")

    def _undo_dir(self, character_id: str) -> Path:
        char_dir = self._character_dir(character_id)
        return CharacterPackLoader.safe_resolve_path(char_dir, "undo_history")

    def _undo_stack_path(self, character_id: str) -> Path:
        undo_dir = self._undo_dir(character_id)
        return CharacterPackLoader.safe_resolve_path(undo_dir, "undo_stack.json")

    @staticmethod
    def _parse_iso_utc(raw: str) -> datetime | None:
        try:
            dt = datetime.fromisoformat(raw)
        except ValueError:
            return None
        if dt.tzinfo is None:
            return dt.replace(tzinfo=UTC)
        return dt.astimezone(UTC)

    @classmethod
    def _prune_discovery_entries(
        cls,
        entries: list[DiscoveryHistoryEntry],
        *,
        now: datetime,
    ) -> list[DiscoveryHistoryEntry]:
        seen_cutoff = now - timedelta(days=SEEN_COOLDOWN_DAYS)
        rejected_cutoff = now - timedelta(days=REJECTED_COOLDOWN_DAYS)
        active: list[DiscoveryHistoryEntry] = []
        for entry in entries:
            ts = cls._parse_iso_utc(entry.recorded_at)
            if ts is None:
                continue
            cutoff = rejected_cutoff if entry.status == "rejected" else seen_cutoff
            if ts >= cutoff:
                active.append(entry)

        if len(active) > MAX_DISCOVERY_HISTORY_ENTRIES:
            rejected_entries = [e for e in active if e.status == "rejected"]
            seen_entries = [e for e in active if e.status != "rejected"]
            seen_entries.sort(
                key=lambda e: cls._parse_iso_utc(e.recorded_at) or datetime.min.replace(tzinfo=UTC),
                reverse=True,
            )
            if len(rejected_entries) >= MAX_DISCOVERY_HISTORY_ENTRIES:
                rejected_entries.sort(
                    key=lambda e: cls._parse_iso_utc(e.recorded_at)
                    or datetime.min.replace(tzinfo=UTC),
                    reverse=True,
                )
                return rejected_entries[:MAX_DISCOVERY_HISTORY_ENTRIES]
            keep_seen = MAX_DISCOVERY_HISTORY_ENTRIES - len(rejected_entries)
            return rejected_entries + seen_entries[:keep_seen]
        return active

    def _load_discovery_history_unlocked(
        self,
        character_id: str,
        *,
        now: datetime | None = None,
    ) -> list[DiscoveryHistoryEntry]:
        try:
            hist_path = self._discovery_history_path(character_id)
        except ValueError:
            return []
        if not hist_path.is_file():
            return []
        try:
            parsed = _DiscoveryHistoryFile.model_validate_json(hist_path.read_text(encoding="utf-8"))
        except (OSError, ValueError) as exc:
            logger.warning("Ignoring invalid discovery_history.json for '%s': %s", character_id, exc)
            return []
        ref_now = now if now is not None else datetime.now(UTC)
        return self._prune_discovery_entries(parsed.entries, now=ref_now)

    def load_discovery_history(
        self,
        character_id: str,
        *,
        now: datetime | None = None,
    ) -> list[DiscoveryHistoryEntry]:
        """Load active (non-expired) seen/rejected discovery history entries for `character_id`."""
        return self._load_discovery_history_unlocked(character_id, now=now)

    def record_discovery_history(
        self,
        character_id: str,
        *,
        source: str,
        post_id: str,
        sha256: str = "",
        dhash: int | None = None,
        phash: int | None = None,
        emotion: str = "neutral",
        status: Literal["seen", "rejected"] = "seen",
        now: datetime | None = None,
    ) -> None:
        """Upsert a discovery history entry (upgrades `seen` -> `rejected`, never downgrades)."""
        safe_char_id = validate_safe_identifier(character_id, "character_id")
        ref_now = now if now is not None else datetime.now(UTC)
        norm_post_id = post_id.strip()
        norm_sha = sha256.strip().lower()
        if not norm_post_id and not norm_sha:
            return

        with _MANIFEST_WRITE_LOCK:
            entries = self._load_discovery_history_unlocked(safe_char_id, now=ref_now)
            matched_idx: int | None = None
            for idx, existing in enumerate(entries):
                if norm_post_id and existing.post_id == norm_post_id:
                    matched_idx = idx
                    break
                if not norm_post_id and norm_sha and existing.sha256 == norm_sha:
                    matched_idx = idx
                    break

            if matched_idx is not None:
                prev = entries[matched_idx]
                next_status: Literal["seen", "rejected"] = (
                    "rejected" if (prev.status == "rejected" or status == "rejected") else "seen"
                )
                entries[matched_idx] = DiscoveryHistoryEntry(
                    source=source or prev.source,
                    post_id=norm_post_id or prev.post_id,
                    sha256=norm_sha or prev.sha256,
                    dhash=dhash if dhash is not None else prev.dhash,
                    phash=phash if phash is not None else prev.phash,
                    emotion=emotion or prev.emotion,
                    status=next_status,
                    recorded_at=ref_now.isoformat(),
                )
            else:
                entries.append(
                    DiscoveryHistoryEntry(
                        source=source,
                        post_id=norm_post_id,
                        sha256=norm_sha,
                        dhash=dhash,
                        phash=phash,
                        emotion=emotion,
                        status=status,
                        recorded_at=ref_now.isoformat(),
                    )
                )

            pruned = self._prune_discovery_entries(entries, now=ref_now)
            payload = _DiscoveryHistoryFile(character_id=safe_char_id, entries=pruned)
            hist_path = self._discovery_history_path(safe_char_id)
            _atomic_write_bytes(
                hist_path,
                json.dumps(payload.model_dump(mode="json"), indent=2).encode("utf-8"),
            )

    def _unreject_discovery_history_unlocked(
        self,
        safe_char_id: str,
        *,
        post_id: str | None = None,
        sha256: str | None = None,
    ) -> int:
        entries = self._load_discovery_history_unlocked(safe_char_id)
        if not entries:
            return 0
        norm_post = post_id.strip() if post_id else ""
        norm_sha = sha256.strip().lower() if sha256 else ""
        if not norm_post and not norm_sha:
            return 0

        kept: list[DiscoveryHistoryEntry] = []
        removed = 0
        for entry in entries:
            is_match = False
            if entry.status == "rejected":
                if norm_post and (
                    entry.post_id == norm_post or entry.post_id.endswith(f":{norm_post}")
                ):
                    is_match = True
                if not is_match and norm_sha and entry.sha256 == norm_sha:
                    is_match = True
            if is_match:
                removed += 1
            else:
                kept.append(entry)

        if removed > 0:
            payload = _DiscoveryHistoryFile(character_id=safe_char_id, entries=kept)
            hist_path = self._discovery_history_path(safe_char_id)
            _atomic_write_bytes(
                hist_path,
                json.dumps(payload.model_dump(mode="json"), indent=2).encode("utf-8"),
            )
        return removed

    def unreject_discovery_history(
        self,
        character_id: str,
        *,
        post_id: str | None = None,
        sha256: str | None = None,
    ) -> int:
        """Remove matching `rejected` entries (e.g. when user undoes a sprite deletion)."""
        safe_char_id = validate_safe_identifier(character_id, "character_id")
        with _MANIFEST_WRITE_LOCK:
            return self._unreject_discovery_history_unlocked(
                safe_char_id,
                post_id=post_id,
                sha256=sha256,
            )

    def reset_discovery_history(self, character_id: str) -> int:
        """Clear all `seen` and `rejected` discovery entries for `character_id`."""
        safe_char_id = validate_safe_identifier(character_id, "character_id")
        with _MANIFEST_WRITE_LOCK:
            entries = self._load_discovery_history_unlocked(safe_char_id)
            cleared = len(entries)
            hist_path = self._discovery_history_path(safe_char_id)
            if hist_path.exists():
                payload = _DiscoveryHistoryFile(character_id=safe_char_id, entries=[])
                _atomic_write_bytes(
                    hist_path,
                    json.dumps(payload.model_dump(mode="json"), indent=2).encode("utf-8"),
                )
            return cleared

    def _load_undo_entries_unlocked(self, safe_char_id: str) -> list[UndoBackupEntry]:
        undo_dir = self._undo_dir(safe_char_id)
        stack_path = self._undo_stack_path(safe_char_id)
        if not stack_path.is_file():
            return []
        try:
            parsed = _UndoStackFile.model_validate_json(stack_path.read_text(encoding="utf-8"))
        except (OSError, ValueError) as exc:
            logger.warning("Ignoring invalid undo_stack.json for '%s': %s", safe_char_id, exc)
            return []
        valid: list[UndoBackupEntry] = []
        for entry in parsed.entries:
            try:
                validate_safe_identifier(entry.asset_id, "asset_id")
                file_path = CharacterPackLoader.safe_resolve_path(undo_dir, entry.file_name)
            except ValueError:
                continue
            if CharacterPackLoader.validate_image_file(file_path):
                valid.append(entry)
        return valid

    def _cleanup_orphan_undo_files_unlocked(
        self,
        undo_dir: Path,
        active_entries: list[UndoBackupEntry],
    ) -> None:
        if not undo_dir.is_dir():
            return
        keep_names = {entry.file_name for entry in active_entries}
        for child in undo_dir.iterdir():
            if child.is_file() and child.suffix.lower() == ".webp" and child.name not in keep_names:
                try:
                    child.unlink(missing_ok=True)
                except OSError:
                    pass

    def get_undo_stack_count(self, character_id: str) -> int:
        """Return number of available undo snapshots (0..MAX_UNDO_HISTORY) for `character_id`."""
        try:
            safe_char_id = validate_safe_identifier(character_id, "character_id")
        except ValueError:
            return 0
        with _MANIFEST_WRITE_LOCK:
            return len(self._load_undo_entries_unlocked(safe_char_id))

    def peek_last_undo_asset_id(self, character_id: str) -> str | None:
        """Return the `asset_id` of the latest undo snapshot without popping it."""
        try:
            safe_char_id = validate_safe_identifier(character_id, "character_id")
        except ValueError:
            return None
        with _MANIFEST_WRITE_LOCK:
            entries = self._load_undo_entries_unlocked(safe_char_id)
            return entries[-1].asset_id if entries else None

    def capture_asset_snapshot(
        self,
        character_id: str,
        asset_id: str,
    ) -> tuple[AssetDefinition, bytes] | None:
        """Capture an in-memory snapshot of an existing custom asset before overwriting."""
        safe_char_id = validate_safe_identifier(character_id, "character_id")
        safe_asset_id = validate_safe_identifier(asset_id, "asset_id")
        char_dir = self._character_dir(safe_char_id)
        with _MANIFEST_WRITE_LOCK:
            existing_assets = self.load_custom_assets(safe_char_id)
            target_asset = next((a for a in existing_assets if a.asset_id == safe_asset_id), None)
            if target_asset is None:
                return None
            try:
                src_path = CharacterPackLoader.safe_resolve_path(char_dir, target_asset.path)
            except ValueError:
                return None
            if not src_path.is_file():
                return None
            return target_asset, src_path.read_bytes()

    def push_undo_backup(
        self,
        character_id: str,
        asset_id: str,
        *,
        action_kind: Literal["replace", "delete"] = "replace",
        asset_snapshot: AssetDefinition | None = None,
        raw_bytes_snapshot: bytes | None = None,
    ) -> int:
        """Snapshot the current custom asset (if present) into the 5-step LIFO undo ring buffer."""
        safe_char_id = validate_safe_identifier(character_id, "character_id")
        safe_asset_id = validate_safe_identifier(asset_id, "asset_id")
        char_dir = self._character_dir(safe_char_id)
        undo_dir = self._undo_dir(safe_char_id)
        stack_path = self._undo_stack_path(safe_char_id)

        with _MANIFEST_WRITE_LOCK:
            entries = self._load_undo_entries_unlocked(safe_char_id)
            if asset_snapshot is not None and raw_bytes_snapshot is not None:
                target_asset = asset_snapshot
                raw_bytes = raw_bytes_snapshot
            else:
                existing_assets = self.load_custom_assets(safe_char_id)
                loaded_asset = next(
                    (a for a in existing_assets if a.asset_id == safe_asset_id), None
                )
                if loaded_asset is None:
                    return len(entries)
                try:
                    src_path = CharacterPackLoader.safe_resolve_path(char_dir, loaded_asset.path)
                except ValueError:
                    return len(entries)
                if not src_path.is_file():
                    return len(entries)
                target_asset = loaded_asset
                raw_bytes = src_path.read_bytes()

            backup_id = uuid.uuid4().hex[:12]
            file_name = f"{backup_id}.webp"
            backup_path = CharacterPackLoader.safe_resolve_path(undo_dir, file_name)
            _atomic_write_bytes(backup_path, raw_bytes)

            slot = DEFAULT_CUSTOM_SLOT
            for suffix in VARIANT_SLOTS:
                if safe_asset_id.endswith(f"_{suffix}"):
                    slot = suffix
                    break

            entries.append(
                UndoBackupEntry(
                    backup_id=backup_id,
                    file_name=file_name,
                    asset_id=safe_asset_id,
                    emotion=target_asset.emotion,
                    slot=slot,
                    state=target_asset.state,
                    outfit=target_asset.outfit,
                    width=target_asset.resolution.width,
                    height=target_asset.resolution.height,
                    alignment=target_asset.anchor,
                    tags=list(target_asset.tags),
                    action_kind=action_kind,
                    saved_at=datetime.now(UTC).isoformat(),
                )
            )

            while len(entries) > MAX_UNDO_HISTORY:
                oldest = entries.pop(0)
                try:
                    oldest_path = CharacterPackLoader.safe_resolve_path(undo_dir, oldest.file_name)
                    oldest_path.unlink(missing_ok=True)
                except (ValueError, OSError):
                    pass

            self._cleanup_orphan_undo_files_unlocked(undo_dir, entries)
            payload = _UndoStackFile(character_id=safe_char_id, entries=entries)
            _atomic_write_bytes(
                stack_path,
                json.dumps(payload.model_dump(mode="json"), indent=2).encode("utf-8"),
            )
            return len(entries)

    def pop_undo_backup(self, character_id: str) -> tuple[AssetDefinition, int] | None:
        """Restore the newest snapshot from `undo_history/` and return `(restored_asset, remaining_count)`."""
        safe_char_id = validate_safe_identifier(character_id, "character_id")
        char_dir = self._character_dir(safe_char_id)
        undo_dir = self._undo_dir(safe_char_id)
        stack_path = self._undo_stack_path(safe_char_id)

        with _MANIFEST_WRITE_LOCK:
            entries = self._load_undo_entries_unlocked(safe_char_id)
            if not entries:
                return None

            entry = entries.pop()
            backup_path = CharacterPackLoader.safe_resolve_path(undo_dir, entry.file_name)
            webp_bytes = backup_path.read_bytes()

            rel_path = f"custom_assets/{entry.asset_id}.webp"
            target_image_path = CharacterPackLoader.safe_resolve_path(char_dir, rel_path)
            _atomic_write_bytes(target_image_path, webp_bytes)

            priority = (
                CUSTOM_ASSET_PRIORITY
                if entry.slot == DEFAULT_CUSTOM_SLOT
                else VARIANT_ASSET_PRIORITY
            )
            restored_asset = AssetDefinition(
                asset_id=entry.asset_id,
                path=rel_path,
                format="webp",
                state=entry.state,
                emotion=entry.emotion,
                intensity=0.7,
                outfit=entry.outfit,
                pose="standing",
                action=entry.state,
                asset_type="sprite_full",
                resolution=Resolution(width=entry.width, height=entry.height),
                anchor=entry.alignment,
                is_core=False,
                status="ready",
                tags=list(entry.tags),
                priority=priority,
            )

            existing = [
                a for a in self.load_custom_assets(safe_char_id) if a.asset_id != entry.asset_id
            ]
            existing.append(restored_asset)
            manifest_payload = _CustomManifestFile(character_id=safe_char_id, assets=existing)
            _atomic_write_bytes(
                self._manifest_path(safe_char_id),
                json.dumps(manifest_payload.model_dump(mode="json"), indent=2).encode("utf-8"),
            )

            backup_path.unlink(missing_ok=True)
            self._cleanup_orphan_undo_files_unlocked(undo_dir, entries)
            stack_payload = _UndoStackFile(character_id=safe_char_id, entries=entries)
            _atomic_write_bytes(
                stack_path,
                json.dumps(stack_payload.model_dump(mode="json"), indent=2).encode("utf-8"),
            )

            if entry.action_kind == "delete":
                post_id_val: str | None = None
                sha_val: str | None = None
                for tag in entry.tags:
                    if tag.startswith("booru_post:"):
                        post_id_val = tag[len("booru_post:") :].strip() or None
                    elif tag.startswith("source_sha256:"):
                        sha_val = tag[len("source_sha256:") :].strip() or None
                if post_id_val or sha_val:
                    self._unreject_discovery_history_unlocked(
                        safe_char_id,
                        post_id=post_id_val,
                        sha256=sha_val,
                    )

            return restored_asset, len(entries)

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
        """Return a copy of `base_manifest` merged with higher-priority custom assets (stat-cached)."""
        safe_char_id = base_manifest.character_id
        cache_key: str | None = None
        m_sig: tuple[int, int] | None = None
        try:
            char_dir = self._character_dir(safe_char_id)
            manifest_path = self._manifest_path(safe_char_id)
            cache_key = str(char_dir.resolve())
            if manifest_path.is_file():
                st = manifest_path.stat()
                m_sig = (st.st_mtime_ns, st.st_size)
            with _MANIFEST_WRITE_LOCK:
                cached = _CUSTOM_ASSETS_CACHE.get(cache_key)
                if cached is not None and cached[0] == m_sig:
                    valid = True
                    for rel_path, exp_mtime, exp_size in cached[1]:
                        try:
                            a_stat = CharacterPackLoader.safe_resolve_path(char_dir, rel_path).stat()
                        except (OSError, ValueError):
                            valid = False
                            break
                        if a_stat.st_mtime_ns != exp_mtime or a_stat.st_size != exp_size:
                            valid = False
                            break
                    if valid:
                        _CUSTOM_ASSETS_CACHE.move_to_end(cache_key)
                        custom_assets = list(cached[2])
                        if not custom_assets:
                            return base_manifest
                        custom_by_id = {asset.asset_id: asset for asset in custom_assets}
                        merged = [
                            asset for asset in base_manifest.assets if asset.asset_id not in custom_by_id
                        ]
                        merged.extend(custom_assets)
                        return base_manifest.model_copy(update={"assets": merged})
        except (OSError, ValueError):
            cache_key = None

        custom_assets = self.load_custom_assets(safe_char_id)
        if cache_key is not None:
            try:
                char_dir = self._character_dir(safe_char_id)
                a_sigs: list[tuple[str, int, int]] = []
                for asset in custom_assets:
                    a_stat = CharacterPackLoader.safe_resolve_path(char_dir, asset.path).stat()
                    a_sigs.append((asset.path, a_stat.st_mtime_ns, a_stat.st_size))
                with _MANIFEST_WRITE_LOCK:
                    _CUSTOM_ASSETS_CACHE[cache_key] = (m_sig, tuple(a_sigs), list(custom_assets))
                    _CUSTOM_ASSETS_CACHE.move_to_end(cache_key)
                    while len(_CUSTOM_ASSETS_CACHE) > _CUSTOM_ASSETS_CACHE_MAX:
                        _CUSTOM_ASSETS_CACHE.popitem(last=False)
            except (OSError, ValueError):
                pass

        if not custom_assets:
            return base_manifest

        custom_by_id = {asset.asset_id: asset for asset in custom_assets}
        merged_final: list[AssetDefinition] = [
            asset for asset in base_manifest.assets if asset.asset_id not in custom_by_id
        ]
        merged_final.extend(custom_assets)
        return base_manifest.model_copy(update={"assets": merged_final})

    def _rotation_prefs_path(self, character_id: str) -> Path:
        char_dir = self._character_dir(character_id)
        return CharacterPackLoader.safe_resolve_path(char_dir, "rotation_prefs.json")

    def load_rotation_prefs(self, character_id: str) -> RotationPrefs:
        """Load per-character auto-discovery preferences, defaulting to enabled."""
        safe_char_id = validate_safe_identifier(character_id, "character_id")
        prefs_path = self._rotation_prefs_path(safe_char_id)
        with _MANIFEST_WRITE_LOCK:
            if not prefs_path.is_file():
                return RotationPrefs(
                    character_id=safe_char_id,
                    auto_rotate_all=True,
                    paused_emotions=[],
                )
            try:
                raw = json.loads(prefs_path.read_text(encoding="utf-8"))
                parsed = RotationPrefs.model_validate(raw)
                normalized = sorted(
                    {item.strip().lower() for item in parsed.paused_emotions if item.strip()}
                )
                return RotationPrefs(
                    character_id=safe_char_id,
                    auto_rotate_all=bool(parsed.auto_rotate_all),
                    paused_emotions=normalized,
                )
            except (OSError, ValueError) as exc:
                logger.warning("Ignoring corrupt rotation_prefs for '%s': %s", safe_char_id, exc)
                return RotationPrefs(
                    character_id=safe_char_id,
                    auto_rotate_all=True,
                    paused_emotions=[],
                )

    def save_rotation_prefs(
        self,
        character_id: str,
        *,
        auto_rotate_all: bool | None = None,
        paused_emotions: list[str] | None = None,
    ) -> RotationPrefs:
        """Atomically update and persist per-character auto-discovery preferences."""
        safe_char_id = validate_safe_identifier(character_id, "character_id")
        prefs_path = self._rotation_prefs_path(safe_char_id)
        with _MANIFEST_WRITE_LOCK:
            current = RotationPrefs(
                character_id=safe_char_id,
                auto_rotate_all=True,
                paused_emotions=[],
            )
            if prefs_path.is_file():
                try:
                    raw = json.loads(prefs_path.read_text(encoding="utf-8"))
                    current = RotationPrefs.model_validate(raw)
                except (OSError, ValueError):
                    pass

            next_all = current.auto_rotate_all if auto_rotate_all is None else bool(auto_rotate_all)
            next_paused_raw = (
                current.paused_emotions if paused_emotions is None else paused_emotions
            )
            next_paused = sorted(
                {item.strip().lower() for item in next_paused_raw if item.strip()}
            )
            updated = RotationPrefs(
                character_id=safe_char_id,
                auto_rotate_all=next_all,
                paused_emotions=next_paused,
            )
            _atomic_write_bytes(
                prefs_path,
                json.dumps(updated.model_dump(mode="json"), indent=2).encode("utf-8"),
            )
            return updated

    def is_emotion_auto_discovery_enabled(self, character_id: str, emotion: str) -> bool:
        """Return True iff background auto-discovery/rotation is enabled for `(character_id, emotion)`."""
        return self.load_rotation_prefs(character_id).is_emotion_enabled(emotion)

    def avatar_path(self, character_id: str) -> Path:
        """Return the safe path for a character's custom avatar WebP file."""
        safe_char_id = validate_safe_identifier(character_id, "character_id")
        char_dir = self._character_dir(safe_char_id)
        return CharacterPackLoader.safe_resolve_path(char_dir, AVATAR_FILENAME)

    def resolve_custom_avatar_file(self, character_id: str) -> Path | None:
        """Return the validated custom avatar path if present, otherwise None."""
        try:
            target = self.avatar_path(character_id)
        except ValueError:
            return None
        if not target.is_file():
            return None
        if not CharacterPackLoader.validate_image_file(target):
            return None
        return target

    def has_custom_avatar(self, character_id: str) -> bool:
        """Return True iff a valid custom avatar exists for `character_id`."""
        return self.resolve_custom_avatar_file(character_id) is not None

    def save_custom_avatar(self, character_id: str, raw_bytes: bytes) -> Path:
        """Validate, orient, resize (<=512px), strip EXIF, and atomically save `avatar.webp`."""
        safe_char_id = validate_safe_identifier(character_id, "character_id")
        if len(raw_bytes) > MAX_AVATAR_UPLOAD_BYTES:
            raise ValueError("avatar_too_large")
        if not raw_bytes:
            raise ValueError("invalid_avatar_image")

        try:
            with Image.open(io.BytesIO(raw_bytes)) as raw_img:
                if (
                    raw_img.width <= 0
                    or raw_img.height <= 0
                    or (raw_img.width * raw_img.height) > MAX_AVATAR_PIXELS
                ):
                    raise ValueError("invalid_avatar_image")
                img = ImageOps.exif_transpose(raw_img)
                if img.width <= 0 or img.height <= 0:
                    raise ValueError("invalid_avatar_image")
                has_alpha = img.mode in ("RGBA", "LA") or (
                    img.mode == "P" and "transparency" in img.info
                )
                converted = img.convert("RGBA" if has_alpha else "RGB")
                converted.thumbnail(
                    (AVATAR_MAX_DIMENSION, AVATAR_MAX_DIMENSION),
                    Image.Resampling.LANCZOS,
                )
                out = io.BytesIO()
                converted.save(out, format="WEBP", quality=88, method=6)
                webp_bytes = out.getvalue()
        except (UnidentifiedImageError, Image.DecompressionBombError, OSError, ValueError) as exc:
            if str(exc) == "avatar_too_large":
                raise
            raise ValueError("invalid_avatar_image") from exc

        target = self.avatar_path(safe_char_id)
        with _MANIFEST_WRITE_LOCK:
            _atomic_write_bytes(target, webp_bytes)
            if not CharacterPackLoader.validate_image_file(target):
                target.unlink(missing_ok=True)
                raise ValueError("invalid_avatar_image")
        return target

    def delete_custom_avatar(self, character_id: str) -> bool:
        """Remove the custom avatar file for `character_id` (idempotent)."""
        target = self.avatar_path(character_id)
        with _MANIFEST_WRITE_LOCK:
            existed = target.is_file()
            target.unlink(missing_ok=True)
            return existed
