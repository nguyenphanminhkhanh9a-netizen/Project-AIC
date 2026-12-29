"""Ambient background music & nature sound storage (built-in + user-uploaded).

Stores user-imported tracks under `data/ambient_bgm/` (or `AIC_CUSTOM_AMBIENT_BGM_DIR`)
with strict extension/magic-byte validation, atomic file/manifest writes, path-traversal
protection, and read-only enforcement for bundled built-in tracks.
"""

from __future__ import annotations

import json
import logging
import math
import os
import re
import shutil
import threading
import uuid
import wave
from datetime import UTC, datetime
from pathlib import Path
from tempfile import NamedTemporaryFile
from typing import Literal

from pydantic import BaseModel, Field, ValidationError

from app.core import config as app_config
from app.storage.songbook_store import validate_audio_magic_bytes

logger = logging.getLogger(__name__)

_SAFE_ID_RE = re.compile(r"^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$")
_CONTROL_STRIP_RE = re.compile(r"[\x00-\x1f\x7f]+")

MAX_BGM_BYTES = 50 * 1024 * 1024  # 50 MiB
MAX_CUSTOM_BGM_TRACKS = 30
_ALLOWED_EXT_MIME: dict[str, str] = {
    ".ogg": "audio/ogg",
    ".mp3": "audio/mpeg",
    ".wav": "audio/wav",
    ".flac": "audio/flac",
}

AmbientBgmKind = Literal["music", "nature"]
AmbientBgmPlayMode = Literal["loop_one", "sequence"]


class AmbientBgmStoreError(Exception):
    """Base error for ambient BGM storage operations with language-neutral `error_code`."""

    def __init__(self, error_code: str, message: str) -> None:
        self.error_code = error_code
        self.message = message
        super().__init__(message)


class AmbientBgmValidationError(AmbientBgmStoreError):
    """Raised when input format, metadata, or identifier is invalid (HTTP 400)."""

    def __init__(self, message: str, *, error_code: str = "invalid_audio_format") -> None:
        super().__init__(error_code, message)


class AmbientBgmLimitExceededError(AmbientBgmStoreError):
    """Raised when max custom ambient BGM track count is reached (HTTP 400)."""

    def __init__(self, message: str) -> None:
        super().__init__("track_limit_exceeded", message)


class AmbientBgmPayloadTooLargeError(AmbientBgmStoreError):
    """Raised when uploaded file exceeds MAX_BGM_BYTES (HTTP 413)."""

    def __init__(self, message: str) -> None:
        super().__init__("payload_too_large", message)


class AmbientBgmReadOnlyError(AmbientBgmStoreError):
    """Raised when attempting to modify or delete a built-in track (HTTP 403)."""

    def __init__(self, message: str) -> None:
        super().__init__("track_read_only", message)


class AmbientBgmNotFoundError(AmbientBgmStoreError):
    """Raised when requested track does not exist (HTTP 404)."""

    def __init__(self, message: str) -> None:
        super().__init__("track_not_found", message)


class AmbientBgmTrack(BaseModel):
    """Public metadata for one built-in or user-uploaded ambient BGM track."""

    track_id: str
    title: str = Field(min_length=1, max_length=60)
    subtitle: str = ""
    kind: AmbientBgmKind = "music"
    mime_type: str
    file_name: str
    duration_s: float | None = Field(default=None, gt=0.0, le=86400.0, allow_inf_nan=False)
    file_size_bytes: int = Field(default=0, ge=0)
    is_builtin: bool = False
    created_at: str | None = None


class AmbientBgmListResponse(BaseModel):
    """Response schema for GET /api/v1/ambient-bgm."""

    tracks: list[AmbientBgmTrack] = Field(default_factory=list)


class AmbientBgmPreference(BaseModel):
    """Persisted ambient BGM preference stored in SQLite `app_settings`."""

    active_track_id: str | None = None
    volume: float = Field(default=0.35, ge=0.0, le=1.0, allow_inf_nan=False)
    play_mode: AmbientBgmPlayMode = "loop_one"
    auto_resume: bool = True
    has_saved_preference: bool = False


class AmbientBgmPreferenceUpdate(BaseModel):
    """Partial update schema for PUT /api/v1/ambient-bgm/preference."""

    active_track_id: str | None = None
    volume: float | None = Field(default=None, ge=0.0, le=1.0, allow_inf_nan=False)
    play_mode: AmbientBgmPlayMode | None = None
    auto_resume: bool | None = None


class AmbientBgmTrackUpdate(BaseModel):
    """Partial update schema for PATCH /api/v1/ambient-bgm/{track_id}."""

    title: str | None = None
    kind: AmbientBgmKind | None = None


class _AmbientBgmManifestFile(BaseModel):
    """Internal manifest schema stored at `ambient_bgm/manifest.json`."""

    schema_version: str = "1.0"
    tracks: list[AmbientBgmTrack] = Field(default_factory=list)


def validate_safe_track_id(value: str) -> str:
    """Reject empty, oversized, or path-traversal track IDs."""
    if not isinstance(value, str) or not _SAFE_ID_RE.match(value):
        raise AmbientBgmValidationError("Invalid track_id.", error_code="invalid_track_id")
    return value


def sanitize_track_title(raw_title: str | None, fallback_filename: str | None = None) -> str:
    """Normalize a track title to 1..60 clean characters."""
    candidate = (raw_title or "").strip()
    if not candidate and fallback_filename:
        stem = Path(fallback_filename).stem
        candidate = re.sub(r"[_-]+", " ", stem).strip()
    candidate = _CONTROL_STRIP_RE.sub("", candidate).strip()
    candidate = re.sub(r"\s+", " ", candidate)
    if not candidate:
        candidate = "Untitled track"
    return candidate[:60]


def resolve_custom_ambient_bgm_dir() -> Path:
    """Resolve runtime directory for user-uploaded ambient BGM tracks."""
    configured = app_config.settings.custom_ambient_bgm_dir
    if configured:
        return Path(configured)
    db_path = app_config.settings.database_path
    if db_path and db_path != ":memory:":
        return Path(db_path).parent / "ambient_bgm"
    return Path("data/ambient_bgm")


def resolve_builtin_ambient_bgm_dir() -> Path:
    """Resolve packaged read-only directory for bundled built-in ambient BGM tracks."""
    return Path(__file__).resolve().parents[1] / "resources" / "ambient_bgm"


def _probe_wav_duration(file_path: Path) -> float | None:
    try:
        with wave.open(str(file_path), "rb") as wf:
            frames = wf.getnframes()
            rate = wf.getframerate()
            if rate > 0 and frames > 0:
                dur = round(frames / float(rate), 2)
                if math.isfinite(dur) and 0.0 < dur <= 86400.0:
                    return dur
    except (OSError, wave.Error, EOFError):
        return None
    return None


def _atomic_write_bytes(target_path: Path, data: bytes) -> None:
    """Write bytes atomically via sibling temp file + fsync + os.replace."""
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


def _atomic_copy_file(source_path: Path, target_path: Path) -> None:
    """Copy a file atomically via sibling temp file + fsync + os.replace."""
    target_path.parent.mkdir(parents=True, exist_ok=True)
    tmp_path: Path | None = None
    try:
        with (
            open(source_path, "rb") as src,
            NamedTemporaryFile(
                mode="wb",
                dir=target_path.parent,
                prefix=f".{target_path.name}.",
                suffix=".tmp",
                delete=False,
            ) as tmp_file,
        ):
            shutil.copyfileobj(src, tmp_file, length=64 * 1024)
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


class AmbientBgmStore:
    """Thread-safe local storage manager for built-in and user-uploaded ambient BGM tracks."""

    def __init__(
        self,
        custom_root: Path | None = None,
        *,
        builtin_dir: Path | None = None,
        include_builtins: bool | None = None,
    ) -> None:
        self._custom_root = custom_root
        self._builtin_dir = builtin_dir
        if include_builtins is None:
            self._include_builtins = (custom_root is None) or (builtin_dir is not None)
        else:
            self._include_builtins = include_builtins
        self._lock = threading.Lock()

    @property
    def root_dir(self) -> Path:
        return (
            self._custom_root
            if self._custom_root is not None
            else resolve_custom_ambient_bgm_dir()
        )

    @property
    def builtin_dir(self) -> Path:
        return (
            self._builtin_dir
            if self._builtin_dir is not None
            else resolve_builtin_ambient_bgm_dir()
        )

    def _safe_resolve_under(self, base_dir: Path, *parts: str) -> Path:
        root_resolved = base_dir.resolve()
        candidate = (root_resolved.joinpath(*parts)).resolve()
        if not candidate.is_relative_to(root_resolved):
            raise AmbientBgmValidationError("Invalid audio path.", error_code="invalid_track_id")
        return candidate

    def _manifest_path(self) -> Path:
        return self._safe_resolve_under(self.root_dir, "manifest.json")

    def _read_builtin_tracks_locked(self) -> list[AmbientBgmTrack]:
        if not self._include_builtins:
            return []
        try:
            manifest_path = self._safe_resolve_under(self.builtin_dir, "manifest.json")
            if not manifest_path.is_file():
                return []
            raw = json.loads(manifest_path.read_text(encoding="utf-8"))
            parsed = _AmbientBgmManifestFile.model_validate(raw)
        except (
            OSError,
            json.JSONDecodeError,
            ValidationError,
            ValueError,
            AmbientBgmValidationError,
        ):
            logger.warning("Failed to read built-in ambient BGM manifest at %s.", self.builtin_dir)
            return []

        entries: list[AmbientBgmTrack] = []
        for entry in parsed.tracks:
            try:
                validate_safe_track_id(entry.track_id)
            except AmbientBgmValidationError:
                logger.warning("Skipping invalid built-in track_id: %r", entry.track_id)
                continue
            entries.append(entry.model_copy(update={"is_builtin": True}))
        return entries

    def _read_custom_manifest_locked(self) -> _AmbientBgmManifestFile:
        manifest_path = self._manifest_path()
        if not manifest_path.is_file():
            return _AmbientBgmManifestFile()
        try:
            raw = json.loads(manifest_path.read_text(encoding="utf-8"))
            return _AmbientBgmManifestFile.model_validate(raw)
        except (OSError, json.JSONDecodeError, ValidationError, ValueError):
            logger.warning(
                "Corrupt ambient BGM manifest at %s; returning empty list.",
                manifest_path,
            )
            return _AmbientBgmManifestFile()

    def _write_custom_manifest_locked(self, manifest: _AmbientBgmManifestFile) -> None:
        payload = json.dumps(
            manifest.model_dump(mode="json"),
            ensure_ascii=False,
            indent=2,
        ).encode("utf-8")
        _atomic_write_bytes(self._manifest_path(), payload)

    def list_tracks(self) -> list[AmbientBgmTrack]:
        """Return built-in tracks (manifest order) followed by user-uploaded tracks."""
        with self._lock:
            builtins = self._read_builtin_tracks_locked()
            custom_manifest = self._read_custom_manifest_locked()
            customs = [
                entry.model_copy(update={"is_builtin": False}) for entry in custom_manifest.tracks
            ]
            return [*builtins, *customs]

    def get_track(self, track_id: str) -> AmbientBgmTrack:
        """Return metadata for a single track ID or raise `AmbientBgmNotFoundError`."""
        clean_id = validate_safe_track_id(track_id)
        with self._lock:
            for entry in self._read_builtin_tracks_locked():
                if entry.track_id == clean_id:
                    return entry
            for entry in self._read_custom_manifest_locked().tracks:
                if entry.track_id == clean_id:
                    return entry.model_copy(update={"is_builtin": False})
        raise AmbientBgmNotFoundError(f"Track '{clean_id}' not found.")

    def resolve_audio_path(self, track_id: str) -> tuple[AmbientBgmTrack, Path]:
        """Validate `track_id` and return `(entry, resolved_audio_path)`."""
        clean_id = validate_safe_track_id(track_id)
        with self._lock:
            for entry in self._read_builtin_tracks_locked():
                if entry.track_id == clean_id:
                    audio_path = self._safe_resolve_under(self.builtin_dir, entry.file_name)
                    if not audio_path.is_file():
                        raise AmbientBgmNotFoundError(f"Audio file missing for '{clean_id}'.")
                    return entry, audio_path
            for entry in self._read_custom_manifest_locked().tracks:
                if entry.track_id == clean_id:
                    audio_path = self._safe_resolve_under(
                        self.root_dir,
                        clean_id,
                        entry.file_name,
                    )
                    if not audio_path.is_file():
                        raise AmbientBgmNotFoundError(f"Audio file missing for '{clean_id}'.")
                    return entry.model_copy(update={"is_builtin": False}), audio_path
        raise AmbientBgmNotFoundError(f"Track '{clean_id}' not found.")

    def save_track_from_file(
        self,
        tmp_path: Path,
        *,
        original_filename: str | None,
        title: str | None = None,
        kind: AmbientBgmKind = "music",
        duration_s: float | None = None,
    ) -> AmbientBgmTrack:
        """Validate and persist a user-uploaded ambient BGM track atomically."""
        if not tmp_path.is_file():
            raise AmbientBgmValidationError("Missing uploaded audio file.")
        file_size = tmp_path.stat().st_size
        if file_size <= 0:
            raise AmbientBgmValidationError("Uploaded audio file is empty.")
        if file_size > MAX_BGM_BYTES:
            raise AmbientBgmPayloadTooLargeError("Audio file exceeds the 50 MB limit.")

        ext = Path(original_filename or "").suffix.lower()
        mime_type = _ALLOWED_EXT_MIME.get(ext)
        if mime_type is None:
            raise AmbientBgmValidationError(
                "Unsupported audio extension. Allowed: .ogg, .mp3, .wav, .flac."
            )

        with tmp_path.open("rb") as fh:
            header = fh.read(64)
        if not validate_audio_magic_bytes(header, ext):
            raise AmbientBgmValidationError("Audio container magic bytes do not match extension.")

        safe_duration: float | None = None
        if duration_s is not None and math.isfinite(duration_s) and 0.0 < duration_s <= 86400.0:
            safe_duration = round(float(duration_s), 2)
        elif ext == ".wav":
            safe_duration = _probe_wav_duration(tmp_path)

        clean_title = sanitize_track_title(title, original_filename)
        track_id = f"bgm_{uuid.uuid4().hex[:12]}"
        stored_file_name = f"audio{ext}"

        with self._lock:
            manifest = self._read_custom_manifest_locked()
            if len(manifest.tracks) >= MAX_CUSTOM_BGM_TRACKS:
                raise AmbientBgmLimitExceededError(
                    f"Maximum custom ambient BGM limit ({MAX_CUSTOM_BGM_TRACKS}) reached."
                )

            target_path = self._safe_resolve_under(self.root_dir, track_id, stored_file_name)
            _atomic_copy_file(tmp_path, target_path)

            entry = AmbientBgmTrack(
                track_id=track_id,
                title=clean_title,
                subtitle="",
                kind=kind,
                mime_type=mime_type,
                file_name=stored_file_name,
                duration_s=safe_duration,
                file_size_bytes=file_size,
                is_builtin=False,
                created_at=datetime.now(UTC).isoformat(),
            )
            manifest.tracks.append(entry)
            self._write_custom_manifest_locked(manifest)
            return entry

    def update_track(self, track_id: str, patch: AmbientBgmTrackUpdate) -> AmbientBgmTrack:
        """Update `title` and/or `kind` on a user-uploaded track (built-in is read-only)."""
        clean_id = validate_safe_track_id(track_id)
        with self._lock:
            if any(b.track_id == clean_id for b in self._read_builtin_tracks_locked()):
                raise AmbientBgmReadOnlyError("Built-in tracks cannot be modified.")

            manifest = self._read_custom_manifest_locked()
            updated_entry: AmbientBgmTrack | None = None
            new_tracks: list[AmbientBgmTrack] = []
            for entry in manifest.tracks:
                if entry.track_id != clean_id:
                    new_tracks.append(entry)
                    continue
                updates: dict[str, object] = {}
                if "title" in patch.model_fields_set and patch.title is not None:
                    updates["title"] = sanitize_track_title(patch.title, entry.file_name)
                if "kind" in patch.model_fields_set and patch.kind is not None:
                    updates["kind"] = patch.kind
                updated_entry = entry.model_copy(update={**updates, "is_builtin": False})
                new_tracks.append(updated_entry)

            if updated_entry is None:
                raise AmbientBgmNotFoundError(f"Track '{clean_id}' not found.")

            manifest.tracks = new_tracks
            self._write_custom_manifest_locked(manifest)
            return updated_entry

    def delete_track(self, track_id: str) -> None:
        """Delete a user-uploaded track and its files (built-in is read-only)."""
        clean_id = validate_safe_track_id(track_id)
        with self._lock:
            if any(b.track_id == clean_id for b in self._read_builtin_tracks_locked()):
                raise AmbientBgmReadOnlyError("Built-in tracks cannot be deleted.")

            manifest = self._read_custom_manifest_locked()
            remaining = [entry for entry in manifest.tracks if entry.track_id != clean_id]
            if len(remaining) == len(manifest.tracks):
                raise AmbientBgmNotFoundError(f"Track '{clean_id}' not found.")

            manifest.tracks = remaining
            self._write_custom_manifest_locked(manifest)

            track_dir = self._safe_resolve_under(self.root_dir, clean_id)
            if track_dir.is_dir():
                shutil.rmtree(track_dir, ignore_errors=True)
