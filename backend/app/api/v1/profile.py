"""REST API endpoints for dynamic user addressing & pronoun preferences."""

from __future__ import annotations

from fastapi import APIRouter, Depends, HTTPException, Request, status

from app.core.security import verify_session_token
from app.domain.addressing import (
    UserAddressingProfile,
    UserAddressingUpdateRequest,
    get_user_addressing_profile,
    save_user_addressing_profile,
)
from app.storage.database import DatabaseManager, db_manager, ensure_db_migrated

router = APIRouter()


def _resolve_db_manager(request: Request) -> DatabaseManager:
    active = getattr(request.app.state, "db_manager", None)
    return active if isinstance(active, DatabaseManager) else db_manager


@router.get("/addressing", response_model=UserAddressingProfile)
async def get_addressing_preference(
    request: Request,
    _: str = Depends(verify_session_token),
) -> UserAddressingProfile:
    """Read user name and pronoun preferences from SQLite `app_settings`."""
    db = _resolve_db_manager(request)
    async with db.get_connection() as conn:
        await ensure_db_migrated(db, conn)
        return await get_user_addressing_profile(conn)


@router.put("/addressing", response_model=UserAddressingProfile)
async def update_addressing_preference(
    payload: UserAddressingUpdateRequest,
    request: Request,
    _: str = Depends(verify_session_token),
) -> UserAddressingProfile:
    """Merge and persist user name and pronoun preferences into SQLite `app_settings`."""
    db = _resolve_db_manager(request)
    try:
        async with db.get_connection() as conn:
            await ensure_db_migrated(db, conn)
            return await save_user_addressing_profile(conn, payload)
    except ValueError as exc:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail=str(exc),
        ) from exc
