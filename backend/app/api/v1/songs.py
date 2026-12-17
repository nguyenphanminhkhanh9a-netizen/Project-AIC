"""REST API endpoints for the Companion Music Player (Hộp Nhạc Đồng Hành)."""

from __future__ import annotations

import json
import math
from pathlib import Path
from typing import Annotated, Any

from fastapi import APIRouter, Depends, File, Form, HTTPException, Request, UploadFile, status
from fastapi.responses import FileResponse

from app.api.v1.characters import _load_valid_character_summaries
from app.api.v1.orchestrator_deps import get_songbook_store_from_state, resolve_characters_dir
from app.core.security import verify_session_token
from app.domain.songbook import (
    MUSIC_MOODS,
    MusicMood,
    SongbookListResponse,
    SongbookSettings,
    SongbookSettingsUpdate,
    SongEntry,
    SongEntryUpdate,
)
from app.storage.database import DatabaseManager, db_manager
from app.storage.migrations import run_migrations
from app.storage.songbook_store import MAX_SONG_BYTES, SongbookStore, validate_safe_identifier

_UPLOAD_CHUNK_BYTES = 64 * 1024

router = APIRouter()


def _resolve_db(request: Request) -> DatabaseManager:
    active = getattr(request.app.state, "db_manager", None)
    return active if isinstance(active, DatabaseManager) else db_manager


def _resolve_chars_dir(request: Request) -> Path:
    override = getattr(request.app.state, "characters_dir", None)
    return Path(override) if override is not None else resolve_characters_dir()


def _resolve_store(request: Request) -> SongbookStore:
    return get_songbook_store_from_state(request.app.state)


def _ensure_character_exists(request: Request, character_id: str) -> str:
    try:
        safe_id = validate_safe_identifier(character_id, "character_id")
    except ValueError as exc:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="Mã nhân vật không hợp lệ.",
        ) from exc
    chars_dir = _resolve_chars_dir(request)
    if not (chars_dir / safe_id / "manifest.json").is_file():
        summaries = _load_valid_character_summaries(chars_dir)
        if not any(item.character_id == safe_id for item in summaries):
            raise HTTPException(
                status_code=status.HTTP_404_NOT_FOUND,
                detail="Không tìm thấy nhân vật.",
            )
    return safe_id


@router.get("/{character_id}/songs", response_model=SongbookListResponse)
async def list_character_songs(
    character_id: str,
    request: Request,
    _: str = Depends(verify_session_token),
) -> SongbookListResponse:
    """List playable companion music tracks, mood counts, and settings."""
    safe_id = _ensure_character_exists(request, character_id)
    db = _resolve_db(request)
    store = _resolve_store(request)
    chars_dir = _resolve_chars_dir(request)

    async with db.get_connection() as conn:
        await run_migrations(conn)
        settings = await store.get_settings(conn, safe_id)
        songs = await store.list_songs(conn, safe_id, characters_dir=chars_dir)

    return SongbookListResponse(
        character_id=safe_id,
        settings=settings,
        songs=songs,
        mood_counts=store.compute_mood_counts(songs),
    )


@router.put("/{character_id}/songs/settings", response_model=SongbookSettings)
async def update_character_songbook_settings(
    character_id: str,
    payload: SongbookSettingsUpdate,
    request: Request,
    _: str = Depends(verify_session_token),
) -> SongbookSettings:
    """Update per-character companion music settings (including local music folder)."""
    safe_id = _ensure_character_exists(request, character_id)
    db = _resolve_db(request)
    store = _resolve_store(request)

    async with db.get_connection() as conn:
        await run_migrations(conn)
        try:
            return await store.update_settings(conn, safe_id, payload)
        except ValueError as exc:
            raise HTTPException(
                status_code=status.HTTP_400_BAD_REQUEST,
                detail=str(exc),
            ) from exc


@router.post("/{character_id}/songs/upload", response_model=SongEntry)
async def upload_character_song(
    character_id: str,
    request: Request,
    file: Annotated[UploadFile, File(...)],
    title: Annotated[str | None, Form()] = None,
    artist: Annotated[str | None, Form()] = None,
    mood: Annotated[str | None, Form()] = None,
    aliases: Annotated[str | None, Form()] = None,
    dsp_bpm: Annotated[float | None, Form()] = None,
    dsp_rms: Annotated[float | None, Form()] = None,
    dsp_brightness_hz: Annotated[float | None, Form()] = None,
    dsp_duration_s: Annotated[float | None, Form()] = None,
    _: str = Depends(verify_session_token),
) -> SongEntry:
    """Upload an audio file (.wav/.mp3/.ogg/.flac) with optional DSP features for mood classification."""
    safe_id = _ensure_character_exists(request, character_id)
    store = _resolve_store(request)

    parsed_mood: MusicMood | None = None
    if mood is not None and mood.strip():
        cleaned_mood = mood.strip().lower()
        if cleaned_mood not in MUSIC_MOODS:
            raise HTTPException(
                status_code=status.HTTP_400_BAD_REQUEST,
                detail="Nhãn tâm trạng không hợp lệ.",
            )
        parsed_mood = cleaned_mood  # type: ignore[assignment]

    parsed_aliases: list[str] = []
    if aliases:
        stripped = aliases.strip()
        if stripped.startswith("["):
            try:
                loaded: Any = json.loads(stripped)
                if isinstance(loaded, list):
                    parsed_aliases = [str(item).strip() for item in loaded if str(item).strip()]
            except json.JSONDecodeError as exc:
                raise HTTPException(
                    status_code=status.HTTP_400_BAD_REQUEST,
                    detail="Danh sách tên gọi phụ không hợp lệ.",
                ) from exc
        else:
            parsed_aliases = [part.strip() for part in stripped.split(",") if part.strip()]

    for name, val, lo, hi, strict_lo in (
        ("dsp_bpm", dsp_bpm, 0.0, 300.0, True),
        ("dsp_rms", dsp_rms, 0.0, 2.0, False),
        ("dsp_brightness_hz", dsp_brightness_hz, 0.0, 24000.0, False),
        ("dsp_duration_s", dsp_duration_s, 0.0, 86400.0, False),
    ):
        if val is not None and (
            not math.isfinite(val) or (val <= lo if strict_lo else val < lo) or val > hi
        ):
            raise HTTPException(
                status_code=status.HTTP_400_BAD_REQUEST,
                detail=f"Thông số phân tích âm thanh '{name}' không hợp lệ.",
            )

    chunks = bytearray()
    while True:
        chunk = await file.read(_UPLOAD_CHUNK_BYTES)
        if not chunk:
            break
        chunks.extend(chunk)
        if len(chunks) > MAX_SONG_BYTES:
            raise HTTPException(
                status_code=status.HTTP_413_CONTENT_TOO_LARGE,
                detail="Tệp âm thanh vượt quá giới hạn 50 MB.",
            )
    audio_bytes = bytes(chunks)
    try:
        return await store.save_uploaded_song(
            character_id=safe_id,
            filename=file.filename or "song.wav",
            audio_bytes=audio_bytes,
            title=title,
            artist=artist,
            mood=parsed_mood,
            aliases=parsed_aliases,
            dsp_bpm=dsp_bpm,
            dsp_rms=dsp_rms,
            dsp_brightness_hz=dsp_brightness_hz,
            dsp_duration_s=dsp_duration_s,
        )
    except ValueError as exc:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail=str(exc),
        ) from exc


@router.patch("/{character_id}/songs/{song_id}", response_model=SongEntry)
async def update_character_song(
    character_id: str,
    song_id: str,
    payload: SongEntryUpdate,
    request: Request,
    _: str = Depends(verify_session_token),
) -> SongEntry:
    """Update a track's title, artist, mood, or aliases (works for uploaded & local_dir songs)."""
    safe_id = _ensure_character_exists(request, character_id)
    db = _resolve_db(request)
    store = _resolve_store(request)
    chars_dir = _resolve_chars_dir(request)

    try:
        async with db.get_connection() as conn:
            await run_migrations(conn)
            return await store.update_song_entry(
                conn,
                safe_id,
                song_id,
                payload,
                characters_dir=chars_dir,
            )
    except FileNotFoundError as exc:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail="Không tìm thấy bài nhạc.",
        ) from exc
    except ValueError as exc:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail=str(exc),
        ) from exc


@router.delete("/{character_id}/songs/{song_id}")
async def delete_character_song(
    character_id: str,
    song_id: str,
    request: Request,
    _: str = Depends(verify_session_token),
) -> dict[str, object]:
    """Delete an uploaded music track."""
    safe_id = _ensure_character_exists(request, character_id)
    store = _resolve_store(request)
    try:
        deleted = store.delete_uploaded_song(safe_id, song_id)
    except ValueError as exc:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="Mã bài nhạc không hợp lệ.",
        ) from exc
    if not deleted:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail="Không tìm thấy bài nhạc tải lên để xóa.",
        )
    return {"deleted": True, "song_id": song_id}


@router.get("/{character_id}/songs/{song_id}/audio")
async def get_character_song_audio(
    character_id: str,
    song_id: str,
    request: Request,
    _: str = Depends(verify_session_token),
) -> FileResponse:
    """Stream an audio file for a companion music track."""
    safe_id = _ensure_character_exists(request, character_id)
    db = _resolve_db(request)
    store = _resolve_store(request)
    chars_dir = _resolve_chars_dir(request)

    try:
        async with db.get_connection() as conn:
            await run_migrations(conn)
            _entry, file_path, media_type = await store.resolve_song_audio(
                conn,
                safe_id,
                song_id,
                characters_dir=chars_dir,
            )
    except ValueError as exc:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="Mã bài nhạc không hợp lệ.",
        ) from exc
    except FileNotFoundError as exc:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail="Không tìm thấy tệp âm thanh.",
        ) from exc

    return FileResponse(
        path=file_path,
        media_type=media_type,
        headers={"Cache-Control": "no-store"},
    )
