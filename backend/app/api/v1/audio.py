"""Authenticated ephemeral audio retrieval endpoint (M1 Task 1.3)."""

from __future__ import annotations

from fastapi import APIRouter, Depends, HTTPException, Request, Response, status

from app.core.audio_store import EphemeralAudioStore
from app.core.security import verify_session_token

router = APIRouter()


def _get_audio_store(request: Request) -> EphemeralAudioStore:
    store = getattr(request.app.state, "audio_store", None)
    if isinstance(store, EphemeralAudioStore):
        return store
    created = EphemeralAudioStore()
    request.app.state.audio_store = created
    return created


@router.get(
    "/{audio_id}",
    summary="Fetch ephemeral synthesized TTS audio clip",
)
async def get_ephemeral_audio(
    audio_id: str,
    request: Request,
    _token: str = Depends(verify_session_token),
) -> Response:
    """Return synthesized audio bytes from `EphemeralAudioStore` with `Cache-Control: no-store`."""
    store = _get_audio_store(request)
    clip = store.get(audio_id)
    if clip is None:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail={
                "error": "audio_not_found",
                "message": "Audio clip không tồn tại hoặc đã hết hạn.",
            },
        )
    return Response(
        content=clip.data,
        media_type=clip.mime_type,
        headers={"Cache-Control": "no-store"},
    )
