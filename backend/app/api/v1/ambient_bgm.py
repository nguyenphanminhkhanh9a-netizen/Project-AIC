"""REST API endpoints for built-in and user-uploaded Ambient BGM tracks."""

from __future__ import annotations

import asyncio
import json
import math
import os
import threading
from pathlib import Path
from tempfile import NamedTemporaryFile
from typing import Annotated

from fastapi import APIRouter, Depends, File, Form, HTTPException, Request, UploadFile, status
from fastapi.responses import FileResponse
from pydantic import BaseModel

from app.core.security import verify_session_token
from app.storage.ambient_bgm_store import (
    MAX_BGM_BYTES,
    AmbientBgmKind,
    AmbientBgmLimitExceededError,
    AmbientBgmListResponse,
    AmbientBgmNotFoundError,
    AmbientBgmPayloadTooLargeError,
    AmbientBgmPlayMode,
    AmbientBgmPreference,
    AmbientBgmPreferenceUpdate,
    AmbientBgmReadOnlyError,
    AmbientBgmStore,
    AmbientBgmTrack,
    AmbientBgmTrackUpdate,
    AmbientBgmValidationError,
)
from app.storage.database import DatabaseManager, db_manager, ensure_db_migrated
from app.storage.repositories import AppSettingRepository

_UPLOAD_CHUNK_BYTES = 64 * 1024
_DEFAULT_STORE_LOCK = threading.Lock()
AMBIENT_BGM_PREF_KEY = "ambient_bgm_pref"

router = APIRouter()


class DeleteAmbientBgmResponse(BaseModel):
    deleted: bool = True
    track_id: str


def _resolve_db_manager(request: Request) -> DatabaseManager:
    active = getattr(request.app.state, "db_manager", None)
    return active if isinstance(active, DatabaseManager) else db_manager


def _resolve_ambient_bgm_store(request: Request) -> AmbientBgmStore:
    active = getattr(request.app.state, "ambient_bgm_store", None)
    if isinstance(active, AmbientBgmStore):
        return active
    with _DEFAULT_STORE_LOCK:
        active = getattr(request.app.state, "ambient_bgm_store", None)
        if not isinstance(active, AmbientBgmStore):
            active = AmbientBgmStore()
            request.app.state.ambient_bgm_store = active
        return active


def parse_stored_ambient_bgm_pref(raw: str | None) -> AmbientBgmPreference:
    """Parse persisted `ambient_bgm_pref` JSON string safely with fail-closed defaults."""
    if not raw:
        return AmbientBgmPreference(has_saved_preference=False)
    try:
        parsed = json.loads(raw)
    except (json.JSONDecodeError, ValueError, TypeError):
        return AmbientBgmPreference(has_saved_preference=False)
    if not isinstance(parsed, dict):
        return AmbientBgmPreference(has_saved_preference=False)

    raw_active = parsed.get("active_track_id")
    active_id = (
        raw_active.strip() if isinstance(raw_active, str) and raw_active.strip() else None
    )
    raw_vol = parsed.get("volume")
    volume = 0.35
    if not isinstance(raw_vol, bool) and isinstance(raw_vol, (int, float)):
        v = float(raw_vol)
        if math.isfinite(v):
            volume = round(max(0.0, min(1.0, v)), 4)

    raw_mode = parsed.get("play_mode")
    play_mode: AmbientBgmPlayMode = "sequence" if raw_mode == "sequence" else "loop_one"
    raw_auto = parsed.get("auto_resume")
    auto_resume = raw_auto if isinstance(raw_auto, bool) else True

    return AmbientBgmPreference(
        active_track_id=active_id,
        volume=volume,
        play_mode=play_mode,
        auto_resume=auto_resume,
        has_saved_preference=True,
    )


async def _stream_upload_to_temp_file(upload: UploadFile, max_bytes: int) -> Path:
    """Stream an UploadFile in 64 KB chunks to a temp file, enforcing `max_bytes`."""
    total = 0
    tmp_path: Path | None = None
    try:
        with NamedTemporaryFile(mode="wb", prefix="aic_bgm_", delete=False) as tmp_file:
            tmp_path = Path(tmp_file.name)
            while True:
                chunk = await upload.read(_UPLOAD_CHUNK_BYTES)
                if not chunk:
                    break
                total += len(chunk)
                if total > max_bytes:
                    raise AmbientBgmPayloadTooLargeError("Audio file exceeds the 50 MB limit.")
                tmp_file.write(chunk)
            tmp_file.flush()
            os.fsync(tmp_file.fileno())
        return tmp_path
    except Exception:
        if tmp_path is not None and tmp_path.exists():
            try:
                tmp_path.unlink()
            except OSError:
                pass
        raise


def _raise_http_for_store_error(exc: Exception) -> None:
    if isinstance(exc, AmbientBgmPayloadTooLargeError):
        raise HTTPException(
            status_code=status.HTTP_413_REQUEST_ENTITY_TOO_LARGE,
            detail={"error_code": exc.error_code, "message": exc.message},
        ) from exc
    if isinstance(exc, AmbientBgmReadOnlyError):
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail={"error_code": exc.error_code, "message": exc.message},
        ) from exc
    if isinstance(exc, AmbientBgmNotFoundError):
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail={"error_code": exc.error_code, "message": exc.message},
        ) from exc
    if isinstance(exc, (AmbientBgmValidationError, AmbientBgmLimitExceededError)):
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail={"error_code": exc.error_code, "message": exc.message},
        ) from exc
    raise exc


@router.get("", response_model=AmbientBgmListResponse)
async def list_ambient_bgm(
    request: Request,
    _: str = Depends(verify_session_token),
) -> AmbientBgmListResponse:
    """List built-in ambient BGM tracks followed by user-uploaded tracks."""
    store = _resolve_ambient_bgm_store(request)
    tracks = await asyncio.to_thread(store.list_tracks)
    return AmbientBgmListResponse(tracks=tracks)


@router.get("/preference", response_model=AmbientBgmPreference)
async def get_ambient_bgm_preference(
    request: Request,
    _: str = Depends(verify_session_token),
) -> AmbientBgmPreference:
    """Read persisted ambient BGM preference from SQLite `app_settings`."""
    db = _resolve_db_manager(request)
    async with db.get_connection() as conn:
        await ensure_db_migrated(db, conn)
        raw = await AppSettingRepository(conn).get(AMBIENT_BGM_PREF_KEY)

    pref = parse_stored_ambient_bgm_pref(raw)
    if not pref.has_saved_preference:
        return pref

    if pref.active_track_id is not None:
        store = _resolve_ambient_bgm_store(request)
        try:
            await asyncio.to_thread(store.resolve_audio_path, pref.active_track_id)
        except (AmbientBgmNotFoundError, AmbientBgmValidationError, ValueError):
            pref = pref.model_copy(update={"active_track_id": None})

    return pref


@router.put("/preference", response_model=AmbientBgmPreference)
async def update_ambient_bgm_preference(
    payload: AmbientBgmPreferenceUpdate,
    request: Request,
    _: str = Depends(verify_session_token),
) -> AmbientBgmPreference:
    """Merge and persist ambient BGM preference into SQLite `app_settings`."""
    db = _resolve_db_manager(request)
    store = _resolve_ambient_bgm_store(request)

    if "active_track_id" in payload.model_fields_set and payload.active_track_id is not None:
        cleaned_id = payload.active_track_id.strip()
        if cleaned_id:
            try:
                await asyncio.to_thread(store.resolve_audio_path, cleaned_id)
            except (AmbientBgmNotFoundError, AmbientBgmValidationError) as exc:
                _raise_http_for_store_error(exc)

    async with db.get_connection() as conn:
        await ensure_db_migrated(db, conn)
        repo = AppSettingRepository(conn)
        raw = await repo.get(AMBIENT_BGM_PREF_KEY)
        current = parse_stored_ambient_bgm_pref(raw)

        active_track_id = current.active_track_id
        volume = current.volume
        play_mode = current.play_mode
        auto_resume = current.auto_resume

        if "active_track_id" in payload.model_fields_set:
            if payload.active_track_id is None or not payload.active_track_id.strip():
                active_track_id = None
            else:
                active_track_id = payload.active_track_id.strip()

        if "volume" in payload.model_fields_set and payload.volume is not None:
            volume = round(max(0.0, min(1.0, float(payload.volume))), 4)

        if "play_mode" in payload.model_fields_set and payload.play_mode is not None:
            play_mode = payload.play_mode

        if "auto_resume" in payload.model_fields_set and isinstance(payload.auto_resume, bool):
            auto_resume = payload.auto_resume

        await repo.set(
            AMBIENT_BGM_PREF_KEY,
            json.dumps(
                {
                    "active_track_id": active_track_id,
                    "volume": volume,
                    "play_mode": play_mode,
                    "auto_resume": auto_resume,
                },
                ensure_ascii=False,
            ),
        )

    return AmbientBgmPreference(
        active_track_id=active_track_id,
        volume=volume,
        play_mode=play_mode,
        auto_resume=auto_resume,
        has_saved_preference=True,
    )


@router.post("/upload", response_model=AmbientBgmTrack, status_code=status.HTTP_201_CREATED)
async def upload_ambient_bgm_track(
    request: Request,
    file: Annotated[UploadFile, File(...)],
    title: Annotated[str | None, Form()] = None,
    kind: Annotated[AmbientBgmKind, Form()] = "music",
    duration_s: Annotated[float | None, Form()] = None,
    _: str = Depends(verify_session_token),
) -> AmbientBgmTrack:
    """Upload a user ambient BGM track (.ogg, .mp3, .wav, .flac, <=50 MB)."""
    store = _resolve_ambient_bgm_store(request)
    tmp_path: Path | None = None
    try:
        tmp_path = await _stream_upload_to_temp_file(file, MAX_BGM_BYTES)
        return await asyncio.to_thread(
            store.save_track_from_file,
            tmp_path,
            original_filename=file.filename,
            title=title,
            kind=kind,
            duration_s=duration_s,
        )
    except (
        AmbientBgmPayloadTooLargeError,
        AmbientBgmLimitExceededError,
        AmbientBgmValidationError,
    ) as exc:
        _raise_http_for_store_error(exc)
        raise
    finally:
        if tmp_path is not None and tmp_path.exists():
            try:
                tmp_path.unlink()
            except OSError:
                pass


@router.patch("/{track_id}", response_model=AmbientBgmTrack)
async def update_ambient_bgm_track(
    track_id: str,
    payload: AmbientBgmTrackUpdate,
    request: Request,
    _: str = Depends(verify_session_token),
) -> AmbientBgmTrack:
    """Update title/kind of a user-uploaded ambient BGM track (built-in returns 403)."""
    store = _resolve_ambient_bgm_store(request)
    try:
        return await asyncio.to_thread(store.update_track, track_id, payload)
    except (
        AmbientBgmReadOnlyError,
        AmbientBgmNotFoundError,
        AmbientBgmValidationError,
    ) as exc:
        _raise_http_for_store_error(exc)
        raise


@router.delete("/{track_id}", response_model=DeleteAmbientBgmResponse)
async def delete_ambient_bgm_track(
    track_id: str,
    request: Request,
    _: str = Depends(verify_session_token),
) -> DeleteAmbientBgmResponse:
    """Delete a user-uploaded ambient BGM track and clear stale active_track_id if needed."""
    store = _resolve_ambient_bgm_store(request)
    try:
        await asyncio.to_thread(store.delete_track, track_id)
    except (
        AmbientBgmReadOnlyError,
        AmbientBgmNotFoundError,
        AmbientBgmValidationError,
    ) as exc:
        _raise_http_for_store_error(exc)
        raise

    db = _resolve_db_manager(request)
    async with db.get_connection() as conn:
        await ensure_db_migrated(db, conn)
        repo = AppSettingRepository(conn)
        raw = await repo.get(AMBIENT_BGM_PREF_KEY)
        current = parse_stored_ambient_bgm_pref(raw)
        if current.has_saved_preference and current.active_track_id == track_id:
            await repo.set(
                AMBIENT_BGM_PREF_KEY,
                json.dumps(
                    {
                        "active_track_id": None,
                        "volume": current.volume,
                        "play_mode": current.play_mode,
                        "auto_resume": current.auto_resume,
                    },
                    ensure_ascii=False,
                ),
            )

    return DeleteAmbientBgmResponse(deleted=True, track_id=track_id)


@router.get("/{track_id}/audio")
async def stream_ambient_bgm_audio(
    track_id: str,
    request: Request,
    _: str = Depends(verify_session_token),
) -> FileResponse:
    """Serve an ambient BGM audio file with private cache headers."""
    store = _resolve_ambient_bgm_store(request)
    try:
        entry, audio_path = await asyncio.to_thread(store.resolve_audio_path, track_id)
    except (AmbientBgmNotFoundError, AmbientBgmValidationError) as exc:
        _raise_http_for_store_error(exc)
        raise
    return FileResponse(
        path=audio_path,
        media_type=entry.mime_type,
        headers={"Cache-Control": "private, max-age=3600"},
    )
