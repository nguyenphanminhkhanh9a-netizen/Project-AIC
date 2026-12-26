"""Authenticated conversation & history REST endpoints (M1 Task 1.2).

Provides:
- `GET /api/v1/conversations`
- `POST /api/v1/conversations`
- `GET /api/v1/conversations/{conversation_id}/messages`
- `POST /api/v1/conversations/{conversation_id}/turns`
"""

from __future__ import annotations

import asyncio
from typing import Annotated, Any
from uuid import uuid4

from fastapi import APIRouter, Depends, File, Form, HTTPException, Request, UploadFile, status
from pydantic import BaseModel, Field

from app.api.v1.characters import resolve_characters_dir
from app.api.v1.orchestrator_deps import build_orchestrator_from_state
from app.core.security import verify_session_token
from app.core.session_hub import get_session_hub
from app.domain.contracts import MAX_STT_AUDIO_BYTES
from app.orchestrator.conversation_orchestrator import OrchestratorTurnError
from app.storage.character_pack import CharacterPackLoader
from app.storage.custom_asset_store import validate_safe_identifier
from app.storage.database import DatabaseManager, db_manager
from app.storage.migrations import run_migrations
from app.storage.repositories import (
    CharacterRecord,
    CharacterRepository,
    ConversationRecord,
    ConversationRepository,
    MessageRecord,
    MessageRepository,
)

router = APIRouter()


class ConversationSummary(BaseModel):
    """Public metadata for a persisted SQLite conversation."""

    id: str
    character_id: str
    title: str | None = None
    status: str
    created_at: str
    updated_at: str


class ConversationsListResponse(BaseModel):
    """Response payload for GET /api/v1/conversations."""

    conversations: list[ConversationSummary]
    total: int


class CreateConversationRequest(BaseModel):
    """Request payload for POST /api/v1/conversations."""

    conversation_id: str | None = Field(
        default=None,
        min_length=1,
        max_length=128,
    )
    character_id: str = Field(
        default="miku_nakano",
        pattern=r"^[a-z0-9][a-z0-9_-]{0,63}$",
    )
    title: str | None = Field(default=None, max_length=200)


class CleanupEmptyConversationsResponse(BaseModel):
    """Response payload for DELETE /api/v1/conversations/empty."""

    deleted_count: int


class DeleteConversationResponse(BaseModel):
    """Response payload for DELETE /api/v1/conversations/{conversation_id}."""

    deleted: bool
    conversation_id: str


class StoredMessagePublic(BaseModel):
    """Public representation of a persisted message row."""

    id: str
    conversation_id: str
    role: str
    text: str
    locale: str
    metadata_json: dict[str, Any]
    created_at: str


class ConversationMessagesResponse(BaseModel):
    """Response payload for GET /api/v1/conversations/{conversation_id}/messages."""

    conversation: ConversationSummary
    messages: list[StoredMessagePublic]
    total: int


class CharacterJournalResponse(BaseModel):
    """Response payload for GET /api/v1/conversations/journal."""

    character_id: str
    messages: list[StoredMessagePublic]
    total: int
    conversation_count: int


class SubmitTurnRequest(BaseModel):
    """Request payload for POST /api/v1/conversations/{conversation_id}/turns."""

    text: str = Field(min_length=1, max_length=8000)
    character_id: str = Field(
        default="miku_nakano",
        pattern=r"^[a-z0-9][a-z0-9_-]{0,63}$",
    )


class SubmitTurnResponse(BaseModel):
    """Response payload for POST /api/v1/conversations/{conversation_id}/turns."""

    conversation_id: str
    turn_id: str
    character_id: str
    user_message_id: str
    assistant_message_id: str
    text: str
    output_language: str
    subtitle_translations: dict[str, str]
    emotion: str
    intensity: float
    asset_id: str


class SubmitVoiceTurnResponse(BaseModel):
    """Response payload for POST /api/v1/conversations/{conversation_id}/voice-turn."""

    conversation_id: str
    turn_id: str
    character_id: str
    ignored_empty: bool
    cancelled: bool = False
    transcript_text: str = ""
    detected_language: str = "und"
    confidence: float | None = None
    stt_latency_ms: int = 0
    assistant_text: str | None = None
    subtitle_translations: dict[str, str] = Field(default_factory=dict)
    emotion: str | None = None
    asset_id: str | None = None
    audio_id: str | None = None


def _get_db_manager(request: Request) -> DatabaseManager:
    manager = getattr(request.app.state, "db_manager", None)
    return manager if isinstance(manager, DatabaseManager) else db_manager


def _to_summary(record: ConversationRecord) -> ConversationSummary:
    return ConversationSummary(
        id=record.id,
        character_id=record.character_id,
        title=record.title,
        status=record.status,
        created_at=record.created_at,
        updated_at=record.updated_at,
    )


def _to_message_public(record: MessageRecord) -> StoredMessagePublic:
    return StoredMessagePublic(
        id=record.id,
        conversation_id=record.conversation_id,
        role=record.role,
        text=record.text,
        locale=record.locale,
        metadata_json=dict(record.metadata_json),
        created_at=record.created_at,
    )


def _map_turn_error_status(error_code: str) -> int:
    mapping = {
        "empty_message": status.HTTP_400_BAD_REQUEST,
        "empty_audio": status.HTTP_400_BAD_REQUEST,
        "audio_too_long": status.HTTP_400_BAD_REQUEST,
        "audio_too_large": status.HTTP_413_CONTENT_TOO_LARGE,
        "unsupported_audio_format": status.HTTP_415_UNSUPPORTED_MEDIA_TYPE,
        "invalid_character_id": status.HTTP_400_BAD_REQUEST,
        "character_not_found": status.HTTP_404_NOT_FOUND,
        "character_conversation_mismatch": status.HTTP_409_CONFLICT,
        "provider_not_configured": status.HTTP_400_BAD_REQUEST,
        "missing_credential": status.HTTP_400_BAD_REQUEST,
        "invalid_access_mode": status.HTTP_400_BAD_REQUEST,
        "unsupported_provider": status.HTTP_400_BAD_REQUEST,
        "invalid_base_url": status.HTTP_400_BAD_REQUEST,
        "invalid_api_key": status.HTTP_401_UNAUTHORIZED,
        "model_not_found": status.HTTP_404_NOT_FOUND,
        "quota_exceeded": status.HTTP_429_TOO_MANY_REQUESTS,
        "credential_vault_unavailable": status.HTTP_503_SERVICE_UNAVAILABLE,
        "local_stt_not_installed": status.HTTP_503_SERVICE_UNAVAILABLE,
        "network_error": status.HTTP_502_BAD_GATEWAY,
        "invalid_model_output": status.HTTP_502_BAD_GATEWAY,
    }
    return mapping.get(error_code, status.HTTP_500_INTERNAL_SERVER_ERROR)


@router.get(
    "",
    response_model=ConversationsListResponse,
    summary="List saved conversations from SQLite",
)
async def list_conversations(
    request: Request,
    character_id: str | None = None,
    _token: str = Depends(verify_session_token),
) -> ConversationsListResponse:
    """List persisted conversation sessions ordered by latest update."""
    if character_id is not None:
        try:
            validate_safe_identifier(character_id, "character_id")
        except ValueError as exc:
            raise HTTPException(
                status_code=status.HTTP_400_BAD_REQUEST,
                detail={"error": "invalid_character_id", "message": str(exc)},
            ) from exc

    db = _get_db_manager(request)
    async with db.get_connection() as conn:
        await run_migrations(conn)
        repo = ConversationRepository(conn)
        records = await repo.list_conversations(character_id=character_id)

    summaries = [_to_summary(r) for r in records]
    return ConversationsListResponse(conversations=summaries, total=len(summaries))


@router.get(
    "/journal",
    response_model=CharacterJournalResponse,
    summary="List merged chronological journal messages for a character",
)
async def get_character_journal(
    request: Request,
    character_id: str = "miku_nakano",
    limit: int = 300,
    _token: str = Depends(verify_session_token),
) -> CharacterJournalResponse:
    """Return all saved messages for `character_id` across sessions, strictly isolated by character."""
    try:
        validate_safe_identifier(character_id, "character_id")
    except ValueError as exc:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail={"error": "invalid_character_id", "message": str(exc)},
        ) from exc

    bounded_limit = max(1, min(1000, limit))
    db = _get_db_manager(request)
    async with db.get_connection() as conn:
        await run_migrations(conn)
        msg_repo = MessageRepository(conn)
        records = await msg_repo.list_by_character(character_id, limit=bounded_limit)

    messages = [_to_message_public(r) for r in records]
    conversation_count = len({r.conversation_id for r in records})
    return CharacterJournalResponse(
        character_id=character_id,
        messages=messages,
        total=len(messages),
        conversation_count=conversation_count,
    )


@router.post(
    "",
    response_model=ConversationSummary,
    summary="Create a new conversation session",
)
async def create_conversation(
    payload: CreateConversationRequest,
    request: Request,
    _token: str = Depends(verify_session_token),
) -> ConversationSummary:
    """Create a new conversation row in SQLite (or return existing if ID matches)."""
    try:
        validate_safe_identifier(payload.character_id, "character_id")
    except ValueError as exc:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail={"error": "invalid_character_id", "message": str(exc)},
        ) from exc

    db = _get_db_manager(request)
    conv_id = payload.conversation_id.strip() if payload.conversation_id else str(uuid4())
    chars_dir = resolve_characters_dir()
    try:
        pack_dir = CharacterPackLoader.safe_resolve_path(chars_dir, payload.character_id)
    except ValueError as exc:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail={"error": "invalid_character_id", "message": str(exc)},
        ) from exc
    if not pack_dir.is_dir():
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail={
                "error": "character_not_found",
                "message": f"Không tìm thấy character pack '{payload.character_id}'.",
            },
        )
    try:
        manifest = CharacterPackLoader.load_manifest(pack_dir, verify_files=False)
    except (FileNotFoundError, ValueError) as exc:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail={
                "error": "character_not_found",
                "message": f"Character pack '{payload.character_id}' không hợp lệ hoặc bị thiếu.",
            },
        ) from exc

    async with db.get_connection() as conn:
        await run_migrations(conn)
        char_repo = CharacterRepository(conn)
        conv_repo = ConversationRepository(conn)

        if await char_repo.get(payload.character_id) is None:
            await char_repo.create(
                CharacterRecord(
                    id=payload.character_id,
                    display_name=manifest.display_name,
                    pack_version=manifest.schema_version,
                    config_path=f"{payload.character_id}/manifest.json",
                )
            )

        existing = await conv_repo.get(conv_id)
        if existing is not None:
            if existing.character_id != payload.character_id:
                raise HTTPException(
                    status_code=status.HTTP_409_CONFLICT,
                    detail={
                        "error": "character_conversation_mismatch",
                        "message": (
                            f"Cuộc hội thoại '{conv_id}' thuộc về nhân vật "
                            f"'{existing.character_id}', không thể dùng cho '{payload.character_id}'."
                        ),
                    },
                )
            return _to_summary(existing)

        created = await conv_repo.create(
            ConversationRecord(
                id=conv_id,
                character_id=payload.character_id,
                title=payload.title,
                status="active",
            )
        )
    return _to_summary(created)


@router.delete(
    "/empty",
    response_model=CleanupEmptyConversationsResponse,
    summary="Delete empty conversations with zero messages",
)
async def cleanup_empty_conversations(
    request: Request,
    character_id: str | None = None,
    exclude_conversation_id: str | None = None,
    _token: str = Depends(verify_session_token),
) -> CleanupEmptyConversationsResponse:
    """Safely remove persisted conversations that have zero messages."""
    if character_id is not None:
        try:
            validate_safe_identifier(character_id, "character_id")
        except ValueError as exc:
            raise HTTPException(
                status_code=status.HTTP_400_BAD_REQUEST,
                detail={"error": "invalid_character_id", "message": str(exc)},
            ) from exc

    exclude_ids = (
        [exclude_conversation_id.strip()]
        if exclude_conversation_id and exclude_conversation_id.strip()
        else None
    )
    db = _get_db_manager(request)
    async with db.get_connection() as conn:
        await run_migrations(conn)
        conv_repo = ConversationRepository(conn)
        deleted_count = await conv_repo.delete_empty_conversations(
            character_id=character_id,
            exclude_ids=exclude_ids,
        )

    return CleanupEmptyConversationsResponse(deleted_count=deleted_count)


@router.delete(
    "/{conversation_id}",
    response_model=DeleteConversationResponse,
    summary="Delete a single conversation session and its messages",
)
async def delete_conversation(
    conversation_id: str,
    request: Request,
    character_id: str | None = None,
    _token: str = Depends(verify_session_token),
) -> DeleteConversationResponse:
    """Delete a persisted conversation and cascade-delete all child messages."""
    if character_id is not None:
        try:
            validate_safe_identifier(character_id, "character_id")
        except ValueError as exc:
            raise HTTPException(
                status_code=status.HTTP_400_BAD_REQUEST,
                detail={"error": "invalid_character_id", "message": str(exc)},
            ) from exc

    db = _get_db_manager(request)
    async with db.get_connection() as conn:
        await run_migrations(conn)
        conv_repo = ConversationRepository(conn)
        existing = await conv_repo.get(conversation_id)
        if existing is None:
            raise HTTPException(
                status_code=status.HTTP_404_NOT_FOUND,
                detail={
                    "error": "conversation_not_found",
                    "message": f"Không tìm thấy cuộc hội thoại '{conversation_id}'.",
                },
            )
        if character_id is not None and existing.character_id != character_id:
            raise HTTPException(
                status_code=status.HTTP_409_CONFLICT,
                detail={
                    "error": "character_conversation_mismatch",
                    "message": (
                        f"Cuộc hội thoại '{conversation_id}' thuộc về nhân vật "
                        f"'{existing.character_id}', không thể xóa từ '{character_id}'."
                    ),
                },
            )
        await conv_repo.delete(conversation_id)

    return DeleteConversationResponse(deleted=True, conversation_id=conversation_id)


@router.get(
    "/{conversation_id}/messages",
    response_model=ConversationMessagesResponse,
    summary="Get chronological messages for a conversation",
)
async def get_conversation_messages(
    conversation_id: str,
    request: Request,
    limit: int = 100,
    offset: int = 0,
    _token: str = Depends(verify_session_token),
) -> ConversationMessagesResponse:
    """Return persisted messages for `conversation_id` ordered chronologically."""
    db = _get_db_manager(request)
    async with db.get_connection() as conn:
        await run_migrations(conn)
        conv_repo = ConversationRepository(conn)
        msg_repo = MessageRepository(conn)

        conv = await conv_repo.get(conversation_id)
        if conv is None:
            raise HTTPException(
                status_code=status.HTTP_404_NOT_FOUND,
                detail={
                    "error": "conversation_not_found",
                    "message": f"Không tìm thấy cuộc hội thoại '{conversation_id}'.",
                },
            )

        messages = await msg_repo.list_by_conversation(
            conversation_id,
            limit=max(1, min(limit, 500)),
            offset=max(0, offset),
        )

    return ConversationMessagesResponse(
        conversation=_to_summary(conv),
        messages=[_to_message_public(m) for m in messages],
        total=len(messages),
    )


@router.post(
    "/{conversation_id}/turns",
    response_model=SubmitTurnResponse,
    summary="Submit a text turn via REST fallback (runs ConversationOrchestrator)",
)
async def submit_conversation_turn(
    conversation_id: str,
    payload: SubmitTurnRequest,
    request: Request,
    _token: str = Depends(verify_session_token),
) -> SubmitTurnResponse:
    """Execute one user text turn through `ConversationOrchestrator` and broadcast WS events."""
    hub = get_session_hub(request.app)
    orchestrator = await build_orchestrator_from_state(request.app.state, hub)

    try:
        outcome = await orchestrator.handle_user_text(
            conversation_id,
            payload.text,
            character_id=payload.character_id,
        )
    except OrchestratorTurnError as exc:
        raise HTTPException(
            status_code=_map_turn_error_status(exc.error_code),
            detail={"error": exc.error_code, "message": exc.message},
        ) from exc

    return SubmitTurnResponse(
        conversation_id=outcome.conversation_id,
        turn_id=outcome.turn_id,
        character_id=outcome.character_id,
        user_message_id=outcome.user_message_id,
        assistant_message_id=outcome.assistant_message_id,
        text=outcome.assistant_turn.text,
        output_language=outcome.assistant_turn.output_language,
        subtitle_translations=outcome.assistant_turn.subtitle_translations,
        emotion=outcome.assistant_turn.emotion.label,
        intensity=outcome.assistant_turn.emotion.intensity,
        asset_id=outcome.visual_state.asset_id,
    )


@router.post(
    "/{conversation_id}/voice-turn",
    response_model=SubmitVoiceTurnResponse,
    summary="Submit an ephemeral RAM-only voice turn (STT -> LLM -> TTS)",
)
async def submit_voice_turn(
    conversation_id: str,
    request: Request,
    audio: Annotated[UploadFile, File(...)],
    character_id: Annotated[str, Form()] = "miku_nakano",
    language: Annotated[str | None, Form()] = None,
    duration_ms: Annotated[int, Form()] = 0,
    vad_preverified: Annotated[bool, Form()] = False,
    _token: str = Depends(verify_session_token),
) -> SubmitVoiceTurnResponse:
    """Process a hands-free voice utterance strictly in RAM without persisting raw audio."""
    hub = get_session_hub(request.app)
    orchestrator = await build_orchestrator_from_state(request.app.state, hub)
    turn_id = str(uuid4())

    chunks: list[bytes] = []
    total_bytes = 0
    audio_buffer = b""
    try:
        while True:
            chunk = await audio.read(65_536)
            if not chunk:
                break
            total_bytes += len(chunk)
            if total_bytes > MAX_STT_AUDIO_BYTES:
                raise HTTPException(
                    status_code=status.HTTP_413_CONTENT_TOO_LARGE,
                    detail={
                        "error": "audio_too_large",
                        "message": (
                            f"Đoạn âm thanh vượt quá giới hạn tối đa "
                            f"{MAX_STT_AUDIO_BYTES // (1024 * 1024)} MB."
                        ),
                    },
                )
            chunks.append(chunk)

        audio_buffer = b"".join(chunks)
        chunks.clear()

        task = asyncio.create_task(
            orchestrator.handle_user_audio(
                conversation_id,
                audio_buffer,
                mime_type=audio.content_type or "audio/webm",
                character_id=character_id,
                language=language,
                duration_ms=duration_ms,
                turn_id=turn_id,
                vad_preverified=vad_preverified,
            )
        )
        hub.register_turn_task(conversation_id, task, turn_id=turn_id)

        try:
            outcome = await task
        except asyncio.CancelledError:
            return SubmitVoiceTurnResponse(
                conversation_id=conversation_id,
                turn_id=turn_id,
                character_id=character_id,
                ignored_empty=True,
                cancelled=True,
            )
        except OrchestratorTurnError as exc:
            raise HTTPException(
                status_code=_map_turn_error_status(exc.error_code),
                detail={"error": exc.error_code, "message": exc.message},
            ) from exc
    finally:
        chunks.clear()
        audio_buffer = b""
        await audio.close()

    turn_out = outcome.turn_outcome
    return SubmitVoiceTurnResponse(
        conversation_id=outcome.conversation_id,
        turn_id=outcome.turn_id,
        character_id=character_id,
        ignored_empty=outcome.ignored_empty,
        transcript_text=outcome.transcript.text,
        detected_language=outcome.transcript.detected_language,
        confidence=outcome.transcript.language_confidence,
        stt_latency_ms=outcome.stt_latency_ms,
        assistant_text=turn_out.assistant_turn.text if turn_out else None,
        subtitle_translations=turn_out.assistant_turn.subtitle_translations if turn_out else {},
        emotion=turn_out.assistant_turn.emotion.label if turn_out else None,
        asset_id=turn_out.visual_state.asset_id if turn_out else None,
        audio_id=turn_out.audio_id if turn_out else None,
    )
