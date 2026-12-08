"""Conversation Turn Orchestrator for Project AIC (M1 Task 1.2 / ADR-014).

Coordinates:
- SQLite conversation & message persistence (`ConversationRepository`, `MessageRepository`)
- Persona-driven prompt composition (`PromptComposer`)
- Capability-level AI execution strictly through `AIAccessRouter` (never touches
  `CredentialStore`, `GeminiLLMProvider`, or raw API keys)
- Safe visual asset resolution via `CharacterAssetResolver` (never accepts LLM file paths)
- Multi-window real-time fan-out via `SessionHub` (`assistant.thinking`, `assistant.response`,
  `subtitle.segment`, `visual.state`, `turn.completed`, or structured `error`).
"""

from __future__ import annotations

import re
from dataclasses import dataclass
from pathlib import Path
from uuid import uuid4

from app.core.session_hub import SessionHub
from app.domain.asset_resolver import CharacterAssetResolver
from app.domain.contracts import (
    AIAccessRouter,
    AICapability,
    AIExecutionRequest,
    AssistantTurn,
    VisualState,
)
from app.domain.events import EventEnvelope, EventType
from app.orchestrator.prompt_composer import PromptComposer
from app.storage.character_pack import CharacterPackLoader
from app.storage.database import DatabaseManager
from app.storage.migrations import run_migrations
from app.storage.repositories import (
    CharacterRecord,
    CharacterRepository,
    ConversationRecord,
    ConversationRepository,
    MessageRecord,
    MessageRepository,
)

_SAFE_ID_RE = re.compile(r"^[a-z0-9][a-z0-9_-]{0,63}$")


class OrchestratorTurnError(RuntimeError):
    """Structured turn error raised when orchestration fails (never contains secrets)."""

    def __init__(self, error_code: str, message: str) -> None:
        self.error_code = error_code
        self.message = message
        super().__init__(message)


@dataclass(frozen=True)
class TurnExecutionOutcome:
    """Normalized result returned after a successful conversation turn."""

    conversation_id: str
    turn_id: str
    character_id: str
    assistant_turn: AssistantTurn
    visual_state: VisualState
    user_message_id: str
    assistant_message_id: str


class ConversationOrchestrator:
    """Orchestrates single-turn text conversation and multi-window synchronization."""

    def __init__(
        self,
        *,
        db_manager: DatabaseManager,
        ai_router: AIAccessRouter,
        session_hub: SessionHub,
        characters_dir: Path,
        prompt_composer: PromptComposer | None = None,
    ) -> None:
        self._db_manager = db_manager
        self._ai_router = ai_router
        self._session_hub = session_hub
        self._characters_dir = characters_dir
        self._prompt_composer = (
            prompt_composer if prompt_composer is not None else PromptComposer()
        )

    def _resolve_pack_dir(self, character_id: str) -> Path:
        if not _SAFE_ID_RE.match(character_id):
            raise OrchestratorTurnError(
                "invalid_character_id",
                f"Character ID '{character_id}' không hợp lệ.",
            )
        try:
            pack_dir = CharacterPackLoader.safe_resolve_path(self._characters_dir, character_id)
        except ValueError as exc:
            raise OrchestratorTurnError("invalid_character_id", str(exc)) from exc
        if not pack_dir.is_dir():
            raise OrchestratorTurnError(
                "character_not_found",
                f"Không tìm thấy character pack '{character_id}'.",
            )
        return pack_dir

    async def handle_user_text(
        self,
        conversation_id: str,
        text: str,
        *,
        character_id: str = "miku_nakano",
        turn_id: str | None = None,
    ) -> TurnExecutionOutcome:
        """Process one user text turn end-to-end and broadcast events to all windows."""
        clean_text = text.strip() if isinstance(text, str) else ""
        if not clean_text:
            raise OrchestratorTurnError("empty_message", "Nội dung tin nhắn không được để trống.")

        resolved_turn_id = turn_id or str(uuid4())
        pack_dir = self._resolve_pack_dir(character_id)
        manifest = CharacterPackLoader.load_manifest(pack_dir, verify_files=True)
        persona = self._prompt_composer.load_persona(pack_dir)
        system_instruction = self._prompt_composer.build_system_instruction(persona)

        user_message_id = str(uuid4())
        async with self._db_manager.get_connection() as conn:
            await run_migrations(conn)
            char_repo = CharacterRepository(conn)
            conv_repo = ConversationRepository(conn)
            msg_repo = MessageRepository(conn)

            if await char_repo.get(character_id) is None:
                await char_repo.create(
                    CharacterRecord(
                        id=character_id,
                        display_name=manifest.display_name,
                        pack_version=manifest.schema_version,
                        config_path=f"{character_id}/manifest.json",
                    )
                )

            existing_conv = await conv_repo.get(conversation_id)
            if existing_conv is None:
                await conv_repo.create(
                    ConversationRecord(
                        id=conversation_id,
                        character_id=character_id,
                        title=clean_text[:60],
                        status="active",
                    )
                )

            prior_messages = await msg_repo.list_recent_by_conversation(
                conversation_id,
                limit=self._prompt_composer.max_history_messages,
            )
            context_window = self._prompt_composer.build_context_window(prior_messages)

            await msg_repo.create(
                MessageRecord(
                    id=user_message_id,
                    conversation_id=conversation_id,
                    role="user",
                    text=clean_text,
                    locale="vi-VN",
                    metadata_json={"turn_id": resolved_turn_id},
                )
            )

        await self._session_hub.broadcast(
            conversation_id,
            EventEnvelope.create(
                event_type=EventType.ASSISTANT_THINKING,
                conversation_id=conversation_id,
                turn_id=resolved_turn_id,
                payload={
                    "character_id": character_id,
                    "status": "thinking",
                },
            ),
        )

        exec_request = AIExecutionRequest(
            capability=AICapability.LLM,
            action="generate_turn",
            locale=manifest.default_locale,
            payload={
                "prompt": clean_text,
                "context": context_window,
                "system_instruction": system_instruction,
            },
        )

        try:
            exec_result = await self._ai_router.execute(exec_request)
        except Exception as exc:
            error_msg = str(exc) or "Không thể thực thi yêu cầu AI."
            await self._session_hub.broadcast(
                conversation_id,
                EventEnvelope.create(
                    event_type=EventType.ERROR,
                    conversation_id=conversation_id,
                    turn_id=resolved_turn_id,
                    payload={"code": "ai_router_error", "message": error_msg},
                ),
            )
            raise OrchestratorTurnError("ai_router_error", error_msg) from exc

        if not exec_result.success:
            err_code = str(exec_result.data.get("error_code", "llm_execution_failed"))
            err_message = exec_result.error_message or "Không thể tạo phản hồi từ AI."
            await self._session_hub.broadcast(
                conversation_id,
                EventEnvelope.create(
                    event_type=EventType.ERROR,
                    conversation_id=conversation_id,
                    turn_id=resolved_turn_id,
                    payload={"code": err_code, "message": err_message},
                ),
            )
            raise OrchestratorTurnError(err_code, err_message)

        raw_turn = exec_result.data.get("assistant_turn")
        if not isinstance(raw_turn, dict):
            err_message = "Dữ liệu phản hồi từ AI strategy không hợp lệ."
            await self._session_hub.broadcast(
                conversation_id,
                EventEnvelope.create(
                    event_type=EventType.ERROR,
                    conversation_id=conversation_id,
                    turn_id=resolved_turn_id,
                    payload={"code": "invalid_model_output", "message": err_message},
                ),
            )
            raise OrchestratorTurnError("invalid_model_output", err_message)

        turn = AssistantTurn.model_validate(raw_turn)
        turn.turn_id = resolved_turn_id

        resolver = CharacterAssetResolver(manifest)
        resolved_asset = resolver.resolve(
            state=turn.animation or "speaking",
            emotion=turn.emotion.label,
        )
        visual_state = VisualState(
            character_id=character_id,
            state=turn.animation or "speaking",
            emotion=turn.emotion.label,
            intensity=turn.emotion.intensity,
            scene=turn.scene,
            asset_id=resolved_asset.asset.asset_id,
            effects=list(turn.effects),
        )

        subtitle_vi = turn.subtitle_translations.get("vi-VN", turn.text)
        assistant_message_id = str(uuid4())

        async with self._db_manager.get_connection() as conn:
            msg_repo = MessageRepository(conn)
            conv_repo = ConversationRepository(conn)
            await msg_repo.create(
                MessageRecord(
                    id=assistant_message_id,
                    conversation_id=conversation_id,
                    role="assistant",
                    text=turn.text,
                    locale=turn.output_language,
                    metadata_json={
                        "turn_id": resolved_turn_id,
                        "subtitle_vi": subtitle_vi,
                        "emotion": turn.emotion.label,
                        "intensity": turn.emotion.intensity,
                        "asset_id": visual_state.asset_id,
                    },
                )
            )
            await conv_repo.update_status(conversation_id, "active")

        await self._session_hub.broadcast(
            conversation_id,
            EventEnvelope.create(
                event_type=EventType.ASSISTANT_RESPONSE,
                conversation_id=conversation_id,
                turn_id=resolved_turn_id,
                payload={
                    "turn_id": resolved_turn_id,
                    "character_id": character_id,
                    "text": turn.text,
                    "output_language": turn.output_language,
                    "subtitle_translations": turn.subtitle_translations,
                    "emotion": turn.emotion.model_dump(mode="json"),
                    "asset_id": visual_state.asset_id,
                },
            ),
        )

        await self._session_hub.broadcast(
            conversation_id,
            EventEnvelope.create(
                event_type=EventType.SUBTITLE_SEGMENT,
                conversation_id=conversation_id,
                turn_id=resolved_turn_id,
                payload={
                    "turn_id": resolved_turn_id,
                    "locale": "vi-VN",
                    "text": subtitle_vi,
                    "is_final": True,
                },
            ),
        )

        await self._session_hub.broadcast(
            conversation_id,
            EventEnvelope.create(
                event_type=EventType.VISUAL_STATE,
                conversation_id=conversation_id,
                turn_id=resolved_turn_id,
                payload=visual_state.model_dump(mode="json"),
            ),
        )

        await self._session_hub.broadcast(
            conversation_id,
            EventEnvelope.create(
                event_type=EventType.TURN_COMPLETED,
                conversation_id=conversation_id,
                turn_id=resolved_turn_id,
                payload={
                    "turn_id": resolved_turn_id,
                    "character_id": character_id,
                    "status": "completed",
                },
            ),
        )

        return TurnExecutionOutcome(
            conversation_id=conversation_id,
            turn_id=resolved_turn_id,
            character_id=character_id,
            assistant_turn=turn,
            visual_state=visual_state,
            user_message_id=user_message_id,
            assistant_message_id=assistant_message_id,
        )
