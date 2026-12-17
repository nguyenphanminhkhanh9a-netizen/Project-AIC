"""Local-first storage for Companion Music tracks and per-character settings."""

from __future__ import annotations

import asyncio
import hashlib
import json
import logging
import os
import re
import threading
from datetime import UTC, datetime
from pathlib import Path
from tempfile import NamedTemporaryFile
from uuid import uuid4

import aiosqlite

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
    sanitize_finite_float,
    sanitize_music_text,
)
from app.storage.custom_asset_store import resolve_custom_characters_dir

_SONGBOOK_SETTINGS_PREFIX = "songbook_settings:"
logger = logging.getLogger("project_aic.storage.songbook_store")

_ALLOWED_AUDIO_EXTENSIONS = frozenset({".wav", ".mp3", ".ogg", ".flac"})
MAX_SONG_BYTES = 50 * 1024 * 1024  # 50 MiB
_MAX_SONG_BYTES = MAX_SONG_BYTES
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


def _atomic_write_bytes(target_path: Path, data: bytes) -> None:
    """Write bytes to a unique sibling temp file, fsync, and atomically replace."""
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
        self._io_lock = threading.Lock()
        # Cache keyed by (resolved_path_str, mtime_ns, size) -> (title, artist, duration_s, mood)
        self._scan_cache: dict[
            tuple[str, int, int],
            tuple[str | None, str | None, float | None, MusicMood],
        ] = {}

    @property
    def _custom_characters_dir(self) -> Path:
        if self._explicit_custom_dir is not None:
            return self._explicit_custom_dir
        return resolve_custom_characters_dir()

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

    def _write_uploaded_manifest_locked(self, character_id: str, songs: list[SongEntry]) -> None:
        payload = {"songs": [song.model_dump(mode="json") for song in songs]}
        encoded = json.dumps(payload, ensure_ascii=False, indent=2, allow_nan=False).encode("utf-8")
        _atomic_write_bytes(self._manifest_path(character_id), encoded)

    def _read_local_overrides(self, character_id: str) -> dict[str, dict[str, object]]:
        raw = self._read_json_dict(self._local_overrides_path(character_id))
        result: dict[str, dict[str, object]] = {}
        for k, v in raw.items():
            if isinstance(k, str) and isinstance(v, dict):
                result[k] = v
        return result

    def _write_local_overrides_locked(
        self,
        character_id: str,
        overrides: dict[str, dict[str, object]],
    ) -> None:
        encoded = json.dumps(overrides, ensure_ascii=False, indent=2, allow_nan=False).encode("utf-8")
        _atomic_write_bytes(self._local_overrides_path(character_id), encoded)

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
                if size <= 0 or size > MAX_SONG_BYTES:
                    continue
                resolved_str = str(file_path.resolve())
                cache_key = (resolved_str, stat.st_mtime_ns, size)
                cached = self._scan_cache.get(cache_key)
                if cached is None:
                    audio_bytes = _read_bounded_audio_bytes(file_path, ext, size)
                    if not validate_audio_magic_bytes(audio_bytes, ext):
                        continue
                    embedded = extract_embedded_audio_metadata(audio_bytes, ext)
                    duration_s = sanitize_finite_float(embedded.duration_s, 0.0, 86400.0)
                    if ext == ".wav":
                        dsp = analyze_wav_dsp(audio_bytes)
                        if duration_s is None:
                            duration_s = sanitize_finite_float(dsp.duration_s, 0.0, 86400.0)
                        mood = classify_music_mood(
                            bpm=dsp.bpm,
                            rms=dsp.rms,
                            brightness_hz=dsp.brightness_hz,
                            duration_s=duration_s,
                            genre=embedded.genre,
                        )
                    else:
                        mood = classify_music_mood(
                            duration_s=duration_s,
                            genre=embedded.genre,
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
        persisted_dict["local_music_dir"] = merged.local_music_dir
        serialized = json.dumps(persisted_dict, ensure_ascii=False, allow_nan=False)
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

    def _collect_all_songs_sync(
        self,
        safe_char: str,
        local_music_dir: str | None,
        vn_pack_dir: str | None,
        characters_dir: Path | None,
    ) -> list[tuple[SongEntry, Path]]:
        """Synchronous helper offloaded to a worker thread."""
        results: list[tuple[SongEntry, Path]] = []
        seen_ids: set[str] = set()

        with self._io_lock:
            uploaded_entries = self._read_uploaded_manifest(safe_char)
            overrides = self._read_local_overrides(safe_char)

        uploaded_dir = self._character_songs_dir(safe_char)
        for entry in uploaded_entries:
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

        if local_music_dir:
            local_path = Path(local_music_dir)
            if local_path.is_dir():
                for entry, file_path in self._scan_source_dir(
                    local_path,
                    source="local_dir",
                    limit=_MAX_LOCAL_DIR_SONGS,
                    overrides=overrides,
                ):
                    if entry.id not in seen_ids:
                        seen_ids.add(entry.id)
                        results.append((entry, file_path))

        if vn_pack_dir:
            pack_dir = Path(vn_pack_dir)
            for entry, file_path in self._scan_source_dir(pack_dir / "songs", source="vn_pack"):
                if entry.id not in seen_ids:
                    seen_ids.add(entry.id)
                    results.append((entry, file_path))

        if characters_dir is not None:
            builtin_songs_dir = characters_dir / safe_char / "songs"
            for entry, file_path in self._scan_source_dir(builtin_songs_dir, source="builtin"):
                if entry.id not in seen_ids:
                    seen_ids.add(entry.id)
                    results.append((entry, file_path))

        return results

    async def list_songs_with_paths(
        self,
        conn: aiosqlite.Connection,
        character_id: str,
        *,
        characters_dir: Path | None = None,
    ) -> list[tuple[SongEntry, Path]]:
        """List all valid playable tracks for `character_id` with resolved disk paths."""
        safe_char = validate_safe_identifier(character_id, "character_id")
        settings = await self.get_settings(conn, safe_char)
        vn_pack_key = f"vn_pack_path:{safe_char}"
        async with conn.execute("SELECT value FROM app_settings WHERE key = ?", (vn_pack_key,)) as cursor:
            row = await cursor.fetchone()
        vn_pack_dir = str(row[0]) if row and row[0] else None

        return await asyncio.to_thread(
            self._collect_all_songs_sync,
            safe_char,
            settings.local_music_dir,
            vn_pack_dir,
            characters_dir,
        )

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

    def _save_uploaded_song_sync(
        self,
        *,
        safe_char: str,
        filename: str,
        audio_bytes: bytes,
        title: str | None,
        artist: str | None,
        mood: MusicMood | None,
        aliases: list[str] | None,
        dsp_bpm: float | None,
        dsp_rms: float | None,
        dsp_brightness_hz: float | None,
        dsp_duration_s: float | None,
    ) -> SongEntry:
        ext = Path(filename).suffix.lower()
        if ext not in _ALLOWED_AUDIO_EXTENSIONS:
            raise ValueError("Định dạng âm thanh không được hỗ trợ (chỉ nhận .wav, .mp3, .ogg, .flac).")
        if len(audio_bytes) == 0:
            raise ValueError("Tệp âm thanh rỗng.")
        if len(audio_bytes) > MAX_SONG_BYTES:
            raise ValueError("Tệp âm thanh vượt quá giới hạn 50 MB.")
        if not validate_audio_magic_bytes(audio_bytes, ext):
            raise ValueError("Nội dung tệp không khớp định dạng âm thanh đã chọn.")

        embedded = extract_embedded_audio_metadata(audio_bytes, ext)
        wav_dsp = analyze_wav_dsp(audio_bytes) if ext == ".wav" else None

        safe_client_bpm = sanitize_finite_float(dsp_bpm, 0.0, 300.0, strict_lo=True)
        safe_client_rms = sanitize_finite_float(dsp_rms, 0.0, 2.0)
        safe_client_brightness = sanitize_finite_float(dsp_brightness_hz, 0.0, 24000.0)
        safe_client_duration = sanitize_finite_float(dsp_duration_s, 0.0, 86400.0)

        if wav_dsp is not None:
            resolved_duration = (
                sanitize_finite_float(wav_dsp.duration_s, 0.0, 86400.0)
                or sanitize_finite_float(embedded.duration_s, 0.0, 86400.0)
                or safe_client_duration
            )
        else:
            resolved_duration = (
                sanitize_finite_float(embedded.duration_s, 0.0, 86400.0)
                or safe_client_duration
            )

        resolved_title = (
            sanitize_music_text(title)
            or embedded.title
            or _clean_title_from_filename(filename)
        )
        resolved_artist = sanitize_music_text(artist) or embedded.artist

        if mood is not None:
            resolved_mood: MusicMood = mood
            mood_source: MusicMoodSource = "user"
        elif wav_dsp is not None:
            # Always prefer server-verified acoustic DSP on WAV over untrusted client DSP.
            resolved_mood = classify_music_mood(
                bpm=wav_dsp.bpm,
                rms=wav_dsp.rms,
                brightness_hz=wav_dsp.brightness_hz,
                duration_s=resolved_duration,
                genre=embedded.genre,
            )
            mood_source = "auto"
        elif (
            safe_client_bpm is not None
            or safe_client_rms is not None
            or safe_client_brightness is not None
        ):
            resolved_mood = classify_music_mood(
                bpm=safe_client_bpm,
                rms=safe_client_rms,
                brightness_hz=safe_client_brightness,
                duration_s=resolved_duration,
                genre=embedded.genre,
            )
            mood_source = "auto"
        else:
            resolved_mood = classify_music_mood(
                duration_s=resolved_duration,
                genre=embedded.genre,
            )
            mood_source = "auto"

        cleaned_aliases = [
            cleaned
            for a in (aliases or [])
            if (cleaned := sanitize_music_text(a, max_length=80)) is not None
        ]

        song_id = f"song_{uuid4().hex[:12]}"
        stored_file_name = f"{song_id}{ext}"
        songs_dir = self._character_songs_dir(safe_char)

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

        with self._io_lock:
            _atomic_write_bytes(songs_dir / stored_file_name, audio_bytes)
            existing = self._read_uploaded_manifest(safe_char)
            existing.append(entry)
            self._write_uploaded_manifest_locked(safe_char, existing)

        return entry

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
        """Validate, classify by audio DSP/metadata, and atomically store an uploaded track."""
        safe_char = validate_safe_identifier(character_id, "character_id")
        return await asyncio.to_thread(
            self._save_uploaded_song_sync,
            safe_char=safe_char,
            filename=filename,
            audio_bytes=audio_bytes,
            title=title,
            artist=artist,
            mood=mood,
            aliases=aliases,
            dsp_bpm=dsp_bpm,
            dsp_rms=dsp_rms,
            dsp_brightness_hz=dsp_brightness_hz,
            dsp_duration_s=dsp_duration_s,
        )

    def _update_uploaded_or_local_sync(
        self,
        safe_char: str,
        safe_song_id: str,
        patch: dict[str, object],
        target_entry: SongEntry | None,
    ) -> SongEntry:
        with self._io_lock:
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
                        raw_aliases = patch["aliases"]
                        if isinstance(raw_aliases, list):
                            updated_fields["aliases"] = [
                                cleaned
                                for a in raw_aliases
                                if (cleaned := sanitize_music_text(str(a), max_length=80)) is not None
                            ]
                    updated_entry = item.model_copy(update=updated_fields)
                    uploaded[idx] = updated_entry
                    self._write_uploaded_manifest_locked(safe_char, uploaded)
                    return updated_entry

            if target_entry is None:
                raise FileNotFoundError(f"Song '{safe_song_id}' not found.")
            if target_entry.source in ("vn_pack", "builtin"):
                raise ValueError("Bài nhạc tích hợp sẵn chỉ đọc, không thể chỉnh sửa.")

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
                raw_aliases = patch["aliases"]
                if isinstance(raw_aliases, list):
                    cleaned_aliases = [
                        cleaned
                        for a in raw_aliases
                        if (cleaned := sanitize_music_text(str(a), max_length=80)) is not None
                    ]
                    ov["aliases"] = cleaned_aliases
                    updated_fields["aliases"] = cleaned_aliases

            overrides[safe_song_id] = ov
            self._write_local_overrides_locked(safe_char, overrides)
            return target_entry.model_copy(update=updated_fields)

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

        pairs = await self.list_songs_with_paths(conn, safe_char, characters_dir=characters_dir)
        target_entry: SongEntry | None = None
        for entry, _ in pairs:
            if entry.id == safe_song_id:
                target_entry = entry
                break

        return await asyncio.to_thread(
            self._update_uploaded_or_local_sync,
            safe_char,
            safe_song_id,
            patch,
            target_entry,
        )

    def delete_uploaded_song(self, character_id: str, song_id: str) -> bool:
        """Delete an uploaded song and its audio file. Returns True if deleted."""
        safe_char = validate_safe_identifier(character_id, "character_id")
        safe_song_id = validate_safe_identifier(song_id, "song_id")
        with self._io_lock:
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

            self._write_uploaded_manifest_locked(safe_char, remaining)
            try:
                safe_file = validate_safe_identifier(removed.file_name, "file_name")
                file_path = self._character_songs_dir(safe_char) / safe_file
                if file_path.is_file():
                    file_path.unlink()
            except OSError:
                return True
        return True
