"""Authenticated long-term memory & relationship profile REST endpoints (M4 Task 4.1).

Provides 8 endpoints under `/api/v1/memories`:
1. `GET /api/v1/memories`
2. `POST /api/v1/memories`
3. `GET /api/v1/memories/changelog`
4. `GET /api/v1/memories/export`
5. `PATCH /api/v1/memories/settings`
6. `POST /api/v1/memories/undo/{log_id}`
7. `PATCH /api/v1/memories/{memory_id}`
8. `DELETE /api/v1/memories/{memory_id}`
"""

from __future__ import annotations

from typing import Annotated, Any, Literal, cast

from fastapi import APIRouter, Body, Depends, HTTPException, Query, Request
from fastapi import status as http_status
from pydantic import BaseModel, Field, field_validator

from app.api.v1.orchestrator_deps import get_memory_service_from_state
from app.core import config as app_config
from app.core.security import verify_session_token
from app.memory.sensitivity_filter import SensitivityViolationError
from app.memory.service import MemoryService
from app.storage.repositories import (
    MemoryChangeLogRecord,
    MemoryRecord,
    RelationshipProfileRecord,
)

router = APIRouter()

_CHARACTER_ID_PATTERN = r"^[a-z0-9][a-z0-9_-]{0,63}$"

M4MemoryStatus = Literal["active", "low_confidence", "conflict", "superseded", "deleted"]
M4MemoryType = Literal["preference", "fact", "goal", "routine", "relationship"]


class MemoryPublic(BaseModel):
    """Public representation of a stored long-term memory record."""

    id: str
    character_id: str
    memory_type: M4MemoryType
    memory_key: str
    content: str
    source_message_ids: list[str]
    confidence: float
    importance: float
    status: M4MemoryStatus
    sensitivity: str
    version: int
    updated_by: str
    change_reason: str
    created_at: str
    updated_at: str


class RelationshipProfilePublic(BaseModel):
    """Public representation of adaptive per-character relationship stats."""

    character_id: str
    bond_level: int
    bond_xp: int
    total_turns: int
    companion_days: int = 0
    preferred_topics: list[str]
    memory_enabled: bool
    version: int
    updated_at: str


class MemoriesListResponse(BaseModel):
    """Response payload for `GET /api/v1/memories`."""

    memories: list[MemoryPublic]
    relationship_profile: RelationshipProfilePublic
    total: int


class CreateMemoryRequest(BaseModel):
    """Request payload for `POST /api/v1/memories`."""

    character_id: str = Field(default="miku_nakano", pattern=_CHARACTER_ID_PATTERN)
    memory_type: M4MemoryType
    memory_key: str | None = Field(default=None, max_length=128)
    content: str = Field(min_length=1, max_length=2000)
    importance: float = Field(default=0.5, ge=0.0, le=1.0)
    reason: str = Field(default="manual_create", max_length=200)

    @field_validator("content")
    @classmethod
    def _strip_non_empty_content(cls, value: str) -> str:
        cleaned = value.strip()
        if not cleaned:
            raise ValueError("Memory content must not be blank.")
        return cleaned


class MemoryChangeLogPublic(BaseModel):
    """Public representation of an append-only memory change log entry."""

    log_id: str
    memory_id: str
    action: str
    actor: str
    version: int
    reason: str
    previous_snapshot_json: dict[str, Any] | None = None
    new_snapshot_json: dict[str, Any] | None = None
    created_at: str


class MemoryChangelogResponse(BaseModel):
    """Response payload for `GET /api/v1/memories/changelog`."""

    character_id: str
    entries: list[MemoryChangeLogPublic]
    total: int


class MemoryExportResponse(BaseModel):
    """Response payload for `GET /api/v1/memories/export`."""

    character_id: str
    exported_at: str
    relationship_profile: RelationshipProfilePublic
    memories: list[dict[str, Any]]
    change_log: list[dict[str, Any]]


class UpdateMemorySettingsRequest(BaseModel):
    """Request payload for `PATCH /api/v1/memories/settings`."""

    character_id: str = Field(default="miku_nakano", pattern=_CHARACTER_ID_PATTERN)
    memory_enabled: bool


class UndoMemoryRequest(BaseModel):
    """Optional request body for `POST /api/v1/memories/undo/{log_id}`."""

    reason: str = Field(default="user_undo", max_length=200)


class UpdateMemoryRequest(BaseModel):
    """Request payload for `PATCH /api/v1/memories/{memory_id}`."""

    content: str | None = Field(default=None, min_length=1, max_length=2000)
    status: M4MemoryStatus | None = None
    importance: float | None = Field(default=None, ge=0.0, le=1.0)
    reason: str = Field(default="user_edit", max_length=200)

    @field_validator("content")
    @classmethod
    def _strip_optional_content(cls, value: str | None) -> str | None:
        if value is None:
            return None
        cleaned = value.strip()
        if not cleaned:
            raise ValueError("Memory content must not be blank.")
        return cleaned


class DeleteMemoryResponse(BaseModel):
    """Response payload for `DELETE /api/v1/memories/{memory_id}`."""

    deleted: bool = True
    memory: MemoryPublic


def _get_memory_service(request: Request) -> MemoryService:
    return get_memory_service_from_state(request.app.state)


def _to_memory_public(record: MemoryRecord) -> MemoryPublic:
    return MemoryPublic(
        id=record.id,
        character_id=record.character_id,
        memory_type=cast(M4MemoryType, record.memory_type),
        memory_key=record.memory_key,
        content=record.content,
        source_message_ids=list(record.source_message_ids_json),
        confidence=float(record.confidence),
        importance=float(record.importance),
        status=cast(M4MemoryStatus, record.status),
        sensitivity=record.sensitivity,
        version=int(record.version),
        updated_by=record.updated_by,
        change_reason=record.change_reason,
        created_at=record.created_at,
        updated_at=record.updated_at,
    )


def _to_profile_public(
    profile: RelationshipProfileRecord,
    *,
    companion_days: int = 0,
) -> RelationshipProfilePublic:
    return RelationshipProfilePublic(
        character_id=profile.character_id,
        bond_level=profile.bond_level,
        bond_xp=profile.bond_xp,
        total_turns=profile.total_turns,
        companion_days=companion_days,
        preferred_topics=list(profile.preferred_topics_json),
        memory_enabled=profile.memory_enabled,
        version=profile.version,
        updated_at=profile.updated_at,
    )


def _to_changelog_public(entry: MemoryChangeLogRecord) -> MemoryChangeLogPublic:
    return MemoryChangeLogPublic(
        log_id=entry.log_id,
        memory_id=entry.memory_id,
        action=entry.action,
        actor=entry.actor,
        version=entry.version,
        reason=entry.reason,
        previous_snapshot_json=entry.previous_snapshot_json,
        new_snapshot_json=entry.new_snapshot_json,
        created_at=entry.created_at,
    )


def _sensitivity_http_400(exc: SensitivityViolationError) -> HTTPException:
    return HTTPException(
        status_code=http_status.HTTP_400_BAD_REQUEST,
        detail={
            "error": "sensitive_content_blocked",
            "category": exc.matched_category,
            "message": str(exc),
        },
    )


@router.get(
    "",
    response_model=MemoriesListResponse,
    summary="List long-term memories and relationship profile for a character",
)
async def list_memories(
    request: Request,
    character_id: Annotated[str, Query(pattern=_CHARACTER_ID_PATTERN)] = "miku_nakano",
    status: M4MemoryStatus | None = None,
    memory_type: M4MemoryType | None = None,
    limit: Annotated[int, Query(ge=1, le=500)] = 200,
    offset: Annotated[int, Query(ge=0)] = 0,
    _token: str = Depends(verify_session_token),
) -> MemoriesListResponse:
    """List persisted memories (filtered by optional status/type) and relationship stats."""
    service = _get_memory_service(request)
    records = await service.list_memories(
        character_id,
        status=status,
        memory_type=memory_type,
        limit=limit,
        offset=offset,
    )
    profile = await service.get_relationship_profile(character_id)
    companion_days = await service.compute_companion_days(character_id)
    public_memories = [_to_memory_public(item) for item in records]
    return MemoriesListResponse(
        memories=public_memories,
        relationship_profile=_to_profile_public(profile, companion_days=companion_days),
        total=len(public_memories),
    )


@router.post(
    "",
    response_model=MemoryPublic,
    summary="Create a manual user-owned memory record",
)
async def create_memory(
    payload: CreateMemoryRequest,
    request: Request,
    _token: str = Depends(verify_session_token),
) -> MemoryPublic:
    """Create a manual memory after running SensitivityFilter (zero-echo on rejection)."""
    service = _get_memory_service(request)
    clean_reason = payload.reason.strip() or "manual_create"
    clean_key = payload.memory_key.strip() if payload.memory_key and payload.memory_key.strip() else None
    try:
        created = await service.create_manual_memory(
            character_id=payload.character_id,
            memory_type=payload.memory_type,
            content=payload.content,
            memory_key=clean_key,
            importance=payload.importance,
            reason=clean_reason,
        )
    except SensitivityViolationError as exc:
        raise _sensitivity_http_400(exc) from exc
    return _to_memory_public(created)


# Static routes MUST be declared before `/{memory_id}` so FastAPI does not capture them as IDs.


@router.get(
    "/changelog",
    response_model=MemoryChangelogResponse,
    summary="List append-only memory change log entries",
)
async def list_memory_changelog(
    request: Request,
    character_id: Annotated[str, Query(pattern=_CHARACTER_ID_PATTERN)] = "miku_nakano",
    memory_id: str | None = None,
    limit: Annotated[int, Query(ge=1, le=500)] = 100,
    offset: Annotated[int, Query(ge=0)] = 0,
    _token: str = Depends(verify_session_token),
) -> MemoryChangelogResponse:
    """List append-only change log entries for a character (optionally filtered by memory_id)."""
    service = _get_memory_service(request)
    entries = await service.list_changelog(
        character_id,
        memory_id=memory_id,
        limit=limit,
        offset=offset,
    )
    public_entries = [_to_changelog_public(entry) for entry in entries]
    return MemoryChangelogResponse(
        character_id=character_id,
        entries=public_entries,
        total=len(public_entries),
    )


@router.get(
    "/export",
    response_model=MemoryExportResponse,
    summary="Export full character memory data after fail-closed zero-secret verification",
)
async def export_character_memories(
    request: Request,
    character_id: Annotated[str, Query(pattern=_CHARACTER_ID_PATTERN)] = "miku_nakano",
    _token: str = Depends(verify_session_token),
) -> MemoryExportResponse:
    """Export relationship profile, all memories, and change log after zero-secret validation."""
    service = _get_memory_service(request)
    active_token = getattr(app_config.settings, "session_token", "")
    extra_tokens = [active_token] if isinstance(active_token, str) and active_token else []
    try:
        payload = await service.export_character_data(
            character_id,
            extra_forbidden_tokens=extra_tokens,
        )
    except SensitivityViolationError as exc:
        raise HTTPException(
            status_code=http_status.HTTP_500_INTERNAL_SERVER_ERROR,
            detail={
                "error": "export_sensitivity_violation",
                "category": exc.matched_category,
                "message": "Export blocked by sensitivity policy.",
            },
        ) from exc
    return MemoryExportResponse.model_validate(payload)


@router.patch(
    "/settings",
    response_model=RelationshipProfilePublic,
    summary="Toggle automatic memory extraction and retrieval for a character",
)
async def update_memory_settings(
    payload: UpdateMemorySettingsRequest,
    request: Request,
    _token: str = Depends(verify_session_token),
) -> RelationshipProfilePublic:
    """Update `relationship_profiles.memory_enabled` without modifying `persona.yaml`."""
    service = _get_memory_service(request)
    updated = await service.set_memory_enabled(payload.character_id, payload.memory_enabled)
    companion_days = await service.compute_companion_days(payload.character_id)
    return _to_profile_public(updated, companion_days=companion_days)


@router.post(
    "/undo/{log_id}",
    response_model=MemoryPublic,
    summary="Undo a logged memory mutation",
)
async def undo_memory_change(
    log_id: str,
    request: Request,
    body: Annotated[UndoMemoryRequest | None, Body()] = None,
    _token: str = Depends(verify_session_token),
) -> MemoryPublic:
    """Restore previous memory snapshot for `log_id` (or soft-delete if undoing initial create)."""
    service = _get_memory_service(request)
    reason = body.reason.strip() if body is not None and body.reason.strip() else "user_undo"
    try:
        restored = await service.undo_change(log_id, reason=reason)
    except SensitivityViolationError as exc:
        raise _sensitivity_http_400(exc) from exc
    if restored is None:
        raise HTTPException(
            status_code=http_status.HTTP_404_NOT_FOUND,
            detail={
                "error": "changelog_entry_not_found",
                "message": "Change log entry not found.",
            },
        )
    return _to_memory_public(restored)


@router.patch(
    "/{memory_id}",
    response_model=MemoryPublic,
    summary="Edit an existing memory record as user",
)
async def update_memory(
    memory_id: str,
    payload: UpdateMemoryRequest,
    request: Request,
    _token: str = Depends(verify_session_token),
) -> MemoryPublic:
    """Update content, status, or importance of a memory record (`updated_by='user'`)."""
    if payload.content is None and payload.status is None and payload.importance is None:
        raise HTTPException(
            status_code=http_status.HTTP_400_BAD_REQUEST,
            detail={
                "error": "empty_update",
                "message": "At least one of 'content', 'status', or 'importance' must be provided.",
            },
        )
    service = _get_memory_service(request)
    clean_reason = payload.reason.strip() or "user_edit"
    try:
        updated = await service.update_memory(
            memory_id,
            content=payload.content,
            status=payload.status,
            importance=payload.importance,
            reason=clean_reason,
        )
    except SensitivityViolationError as exc:
        raise _sensitivity_http_400(exc) from exc
    if updated is None:
        raise HTTPException(
            status_code=http_status.HTTP_404_NOT_FOUND,
            detail={
                "error": "memory_not_found",
                "message": "Memory record not found.",
            },
        )
    return _to_memory_public(updated)


@router.delete(
    "/{memory_id}",
    response_model=DeleteMemoryResponse,
    summary="Soft-delete a memory record",
)
async def delete_memory(
    memory_id: str,
    request: Request,
    _token: str = Depends(verify_session_token),
) -> DeleteMemoryResponse:
    """Soft-delete a memory (`status='deleted'`, `updated_by='user'`) and log the change."""
    service = _get_memory_service(request)
    deleted = await service.delete_memory(memory_id)
    if deleted is None:
        raise HTTPException(
            status_code=http_status.HTTP_404_NOT_FOUND,
            detail={
                "error": "memory_not_found",
                "message": "Memory record not found.",
            },
        )
    return DeleteMemoryResponse(deleted=True, memory=_to_memory_public(deleted))
