"""REST API endpoints for custom static & live scene backgrounds."""

from __future__ import annotations

import asyncio
import json
import os
import threading
from pathlib import Path
from tempfile import NamedTemporaryFile
from typing import Annotated, Literal

from fastapi import APIRouter, Depends, File, Form, HTTPException, Request, UploadFile, status
from fastapi.responses import FileResponse
from pydantic import BaseModel

from app.core.security import verify_session_token
from app.storage.database import DatabaseManager, db_manager, ensure_db_migrated
from app.storage.repositories import AppSettingRepository
from app.storage.scene_store import (
    MAX_THUMB_BYTES,
    MAX_VIDEO_BYTES,
    CustomSceneEntry,
    CustomSceneListResponse,
    SceneLimitExceededError,
    SceneNotFoundError,
    ScenePayloadTooLargeError,
    SceneReadOnlyError,
    SceneStore,
    SceneValidationError,
)

_UPLOAD_CHUNK_BYTES = 64 * 1024
_DEFAULT_STORE_LOCK = threading.Lock()
STAGE_SCENE_PREF_KEY = "stage_scene_pref"
PresetSceneId = Literal["default", "cozy_study", "sunset_warm"]

router = APIRouter()


class ScenePreferenceResponse(BaseModel):
    preset_scene: PresetSceneId = "default"
    custom_scene_id: str | None = None
    live_motion_enabled: bool = True
    has_saved_preference: bool = False


class ScenePreferenceUpdateRequest(BaseModel):
    preset_scene: PresetSceneId | None = None
    custom_scene_id: str | None = None
    live_motion_enabled: bool | None = None


def _resolve_db_manager(request: Request) -> DatabaseManager:
    active = getattr(request.app.state, "db_manager", None)
    return active if isinstance(active, DatabaseManager) else db_manager


def _parse_stored_scene_pref(raw: str | None) -> tuple[PresetSceneId, str | None, bool, bool]:
    if not raw:
        return "default", None, True, False
    try:
        parsed = json.loads(raw)
    except (json.JSONDecodeError, ValueError, TypeError):
        return "default", None, True, False
    if not isinstance(parsed, dict):
        return "default", None, True, False

    raw_preset = parsed.get("preset_scene")
    preset: PresetSceneId
    if raw_preset == "cozy_study":
        preset = "cozy_study"
    elif raw_preset == "sunset_warm":
        preset = "sunset_warm"
    else:
        preset = "default"
    raw_custom = parsed.get("custom_scene_id")
    custom_id = raw_custom.strip() if isinstance(raw_custom, str) and raw_custom.strip() else None
    raw_motion = parsed.get("live_motion_enabled")
    live_motion = raw_motion if isinstance(raw_motion, bool) else True
    return preset, custom_id, live_motion, True


def _resolve_scene_store(request: Request) -> SceneStore:
    active = getattr(request.app.state, "scene_store", None)
    if isinstance(active, SceneStore):
        return active
    with _DEFAULT_STORE_LOCK:
        active = getattr(request.app.state, "scene_store", None)
        if not isinstance(active, SceneStore):
            active = SceneStore()
            request.app.state.scene_store = active
        return active


async def _stream_upload_to_temp_file(upload: UploadFile, max_bytes: int) -> Path:
    """Stream an UploadFile in 64 KB chunks to a temp file, enforcing `max_bytes`."""
    total = 0
    tmp_path: Path | None = None
    try:
        with NamedTemporaryFile(mode="wb", prefix="aic_scene_", delete=False) as tmp_file:
            tmp_path = Path(tmp_file.name)
            while True:
                chunk = await upload.read(_UPLOAD_CHUNK_BYTES)
                if not chunk:
                    break
                total += len(chunk)
                if total > max_bytes:
                    limit_mb = max_bytes // (1024 * 1024)
                    raise ScenePayloadTooLargeError(
                        f"Dung lượng tệp vượt quá giới hạn {limit_mb} MB."
                    )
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


async def _read_upload_limited(upload: UploadFile, max_bytes: int) -> bytes:
    """Read an optional small UploadFile in chunks with a hard cap."""
    chunks: list[bytes] = []
    total = 0
    while True:
        chunk = await upload.read(_UPLOAD_CHUNK_BYTES)
        if not chunk:
            break
        total += len(chunk)
        if total > max_bytes:
            limit_mb = max_bytes // (1024 * 1024)
            raise ScenePayloadTooLargeError(
                f"Ảnh xem trước vượt quá giới hạn {limit_mb} MB."
            )
        chunks.append(chunk)
    return b"".join(chunks)


@router.get("", response_model=CustomSceneListResponse)
async def list_custom_scenes(
    request: Request,
    _: str = Depends(verify_session_token),
) -> CustomSceneListResponse:
    """List all custom static and live scene backgrounds."""
    store = _resolve_scene_store(request)
    scenes = await asyncio.to_thread(store.list_scenes)
    return CustomSceneListResponse(scenes=scenes)


@router.get("/preference", response_model=ScenePreferenceResponse)
async def get_scene_preference(
    request: Request,
    _: str = Depends(verify_session_token),
) -> ScenePreferenceResponse:
    """Read persisted stage background preference from SQLite `app_settings`."""
    db = _resolve_db_manager(request)
    async with db.get_connection() as conn:
        await ensure_db_migrated(db, conn)
        raw = await AppSettingRepository(conn).get(STAGE_SCENE_PREF_KEY)

    preset, custom_id, live_motion, has_saved = _parse_stored_scene_pref(raw)
    if not has_saved:
        return ScenePreferenceResponse(has_saved_preference=False)

    if custom_id is not None:
        store = _resolve_scene_store(request)
        try:
            await asyncio.to_thread(store.resolve_media_path, custom_id)
        except (SceneNotFoundError, SceneValidationError, ValueError):
            custom_id = None

    return ScenePreferenceResponse(
        preset_scene=preset,
        custom_scene_id=custom_id,
        live_motion_enabled=live_motion,
        has_saved_preference=True,
    )


@router.put("/preference", response_model=ScenePreferenceResponse)
async def update_scene_preference(
    payload: ScenePreferenceUpdateRequest,
    request: Request,
    _: str = Depends(verify_session_token),
) -> ScenePreferenceResponse:
    """Merge and persist stage background preference into SQLite `app_settings`."""
    db = _resolve_db_manager(request)
    store = _resolve_scene_store(request)

    if "custom_scene_id" in payload.model_fields_set and payload.custom_scene_id is not None:
        cleaned_custom = payload.custom_scene_id.strip()
        if cleaned_custom:
            try:
                await asyncio.to_thread(store.resolve_media_path, cleaned_custom)
            except (SceneValidationError, ValueError) as exc:
                raise HTTPException(
                    status_code=status.HTTP_400_BAD_REQUEST,
                    detail="Mã hình nền không hợp lệ.",
                ) from exc
            except SceneNotFoundError as exc:
                raise HTTPException(
                    status_code=status.HTTP_404_NOT_FOUND,
                    detail=f"Không tìm thấy hình nền '{cleaned_custom}'.",
                ) from exc

    async with db.get_connection() as conn:
        await ensure_db_migrated(db, conn)
        repo = AppSettingRepository(conn)
        raw = await repo.get(STAGE_SCENE_PREF_KEY)
        preset, custom_id, live_motion, _has_saved = _parse_stored_scene_pref(raw)

        if "preset_scene" in payload.model_fields_set and payload.preset_scene is not None:
            preset = payload.preset_scene

        if "custom_scene_id" in payload.model_fields_set:
            if payload.custom_scene_id is None or not payload.custom_scene_id.strip():
                custom_id = None
            else:
                custom_id = payload.custom_scene_id.strip()

        if (
            "live_motion_enabled" in payload.model_fields_set
            and isinstance(payload.live_motion_enabled, bool)
        ):
            live_motion = payload.live_motion_enabled

        await repo.set(
            STAGE_SCENE_PREF_KEY,
            json.dumps(
                {
                    "preset_scene": preset,
                    "custom_scene_id": custom_id,
                    "live_motion_enabled": live_motion,
                },
                ensure_ascii=False,
            ),
        )

    return ScenePreferenceResponse(
        preset_scene=preset,
        custom_scene_id=custom_id,
        live_motion_enabled=live_motion,
        has_saved_preference=True,
    )


@router.post("/upload", response_model=CustomSceneEntry, status_code=status.HTTP_201_CREATED)
async def upload_custom_scene(
    request: Request,
    file: Annotated[UploadFile, File(...)],
    title: Annotated[str | None, Form()] = None,
    thumbnail: Annotated[UploadFile | None, File()] = None,
    width: Annotated[int | None, Form()] = None,
    height: Annotated[int | None, Form()] = None,
    duration_s: Annotated[float | None, Form()] = None,
    _: str = Depends(verify_session_token),
) -> CustomSceneEntry:
    """Upload a custom image (<=15 MB) or video (<=45 MB) background."""
    store = _resolve_scene_store(request)
    tmp_path: Path | None = None
    try:
        tmp_path = await _stream_upload_to_temp_file(file, MAX_VIDEO_BYTES)
        client_thumb_bytes: bytes | None = None
        if thumbnail is not None:
            raw_thumb = await _read_upload_limited(thumbnail, MAX_THUMB_BYTES)
            if raw_thumb:
                client_thumb_bytes = raw_thumb
        return await asyncio.to_thread(
            store.save_scene_from_file,
            tmp_path,
            original_filename=file.filename,
            title=title,
            client_thumb_bytes=client_thumb_bytes,
            width=width,
            height=height,
            duration_s=duration_s,
        )
    except ScenePayloadTooLargeError as exc:
        raise HTTPException(
            status_code=status.HTTP_413_CONTENT_TOO_LARGE,
            detail=str(exc),
        ) from exc
    except (SceneValidationError, SceneLimitExceededError) as exc:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail=str(exc),
        ) from exc
    finally:
        if tmp_path is not None and tmp_path.exists():
            try:
                tmp_path.unlink()
            except OSError:
                pass


@router.get("/{scene_id}/media")
async def get_custom_scene_media(
    scene_id: str,
    request: Request,
    _: str = Depends(verify_session_token),
) -> FileResponse:
    """Stream original custom scene image or video file."""
    store = _resolve_scene_store(request)
    try:
        entry, media_path = store.resolve_media_path(scene_id)
    except SceneValidationError as exc:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail=str(exc),
        ) from exc
    except SceneReadOnlyError as exc:
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail=str(exc),
        ) from exc
    except SceneNotFoundError as exc:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail=str(exc),
        ) from exc
    return FileResponse(
        path=media_path,
        media_type=entry.mime_type,
        headers={"Cache-Control": "private, max-age=3600"},
    )


@router.get("/{scene_id}/thumb")
async def get_custom_scene_thumbnail(
    scene_id: str,
    request: Request,
    _: str = Depends(verify_session_token),
) -> FileResponse:
    """Serve server-generated 640x360 WebP thumbnail for a custom scene."""
    store = _resolve_scene_store(request)
    try:
        thumb_path = store.resolve_thumb_path(scene_id)
    except SceneValidationError as exc:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail=str(exc),
        ) from exc
    except SceneReadOnlyError as exc:
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail=str(exc),
        ) from exc
    except SceneNotFoundError as exc:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail=str(exc),
        ) from exc
    return FileResponse(
        path=thumb_path,
        media_type="image/webp",
        headers={"Cache-Control": "private, max-age=3600"},
    )


@router.delete("/{scene_id}")
async def delete_custom_scene(
    scene_id: str,
    request: Request,
    _: str = Depends(verify_session_token),
) -> dict[str, object]:
    """Delete a custom scene and remove its folder and manifest record."""
    store = _resolve_scene_store(request)
    try:
        await asyncio.to_thread(store.delete_scene, scene_id)
    except SceneValidationError as exc:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail=str(exc),
        ) from exc
    except SceneReadOnlyError as exc:
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail=str(exc),
        ) from exc
    except SceneNotFoundError as exc:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail=str(exc),
        ) from exc

    db = _resolve_db_manager(request)
    async with db.get_connection() as conn:
        await ensure_db_migrated(db, conn)
        repo = AppSettingRepository(conn)
        raw = await repo.get(STAGE_SCENE_PREF_KEY)
        preset, custom_id, live_motion, has_saved = _parse_stored_scene_pref(raw)
        if has_saved and custom_id == scene_id:
            await repo.set(
                STAGE_SCENE_PREF_KEY,
                json.dumps(
                    {
                        "preset_scene": preset,
                        "custom_scene_id": None,
                        "live_motion_enabled": live_motion,
                    },
                    ensure_ascii=False,
                ),
            )
    return {"deleted": True, "scene_id": scene_id}
