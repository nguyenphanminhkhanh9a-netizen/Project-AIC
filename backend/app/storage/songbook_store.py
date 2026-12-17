"""Local-first storage for Companion Music tracks and per-character settings."""

from __future__ import annotations

import hashlib
import json
import logging
import os
import re
from datetime import UTC, datetime
from pathlib import Path
from uuid import uuid4

import aiosqlite

from app.core.config import settings as app_settings
from app.domain.songbook import (
    MUSIC_MOODS,
    MusicMood,
    MusicMoodSource,
    MusicSource,
    SongbookSettings,
    SongbookSettingsUpdate,
    SongEntry,
    SongEntryUpdate,
)
from app.storage.audio_classifier import (
    analyze_wav_dsp,
    classify_music_mood,
    extract_embedded_audio_metadata,
    sanitize_music_text,
)

_SONGBOOK_SETTINGS_PREFIX = "songbook_settings:"
logger = logging.getLogger("project_aic.storage.songbook_store")
_ALLOWED_AUDIO_EXTENSIONS = frozenset({".wav", ".mp3", ".ogg", ".flac"})
_MAX_SONG_BYTES = 50 * 1024 * 1024  # 50 MiB
_MAX_LOCAL_DIR_SONGS = 200
_HEADER_READ_BYTES = 65536
_TAIL_READ_BYTES = 128
_SAFE_ID_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$")
_MEDIA_TYPE_BY_EXT = {
    ".wav": "audio/wav",
    ".mp3": "audio/mpeg",
    ".ogg": "audio/ogg",
    ".flac": "audio/flac",
}


def validate_safe_identifier(value: str, label: str = "identifier") -> str:
    """Reject path-traversal or malformed IDs."""
    cleaned = value.strip()
    if not cleaned or not _SAFE_ID_RE.fullmatch(cleaned) or ".." in cleaned:
        raise ValueError(f"Invalid {label}.")
    return cleaned


def validate_audio_magic_bytes(data: bytes, ext: str) -> bool:
    """Verify container magic bytes for WAV, MP3, OGG, or FLAC."""
    if len(data) < 4:
        return False
    normalized_ext = ext.lower()
    if normalized_ext == ".wav":
        return len(data) >= 12 and data[:4] == b"RIFF" and data[8:12] == b"WAVE"
    if normalized_ext == ".ogg":
        return data[:4] == b"OggS"
    if normalized_ext == ".flac":
        return data[:4] == b"fLaC"
    if normalized_ext == ".mp3":
        if data[:3] == b"ID3":
            return True
        # MPEG audio frame sync (11 set bits: 0xFF 0xE0..0xFF)
        return data[0] == 0xFF and (data[1] & 0xE0) == 0xE0
    return False


def _clean_title_from_filename(file_name: str) -> str:
    stem = Path(file_name).stem.replace("_", " ").replace("-", " ").strip()
    return sanitize_music_text(stem) or "Bài nhạc"


def _compute_mood_counts(songs: list[SongEntry]) -> dict[MusicMood, int]:
    counts: dict[MusicMood, int] = {mood: 0 for mood in MUSIC_MOODS}
    for song in songs:
        counts[song.mood] = counts.get(song.mood, 0) + 1
    return counts


def _read_bounded_audio_bytes(file_path: Path, ext: str, size: int) -> bytes:
    """Read full WAV (for DSP) or bounded header+tail bytes for MP3/FLAC/OGG."""
    if ext == ".wav":
        return file_path.read_bytes()
    with file_path.open("rb") as fh:
        head = fh.read(_HEADER_READ_BYTES)
        if ext == ".mp3" and size > _HEADER_READ_BYTES + _TAIL_READ_BYTES:
            fh.seek(-_TAIL_READ_BYTES, os.SEEK_END)
            tail = fh.read(_TAIL_READ_BYTES)
            return head + tail
        return head


class SongbookStore:
    """Manages uploaded, local-folder, VN-pack, and built-in companion music."""

    def __init__(
        self,
        *,
        custom_characters_dir: Path | None = None,
        custom_root: Path | None = None,
    ) -> None:
        self._explicit_custom_dir = (
            custom_characters_dir if custom_characters_dir is not None else custom_root
        )
        # Cache keyed by (resolved_path_str, mtime_ns, size) -> (title, artist, duration_s, mood)
        self._scan_cache: dict[
            tuple[str, int, int],
            tuple[str | None, str | None, float | None, MusicMood],
        ] = {}

    @property
    def _custom_characters_dir(self) -> Path:
        if self._explicit_custom_dir is not None:
            return self._explicit_custom_dir
        return Path(app_settings.custom_characters_dir or "data/custom_characters")

    def _character_songs_dir(self, character_id: str) -> Path:
        safe_char = validate_safe_identifier(character_id, "character_id")
        return self._custom_characters_dir / safe_char / "songs"

    def _manifest_path(self, character_id: str) -> Path:
        return self._character_songs_dir(character_id) / "manifest.json"

    def _local_overrides_path(self, character_id: str) -> Path:
        return self._character_songs_dir(character_id) / "local_overrides.json"

    @staticmethod
    def _read_json_dict(path: Path) -> dict[str, object]:
        if not path.is_file():
            return {}
        try:
            raw = json.loads(path.read_text(encoding="utf-8"))
        except (OSError, json.JSONDecodeError, ValueError):
            return {}
        return raw if isinstance(raw, dict) else {}

    def _read_uploaded_manifest(self, character_id: str) -> list[SongEntry]:
        path = self._manifest_path(character_id)
        if not path.is_file():
            return []
        try:
            raw = json.loads(path.read_text(encoding="utf-8"))
        except (OSError, json.JSONDecodeError, ValueError):
            return []
        items = raw.get("songs", []) if isinstance(raw, dict) else raw
        if not isinstance(items, list):
            return []
        songs: list[SongEntry] = []
        for item in items:
            if not isinstance(item, dict):
                continue
            try:
                songs.append(SongEntry.model_validate(item))
            except ValueError as exc:
                logger.debug("Skipping malformed song entry: %s", exc)
        return songs

    def _write_uploaded_manifest(self, character_id: str, songs: list[SongEntry]) -> None:
        songs_dir = self._character_songs_dir(character_id)
        songs_dir.mkdir(parents=True, exist_ok=True)
        payload = {"songs": [song.model_dump(mode="json") for song in songs]}
        tmp_path = songs_dir / f".manifest.{os.getpid()}.tmp"
        tmp_path.write_text(json.dumps(payload, ensure_ascii=False, indent=2), encoding="utf-8")
        tmp_path.replace(self._manifest_path(character_id))

    def _read_local_overrides(self, character_id: str) -> dict[str, dict[str, object]]:
        raw = self._read_json_dict(self._local_overrides_path(character_id))
        result: dict[str, dict[str, object]] = {}
        for k, v in raw.items():
            if isinstance(k, str) and isinstance(v, dict):
                result[k] = v
        return result

    def _write_local_overrides(
        self,
        character_id: str,
        overrides: dict[str, dict[str, object]],
    ) -> None:
        songs_dir = self._character_songs_dir(character_id)
        songs_dir.mkdir(parents=True, exist_ok=True)
        tmp_path = songs_dir / f".local_overrides.{os.getpid()}.tmp"
        tmp_path.write_text(json.dumps(overrides, ensure_ascii=False, indent=2), encoding="utf-8")
        tmp_path.replace(self._local_overrides_path(character_id))

    def _scan_source_dir(
        self,
        directory: Path,
        *,
        source: MusicSource,
        limit: int | None = None,
        overrides: dict[str, dict[str, object]] | None = None,
    ) -> list[tuple[SongEntry, Path]]:
        if not directory.is_dir():
            return []

        results: list[tuple[SongEntry, Path]] = []
        try:
            entries = sorted(directory.iterdir(), key=lambda p: p.name.lower())
        except OSError:
            return []

        for file_path in entries:
            if limit is not None and len(results) >= limit:
                break
            if file_path.is_symlink() or not file_path.is_file():
                continue
            ext = file_path.suffix.lower()
            if ext not in _ALLOWED_AUDIO_EXTENSIONS:
                continue
            try:
                stat = file_path.stat()
                size = stat.st_size
                if size <= 0 or size > _MAX_SONG_BYTES:
                    continue
                resolved_str = str(file_path.resolve())
                cache_key = (resolved_str, stat.st_mtime_ns, size)
                cached = self._scan_cache.get(cache_key)
                if cached is None:
                    audio_bytes = _read_bounded_audio_bytes(file_path, ext, size)
                    if not validate_audio_magic_bytes(audio_bytes, ext):
                        continue
                    embedded = extract_embedded_audio_metadata(audio_bytes, ext)
                    duration_s = embedded.duration_s
                    mood: MusicMood = "chill"
                    if ext == ".wav":
                        dsp = analyze_wav_dsp(audio_bytes)
                        if duration_s is None:
                            duration_s = dsp.duration_s
                        mood = classify_music_mood(
                            bpm=dsp.bpm,
                            rms=dsp.rms,
                            brightness_hz=dsp.brightness_hz,
                            duration_s=duration_s,
                        )
                    cached = (embedded.title, embedded.artist, duration_s, mood)
                    self._scan_cache[cache_key] = cached
            except OSError:
                continue

            embedded_title, embedded_artist, duration_s, mood = cached
            digest = hashlib.sha1(resolved_str.encode("utf-8")).hexdigest()[:12]
            prefix = "local" if source == "local_dir" else ("vn" if source == "vn_pack" else "builtin")
            song_id = f"{prefix}_{digest}"

            mood_source: MusicMoodSource = "auto"
            title = embedded_title or _clean_title_from_filename(file_path.name)
            artist = embedded_artist
            aliases: list[str] = []

            if overrides and song_id in overrides:
                ov = overrides[song_id]
                if isinstance(ov.get("title"), str):
                    cleaned_t = sanitize_music_text(str(ov["title"]))
                    if cleaned_t:
                        title = cleaned_t
                if "artist" in ov:
                    artist = sanitize_music_text(ov["artist"] if isinstance(ov["artist"], str) else None)
                if isinstance(ov.get("mood"), str) and ov["mood"] in MUSIC_MOODS:
                    mood = ov["mood"]  # type: ignore[assignment]
                    mood_source = "user"
                raw_aliases = ov.get("aliases")
                if isinstance(raw_aliases, list):
                    aliases = [
                        cleaned
                        for a in raw_aliases
                        if isinstance(a, str)
                        and (cleaned := sanitize_music_text(a, max_length=80)) is not None
                    ]

            entry = SongEntry(
                id=song_id,
                title=title,
                artist=artist,
                aliases=aliases,
                mood=mood,
                mood_source=mood_source,
                duration_s=duration_s,
                source=source,
                file_name=file_path.name,
            )
            results.append((entry, file_path))

        return results

    @staticmethod
    def compute_mood_counts(songs: list[SongEntry]) -> dict[MusicMood, int]:
        """Return counts per fixed mood."""
        return _compute_mood_counts(songs)

    async def get_settings(
        self,
        conn: aiosqlite.Connection,
        character_id: str,
    ) -> SongbookSettings:
        """Load per-character companion music settings from SQLite `app_settings`."""
        safe_char = validate_safe_identifier(character_id, "character_id")
        key = f"{_SONGBOOK_SETTINGS_PREFIX}{safe_char}"
        async with conn.execute("SELECT value FROM app_settings WHERE key = ?", (key,)) as cursor:
            row = await cursor.fetchone()
        if not row or not row[0]:
            return SongbookSettings()
        try:
            data = json.loads(str(row[0]))
            parsed = SongbookSettings.model_validate(data)
            local_dir = parsed.local_music_dir.strip() if parsed.local_music_dir else None
            folder_name = Path(local_dir).name if local_dir else None
            return parsed.model_copy(
                update={
                    "local_music_dir": local_dir,
                    "has_local_music_dir": bool(local_dir),
                    "local_music_folder_name": folder_name or None,
                }
            )
        except (json.JSONDecodeError, ValueError, TypeError):
            return SongbookSettings()

    async def update_settings(
        self,
        conn: aiosqlite.Connection,
        character_id: str,
        update: SongbookSettingsUpdate,
    ) -> SongbookSettings:
        """Persist updated per-character companion music settings."""
        safe_char = validate_safe_identifier(character_id, "character_id")
        current = await self.get_settings(conn, safe_char)
        patch = update.model_dump(exclude_unset=True)

        if "local_music_dir" in patch:
            raw_dir = patch["local_music_dir"]
            if raw_dir is None or str(raw_dir).strip() == "":
                patch["local_music_dir"] = None
                patch["has_local_music_dir"] = False
                patch["local_music_folder_name"] = None
            else:
                raw_str = str(raw_dir).strip()
                if "\x00" in raw_str:
                    raise ValueError("Đường dẫn thư mục nhạc không hợp lệ.")
                resolved_dir = Path(raw_str).expanduser().resolve()
                if not resolved_dir.is_dir():
                    raise ValueError("Thư mục nhạc cục bộ không tồn tại hoặc không hợp lệ.")
                patch["local_music_dir"] = str(resolved_dir)
                patch["has_local_music_dir"] = True
                patch["local_music_folder_name"] = resolved_dir.name or "Music"

        merged = current.model_copy(update=patch)
        key = f"{_SONGBOOK_SETTINGS_PREFIX}{safe_char}"
        persisted_dict = merged.model_dump(mode="json")
        # Explicitly include local_music_dir in SQLite JSON (excluded from public API JSON).
        persisted_dict["local_music_dir"] = merged.local_music_dir
        serialized = json.dumps(persisted_dict, ensure_ascii=False)
        now_iso = datetime.now(UTC).isoformat()
        await conn.execute(
            """
            INSERT INTO app_settings (key, value, updated_at) VALUES (?, ?, ?)
            ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at
            """,
            (key, serialized, now_iso),
        )
        await conn.commit()
        return merged

    async def list_songs_with_paths(
        self,
        conn: aiosqlite.Connection,
        character_id: str,
        *,
        characters_dir: Path | None = None,
    ) -> list[tuple[SongEntry, Path]]:
        """List all valid playable tracks for `character_id` with resolved disk paths."""
        safe_char = validate_safe_identifier(character_id, "character_id")
        results: list[tuple[SongEntry, Path]] = []
        seen_ids: set[str] = set()

        # 1. Uploaded songs in custom_characters_dir/<id>/songs/
        uploaded_dir = self._character_songs_dir(safe_char)
        for entry in self._read_uploaded_manifest(safe_char):
            try:
                safe_file = validate_safe_identifier(entry.file_name, "file_name")
            except ValueError:
                continue
            file_path = uploaded_dir / safe_file
            if not file_path.is_file():
                continue
            if entry.id not in seen_ids:
                seen_ids.add(entry.id)
                results.append((entry, file_path))

        # 2. Local music folder configured by user (1-level scan, max 200)
        settings = await self.get_settings(conn, safe_char)
        if settings.local_music_dir:
            local_path = Path(settings.local_music_dir)
            if local_path.is_dir():
                overrides = self._read_local_overrides(safe_char)
                for entry, file_path in self._scan_source_dir(
                    local_path,
                    source="local_dir",
                    limit=_MAX_LOCAL_DIR_SONGS,
                    overrides=overrides,
                ):
                    if entry.id not in seen_ids:
                        seen_ids.add(entry.id)
                        results.append((entry, file_path))

        # 3. External VN pack songs (optional)
        vn_pack_key = f"vn_pack_path:{safe_char}"
        async with conn.execute("SELECT value FROM app_settings WHERE key = ?", (vn_pack_key,)) as cursor:
            row = await cursor.fetchone()
        if row and row[0]:
            pack_dir = Path(str(row[0]))
            for entry, file_path in self._scan_source_dir(pack_dir / "songs", source="vn_pack"):
                if entry.id not in seen_ids:
                    seen_ids.add(entry.id)
                    results.append((entry, file_path))

        # 4. Built-in character pack songs (optional)
        if characters_dir is not None:
            builtin_songs_dir = characters_dir / safe_char / "songs"
            for entry, file_path in self._scan_source_dir(builtin_songs_dir, source="builtin"):
                if entry.id not in seen_ids:
                    seen_ids.add(entry.id)
                    results.append((entry, file_path))

        return results

    async def list_songs(
        self,
        conn: aiosqlite.Connection,
        character_id: str,
        *,
        characters_dir: Path | None = None,
    ) -> list[SongEntry]:
        """Return only SongEntry metadata items for `character_id`."""
        pairs = await self.list_songs_with_paths(conn, character_id, characters_dir=characters_dir)
        return [entry for entry, _ in pairs]

    async def resolve_song_audio(
        self,
        conn: aiosqlite.Connection,
        character_id: str,
        song_id: str,
        *,
        characters_dir: Path | None = None,
    ) -> tuple[SongEntry, Path, str]:
        """Resolve `(SongEntry, file_path, media_type)` or raise FileNotFoundError."""
        safe_song_id = validate_safe_identifier(song_id, "song_id")
        pairs = await self.list_songs_with_paths(conn, character_id, characters_dir=characters_dir)
        for entry, file_path in pairs:
            if entry.id == safe_song_id:
                media_type = _MEDIA_TYPE_BY_EXT.get(file_path.suffix.lower(), "application/octet-stream")
                return entry, file_path, media_type
        raise FileNotFoundError(f"Song '{safe_song_id}' not found.")

    async def save_uploaded_song(
        self,
        *,
        character_id: str,
        filename: str,
        audio_bytes: bytes,
        title: str | None = None,
        artist: str | None = None,
        mood: MusicMood | None = None,
        aliases: list[str] | None = None,
        dsp_bpm: float | None = None,
        dsp_rms: float | None = None,
        dsp_brightness_hz: float | None = None,
        dsp_duration_s: float | None = None,
    ) -> SongEntry:
        """Validate, classify by audio DSP/metadata, and store an uploaded track."""
        safe_char = validate_safe_identifier(character_id, "character_id")
        ext = Path(filename).suffix.lower()
        if ext not in _ALLOWED_AUDIO_EXTENSIONS:
            raise ValueError("Định dạng âm thanh không được hỗ trợ (chỉ nhận .wav, .mp3, .ogg, .flac).")
        if len(audio_bytes) == 0:
            raise ValueError("Tệp âm thanh rỗng.")
        if len(audio_bytes) > _MAX_SONG_BYTES:
            raise ValueError("Tệp âm thanh vượt quá giới hạn 50 MB.")
        if not validate_audio_magic_bytes(audio_bytes, ext):
            raise ValueError("Nội dung tệp không khớp định dạng âm thanh đã chọn.")

        embedded = extract_embedded_audio_metadata(audio_bytes, ext)
        wav_dsp = analyze_wav_dsp(audio_bytes) if ext == ".wav" else None

        resolved_duration = dsp_duration_s if dsp_duration_s is not None else embedded.duration_s
        if resolved_duration is None and wav_dsp is not None:
            resolved_duration = wav_dsp.duration_s
        if resolved_duration is not None and resolved_duration < 0:
            resolved_duration = None

        resolved_title = (
            sanitize_music_text(title)
            or embedded.title
            or _clean_title_from_filename(filename)
        )
        resolved_artist = sanitize_music_text(artist) or embedded.artist

        if mood is not None:
            resolved_mood: MusicMood = mood
            mood_source: MusicMoodSource = "user"
        elif dsp_bpm is not None or dsp_rms is not None or dsp_brightness_hz is not None:
            resolved_mood = classify_music_mood(
                bpm=dsp_bpm,
                rms=dsp_rms,
                brightness_hz=dsp_brightness_hz,
                duration_s=resolved_duration,
            )
            mood_source = "auto"
        elif wav_dsp is not None:
            resolved_mood = classify_music_mood(
                bpm=wav_dsp.bpm,
                rms=wav_dsp.rms,
                brightness_hz=wav_dsp.brightness_hz,
                duration_s=resolved_duration,
            )
            mood_source = "auto"
        else:
            resolved_mood = "chill"
            mood_source = "auto"

        cleaned_aliases = [
            cleaned
            for a in (aliases or [])
            if (cleaned := sanitize_music_text(a, max_length=80)) is not None
        ]

        song_id = f"song_{uuid4().hex[:12]}"
        stored_file_name = f"{song_id}{ext}"
        songs_dir = self._character_songs_dir(safe_char)
        songs_dir.mkdir(parents=True, exist_ok=True)
        (songs_dir / stored_file_name).write_bytes(audio_bytes)

        entry = SongEntry(
            id=song_id,
            title=resolved_title,
            artist=resolved_artist,
            aliases=cleaned_aliases,
            mood=resolved_mood,
            mood_source=mood_source,
            duration_s=resolved_duration,
            source="uploaded",
            file_name=stored_file_name,
        )

        existing = self._read_uploaded_manifest(safe_char)
        existing.append(entry)
        self._write_uploaded_manifest(safe_char, existing)
        return entry

    async def update_song_entry(
        self,
        conn: aiosqlite.Connection,
        character_id: str,
        song_id: str,
        update: SongEntryUpdate,
        *,
        characters_dir: Path | None = None,
    ) -> SongEntry:
        """Update title, artist, mood, or aliases for an uploaded or local_dir song."""
        safe_char = validate_safe_identifier(character_id, "character_id")
        safe_song_id = validate_safe_identifier(song_id, "song_id")
        patch = update.model_dump(exclude_unset=True)

        # Check uploaded manifest first
        uploaded = self._read_uploaded_manifest(safe_char)
        for idx, item in enumerate(uploaded):
            if item.id == safe_song_id:
                updated_fields: dict[str, object] = {}
                if "title" in patch and patch["title"] is not None:
                    cleaned_t = sanitize_music_text(str(patch["title"]))
                    if not cleaned_t:
                        raise ValueError("Tiêu đề bài nhạc không được để trống.")
                    updated_fields["title"] = cleaned_t
                if "artist" in patch:
                    updated_fields["artist"] = sanitize_music_text(
                        str(patch["artist"]) if patch["artist"] is not None else None
                    )
                if "mood" in patch and patch["mood"] is not None:
                    updated_fields["mood"] = patch["mood"]
                    updated_fields["mood_source"] = "user"
                if "aliases" in patch and patch["aliases"] is not None:
                    updated_fields["aliases"] = [
                        cleaned
                        for a in patch["aliases"]
                        if (cleaned := sanitize_music_text(str(a), max_length=80)) is not None
                    ]
                updated_entry = item.model_copy(update=updated_fields)
                uploaded[idx] = updated_entry
                self._write_uploaded_manifest(safe_char, uploaded)
                return updated_entry

        # Otherwise check active local_dir / vn_pack / builtin tracks
        pairs = await self.list_songs_with_paths(conn, safe_char, characters_dir=characters_dir)
        target_entry: SongEntry | None = None
        for entry, _ in pairs:
            if entry.id == safe_song_id:
                target_entry = entry
                break
        if target_entry is None:
            raise FileNotFoundError(f"Song '{safe_song_id}' not found.")

        overrides = self._read_local_overrides(safe_char)
        ov = dict(overrides.get(safe_song_id, {}))
        updated_fields = {}
        if "title" in patch and patch["title"] is not None:
            cleaned_t = sanitize_music_text(str(patch["title"]))
            if not cleaned_t:
                raise ValueError("Tiêu đề bài nhạc không được để trống.")
            ov["title"] = cleaned_t
            updated_fields["title"] = cleaned_t
        if "artist" in patch:
            cleaned_a = sanitize_music_text(
                str(patch["artist"]) if patch["artist"] is not None else None
            )
            ov["artist"] = cleaned_a
            updated_fields["artist"] = cleaned_a
        if "mood" in patch and patch["mood"] is not None:
            ov["mood"] = patch["mood"]
            updated_fields["mood"] = patch["mood"]
            updated_fields["mood_source"] = "user"
        if "aliases" in patch and patch["aliases"] is not None:
            cleaned_aliases = [
                cleaned
                for a in patch["aliases"]
                if (cleaned := sanitize_music_text(str(a), max_length=80)) is not None
            ]
            ov["aliases"] = cleaned_aliases
            updated_fields["aliases"] = cleaned_aliases

        overrides[safe_song_id] = ov
        self._write_local_overrides(safe_char, overrides)
        return target_entry.model_copy(update=updated_fields)

    def delete_uploaded_song(self, character_id: str, song_id: str) -> bool:
        """Delete an uploaded song and its audio file. Returns True if deleted."""
        safe_char = validate_safe_identifier(character_id, "character_id")
        safe_song_id = validate_safe_identifier(song_id, "song_id")
        existing = self._read_uploaded_manifest(safe_char)
        remaining: list[SongEntry] = []
        removed: SongEntry | None = None
        for entry in existing:
            if entry.id == safe_song_id:
                removed = entry
            else:
                remaining.append(entry)
        if removed is None:
            return False

        self._write_uploaded_manifest(safe_char, remaining)
        try:
            safe_file = validate_safe_identifier(removed.file_name, "file_name")
            file_path = self._character_songs_dir(safe_char) / safe_file
            if file_path.is_file():
                file_path.unlink()
        except OSError:
            return True
        return True
