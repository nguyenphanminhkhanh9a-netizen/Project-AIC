"""Multi-source Character Songbook storage & security validation (PR #61)."""

from __future__ import annotations

import json
import logging
import os
import re
import tempfile
import threading
from dataclasses import dataclass
from pathlib import Path
from typing import Any
from uuid import uuid4

import aiosqlite
from pydantic import ValidationError

from app.domain.songbook import (
    SongbookSettings,
    SongbookSettingsUpdate,
    SongEntry,
    SongKind,
    SongLyricLine,
    SongSource,
)
from app.storage.character_pack import CharacterPackLoader
from app.storage.custom_asset_store import CustomAssetStore
from app.storage.repositories import AppSettingRepository
from app.storage.vn_pack_loader import get_configured_vn_pack_path

logger = logging.getLogger(__name__)

ALLOWED_SONG_EXTENSIONS: frozenset[str] = frozenset({".mp3", ".wav", ".ogg", ".flac"})
EXTENSION_MIME_MAP: dict[str, str] = {
    ".mp3": "audio/mpeg",
    ".wav": "audio/wav",
    ".ogg": "audio/ogg",
    ".flac": "audio/flac",
}
MAX_SONG_UPLOAD_BYTES = 25 * 1024 * 1024
SONGBOOK_SETTINGS_PREFIX = "songbook_settings:"

_SAFE_ID_RE = re.compile(r"^[a-z0-9][a-z0-9_-]{0,63}$")
_HUMMING_STEM_TOKENS = ("hum", "humming", "ngan_nga", "ngam_nga", "ngan-nga", "ngam-nga")


class SongbookError(RuntimeError):
    """Structured error raised during songbook validation, upload, or deletion."""

    def __init__(self, error_code: str, message: str, *, status_code: int = 400) -> None:
        self.error_code = error_code
        self.message = message
        self.status_code = status_code
        super().__init__(message)


@dataclass(frozen=True)
class ResolvedSongRecord:
    """Internal pairing of public `SongEntry` and validated local audio `Path`."""

    entry: SongEntry
    file_path: Path


def validate_safe_identifier(value: str, label: str = "identifier") -> str:
    """Validate `character_id` / `song_id` strictly against traversal & injection."""
    clean = value.strip() if isinstance(value, str) else ""
    if not clean or "\x00" in clean or not _SAFE_ID_RE.match(clean):
        raise SongbookError(
            f"invalid_{label}",
            f"Mã {label} không hợp lệ.",
            status_code=400,
        )
    return clean


def validate_audio_magic_bytes(data: bytes, suffix: str) -> bool:
    """Verify real container magic bytes for `.mp3`, `.wav`, `.ogg`, and `.flac`."""
    ext = suffix.lower()
    if ext == ".wav":
        return len(data) >= 12 and data[:4] == b"RIFF" and data[8:12] == b"WAVE"
    if ext == ".ogg":
        return len(data) >= 4 and data[:4] == b"OggS"
    if ext == ".flac":
        return len(data) >= 4 and data[:4] == b"fLaC"
    if ext == ".mp3":
        if len(data) >= 3 and data[:3] == b"ID3":
            return True
        return len(data) >= 2 and data[0] == 0xFF and (data[1] & 0xE0) == 0xE0
    return False


def _read_magic_header(file_path: Path) -> bytes:
    with file_path.open("rb") as fh:
        return fh.read(16)


def _slugify_song_id(stem: str, existing_ids: set[str]) -> str:
    raw = re.sub(r"[^a-z0-9_-]+", "_", stem.lower()).strip("_-")
    if not raw or not raw[0].isalnum():
        raw = f"song_{uuid4().hex[:8]}"
    base = raw[:56]
    candidate = base
    suffix_num = 2
    while candidate in existing_ids:
        candidate = f"{base[:50]}_{suffix_num}"
        suffix_num += 1
    return candidate


def _infer_kind_and_moods(stem: str) -> tuple[SongKind, list[str]]:
    lowered = stem.lower()
    if any(tok in lowered for tok in _HUMMING_STEM_TOKENS):
        return "humming", ["calm", "comforting"]
    return "full_song", ["happy", "gentle"]


def _songbook_settings_key(character_id: str) -> str:
    return f"{SONGBOOK_SETTINGS_PREFIX}{character_id}"


class SongbookStore:
    """Reads multi-source character songs and manages uploaded songs & settings."""

    def __init__(self, *, custom_root: Path | None = None) -> None:
        self._custom_root = custom_root
        self._io_lock = threading.Lock()

    def _uploaded_songs_dir(self, character_id: str) -> Path:
        root = self._custom_root if self._custom_root is not None else CustomAssetStore().root_dir
        char_dir = CharacterPackLoader.safe_resolve_path(root, character_id)
        return CharacterPackLoader.safe_resolve_path(char_dir, "songs")

    def _scan_source_dir(
        self,
        source_dir: Path,
        source: SongSource,
        seen_ids: set[str],
    ) -> list[ResolvedSongRecord]:
        if not source_dir.is_dir():
            return []

        records: list[ResolvedSongRecord] = []
        referenced_files: set[Path] = set()
        manifest_path = source_dir / "songbook.json"

        if manifest_path.is_file():
            try:
                raw_manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
            except (OSError, ValueError) as exc:
                logger.warning("Skipping invalid songbook.json (%s)", type(exc).__name__)
                raw_manifest = None

            raw_items = (
                raw_manifest.get("songs", [])
                if isinstance(raw_manifest, dict)
                else raw_manifest
                if isinstance(raw_manifest, list)
                else []
            )
            for item in raw_items:
                if not isinstance(item, dict):
                    continue
                raw_id = str(item.get("id", "")).strip()
                raw_audio_path = str(item.get("audio_path", "")).strip()
                if not raw_id or not raw_audio_path or not _SAFE_ID_RE.match(raw_id):
                    continue
                if raw_id in seen_ids:
                    continue
                try:
                    audio_file = CharacterPackLoader.safe_resolve_path(source_dir, raw_audio_path)
                except ValueError:
                    logger.warning("Blocked unsafe song path in songbook.json for id=%s", raw_id)
                    continue
                suffix = audio_file.suffix.lower()
                if suffix not in ALLOWED_SONG_EXTENSIONS or not audio_file.is_file():
                    continue
                try:
                    header = _read_magic_header(audio_file)
                    if not validate_audio_magic_bytes(header, suffix):
                        continue
                    size_bytes = audio_file.stat().st_size
                except OSError:
                    continue

                raw_kind = str(item.get("kind", "full_song")).strip()
                kind: SongKind = "humming" if raw_kind == "humming" else "full_song"
                title = str(item.get("title", "")).strip() or audio_file.stem
                aliases = [
                    str(a).strip()
                    for a in (item.get("aliases") or [])
                    if isinstance(a, str) and a.strip()
                ]
                moods = [
                    str(m).strip().lower()
                    for m in (item.get("moods") or [])
                    if isinstance(m, str) and m.strip()
                ]
                if not moods:
                    moods = ["calm", "comforting"] if kind == "humming" else ["happy", "gentle"]

                lyrics: list[SongLyricLine] = []
                for raw_line in item.get("lyrics") or []:
                    if isinstance(raw_line, dict):
                        try:
                            lyrics.append(SongLyricLine.model_validate(raw_line))
                        except ValidationError:
                            continue

                entry = SongEntry(
                    id=raw_id,
                    title=title,
                    aliases=aliases,
                    kind=kind,
                    moods=moods,
                    source=source,
                    mime_type=EXTENSION_MIME_MAP[suffix],
                    file_size_bytes=size_bytes,
                    lyrics=lyrics,
                )
                seen_ids.add(raw_id)
                referenced_files.add(audio_file.resolve())
                records.append(ResolvedSongRecord(entry=entry, file_path=audio_file))

        # Auto-discover loose audio files directly inside `source_dir`
        try:
            dir_entries = sorted(source_dir.iterdir(), key=lambda p: p.name.lower())
        except OSError:
            dir_entries = []

        for file_path in dir_entries:
            if not file_path.is_file():
                continue
            resolved_file = file_path.resolve()
            if resolved_file in referenced_files:
                continue
            suffix = file_path.suffix.lower()
            if suffix not in ALLOWED_SONG_EXTENSIONS:
                continue
            try:
                header = _read_magic_header(file_path)
                if not validate_audio_magic_bytes(header, suffix):
                    continue
                size_bytes = file_path.stat().st_size
            except OSError:
                continue

            song_id = _slugify_song_id(file_path.stem, seen_ids)
            kind, moods = _infer_kind_and_moods(file_path.stem)
            title = file_path.stem.replace("_", " ").replace("-", " ").strip() or song_id
            entry = SongEntry(
                id=song_id,
                title=title,
                aliases=[],
                kind=kind,
                moods=moods,
                source=source,
                mime_type=EXTENSION_MIME_MAP[suffix],
                file_size_bytes=size_bytes,
                lyrics=[],
            )
            seen_ids.add(song_id)
            records.append(ResolvedSongRecord(entry=entry, file_path=file_path))

        return records

    async def list_songs_with_paths(
        self,
        conn: aiosqlite.Connection,
        character_id: str,
        *,
        characters_dir: Path | None = None,
    ) -> list[ResolvedSongRecord]:
        """List all valid songs across uploaded, VN pack, and built-in sources."""
        clean_id = validate_safe_identifier(character_id, "character_id")
        seen_ids: set[str] = set()
        results: list[ResolvedSongRecord] = []

        # 1. Uploaded songs (read/write)
        results.extend(
            self._scan_source_dir(self._uploaded_songs_dir(clean_id), "uploaded", seen_ids)
        )

        # 2. External VN pack songs (read-only)
        vn_pack_root = await get_configured_vn_pack_path(conn, clean_id)
        if vn_pack_root is not None:
            try:
                vn_songs_dir = CharacterPackLoader.safe_resolve_path(vn_pack_root, "songs")
                results.extend(self._scan_source_dir(vn_songs_dir, "vn_pack", seen_ids))
            except ValueError:
                pass

        # 3. Built-in character pack songs (read-only)
        if characters_dir is not None:
            try:
                char_dir = CharacterPackLoader.safe_resolve_path(characters_dir, clean_id)
                builtin_songs_dir = CharacterPackLoader.safe_resolve_path(char_dir, "songs")
                results.extend(self._scan_source_dir(builtin_songs_dir, "builtin", seen_ids))
            except ValueError:
                pass

        return results

    async def list_songs(
        self,
        conn: aiosqlite.Connection,
        character_id: str,
        *,
        characters_dir: Path | None = None,
    ) -> list[SongEntry]:
        """Return sanitized public `SongEntry` list for `character_id`."""
        records = await self.list_songs_with_paths(
            conn, character_id, characters_dir=characters_dir
        )
        return [r.entry for r in records]

    async def resolve_song_file(
        self,
        conn: aiosqlite.Connection,
        character_id: str,
        song_id: str,
        *,
        characters_dir: Path | None = None,
    ) -> ResolvedSongRecord:
        """Resolve a single song entry and its safe on-disk audio path."""
        clean_char_id = validate_safe_identifier(character_id, "character_id")
        clean_song_id = validate_safe_identifier(song_id, "song_id")
        records = await self.list_songs_with_paths(
            conn, clean_char_id, characters_dir=characters_dir
        )
        for rec in records:
            if rec.entry.id == clean_song_id:
                return rec
        raise SongbookError(
            "song_not_found",
            f"Không tìm thấy bài hát '{clean_song_id}'.",
            status_code=404,
        )

    def save_uploaded_song(
        self,
        character_id: str,
        *,
        filename: str,
        data: bytes,
        title: str,
        kind: SongKind = "full_song",
        aliases: list[str] | None = None,
        moods: list[str] | None = None,
    ) -> SongEntry:
        """Validate magic bytes & size, write atomically, and register in `songbook.json`."""
        clean_char_id = validate_safe_identifier(character_id, "character_id")
        if len(data) == 0:
            raise SongbookError("invalid_audio_file", "Tệp âm thanh trống.", status_code=400)
        if len(data) > MAX_SONG_UPLOAD_BYTES:
            raise SongbookError(
                "song_too_large",
                "Tệp âm thanh vượt quá giới hạn tối đa 25 MB.",
                status_code=413,
            )

        clean_name = Path(filename or "").name
        suffix = Path(clean_name).suffix.lower()
        if suffix not in ALLOWED_SONG_EXTENSIONS:
            raise SongbookError(
                "invalid_audio_file",
                "Chỉ hỗ trợ tệp âm thanh định dạng .mp3, .wav, .ogg hoặc .flac.",
                status_code=400,
            )
        if not validate_audio_magic_bytes(data, suffix):
            raise SongbookError(
                "invalid_audio_file",
                "Nội dung tệp âm thanh không khớp định dạng hợp lệ.",
                status_code=400,
            )

        songs_dir = self._uploaded_songs_dir(clean_char_id)
        songs_dir.mkdir(parents=True, exist_ok=True)
        manifest_path = songs_dir / "songbook.json"

        with self._io_lock:
            existing_items: list[dict[str, Any]] = []
            existing_ids: set[str] = set()
            if manifest_path.is_file():
                try:
                    raw_manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
                    raw_list = (
                        raw_manifest.get("songs", [])
                        if isinstance(raw_manifest, dict)
                        else raw_manifest
                        if isinstance(raw_manifest, list)
                        else []
                    )
                    for item in raw_list:
                        if isinstance(item, dict) and isinstance(item.get("id"), str):
                            existing_items.append(item)
                            existing_ids.add(item["id"])
                except (OSError, ValueError):
                    existing_items = []

            clean_title = title.strip()[:120] or Path(clean_name).stem or "Untitled"
            song_id = _slugify_song_id(f"{clean_title}_{uuid4().hex[:6]}", existing_ids)
            stored_filename = f"{song_id}{suffix}"
            dest_audio_path = CharacterPackLoader.safe_resolve_path(songs_dir, stored_filename)

            # Atomic write for audio bytes
            tmp_fd, tmp_name = tempfile.mkstemp(dir=songs_dir, prefix=".song_", suffix=".part")
            tmp_path = Path(tmp_name)
            try:
                with os.fdopen(tmp_fd, "wb") as fh:
                    fh.write(data)
                os.replace(tmp_path, dest_audio_path)
            except Exception:
                tmp_path.unlink(missing_ok=True)
                raise

            norm_aliases = [a.strip()[:80] for a in (aliases or []) if a.strip()]
            norm_moods = [m.strip().lower()[:32] for m in (moods or []) if m.strip()]
            if not norm_moods:
                norm_moods = ["calm", "comforting"] if kind == "humming" else ["happy", "gentle"]

            new_item: dict[str, Any] = {
                "id": song_id,
                "title": clean_title,
                "aliases": norm_aliases,
                "kind": kind,
                "moods": norm_moods,
                "audio_path": stored_filename,
                "lyrics": [],
            }
            existing_items.append(new_item)

            manifest_tmp_fd, manifest_tmp_name = tempfile.mkstemp(
                dir=songs_dir, prefix=".songbook_", suffix=".json.part"
            )
            manifest_tmp_path = Path(manifest_tmp_name)
            try:
                with os.fdopen(manifest_tmp_fd, "w", encoding="utf-8") as fh:
                    json.dump({"schema_version": "1.0", "songs": existing_items}, fh, ensure_ascii=False, indent=2)
                os.replace(manifest_tmp_path, manifest_path)
            except Exception:
                manifest_tmp_path.unlink(missing_ok=True)
                raise

        return SongEntry(
            id=song_id,
            title=clean_title,
            aliases=norm_aliases,
            kind=kind,
            moods=norm_moods,
            source="uploaded",
            mime_type=EXTENSION_MIME_MAP[suffix],
            file_size_bytes=len(data),
            lyrics=[],
        )

    async def delete_uploaded_song(
        self,
        conn: aiosqlite.Connection,
        character_id: str,
        song_id: str,
        *,
        characters_dir: Path | None = None,
    ) -> None:
        """Delete an uploaded song; reject read-only `vn_pack` or `builtin` entries."""
        rec = await self.resolve_song_file(
            conn, character_id, song_id, characters_dir=characters_dir
        )
        if rec.entry.source != "uploaded":
            raise SongbookError(
                "readonly_song_source",
                "Không thể xóa bài hát thuộc gói VN Pack hoặc mặc định.",
                status_code=400,
            )

        clean_char_id = validate_safe_identifier(character_id, "character_id")
        songs_dir = self._uploaded_songs_dir(clean_char_id)
        manifest_path = songs_dir / "songbook.json"

        with self._io_lock:
            rec.file_path.unlink(missing_ok=True)
            if manifest_path.is_file():
                try:
                    raw_manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
                    raw_list = (
                        raw_manifest.get("songs", [])
                        if isinstance(raw_manifest, dict)
                        else raw_manifest
                        if isinstance(raw_manifest, list)
                        else []
                    )
                    kept = [
                        item
                        for item in raw_list
                        if isinstance(item, dict) and item.get("id") != rec.entry.id
                    ]
                    manifest_tmp_fd, manifest_tmp_name = tempfile.mkstemp(
                        dir=songs_dir, prefix=".songbook_", suffix=".json.part"
                    )
                    manifest_tmp_path = Path(manifest_tmp_name)
                    try:
                        with os.fdopen(manifest_tmp_fd, "w", encoding="utf-8") as fh:
                            json.dump({"schema_version": "1.0", "songs": kept}, fh, ensure_ascii=False, indent=2)
                        os.replace(manifest_tmp_path, manifest_path)
                    except Exception:
                        manifest_tmp_path.unlink(missing_ok=True)
                        raise
                except (OSError, ValueError):
                    pass

    async def get_settings(
        self,
        conn: aiosqlite.Connection,
        character_id: str,
    ) -> SongbookSettings:
        """Load per-character `SongbookSettings` from `app_settings`."""
        clean_id = validate_safe_identifier(character_id, "character_id")
        raw = await AppSettingRepository(conn).get(_songbook_settings_key(clean_id))
        if not raw or not raw.strip():
            return SongbookSettings()
        try:
            return SongbookSettings.model_validate_json(raw)
        except (ValidationError, ValueError):
            return SongbookSettings()

    async def update_settings(
        self,
        conn: aiosqlite.Connection,
        character_id: str,
        patch: SongbookSettingsUpdate,
        *,
        commit: bool = True,
    ) -> SongbookSettings:
        """Persist updated per-character `SongbookSettings` in `app_settings`."""
        clean_id = validate_safe_identifier(character_id, "character_id")
        current = await self.get_settings(conn, clean_id)
        updates = patch.model_dump(exclude_none=True)
        updated = current.model_copy(update=updates)
        await AppSettingRepository(conn).set(
            _songbook_settings_key(clean_id),
            updated.model_dump_json(),
            commit=commit,
        )
        return updated
