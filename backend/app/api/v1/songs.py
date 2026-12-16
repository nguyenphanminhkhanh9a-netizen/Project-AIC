"""Authenticated Character Songbook REST API endpoints (PR #61)."""

from __future__ import annotations

from pathlib import Path
from typing import Annotated

from fastapi import (
    APIRouter,
    Depends,
    File,
    Form,
    HTTPException,
    Request,
    Response,
    UploadFile,
    status,
)

from app.api.v1.characters import resolve_characters_dir
from app.core.security import verify_session_token
from app.domain.songbook import (
    SongbookListResponse,
    SongbookSettings,
    SongbookSettingsUpdate,
    SongEntry,
    SongKind,
)
from app.storage.character_pack import CharacterPackLoader
from app.storage.database import DatabaseManager, db_manager
from app.storage.migrations import run_migrations
from app.storage.songbook_store import (
    MAX_SONG_UPLOAD_BYTES,
    SongbookError,
    SongbookStore,
    validate_safe_identifier,
)

router = APIRouter()


def _resolve_db(request: Request) -> DatabaseManager:
    active_db = getattr(request.app.state, "db_manager", None)
    return active_db if isinstance(active_db, DatabaseManager) else db_manager


def _resolve_chars_dir(request: Request) -> Path:
    override = getattr(request.app.state, "characters_dir", None)
    return Path(override) if override is not None else resolve_characters_dir()


def _resolve_songbook_store(request: Request) -> SongbookStore:
    existing = getattr(request.app.state, "songbook_store", None)
    if isinstance(existing, SongbookStore):
        return existing
    store = SongbookStore()
    request.app.state.songbook_store = store
    return store


def _ensure_character_exists(chars_dir: Path, character_id: str) -> str:
    try:
        clean_id = validate_safe_identifier(character_id, "character_id")
    except SongbookError as exc:
        raise HTTPException(
            status_code=exc.status_code,
            detail={"error": exc.error_code, "message": exc.message},
        ) from exc

    packs = CharacterPackLoader().discover_character_packs(chars_dir)
    if clean_id not in packs:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail={
                "error": "character_not_found",
                "message": f"Không tìm thấy nhân vật '{clean_id}'.",
            },
        )
    return clean_id


def _split_csv_list(raw: str) -> list[str]:
    if not raw or not raw.strip():
        return []
    return [part.strip() for part in raw.split(",") if part.strip()]


@router.get(
    "/{character_id}/songs",
    response_model=SongbookListResponse,
    summary="List character songbook entries and idle humming settings",
)
async def list_character_songs(
    character_id: str,
    request: Request,
    _token: str = Depends(verify_session_token),
) -> SongbookListResponse:
    chars_dir = _resolve_chars_dir(request)
    clean_id = _ensure_character_exists(chars_dir, character_id)
    db = _resolve_db(request)
    store = _resolve_songbook_store(request)

    async with db.get_connection() as conn:
        await run_migrations(conn)
        songs = await store.list_songs(conn, clean_id, characters_dir=chars_dir)
        settings = await store.get_settings(conn, clean_id)

    humming_count = sum(1 for s in songs if s.kind == "humming")
    full_song_count = sum(1 for s in songs if s.kind == "full_song")
    return SongbookListResponse(
        character_id=clean_id,
        songs=songs,
        humming_count=humming_count,
        full_song_count=full_song_count,
        settings=settings,
    )


@router.put(
    "/{character_id}/songs/settings",
    response_model=SongbookSettings,
    summary="Update per-character songbook & idle humming settings",
)
async def update_character_songbook_settings(
    character_id: str,
    payload: SongbookSettingsUpdate,
    request: Request,
    _token: str = Depends(verify_session_token),
) -> SongbookSettings:
    chars_dir = _resolve_chars_dir(request)
    clean_id = _ensure_character_exists(chars_dir, character_id)
    db = _resolve_db(request)
    store = _resolve_songbook_store(request)

    async with db.get_connection() as conn:
        await run_migrations(conn)
        return await store.update_settings(conn, clean_id, payload)


@router.post(
    "/{character_id}/songs/upload",
    response_model=SongEntry,
    status_code=status.HTTP_201_CREATED,
    summary="Upload a validated audio file (.mp3/.wav/.ogg/.flac) to character songbook",
)
async def upload_character_song(
    character_id: str,
    request: Request,
    file: Annotated[UploadFile, File(...)],
    title: Annotated[str, Form()] = "",
    kind: Annotated[SongKind, Form()] = "full_song",
    aliases: Annotated[str, Form()] = "",
    moods: Annotated[str, Form()] = "",
    _token: str = Depends(verify_session_token),
) -> SongEntry:
    chars_dir = _resolve_chars_dir(request)
    clean_id = _ensure_character_exists(chars_dir, character_id)
    store = _resolve_songbook_store(request)

    chunks: list[bytes] = []
    total_bytes = 0
    while True:
        chunk = await file.read(1024 * 1024)
        if not chunk:
            break
        total_bytes += len(chunk)
        if total_bytes > MAX_SONG_UPLOAD_BYTES:
            raise HTTPException(
                status_code=status.HTTP_413_REQUEST_ENTITY_TOO_LARGE,
                detail={
                    "error": "song_too_large",
                    "message": "Tệp âm thanh vượt quá giới hạn tối đa 25 MB.",
                },
            )
        chunks.append(chunk)

    data = b"".join(chunks)
    try:
        return store.save_uploaded_song(
            clean_id,
            filename=file.filename or "",
            data=data,
            title=title,
            kind=kind,
            aliases=_split_csv_list(aliases),
            moods=_split_csv_list(moods),
        )
    except SongbookError as exc:
        raise HTTPException(
            status_code=exc.status_code,
            detail={"error": exc.error_code, "message": exc.message},
        ) from exc


@router.delete(
    "/{character_id}/songs/{song_id}",
    summary="Delete an uploaded song from the character songbook",
)
async def delete_character_song(
    character_id: str,
    song_id: str,
    request: Request,
    _token: str = Depends(verify_session_token),
) -> dict[str, object]:
    chars_dir = _resolve_chars_dir(request)
    clean_id = _ensure_character_exists(chars_dir, character_id)
    db = _resolve_db(request)
    store = _resolve_songbook_store(request)

    try:
        async with db.get_connection() as conn:
            await run_migrations(conn)
            await store.delete_uploaded_song(
                conn, clean_id, song_id, characters_dir=chars_dir
            )
    except SongbookError as exc:
        raise HTTPException(
            status_code=exc.status_code,
            detail={"error": exc.error_code, "message": exc.message},
        ) from exc

    return {"deleted": True, "song_id": song_id}


@router.get(
    "/{character_id}/songs/{song_id}/audio",
    summary="Stream audio bytes for a character songbook entry",
)
async def get_character_song_audio(
    character_id: str,
    song_id: str,
    request: Request,
    _token: str = Depends(verify_session_token),
) -> Response:
    chars_dir = _resolve_chars_dir(request)
    clean_id = _ensure_character_exists(chars_dir, character_id)
    db = _resolve_db(request)
    store = _resolve_songbook_store(request)

    try:
        async with db.get_connection() as conn:
            await run_migrations(conn)
            resolved = await store.resolve_song_file(
                conn, clean_id, song_id, characters_dir=chars_dir
            )
    except SongbookError as exc:
        raise HTTPException(
            status_code=exc.status_code,
            detail={"error": exc.error_code, "message": exc.message},
        ) from exc

    return Response(
        content=resolved.file_path.read_bytes(),
        media_type=resolved.entry.mime_type,
        headers={"Cache-Control": "no-store"},
    )
