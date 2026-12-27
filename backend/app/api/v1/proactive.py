"""Authenticated Proactive Companion REST endpoints (M5 Task 5.1).

Provides 10 endpoints under `/api/v1/proactive`:
1. `GET /api/v1/proactive/settings`
2. `PATCH /api/v1/proactive/settings`
3. `GET /api/v1/proactive/reminders`
4. `POST /api/v1/proactive/reminders`
5. `PATCH /api/v1/proactive/reminders/{reminder_id}`
6. `DELETE /api/v1/proactive/reminders/{reminder_id}`
7. `POST /api/v1/proactive/reminders/{reminder_id}/complete`
8. `POST /api/v1/proactive/reminders/{reminder_id}/snooze`
9. `GET /api/v1/proactive/events`
10. `POST /api/v1/proactive/evaluate`
"""

from __future__ import annotations

from datetime import datetime
from typing import Annotated, Literal, cast

from fastapi import APIRouter, Body, Depends, HTTPException, Query, Request
from fastapi import status as http_status
from pydantic import BaseModel, Field, field_validator

from app.api.v1.orchestrator_deps import get_proactive_service_from_state
from app.core.security import verify_session_token
from app.proactive.policy_engine import validate_hhmm, validate_timezone
from app.proactive.service import EvaluateTriggersResult, ProactiveService
from app.storage.repositories import (
    ProactiveEventRecord,
    ProactiveRuleRecord,
    ReminderRecord,
)

router = APIRouter()

_CHARACTER_ID_PATTERN = r"^[a-z0-9][a-z0-9_-]{0,63}$"

ReminderType = Literal["scheduled", "bedtime", "break", "custom"]
RepeatRule = Literal["none", "daily"]
ReminderStatus = Literal["pending", "snoozed", "completed", "dismissed"]
ProactiveTriggerKind = Literal["inactivity", "reminder", "bedtime"]
ProactiveDecisionKind = Literal["delivered", "deferred", "dropped"]


class ProactiveSettingsPublic(BaseModel):
    """Public representation of per-character proactive companion settings."""

    character_id: str
    enabled: bool
    timezone: str
    quiet_hours_enabled: bool = True
    quiet_hours_start: str
    quiet_hours_end: str
    max_messages_per_day: int
    cooldown_minutes: int
    inactivity_enabled: bool
    inactivity_minutes: int
    reminders_enabled: bool
    bedtime_enabled: bool
    bedtime_time: str
    updated_at: str


class UpdateProactiveSettingsRequest(BaseModel):
    """Request payload for `PATCH /api/v1/proactive/settings`."""

    character_id: str = Field(default="miku_nakano", pattern=_CHARACTER_ID_PATTERN)
    enabled: bool | None = None
    timezone: str | None = None
    quiet_hours_enabled: bool | None = None
    quiet_hours_start: str | None = None
    quiet_hours_end: str | None = None
    max_messages_per_day: int | None = Field(default=None, ge=0)
    cooldown_minutes: int | None = Field(default=None, ge=0)
    inactivity_enabled: bool | None = None
    inactivity_minutes: int | None = Field(default=None, ge=1)
    reminders_enabled: bool | None = None
    bedtime_enabled: bool | None = None
    bedtime_time: str | None = None

    @field_validator("timezone")
    @classmethod
    def _validate_iana_timezone(cls, value: str | None) -> str | None:
        if value is None:
            return None
        validate_timezone(value)
        return value

    @field_validator("quiet_hours_start", "quiet_hours_end", "bedtime_time")
    @classmethod
    def _validate_time_hhmm(cls, value: str | None) -> str | None:
        if value is None:
            return None
        validate_hhmm(value)
        return value


class ReminderPublic(BaseModel):
    """Public representation of a persisted reminder."""

    id: str
    character_id: str
    title: str
    reminder_type: ReminderType
    due_at: str
    repeat_rule: RepeatRule
    status: ReminderStatus
    snoozed_until: str | None = None
    last_triggered_at: str | None = None
    created_at: str
    updated_at: str


class RemindersListResponse(BaseModel):
    """Response payload for `GET /api/v1/proactive/reminders`."""

    reminders: list[ReminderPublic]
    total: int


class CreateReminderRequest(BaseModel):
    """Request payload for `POST /api/v1/proactive/reminders`."""

    character_id: str = Field(default="miku_nakano", pattern=_CHARACTER_ID_PATTERN)
    title: str = Field(min_length=1, max_length=200)
    reminder_type: ReminderType = "scheduled"
    due_at: datetime
    repeat_rule: RepeatRule = "none"

    @field_validator("title")
    @classmethod
    def _strip_title(cls, value: str) -> str:
        cleaned = value.strip()
        if not cleaned:
            raise ValueError("Reminder title must not be blank.")
        return cleaned


class UpdateReminderRequest(BaseModel):
    """Request payload for `PATCH /api/v1/proactive/reminders/{reminder_id}`."""

    title: str | None = Field(default=None, min_length=1, max_length=200)
    reminder_type: ReminderType | None = None
    due_at: datetime | None = None
    repeat_rule: RepeatRule | None = None
    status: ReminderStatus | None = None
    snoozed_until: datetime | None = None

    @field_validator("title")
    @classmethod
    def _strip_optional_title(cls, value: str | None) -> str | None:
        if value is None:
            return None
        cleaned = value.strip()
        if not cleaned:
            raise ValueError("Reminder title must not be blank.")
        return cleaned


class DeleteReminderResponse(BaseModel):
    """Response payload for `DELETE /api/v1/proactive/reminders/{reminder_id}`."""

    deleted: bool = True
    reminder_id: str


class SnoozeReminderRequest(BaseModel):
    """Optional request body for `POST /api/v1/proactive/reminders/{reminder_id}/snooze`."""

    minutes: int = Field(default=30, ge=1, le=1440)


class ProactiveEventPublic(BaseModel):
    """Public representation of a proactive decision/delivery audit event."""

    id: str
    character_id: str
    trigger_type: ProactiveTriggerKind
    dedupe_key: str
    decision: ProactiveDecisionKind
    reason_code: str
    reminder_id: str | None = None
    message_ja: str
    subtitle_vi: str
    emotion: str
    created_at: str


class ProactiveEventsListResponse(BaseModel):
    """Response payload for `GET /api/v1/proactive/events`."""

    character_id: str
    events: list[ProactiveEventPublic]
    total: int


class EvaluateProactiveRequest(BaseModel):
    """Optional request body for `POST /api/v1/proactive/evaluate`."""

    character_id: str = Field(default="miku_nakano", pattern=_CHARACTER_ID_PATTERN)
    now: datetime | None = None


class EvaluatedTriggerOutcomePublic(BaseModel):
    """Per-trigger evaluation outcome returned by `POST /api/v1/proactive/evaluate`."""

    trigger_type: str
    dedupe_key: str
    allowed: bool
    decision: str
    reason_code: str
    reminder_id: str | None = None
    event_id: str | None = None
    logged: bool


class EvaluateProactiveResponse(BaseModel):
    """Response payload for `POST /api/v1/proactive/evaluate`."""

    character_id: str
    evaluated_at: str
    evaluated_count: int
    delivered_count: int
    deferred_count: int
    dropped_count: int
    broadcast_deliveries: int
    outcomes: list[EvaluatedTriggerOutcomePublic]


def _get_proactive_service(request: Request) -> ProactiveService:
    return get_proactive_service_from_state(request.app.state)


def _to_settings_public(record: ProactiveRuleRecord) -> ProactiveSettingsPublic:
    return ProactiveSettingsPublic(
        character_id=record.character_id,
        enabled=record.enabled,
        timezone=record.timezone,
        quiet_hours_enabled=record.quiet_hours_enabled,
        quiet_hours_start=record.quiet_hours_start,
        quiet_hours_end=record.quiet_hours_end,
        max_messages_per_day=record.max_messages_per_day,
        cooldown_minutes=record.cooldown_minutes,
        inactivity_enabled=record.inactivity_enabled,
        inactivity_minutes=record.inactivity_minutes,
        reminders_enabled=record.reminders_enabled,
        bedtime_enabled=record.bedtime_enabled,
        bedtime_time=record.bedtime_time,
        updated_at=record.updated_at,
    )


def _to_reminder_public(record: ReminderRecord) -> ReminderPublic:
    return ReminderPublic(
        id=record.id,
        character_id=record.character_id,
        title=record.title,
        reminder_type=cast(ReminderType, record.reminder_type),
        due_at=record.due_at,
        repeat_rule=cast(RepeatRule, record.repeat_rule),
        status=cast(ReminderStatus, record.status),
        snoozed_until=record.snoozed_until,
        last_triggered_at=record.last_triggered_at,
        created_at=record.created_at,
        updated_at=record.updated_at,
    )


def _to_event_public(record: ProactiveEventRecord) -> ProactiveEventPublic:
    return ProactiveEventPublic(
        id=record.id,
        character_id=record.character_id,
        trigger_type=cast(ProactiveTriggerKind, record.trigger_type),
        dedupe_key=record.dedupe_key,
        decision=cast(ProactiveDecisionKind, record.decision),
        reason_code=record.reason_code,
        reminder_id=record.reminder_id,
        message_ja=record.message_ja,
        subtitle_vi=record.subtitle_vi,
        emotion=record.emotion,
        created_at=record.created_at,
    )


def _to_evaluate_response(result: EvaluateTriggersResult) -> EvaluateProactiveResponse:
    return EvaluateProactiveResponse(
        character_id=result.character_id,
        evaluated_at=result.evaluated_at,
        evaluated_count=result.evaluated_count,
        delivered_count=result.delivered_count,
        deferred_count=result.deferred_count,
        dropped_count=result.dropped_count,
        broadcast_deliveries=result.broadcast_deliveries,
        outcomes=[
            EvaluatedTriggerOutcomePublic(
                trigger_type=item.trigger_type,
                dedupe_key=item.dedupe_key,
                allowed=item.allowed,
                decision=item.decision,
                reason_code=item.reason_code,
                reminder_id=item.reminder_id,
                event_id=item.event_id,
                logged=item.logged,
            )
            for item in result.outcomes
        ],
    )


def _reminder_not_found() -> HTTPException:
    return HTTPException(
        status_code=http_status.HTTP_404_NOT_FOUND,
        detail={
            "error": "reminder_not_found",
            "message": "Reminder record not found.",
        },
    )


@router.get(
    "/settings",
    response_model=ProactiveSettingsPublic,
    summary="Get proactive companion policy settings for a character",
)
async def get_proactive_settings(
    request: Request,
    character_id: Annotated[str, Query(pattern=_CHARACTER_ID_PATTERN)] = "miku_nakano",
    _token: str = Depends(verify_session_token),
) -> ProactiveSettingsPublic:
    """Return current or safe-default opt-in proactive rules for `character_id`."""
    service = _get_proactive_service(request)
    rule = await service.get_settings(character_id)
    return _to_settings_public(rule)


@router.patch(
    "/settings",
    response_model=ProactiveSettingsPublic,
    summary="Update proactive companion policy settings for a character",
)
async def update_proactive_settings(
    payload: UpdateProactiveSettingsRequest,
    request: Request,
    _token: str = Depends(verify_session_token),
) -> ProactiveSettingsPublic:
    """Validate and update toggles, timezone, quiet hours, cooldown, and daily cap."""
    service = _get_proactive_service(request)
    updated = await service.update_settings(
        character_id=payload.character_id,
        enabled=payload.enabled,
        timezone=payload.timezone,
        quiet_hours_enabled=payload.quiet_hours_enabled,
        quiet_hours_start=payload.quiet_hours_start,
        quiet_hours_end=payload.quiet_hours_end,
        max_messages_per_day=payload.max_messages_per_day,
        cooldown_minutes=payload.cooldown_minutes,
        inactivity_enabled=payload.inactivity_enabled,
        inactivity_minutes=payload.inactivity_minutes,
        reminders_enabled=payload.reminders_enabled,
        bedtime_enabled=payload.bedtime_enabled,
        bedtime_time=payload.bedtime_time,
    )
    return _to_settings_public(updated)


@router.get(
    "/reminders",
    response_model=RemindersListResponse,
    summary="List reminders for a character",
)
async def list_reminders(
    request: Request,
    character_id: Annotated[str, Query(pattern=_CHARACTER_ID_PATTERN)] = "miku_nakano",
    status: ReminderStatus | None = None,
    limit: Annotated[int, Query(ge=1, le=500)] = 200,
    offset: Annotated[int, Query(ge=0)] = 0,
    _token: str = Depends(verify_session_token),
) -> RemindersListResponse:
    """List persisted reminders filtered by optional status."""
    service = _get_proactive_service(request)
    records = await service.list_reminders(
        character_id,
        status=status,
        limit=limit,
        offset=offset,
    )
    public_items = [_to_reminder_public(item) for item in records]
    return RemindersListResponse(reminders=public_items, total=len(public_items))


@router.post(
    "/reminders",
    response_model=ReminderPublic,
    summary="Create a proactive reminder",
)
async def create_reminder(
    payload: CreateReminderRequest,
    request: Request,
    _token: str = Depends(verify_session_token),
) -> ReminderPublic:
    """Create a scheduled, bedtime, break, or custom reminder."""
    service = _get_proactive_service(request)
    created = await service.create_reminder(
        character_id=payload.character_id,
        title=payload.title,
        reminder_type=payload.reminder_type,
        due_at=payload.due_at.isoformat(),
        repeat_rule=payload.repeat_rule,
    )
    return _to_reminder_public(created)


@router.patch(
    "/reminders/{reminder_id}",
    response_model=ReminderPublic,
    summary="Update a proactive reminder",
)
async def update_reminder(
    reminder_id: str,
    payload: UpdateReminderRequest,
    request: Request,
    _token: str = Depends(verify_session_token),
) -> ReminderPublic:
    """Update reminder fields by `reminder_id`."""
    if (
        payload.title is None
        and payload.reminder_type is None
        and payload.due_at is None
        and payload.repeat_rule is None
        and payload.status is None
        and payload.snoozed_until is None
    ):
        raise HTTPException(
            status_code=http_status.HTTP_400_BAD_REQUEST,
            detail={
                "error": "empty_update",
                "message": "At least one reminder field must be provided for update.",
            },
        )
    service = _get_proactive_service(request)
    updated = await service.update_reminder(
        reminder_id,
        title=payload.title,
        reminder_type=payload.reminder_type,
        due_at=payload.due_at.isoformat() if payload.due_at is not None else None,
        repeat_rule=payload.repeat_rule,
        status=payload.status,
        snoozed_until=(
            payload.snoozed_until.isoformat() if payload.snoozed_until is not None else None
        ),
    )
    if updated is None:
        raise _reminder_not_found()
    return _to_reminder_public(updated)


@router.delete(
    "/reminders/{reminder_id}",
    response_model=DeleteReminderResponse,
    summary="Delete a proactive reminder",
)
async def delete_reminder(
    reminder_id: str,
    request: Request,
    _token: str = Depends(verify_session_token),
) -> DeleteReminderResponse:
    """Delete a reminder record by `reminder_id`."""
    service = _get_proactive_service(request)
    deleted = await service.delete_reminder(reminder_id)
    if not deleted:
        raise _reminder_not_found()
    return DeleteReminderResponse(deleted=True, reminder_id=reminder_id)


@router.post(
    "/reminders/{reminder_id}/complete",
    response_model=ReminderPublic,
    summary="Mark a proactive reminder as completed",
)
async def complete_reminder(
    reminder_id: str,
    request: Request,
    _token: str = Depends(verify_session_token),
) -> ReminderPublic:
    """Mark reminder `status='completed'` and clear any snooze deferral."""
    service = _get_proactive_service(request)
    completed = await service.complete_reminder(reminder_id)
    if completed is None:
        raise _reminder_not_found()
    return _to_reminder_public(completed)


@router.post(
    "/reminders/{reminder_id}/snooze",
    response_model=ReminderPublic,
    summary="Snooze a proactive reminder for N minutes",
)
async def snooze_reminder(
    reminder_id: str,
    request: Request,
    body: Annotated[SnoozeReminderRequest | None, Body()] = None,
    _token: str = Depends(verify_session_token),
) -> ReminderPublic:
    """Defer reminder delivery by `minutes` (default 30)."""
    service = _get_proactive_service(request)
    minutes = body.minutes if body is not None else 30
    snoozed = await service.snooze_reminder(reminder_id, minutes=minutes)
    if snoozed is None:
        raise _reminder_not_found()
    return _to_reminder_public(snoozed)


@router.get(
    "/events",
    response_model=ProactiveEventsListResponse,
    summary="List proactive policy evaluation and delivery events",
)
async def list_proactive_events(
    request: Request,
    character_id: Annotated[str, Query(pattern=_CHARACTER_ID_PATTERN)] = "miku_nakano",
    decision: ProactiveDecisionKind | None = None,
    trigger_type: ProactiveTriggerKind | None = None,
    limit: Annotated[int, Query(ge=1, le=500)] = 100,
    offset: Annotated[int, Query(ge=0)] = 0,
    _token: str = Depends(verify_session_token),
) -> ProactiveEventsListResponse:
    """List proactive audit events newest-first with optional filters."""
    service = _get_proactive_service(request)
    records = await service.list_events(
        character_id,
        decision=decision,
        trigger_type=trigger_type,
        limit=limit,
        offset=offset,
    )
    public_events = [_to_event_public(item) for item in records]
    return ProactiveEventsListResponse(
        character_id=character_id,
        events=public_events,
        total=len(public_events),
    )


@router.post(
    "/evaluate",
    response_model=EvaluateProactiveResponse,
    summary="Trigger an immediate proactive policy & trigger evaluation pass",
)
async def evaluate_proactive_triggers(
    request: Request,
    character_id: Annotated[str | None, Query(pattern=_CHARACTER_ID_PATTERN)] = None,
    body: Annotated[EvaluateProactiveRequest | None, Body()] = None,
    _token: str = Depends(verify_session_token),
) -> EvaluateProactiveResponse:
    """Evaluate all due triggers for a character immediately under ADR-009 policy."""
    service = _get_proactive_service(request)
    resolved_character_id = (
        body.character_id
        if body is not None
        else (character_id if character_id is not None else "miku_nakano")
    )
    now_dt = body.now if body is not None else None
    result = await service.evaluate_due_triggers(
        resolved_character_id,
        now=now_dt,
        respect_startup_grace=False,
    )
    return _to_evaluate_response(result)
