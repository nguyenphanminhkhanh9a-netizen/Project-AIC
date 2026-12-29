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

import asyncio
import base64
import contextlib
import logging
import re
import time
from collections.abc import Awaitable, Callable
from dataclasses import dataclass
from datetime import UTC, datetime
from pathlib import Path
from typing import Any, Protocol
from uuid import uuid4

from app.core.audio_store import EphemeralAudioStore
from app.core.session_hub import SessionHub
from app.core.streaming_context import (
    LlmLane,
    LlmLaneResolver,
    active_first_clause_callback,
)
from app.domain.addressing import UserAddressingProfile, get_user_addressing_profile
from app.domain.asset_resolver import CharacterAssetResolver
from app.domain.contracts import (
    MAX_STT_AUDIO_BYTES,
    MAX_STT_DURATION_MS,
    AIAccessRouter,
    AICapability,
    AIExecutionRequest,
    AssistantTurn,
    TranscriptResult,
    VisualState,
)
from app.domain.events import EventEnvelope, EventType
from app.domain.songbook import SongbookSettings, SongEntry
from app.memory.salience_extractor import should_run_salience_extraction
from app.memory.service import (
    MemoryService,
    _normalize_search_text,
    _parse_iso_utc_safe,
)
from app.orchestrator.action_registry import (
    _PRESET_SCENE_LABELS,
    ActionExecutionContext,
    ActionExecutionSummary,
    AppActionRegistry,
    LiveAppStateSnapshot,
)
from app.orchestrator.prompt_composer import PromptComposer, apply_tts_pronunciation_map
from app.orchestrator.sentence_splitter import (
    is_mid_sentence_pause_chunk,
    split_japanese_sentences,
)
from app.orchestrator.songbook_director import (
    SongbookDirector,
    SongbookPreTurnContext,
    SongbookTurnPlan,
)
from app.orchestrator.visual_engine import (
    EmotionVisualEngine,
    _select_vn_outfit,
    detect_explicit_pose_change_request,
)
from app.proactive.service import ProactiveService
from app.storage.ambient_bgm_store import AmbientBgmStore, AmbientBgmTrack
from app.storage.character_pack import CharacterPackLoader
from app.storage.custom_asset_store import CustomAssetStore
from app.storage.database import DatabaseManager, ensure_db_migrated
from app.storage.repositories import (
    AppSettingRepository,
    CharacterRecord,
    CharacterRepository,
    ConversationRecord,
    ConversationRepository,
    MemoryRecord,
    MemoryRepository,
    MessageRecord,
    MessageRepository,
    ProactiveRuleRecord,
    ProactiveRuleRepository,
    ProviderProfileRecord,
    ProviderProfileRepository,
    RelationshipProfileRepository,
    ReminderRecord,
    ReminderRepository,
)
from app.storage.scene_store import CustomSceneEntry, SceneStore
from app.storage.songbook_store import SongbookStore
from app.storage.vn_pack_loader import get_vn_outfit_pref, try_load_character_vn_rig

logger = logging.getLogger("project_aic.orchestrator")
_SAFE_ID_RE = re.compile(r"^[a-z0-9][a-z0-9_-]{0,63}$")
_WHITESPACE_COLLAPSE_RE = re.compile(r"\s+")
_GENERIC_TITLES = frozenset({"cuộc trò chuyện mới", "default conversation"})


def _derive_conversation_title(text: str, max_len: int = 60) -> str:
    collapsed = _WHITESPACE_COLLAPSE_RE.sub(" ", text).strip()
    if len(collapsed) <= max_len:
        return collapsed
    return f"{collapsed[: max_len - 1].rstrip()}…"


def _is_generic_conversation_title(title: str | None) -> bool:
    if title is None:
        return True
    normalized = title.strip().lower()
    if not normalized:
        return True
    return normalized in _GENERIC_TITLES or normalized.startswith("trò chuyện cùng ")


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
    audio_id: str | None = None
    llm_latency_ms: int = 0
    tts_latency_ms: int | None = None
    stt_latency_ms: int | None = None
    tts_first_audio_ms: int | None = None
    end_to_end_ms: int = 0


@dataclass(frozen=True)
class VoiceTurnOutcome:
    """Normalized result returned after an audio voice turn (STT -> optional LLM/TTS)."""

    conversation_id: str
    turn_id: str
    transcript: TranscriptResult
    ignored_empty: bool
    turn_outcome: TurnExecutionOutcome | None = None
    stt_latency_ms: int = 0


class SpeechGateDecision(Protocol):
    """Minimal speech-gate decision contract decoupled from concrete VAD providers."""

    @property
    def bypassed(self) -> bool: ...

    @property
    def has_speech(self) -> bool: ...

    @property
    def trimmed_wav_bytes(self) -> bytes | None: ...


class SpeechGate(Protocol):
    """Abstract pre-STT neural speech gate injected from composition root (ADR-014)."""

    def evaluate_wav_speech(self, audio_bytes: bytes, mime_type: str) -> SpeechGateDecision: ...


class ConversationOrchestrator:
    """Orchestrates single-turn text/voice conversation and multi-window synchronization."""

    def __init__(
        self,
        *,
        db_manager: DatabaseManager,
        ai_router: AIAccessRouter,
        session_hub: SessionHub,
        characters_dir: Path,
        prompt_composer: PromptComposer | None = None,
        audio_store: EphemeralAudioStore | None = None,
        memory_service: MemoryService | None = None,
        visual_rotation_state: dict[tuple[str, str], str] | None = None,
        vn_visual_state: dict[str, dict[str, Any]] | None = None,
        songbook_director: SongbookDirector | None = None,
        songbook_store: SongbookStore | None = None,
        speech_gate: SpeechGate | None = None,
        audio_enhancer: Callable[[bytes, str], bytes] | None = None,
        lane_resolver: LlmLaneResolver | None = None,
        recent_assistant_utterances: dict[str, tuple[str, float]] | None = None,
        self_echo_checker: Callable[[str, str | None, str | None], bool] | None = None,
        scene_store: SceneStore | None = None,
        ambient_bgm_store: AmbientBgmStore | None = None,
        proactive_service: ProactiveService | None = None,
        action_registry: AppActionRegistry | None = None,
        session_initial_outfits: dict[str, str] | None = None,
        salience_runner: Callable[[str, str, tuple[str, str]], Awaitable[None]] | None = None,
        background_tasks: set[asyncio.Task[Any]] | None = None,
    ) -> None:
        self._db_manager = db_manager
        self._ai_router = ai_router
        self._session_hub = session_hub
        self._characters_dir = characters_dir
        self._prompt_composer = (
            prompt_composer if prompt_composer is not None else PromptComposer()
        )
        self._audio_store = audio_store
        self._memory_service = (
            memory_service
            if memory_service is not None
            else MemoryService(db_manager=self._db_manager)
        )
        self._visual_rotation_state: dict[tuple[str, str], str] = (
            visual_rotation_state if visual_rotation_state is not None else {}
        )
        self._vn_visual_state: dict[str, dict[str, Any]] = (
            vn_visual_state if vn_visual_state is not None else {}
        )
        self._songbook_director = (
            songbook_director if songbook_director is not None else SongbookDirector()
        )
        self._songbook_store = (
            songbook_store if songbook_store is not None else SongbookStore()
        )
        self._speech_gate = speech_gate
        self._audio_enhancer = audio_enhancer
        self._lane_resolver = lane_resolver
        self._recent_assistant_utterances: dict[str, tuple[str, float]] = (
            recent_assistant_utterances if recent_assistant_utterances is not None else {}
        )
        self._self_echo_checker = self_echo_checker
        self._scene_store = scene_store
        self._ambient_bgm_store = ambient_bgm_store
        self._proactive_service = proactive_service
        self._action_registry = (
            action_registry if action_registry is not None else AppActionRegistry()
        )
        self._session_initial_outfits: dict[str, str] = (
            session_initial_outfits if session_initial_outfits is not None else {}
        )
        self._salience_runner = salience_runner
        self._background_tasks: set[asyncio.Task[Any]] = (
            background_tasks if background_tasks is not None else set()
        )

    def _record_recent_assistant_utterance(self, conversation_id: str, text: str) -> None:
        clean = text.strip()
        if not clean:
            return
        self._recent_assistant_utterances[conversation_id] = (clean, time.monotonic())
        while len(self._recent_assistant_utterances) > 64:
            oldest_key = min(
                self._recent_assistant_utterances,
                key=lambda k: self._recent_assistant_utterances[k][1],
            )
            self._recent_assistant_utterances.pop(oldest_key, None)

    async def _process_turn_memory_nonfatal(
        self,
        *,
        character_id: str,
        user_text: str,
        assistant_text: str | None,
        source_message_ids: tuple[str, str],
    ) -> None:
        """Run post-turn memory extraction/update without ever failing the chat turn."""
        try:
            await self._memory_service.process_turn(
                character_id=character_id,
                user_text=user_text,
                assistant_text=assistant_text,
                source_message_ids=source_message_ids,
            )
        except Exception as exc:  # noqa: BLE001 - post-turn memory must never fail a completed turn
            logger.warning(
                "Non-fatal post-turn memory processing failure for character=%s (%s)",
                character_id,
                type(exc).__name__,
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
        stt_latency_ms: int | None = None,
        turn_started_at: float | None = None,
        user_locale: str = "vi-VN",
    ) -> TurnExecutionOutcome:
        """Process one user text turn end-to-end and broadcast events to all windows."""
        overall_start = turn_started_at if turn_started_at is not None else time.monotonic()
        clean_text = text.strip() if isinstance(text, str) else ""
        if not clean_text:
            raise OrchestratorTurnError("empty_message", "Nội dung tin nhắn không được để trống.")
        raw_locale = user_locale.strip() if isinstance(user_locale, str) else ""
        resolved_user_locale = (
            raw_locale
            if 2 <= len(raw_locale) <= 16 and raw_locale.lower() != "und"
            else "vi-VN"
        )

        resolved_turn_id = turn_id or str(uuid4())
        pack_dir = self._resolve_pack_dir(character_id)
        manifest = CustomAssetStore().overlay_manifest(
            CharacterPackLoader.load_manifest_cached(pack_dir, verify_files=True)
        )
        persona = self._prompt_composer.load_persona(pack_dir)

        user_message_id = str(uuid4())
        mismatch_character_id: str | None = None
        context_window: list[dict[str, Any]] = []
        tts_profiles: list[ProviderProfileRecord] = []
        llm_profiles: list[ProviderProfileRecord] = []

        async with self._db_manager.get_connection() as conn:
            await ensure_db_migrated(self._db_manager, conn)
            char_repo = CharacterRepository(conn)
            conv_repo = ConversationRepository(conn)
            msg_repo = MessageRepository(conn)
            profile_repo = ProviderProfileRepository(conn)

            existing_conv = await conv_repo.get(conversation_id)
            if existing_conv is not None and existing_conv.character_id != character_id:
                mismatch_character_id = existing_conv.character_id
            else:
                if await char_repo.get(character_id) is None:
                    await char_repo.create(
                        CharacterRecord(
                            id=character_id,
                            display_name=manifest.display_name,
                            pack_version=manifest.schema_version,
                            config_path=f"{character_id}/manifest.json",
                        )
                    )

                if existing_conv is None:
                    await conv_repo.create(
                        ConversationRecord(
                            id=conversation_id,
                            character_id=character_id,
                            title=_derive_conversation_title(clean_text),
                            status="active",
                        )
                    )
                elif _is_generic_conversation_title(existing_conv.title):
                    await conv_repo.update_title(
                        conversation_id,
                        _derive_conversation_title(clean_text),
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
                        locale=resolved_user_locale,
                        metadata_json={"turn_id": resolved_turn_id},
                    )
                )
                tts_profiles = await profile_repo.list_by_capability(AICapability.TTS.value)
                llm_profiles = await profile_repo.list_by_capability(AICapability.LLM.value)

        if mismatch_character_id is not None:
            mismatch_msg = (
                f"Cuộc hội thoại '{conversation_id}' thuộc về nhân vật "
                f"'{mismatch_character_id}', không thể dùng cho '{character_id}'."
            )
            await self._session_hub.broadcast(
                conversation_id,
                EventEnvelope.create(
                    event_type=EventType.ERROR,
                    conversation_id=conversation_id,
                    turn_id=resolved_turn_id,
                    payload={
                        "code": "character_conversation_mismatch",
                        "message": mismatch_msg,
                        "expected_character_id": mismatch_character_id,
                        "requested_character_id": character_id,
                    },
                ),
            )
            raise OrchestratorTurnError("character_conversation_mismatch", mismatch_msg)

        async def _load_memories_and_journey_safe() -> tuple[
            list[MemoryRecord],
            str,
            int,
            int,
            int,
            dict[str, int],
            bool,
            tuple[str, ...],
        ]:
            try:
                async with self._db_manager.get_connection() as mem_conn:
                    profile = await RelationshipProfileRepository(mem_conn).get(character_id)
                    earliest_iso = await MemoryRepository(mem_conn).get_earliest_activity_timestamp(
                        character_id
                    )
                    total_turns = profile.total_turns if profile is not None else 0
                    memory_enabled = profile.memory_enabled if profile is not None else True
                    preferred_topics = (
                        tuple(str(t) for t in profile.preferred_topics_json if str(t).strip())
                        if profile is not None
                        else ()
                    )
                    companion_days = 1 if total_turns > 0 else 0
                    if earliest_iso:
                        earliest_dt = _parse_iso_utc_safe(earliest_iso)
                        if earliest_dt is not None:
                            diff_days = (
                                int((datetime.now(UTC) - earliest_dt).total_seconds() // 86_400) + 1
                            )
                            companion_days = max(1, diff_days)

                    if not memory_enabled:
                        return (
                            [],
                            "Memory is paused by user.",
                            companion_days,
                            total_turns,
                            0,
                            {},
                            False,
                            preferred_topics,
                        )

                    if type(self._memory_service) is not MemoryService:
                        top_rows = await self._memory_service.retrieve_active_memories(
                            character_id,
                            top_k=8,
                        )
                        active_rows = list(top_rows)
                    else:
                        raw_active = await MemoryRepository(mem_conn).list_by_character(
                            character_id,
                            status="active",
                            limit=500,
                        )
                        active_rows = [
                            row for row in raw_active if row.sensitivity == "non_sensitive"
                        ]
                        top_rows = list(active_rows[:8])
                counts_by_type: dict[str, int] = {}
                for row in active_rows:
                    counts_by_type[row.memory_type] = counts_by_type.get(row.memory_type, 0) + 1
                total_active = len(active_rows)

                merged_rows = list(top_rows)
                if total_active > 8 and clean_text:
                    seen_ids = {r.id for r in top_rows}
                    q_tokens = [
                        tok for tok in _normalize_search_text(clean_text).split() if len(tok) >= 2
                    ]
                    if q_tokens:
                        scored: list[tuple[int, float, MemoryRecord]] = []
                        for row in active_rows[8:]:
                            if row.id in seen_ids:
                                continue
                            hay = _normalize_search_text(row.content)
                            hits = sum(1 for tok in q_tokens if tok in hay)
                            if hits > 0:
                                scored.append((hits, float(row.importance), row))
                        scored.sort(key=lambda t: t[2].updated_at or "", reverse=True)
                        scored.sort(key=lambda t: (t[0], t[1]), reverse=True)
                        for _, _, row in scored[:5]:
                            merged_rows.append(row)

                breakdown = ", ".join(
                    f"{k}: {v}" for k, v in sorted(counts_by_type.items())
                )
                summary_line = (
                    f"Total active memories: {total_active} ({breakdown}); showing {len(merged_rows)}."
                    if total_active > 0
                    else "Total active memories: 0."
                )
                return (
                    merged_rows,
                    summary_line,
                    companion_days,
                    total_turns,
                    total_active,
                    counts_by_type,
                    True,
                    preferred_topics,
                )
            except Exception as exc:  # noqa: BLE001 - memory retrieval failure must not block turn
                logger.warning(
                    "Non-fatal memory retrieval failure for character=%s (%s)",
                    character_id,
                    type(exc).__name__,
                )
                return [], "Total active memories: 0.", 0, 0, 0, {}, True, ()

        async def _load_songbook_safe() -> tuple[list[SongEntry], SongbookSettings, SongbookPreTurnContext]:
            try:
                async with self._db_manager.get_connection() as sb_conn:
                    s_list = await self._songbook_store.list_songs(
                        sb_conn,
                        character_id,
                        characters_dir=self._characters_dir,
                    )
                    s_cfg = await self._songbook_store.get_settings(sb_conn, character_id)
                pre_ctx = self._songbook_director.build_turn_context(
                    conversation_id=conversation_id,
                    character_id=character_id,
                    user_text=clean_text,
                    songs=s_list,
                    settings=s_cfg,
                )
                return s_list, s_cfg, pre_ctx
            except Exception as exc:  # noqa: BLE001 - songbook failure must never block chat
                logger.warning(
                    "Non-fatal songbook preparation failure for character=%s (%s)",
                    character_id,
                    type(exc).__name__,
                )
                return [], SongbookSettings(), SongbookPreTurnContext()

        async def _preload_vn_rig_safe() -> tuple[Any | None, str | None]:
            loaded_rig = await try_load_character_vn_rig(
                self._db_manager,
                character_id,
                verify_files=True,
                builtin_pack_dir=self._characters_dir / character_id,
            )
            rig = loaded_rig[1] if loaded_rig is not None else None
            pref_outfit: str | None = None
            if rig is not None:
                async with self._db_manager.get_connection() as vn_conn:
                    preferred_outfit, pref_schedule = await get_vn_outfit_pref(vn_conn, character_id)
                effective_schedule = (
                    pref_schedule if pref_schedule is not None else rig.outfit_schedule.enabled
                )
                if effective_schedule != rig.outfit_schedule.enabled:
                    rig = rig.model_copy(
                        update={
                            "outfit_schedule": rig.outfit_schedule.model_copy(
                                update={"enabled": effective_schedule}
                            )
                        }
                    )
                if not effective_schedule and preferred_outfit and preferred_outfit in rig.outfits:
                    pref_outfit = preferred_outfit
            return rig, pref_outfit

        async def _load_addressing_safe() -> UserAddressingProfile:
            try:
                async with self._db_manager.get_connection() as addr_conn:
                    return await get_user_addressing_profile(addr_conn)
            except Exception as exc:  # noqa: BLE001 - addressing load must never block chat
                logger.warning(
                    "Non-fatal addressing load failure (%s)",
                    type(exc).__name__,
                )
                return UserAddressingProfile()

        async def _load_custom_scenes_safe() -> list[CustomSceneEntry]:
            if self._scene_store is None:
                return []
            try:
                return await asyncio.to_thread(self._scene_store.list_scenes)
            except Exception as exc:  # noqa: BLE001 - scene list load must never block chat
                logger.warning(
                    "Non-fatal custom scenes load failure (%s)",
                    type(exc).__name__,
                )
                return []

        async def _load_ambient_bgm_safe() -> list[AmbientBgmTrack]:
            if self._ambient_bgm_store is None:
                return []
            try:
                return await asyncio.to_thread(self._ambient_bgm_store.list_tracks)
            except Exception as exc:  # noqa: BLE001 - ambient bgm list load must never block chat
                logger.warning(
                    "Non-fatal ambient BGM load failure (%s)",
                    type(exc).__name__,
                )
                return []

        async def _load_scene_and_proactive_safe() -> tuple[
            str,
            str | None,
            bool,
            ProactiveRuleRecord | None,
            str,
            list[ReminderRecord],
            str | None,
            float,
        ]:
            from app.api.v1.ambient_bgm import (
                AMBIENT_BGM_PREF_KEY,
                parse_stored_ambient_bgm_pref,
            )
            from app.api.v1.scenes import STAGE_SCENE_PREF_KEY, _parse_stored_scene_pref

            active_preset = "default"
            active_custom_id: str | None = None
            live_motion = True
            rule_obj: ProactiveRuleRecord | None = None
            tz_name = "Asia/Ho_Chi_Minh"
            reminders_list: list[ReminderRecord] = []
            active_bgm_id: str | None = None
            bgm_volume = 0.35
            try:
                async with self._db_manager.get_connection() as pro_conn:
                    settings_repo = AppSettingRepository(pro_conn)
                    raw_pref = await settings_repo.get(STAGE_SCENE_PREF_KEY)
                    active_preset, active_custom_id, live_motion, _ = _parse_stored_scene_pref(
                        raw_pref
                    )
                    raw_bgm_pref = await settings_repo.get(AMBIENT_BGM_PREF_KEY)
                    parsed_bgm = parse_stored_ambient_bgm_pref(raw_bgm_pref)
                    active_bgm_id = parsed_bgm.active_track_id
                    bgm_volume = parsed_bgm.volume
                    rule_obj = await ProactiveRuleRepository(pro_conn).get(character_id)
                    if rule_obj is not None and rule_obj.timezone:
                        tz_name = rule_obj.timezone
                    try:
                        reminders_list = await ReminderRepository(pro_conn).list_by_character(
                            character_id,
                            limit=50,
                        )
                    except Exception:  # noqa: BLE001 - reminder list load must never block chat
                        reminders_list = []
            except Exception:  # noqa: BLE001 - fallback to defaults
                return "default", None, True, None, "Asia/Ho_Chi_Minh", [], None, 0.35
            return (
                active_preset,
                active_custom_id,
                live_motion,
                rule_obj,
                tz_name,
                reminders_list,
                active_bgm_id,
                bgm_volume,
            )

        (
            (
                active_memories,
                memory_summary_line,
                companion_days,
                total_turns,
                total_active_memories,
                memory_counts_by_type,
                memory_enabled,
                preferred_topics,
            ),
            (songs, songbook_settings, pre_music_ctx),
            (vn_rig, selected_vn_outfit),
            addressing_profile,
            custom_scenes,
            (
                active_preset_scene,
                active_custom_scene_id,
                live_motion_enabled,
                proactive_rule,
                proactive_tz,
                recent_reminders,
                active_bgm_id,
                ambient_bgm_volume,
            ),
        ) = await asyncio.gather(
            _load_memories_and_journey_safe(),
            _load_songbook_safe(),
            _preload_vn_rig_safe(),
            _load_addressing_safe(),
            _load_custom_scenes_safe(),
            _load_scene_and_proactive_safe(),
        )
        ambient_bgm_tracks = await _load_ambient_bgm_safe()

        active_tts_profile: ProviderProfileRecord | None = next(
            (
                p
                for p in tts_profiles
                if p.provider == "onnx_sbv2" and (p.extra_config_json or {}).get("tts_enabled", True)
            ),
            None,
        )
        active_llm_profile: ProviderProfileRecord | None = next(
            (p for p in llm_profiles if (p.extra_config_json or {}).get("llm_active") is True),
            llm_profiles[0] if llm_profiles else None,
        )
        preview_lane: LlmLane = "fast"
        if active_llm_profile is not None and self._lane_resolver is not None:
            preview_lane = self._lane_resolver(
                active_llm_profile.provider,
                active_llm_profile.model_id,
                dict(active_llm_profile.extra_config_json or {}),
                clean_text,
                context_window,
            )

        if pre_music_ctx.fast_stop_music:
            await self._session_hub.broadcast(
                conversation_id,
                EventEnvelope.create(
                    event_type=EventType.MUSIC_STOP,
                    conversation_id=conversation_id,
                    turn_id=resolved_turn_id,
                    payload={"character_id": character_id, "reason": "user_request"},
                ),
            )

        if vn_rig is not None and character_id not in self._session_initial_outfits:
            if selected_vn_outfit and selected_vn_outfit in vn_rig.outfits:
                init_outfit_id = selected_vn_outfit
            else:
                init_outfit_id = _select_vn_outfit(vn_rig, None, None)[0]
            self._session_initial_outfits[character_id] = init_outfit_id

        installed_names: list[str] = []
        try:
            for cid, p_dir in CharacterPackLoader.discover_character_packs(
                self._characters_dir
            ).items():
                p_manifest = CharacterPackLoader.load_manifest_cached(p_dir, verify_files=False)
                installed_names.append(p_manifest.display_name or cid)
        except Exception:  # noqa: BLE001 - safe fallback when dir empty
            installed_names = []

        if active_custom_scene_id:
            matched_scene = next(
                (s for s in custom_scenes if s.scene_id == active_custom_scene_id),
                None,
            )
            snap_scene_id = active_custom_scene_id
            snap_scene_label = matched_scene.title if matched_scene else active_custom_scene_id
            snap_scene_kind = matched_scene.kind if matched_scene else "custom"
        else:
            snap_scene_id = active_preset_scene
            snap_scene_label = _PRESET_SCENE_LABELS.get(active_preset_scene, active_preset_scene)
            snap_scene_kind = "preset"

        cur_outfit_id: str | None = None
        cur_outfit_label: str | None = None
        outfit_auto_sched = False
        if vn_rig is not None and getattr(vn_rig, "outfits", None):
            default_oid = getattr(vn_rig, "default_outfit", None)
            cur_outfit_id = selected_vn_outfit or default_oid
            if cur_outfit_id and cur_outfit_id in vn_rig.outfits:
                cur_outfit_label = str(getattr(vn_rig.outfits[cur_outfit_id], "label", cur_outfit_id))
            sched = getattr(vn_rig, "outfit_schedule", None)
            outfit_auto_sched = bool(getattr(sched, "enabled", False)) if sched is not None else False

        active_llm_extra = (active_llm_profile.extra_config_json or {}) if active_llm_profile else {}
        active_bgm_entry = (
            next((t for t in ambient_bgm_tracks if t.track_id == active_bgm_id), None)
            if active_bgm_id
            else None
        )
        live_snapshot = LiveAppStateSnapshot(
            character_name=persona.display_name,
            installed_character_names=tuple(installed_names),
            active_scene_id=snap_scene_id,
            active_scene_label=snap_scene_label,
            active_scene_kind=snap_scene_kind,
            live_motion_enabled=live_motion_enabled,
            current_outfit_id=cur_outfit_id,
            current_outfit_label=cur_outfit_label,
            outfit_auto_schedule=outfit_auto_sched,
            companion_days=companion_days,
            total_turns=total_turns,
            active_memory_count=total_active_memories,
            memory_counts_by_type=memory_counts_by_type,
            memory_enabled=memory_enabled,
            preferred_topics=preferred_topics,
            proactive_enabled=bool(proactive_rule.enabled) if proactive_rule else False,
            quiet_hours_enabled=bool(proactive_rule.quiet_hours_enabled) if proactive_rule else False,
            quiet_hours_start=proactive_rule.quiet_hours_start if proactive_rule else "22:00",
            quiet_hours_end=proactive_rule.quiet_hours_end if proactive_rule else "08:00",
            bedtime_enabled=bool(proactive_rule.bedtime_enabled) if proactive_rule else False,
            bedtime_time=proactive_rule.bedtime_time if proactive_rule else "23:00",
            inactivity_enabled=bool(proactive_rule.inactivity_enabled) if proactive_rule else False,
            inactivity_minutes=int(proactive_rule.inactivity_minutes) if proactive_rule else 120,
            timezone_name=proactive_tz,
            music_track_count=len(songs),
            music_volume_pct=round(float(songbook_settings.music_volume) * 100),
            ambient_bgm_title=active_bgm_entry.title if active_bgm_entry else None,
            ambient_bgm_volume_pct=round(float(ambient_bgm_volume) * 100),
            llm_provider=active_llm_profile.provider if active_llm_profile else None,
            llm_model_id=active_llm_profile.model_id if active_llm_profile else None,
            response_mode=str(active_llm_extra.get("response_mode", "auto")),
            tts_enabled=active_tts_profile is not None,
        )
        live_state_lines = AppActionRegistry.build_live_state_lines(live_snapshot)
        sorted_recent_rems = sorted(
            recent_reminders,
            key=lambda r: (r.created_at or "", r.updated_at or ""),
            reverse=True,
        )
        active_prompt_rems = [
            r for r in sorted_recent_rems if r.status in ("pending", "snoozed")
        ][:10]
        completed_prompt_rems = [
            r for r in sorted_recent_rems if r.status == "completed"
        ][:2]
        prompt_reminders = active_prompt_rems + completed_prompt_rems
        action_directives = self._action_registry.build_prompt_directives(
            custom_scenes=custom_scenes,
            vn_rig=vn_rig,
            initial_outfit_id=self._session_initial_outfits.get(character_id),
            timezone_name=proactive_tz,
            reminders=prompt_reminders,
            ambient_bgm_tracks=ambient_bgm_tracks,
        )
        system_instruction = self._prompt_composer.build_system_instruction(
            persona,
            memories=active_memories,
            extra_directives=pre_music_ctx.extra_directives,
            addressing=addressing_profile,
            action_directives=action_directives,
            live_state_lines=live_state_lines,
            memory_summary_line=memory_summary_line,
            max_memories=13,
            include_memory_ids=True,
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
                    "lane": preview_lane,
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

        audio_id: str | None = None
        tts_latency_ms: int | None = None
        tts_first_audio_ms: int | None = None
        tts_start: float | None = None
        sentences: list[str] = []
        total_chunks = 0
        emitted_chunks = 0
        tts_voice = "default_ja_voice"
        extra_tts: dict[str, Any] = (
            dict(active_tts_profile.extra_config_json or {}) if active_tts_profile is not None else {}
        )
        default_sync = active_tts_profile is not None and active_tts_profile.provider == "onnx_sbv2"
        sync_first = (
            bool(extra_tts.get("sync_first_audio_with_text", default_sync))
            if active_tts_profile is not None
            else False
        )
        early_first_task: asyncio.Task[tuple[str | None, str, str | None, bool | None, str | None]] | None = None
        early_clause_ja: str | None = None
        early_emotion: str | None = None
        early_intensity: float | None = None
        early_voice: str | None = None

        async def _synthesize_sentence(
            sentence_ja: str,
            *,
            emotion_override: str | None = None,
            intensity_override: float | None = None,
            output_language_override: str | None = None,
        ) -> tuple[str | None, str, str | None, bool | None, str | None]:
            if self._session_hub.is_turn_cancelled(conversation_id, resolved_turn_id):
                raise asyncio.CancelledError
            spoken_ja = apply_tts_pronunciation_map(sentence_ja, persona.tts_pronunciation_map)
            tts_request = AIExecutionRequest(
                capability=AICapability.TTS,
                action="synthesize",
                locale=output_language_override or manifest.default_locale,
                payload={
                    "text": spoken_ja,
                    "voice_profile_id": tts_voice,
                    "emotion": emotion_override if emotion_override is not None else "neutral",
                    "intensity": intensity_override if intensity_override is not None else 0.5,
                    "character_id": character_id,
                },
            )
            tts_result = await self._ai_router.execute(tts_request)
            if self._session_hub.is_turn_cancelled(conversation_id, resolved_turn_id):
                raise asyncio.CancelledError
            if tts_result.success:
                raw_b64 = tts_result.data.get("audio_bytes_b64")
                mime_type = str(tts_result.data.get("mime_type", "audio/wav"))
                raw_degraded = tts_result.data.get("soul_engine_degraded")
                degraded_flag = bool(raw_degraded) if isinstance(raw_degraded, bool) else None
                raw_reason = tts_result.data.get("soul_engine_degraded_reason")
                degraded_reason = str(raw_reason) if isinstance(raw_reason, str) else None
                if isinstance(raw_b64, str) and raw_b64:
                    audio_bytes = base64.b64decode(raw_b64)
                    assert self._audio_store is not None
                    return (
                        self._audio_store.put(audio_bytes, mime_type=mime_type),
                        mime_type,
                        None,
                        degraded_flag,
                        degraded_reason,
                    )
                return None, mime_type, "Dữ liệu âm thanh TTS trống.", degraded_flag, degraded_reason
            return (
                None,
                "audio/wav",
                tts_result.error_message or "Không thể tạo giọng nói TTS ở lượt này.",
                None,
                None,
            )

        async def _discard_task(
            task: asyncio.Task[tuple[str | None, str, str | None, bool | None, str | None]] | None,
        ) -> None:
            if task is None:
                return
            if not task.done():
                task.cancel()
                with contextlib.suppress(asyncio.CancelledError, Exception):
                    await task
                return
            with contextlib.suppress(asyncio.CancelledError, Exception):
                done_audio_id, _, _, _, _ = task.result()
                if done_audio_id is not None and self._audio_store is not None:
                    self._audio_store.delete(done_audio_id)

        def _on_first_clause(clause_ja: str, emotion_hint: str, intensity_hint: float) -> None:
            nonlocal early_first_task, early_clause_ja, early_emotion, early_intensity, early_voice, tts_start, tts_voice
            if early_first_task is not None:
                return
            if active_tts_profile is None or self._audio_store is None or not sync_first:
                return
            if self._session_hub.is_turn_cancelled(conversation_id, resolved_turn_id):
                return
            tts_voice = str(extra_tts.get("voice_profile_id", tts_voice))
            early_clause_ja = clause_ja
            early_emotion = emotion_hint
            early_intensity = intensity_hint
            early_voice = tts_voice
            tts_start = time.monotonic()
            early_first_task = asyncio.create_task(
                _synthesize_sentence(
                    clause_ja,
                    emotion_override=emotion_hint,
                    intensity_override=intensity_hint,
                    output_language_override=manifest.default_locale,
                )
            )

        llm_start = time.monotonic()
        cb_token = (
            active_first_clause_callback.set(_on_first_clause)
            if active_tts_profile is not None and self._audio_store is not None and sync_first
            else None
        )
        try:
            exec_result = await self._ai_router.execute(exec_request)
        except asyncio.CancelledError:
            await _discard_task(early_first_task)
            early_first_task = None
            raise
        except Exception as exc:
            await _discard_task(early_first_task)
            early_first_task = None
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
        finally:
            if cb_token is not None:
                active_first_clause_callback.reset(cb_token)

        llm_latency_ms = max(0, int((time.monotonic() - llm_start) * 1000))

        if not exec_result.success:
            await _discard_task(early_first_task)
            early_first_task = None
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
            await _discard_task(early_first_task)
            early_first_task = None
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

        remaining_start_index = 0
        first_chunk_outcome: tuple[str, str, int, bool | None, str | None] | None = None
        first_chunk_error: str | None = None
        first_task: asyncio.Task[tuple[str | None, str, str | None, bool | None, str | None]] | None = None

        try:
            raw_llm_lane = exec_result.data.get("llm_lane")
            final_lane: LlmLane = (
                raw_llm_lane if raw_llm_lane in ("fast", "deep") else preview_lane
            )  # type: ignore[assignment]
            raw_model_id = exec_result.data.get("model_id")
            final_model_id = (
                str(raw_model_id)
                if isinstance(raw_model_id, str) and raw_model_id.strip()
                else (active_llm_profile.model_id if active_llm_profile is not None else "")
            )

            turn = AssistantTurn.model_validate(raw_turn)
            turn.turn_id = resolved_turn_id
            self._action_registry.bridge_music_action_from_actions(turn)
            self._record_recent_assistant_utterance(conversation_id, turn.text)
            tts_voice = str(extra_tts.get("voice_profile_id", turn.tts.voice_profile_id))

            turn_plan = SongbookTurnPlan(volume=songbook_settings.music_volume, emotion=turn.emotion.label)
            try:
                turn_plan = self._songbook_director.resolve_post_llm_action(
                    conversation_id=conversation_id,
                    character_id=character_id,
                    user_text=clean_text,
                    turn=turn,
                    songs=songs,
                    settings=songbook_settings,
                    pre_context=pre_music_ctx,
                )
            except Exception as exc:  # noqa: BLE001 - post-LLM songbook guard must never block chat
                logger.warning(
                    "Non-fatal songbook post-LLM resolution failure for character=%s (%s)",
                    character_id,
                    type(exc).__name__,
                )

            action_summary = ActionExecutionSummary(
                updated_vn_rig=vn_rig,
                updated_selected_vn_outfit=selected_vn_outfit,
            )
            if turn.actions:
                action_summary = await self._action_registry.execute_actions(
                    turn.actions,
                    ActionExecutionContext(
                        db_manager=self._db_manager,
                        character_id=character_id,
                        conversation_id=conversation_id,
                        turn_id=resolved_turn_id,
                        scene_store=self._scene_store,
                        ambient_bgm_store=self._ambient_bgm_store,
                        songbook_store=self._songbook_store,
                        proactive_service=self._proactive_service,
                        memory_service=self._memory_service,
                        vn_rig=vn_rig,
                        selected_vn_outfit=selected_vn_outfit,
                        timezone_name=proactive_tz,
                        user_text=clean_text,
                    ),
                )
                if action_summary.outfit_overridden:
                    vn_rig = action_summary.updated_vn_rig
                    selected_vn_outfit = action_summary.updated_selected_vn_outfit
                    action_summary.updated_vn_rig = vn_rig
                    action_summary.updated_selected_vn_outfit = selected_vn_outfit

            if turn_plan.stop_music and not pre_music_ctx.fast_stop_music:
                await self._session_hub.broadcast(
                    conversation_id,
                    EventEnvelope.create(
                        event_type=EventType.MUSIC_STOP,
                        conversation_id=conversation_id,
                        turn_id=resolved_turn_id,
                        payload={"character_id": character_id, "reason": "user_request"},
                    ),
                )

            visual_engine = EmotionVisualEngine(CharacterAssetResolver(manifest))
            normalized_emotion = (turn.emotion.label or "neutral").strip().lower()
            rotation_key = (character_id, normalized_emotion)
            vn_session_state = self._vn_visual_state.setdefault(character_id, {})
            force_pose_change = detect_explicit_pose_change_request(clean_text)
            resolved_scene = action_summary.resolved_scene_override or turn.scene
            visual_state = visual_engine.resolve_visual_state(
                character_id=character_id,
                emotion=turn.emotion.label,
                intensity=turn.emotion.intensity,
                scene=resolved_scene,
                outfit=selected_vn_outfit,
                animation=turn.animation or "speaking",
                requested_effects=turn.effects,
                previous_asset_id=self._visual_rotation_state.get(rotation_key),
                vn_rig=vn_rig,
                vn_session_state=vn_session_state,
                force_pose_change=force_pose_change,
            )
            self._visual_rotation_state[rotation_key] = visual_state.asset_id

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

            if active_tts_profile is not None and self._audio_store is not None:
                # ADR-003: Pass ONLY Japanese text (`turn.text`, ja-JP) to TTS, NEVER Vietnamese subtitle.
                if active_tts_profile.provider == "onnx_sbv2" and sync_first:
                    sentences = split_japanese_sentences(
                        turn.text,
                        first_clause_max_chars=42,
                        max_chunk_chars=52,
                    )
                else:
                    sentences = split_japanese_sentences(turn.text)
                total_chunks = len(sentences)

                if sync_first and sentences:
                    default_sync_timeout = 1.2
                    raw_sync_timeout = extra_tts.get("first_chunk_sync_timeout_s", default_sync_timeout)
                    sync_timeout_s = (
                        float(raw_sync_timeout)
                        if isinstance(raw_sync_timeout, (int, float))
                        and not isinstance(raw_sync_timeout, bool)
                        and 0.1 <= float(raw_sync_timeout) <= 15.0
                        else default_sync_timeout
                    )
                    remaining_start_index = 1

                    # Strictly validate speculative early Chunk 0 before reusing
                    early_matches = (
                        early_first_task is not None
                        and early_clause_ja == sentences[0]
                        and early_emotion == turn.emotion.label
                        and early_intensity is not None
                        and abs(early_intensity - turn.emotion.intensity) <= 0.01
                        and early_voice == tts_voice
                    )
                    if early_matches and early_first_task is not None:
                        pending_first = early_first_task
                        early_first_task = None
                    else:
                        if early_first_task is not None:
                            await _discard_task(early_first_task)
                            early_first_task = None
                        tts_start = time.monotonic()
                        pending_first = asyncio.create_task(
                            _synthesize_sentence(
                                sentences[0],
                                emotion_override=turn.emotion.label,
                                intensity_override=turn.emotion.intensity,
                                output_language_override=turn.output_language,
                            )
                        )
                    if tts_start is None:
                        tts_start = time.monotonic()
                    try:
                        done, _ = await asyncio.wait({pending_first}, timeout=sync_timeout_s)
                        if pending_first in done:
                            c_audio_id, c_mime, c_err, c_degraded, c_degraded_reason = await pending_first
                            chunk_elapsed_ms = max(0, int((time.monotonic() - tts_start) * 1000))
                            if c_audio_id is not None:
                                first_chunk_outcome = (
                                    c_audio_id,
                                    c_mime,
                                    chunk_elapsed_ms,
                                    c_degraded,
                                    c_degraded_reason,
                                )
                            else:
                                first_chunk_error = c_err or "Không thể tạo giọng nói TTS ở lượt này."
                        else:
                            first_task = pending_first
                    except asyncio.CancelledError:
                        await _discard_task(pending_first)
                        raise
                    except (RuntimeError, ValueError, OSError) as exc:
                        first_chunk_error = str(exc) or "TTS gặp sự cố tạm thời."
        finally:
            if early_first_task is not None:
                await _discard_task(early_first_task)
                early_first_task = None

        try:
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
                        "llm_latency_ms": llm_latency_ms,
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

            if active_tts_profile is not None and self._audio_store is not None:
                if tts_start is None:
                    tts_start = time.monotonic()

                if first_task is not None:
                    if self._session_hub.is_turn_cancelled(conversation_id, resolved_turn_id):
                        first_task.cancel()
                        with contextlib.suppress(asyncio.CancelledError, Exception):
                            await first_task
                        first_task = None
                        raise asyncio.CancelledError
                    try:
                        c_audio_id, c_mime, c_err, c_degraded, c_degraded_reason = await first_task
                        chunk_elapsed_ms = max(0, int((time.monotonic() - tts_start) * 1000))
                        if c_audio_id is not None:
                            first_chunk_outcome = (
                                c_audio_id,
                                c_mime,
                                chunk_elapsed_ms,
                                c_degraded,
                                c_degraded_reason,
                            )
                        else:
                            first_chunk_error = (
                                c_err or "Không thể tạo giọng nói TTS ở lượt này."
                            )
                    except asyncio.CancelledError:
                        raise
                    except (RuntimeError, ValueError, OSError) as exc:
                        first_chunk_error = str(exc) or "TTS gặp sự cố tạm thời."
                    finally:
                        first_task = None
        except BaseException:
            if first_task is not None and not first_task.done():
                first_task.cancel()
                with contextlib.suppress(asyncio.CancelledError, Exception):
                    await first_task
            raise

        if active_tts_profile is not None and self._audio_store is not None:
            if tts_start is None:
                tts_start = time.monotonic()
            if first_chunk_outcome is not None:
                c_audio_id, c_mime, chunk_elapsed_ms, c_degraded, c_degraded_reason = (
                    first_chunk_outcome
                )
                audio_id = c_audio_id
                tts_first_audio_ms = chunk_elapsed_ms
                emit_index = emitted_chunks
                emitted_chunks += 1
                chunk_payload: dict[str, Any] = {
                    "turn_id": resolved_turn_id,
                    "audio_id": c_audio_id,
                    "mime_type": c_mime,
                    "tts_latency_ms": chunk_elapsed_ms,
                    "tts_first_audio_ms": tts_first_audio_ms,
                    "chunk_index": emit_index,
                    "total_chunks": total_chunks,
                    "is_final": total_chunks == 1,
                }
                if total_chunks > 1 and sentences and is_mid_sentence_pause_chunk(sentences[0]):
                    chunk_payload["pause_after_ms"] = 0
                if c_degraded is not None:
                    chunk_payload["soul_engine_degraded"] = c_degraded
                    chunk_payload["soul_engine_degraded_reason"] = c_degraded_reason
                await self._session_hub.broadcast(
                    conversation_id,
                    EventEnvelope.create(
                        event_type=EventType.TTS_AUDIO_CHUNK,
                        conversation_id=conversation_id,
                        turn_id=resolved_turn_id,
                        payload=chunk_payload,
                    ),
                )
            elif first_chunk_error is not None:
                await self._session_hub.broadcast(
                    conversation_id,
                    EventEnvelope.create(
                        event_type=EventType.ERROR,
                        conversation_id=conversation_id,
                        turn_id=resolved_turn_id,
                        payload={
                            "code": "tts_unavailable",
                            "non_fatal": True,
                            "message": first_chunk_error,
                        },
                    ),
                )

            for chunk_index in range(remaining_start_index, total_chunks):
                sentence_ja = sentences[chunk_index]
                try:
                    c_audio_id, c_mime, c_err, c_degraded, c_degraded_reason = (
                        await _synthesize_sentence(
                            sentence_ja,
                            emotion_override=turn.emotion.label,
                            intensity_override=turn.emotion.intensity,
                            output_language_override=turn.output_language,
                        )
                    )
                except asyncio.CancelledError:
                    raise
                except (RuntimeError, ValueError, OSError) as exc:
                    tts_latency_ms = max(0, int((time.monotonic() - tts_start) * 1000))
                    await self._session_hub.broadcast(
                        conversation_id,
                        EventEnvelope.create(
                            event_type=EventType.ERROR,
                            conversation_id=conversation_id,
                            turn_id=resolved_turn_id,
                            payload={
                                "code": "tts_unavailable",
                                "non_fatal": True,
                                "message": str(exc) or "TTS gặp sự cố tạm thời.",
                            },
                        ),
                    )
                    continue

                chunk_elapsed_ms = max(0, int((time.monotonic() - tts_start) * 1000))
                if c_audio_id is not None:
                    if audio_id is None:
                        audio_id = c_audio_id
                    if tts_first_audio_ms is None:
                        tts_first_audio_ms = chunk_elapsed_ms
                    emit_index = emitted_chunks
                    emitted_chunks += 1
                    loop_chunk_payload: dict[str, Any] = {
                        "turn_id": resolved_turn_id,
                        "audio_id": c_audio_id,
                        "mime_type": c_mime,
                        "tts_latency_ms": chunk_elapsed_ms,
                        "tts_first_audio_ms": tts_first_audio_ms,
                        "chunk_index": emit_index,
                        "total_chunks": total_chunks,
                        "is_final": chunk_index == total_chunks - 1,
                    }
                    if chunk_index < total_chunks - 1 and is_mid_sentence_pause_chunk(sentence_ja):
                        loop_chunk_payload["pause_after_ms"] = 0
                    if c_degraded is not None:
                        loop_chunk_payload["soul_engine_degraded"] = c_degraded
                        loop_chunk_payload["soul_engine_degraded_reason"] = c_degraded_reason
                    await self._session_hub.broadcast(
                        conversation_id,
                        EventEnvelope.create(
                            event_type=EventType.TTS_AUDIO_CHUNK,
                            conversation_id=conversation_id,
                            turn_id=resolved_turn_id,
                            payload=loop_chunk_payload,
                        ),
                    )
                else:
                    await self._session_hub.broadcast(
                        conversation_id,
                        EventEnvelope.create(
                            event_type=EventType.ERROR,
                            conversation_id=conversation_id,
                            turn_id=resolved_turn_id,
                            payload={
                                "code": "tts_unavailable",
                                "non_fatal": True,
                                "message": c_err or "Không thể tạo giọng nói TTS ở lượt này.",
                            },
                        ),
                    )

            tts_latency_ms = max(0, int((time.monotonic() - tts_start) * 1000))
            if emitted_chunks > 0 and audio_id is not None:
                self._record_recent_assistant_utterance(conversation_id, turn.text)
                await self._session_hub.broadcast(
                    conversation_id,
                    EventEnvelope.create(
                        event_type=EventType.TTS_AUDIO_COMPLETED,
                        conversation_id=conversation_id,
                        turn_id=resolved_turn_id,
                        payload={
                            "turn_id": resolved_turn_id,
                            "audio_id": audio_id,
                            "total_chunks": emitted_chunks,
                            "tts_first_audio_ms": tts_first_audio_ms,
                            "tts_total_ms": tts_latency_ms,
                            "tts_latency_ms": tts_latency_ms,
                        },
                    ),
                )

        if (
            turn_plan.music_to_play is not None
            and not self._session_hub.is_turn_cancelled(conversation_id, resolved_turn_id)
        ):
            song = turn_plan.music_to_play
            await self._session_hub.broadcast(
                conversation_id,
                EventEnvelope.create(
                    event_type=EventType.MUSIC_PLAY,
                    conversation_id=conversation_id,
                    turn_id=resolved_turn_id,
                    payload={
                        "song_id": song.id,
                        "character_id": character_id,
                        "title": song.title,
                        "artist": song.artist,
                        "mood": song.mood,
                        "duration_s": song.duration_s,
                        "source": song.source,
                        "trigger": turn_plan.trigger,
                        "audio_url": f"/api/v1/characters/{character_id}/songs/{song.id}/audio",
                        "volume": turn_plan.volume,
                        "emotion": turn_plan.emotion,
                        "turn_id": resolved_turn_id,
                    },
                ),
            )

        for action_event in action_summary.emitted_events:
            await self._session_hub.broadcast(
                conversation_id,
                EventEnvelope.create(
                    event_type=EventType.APP_ACTION,
                    conversation_id=conversation_id,
                    turn_id=resolved_turn_id,
                    payload=action_event,
                ),
            )

        raw_failover = exec_result.data.get("failover")
        if isinstance(raw_failover, dict) and all(
            isinstance(raw_failover.get(k), str) and raw_failover.get(k, "").strip()
            for k in ("from_provider", "from_model", "to_provider", "to_model", "reason_code")
        ):
            await self._session_hub.broadcast(
                conversation_id,
                EventEnvelope.create(
                    event_type=EventType.APP_ACTION,
                    conversation_id=conversation_id,
                    turn_id=resolved_turn_id,
                    payload={
                        "action": "llm.failover",
                        "from_provider": str(raw_failover["from_provider"]),
                        "from_model": str(raw_failover["from_model"]),
                        "to_provider": str(raw_failover["to_provider"]),
                        "to_model": str(raw_failover["to_model"]),
                        "reason_code": str(raw_failover["reason_code"]),
                    },
                ),
            )

        if action_summary.memory_mutated:
            await self._session_hub.broadcast(
                conversation_id,
                EventEnvelope.create(
                    event_type=EventType.MEMORY_UPDATED,
                    conversation_id=conversation_id,
                    turn_id=resolved_turn_id,
                    payload={
                        "character_id": character_id,
                        "created_count": action_summary.memory_created_count,
                    },
                ),
            )

        end_to_end_ms = max(0, int((time.monotonic() - overall_start) * 1000))

        await self._process_turn_memory_nonfatal(
            character_id=character_id,
            user_text=clean_text,
            assistant_text=subtitle_vi,
            source_message_ids=(user_message_id, assistant_message_id),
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
                    "stt_latency_ms": stt_latency_ms,
                    "llm_latency_ms": llm_latency_ms,
                    "tts_first_audio_ms": tts_first_audio_ms,
                    "tts_latency_ms": tts_latency_ms,
                    "end_to_end_ms": end_to_end_ms,
                    "audio_id": audio_id,
                    "llm_lane": final_lane,
                    "llm_model_id": final_model_id,
                },
            ),
        )

        if (
            self._salience_runner is not None
            and not action_summary.memory_mutated
            and should_run_salience_extraction(clean_text)
        ):
            runner = self._salience_runner
            msg_pair = (user_message_id, assistant_message_id)

            async def _run_salience_bg() -> None:
                try:
                    await runner(character_id, clean_text, msg_pair)
                except asyncio.CancelledError:
                    raise
                except Exception:
                    logger.warning(
                        "Background salience extraction failed for character=%s",
                        character_id,
                        exc_info=True,
                    )

            salience_task = asyncio.create_task(_run_salience_bg())
            self._background_tasks.add(salience_task)
            salience_task.add_done_callback(self._background_tasks.discard)

        return TurnExecutionOutcome(
            conversation_id=conversation_id,
            turn_id=resolved_turn_id,
            character_id=character_id,
            assistant_turn=turn,
            visual_state=visual_state,
            user_message_id=user_message_id,
            assistant_message_id=assistant_message_id,
            audio_id=audio_id,
            llm_latency_ms=llm_latency_ms,
            tts_latency_ms=tts_latency_ms,
            stt_latency_ms=stt_latency_ms,
            tts_first_audio_ms=tts_first_audio_ms,
            end_to_end_ms=end_to_end_ms,
        )

    async def handle_user_audio(
        self,
        conversation_id: str,
        audio_bytes: bytes,
        *,
        mime_type: str = "audio/webm",
        character_id: str = "miku_nakano",
        language: str | None = None,
        duration_ms: int = 0,
        turn_id: str | None = None,
        vad_preverified: bool = False,
    ) -> VoiceTurnOutcome:
        """Process one voice turn in RAM: STT -> ignore empty noise or run `handle_user_text`."""
        self._resolve_pack_dir(character_id)
        resolved_turn_id = turn_id or str(uuid4())
        mismatch_character_id: str | None = None
        async with self._db_manager.get_connection() as conn:
            await ensure_db_migrated(self._db_manager, conn)
            existing_conv = await ConversationRepository(conn).get(conversation_id)
            if existing_conv is not None and existing_conv.character_id != character_id:
                mismatch_character_id = existing_conv.character_id

        if mismatch_character_id is not None:
            mismatch_msg = (
                f"Cuộc hội thoại '{conversation_id}' thuộc về nhân vật "
                f"'{mismatch_character_id}', không thể dùng cho '{character_id}'."
            )
            await self._session_hub.broadcast(
                conversation_id,
                EventEnvelope.create(
                    event_type=EventType.ERROR,
                    conversation_id=conversation_id,
                    turn_id=resolved_turn_id,
                    payload={
                        "code": "character_conversation_mismatch",
                        "message": mismatch_msg,
                        "expected_character_id": mismatch_character_id,
                        "requested_character_id": character_id,
                    },
                ),
            )
            raise OrchestratorTurnError("character_conversation_mismatch", mismatch_msg)

        if not audio_bytes:
            raise OrchestratorTurnError("empty_audio", "Dữ liệu âm thanh đầu vào đang rỗng.")
        if len(audio_bytes) > MAX_STT_AUDIO_BYTES:
            raise OrchestratorTurnError(
                "audio_too_large",
                f"Đoạn âm thanh vượt quá giới hạn tối đa {MAX_STT_AUDIO_BYTES // (1024 * 1024)} MB.",
            )
        if duration_ms < 0 or duration_ms > MAX_STT_DURATION_MS:
            raise OrchestratorTurnError(
                "audio_too_long",
                f"Thời lượng đoạn nói vượt quá giới hạn tối đa {MAX_STT_DURATION_MS // 1000} giây.",
            )

        if self._speech_gate is not None and not vad_preverified:
            vad_decision = await asyncio.to_thread(
                self._speech_gate.evaluate_wav_speech,
                audio_bytes,
                mime_type,
            )
            if not vad_decision.bypassed and not vad_decision.has_speech:
                return VoiceTurnOutcome(
                    conversation_id=conversation_id,
                    turn_id=resolved_turn_id,
                    transcript=TranscriptResult(
                        text="",
                        detected_language="und",
                        language_confidence=0.0,
                        provider="silero_vad_gate",
                        duration_ms=duration_ms,
                    ),
                    ignored_empty=True,
                    turn_outcome=None,
                    stt_latency_ms=0,
                )
            if vad_decision.trimmed_wav_bytes is not None:
                audio_bytes = vad_decision.trimmed_wav_bytes
                mime_type = "audio/wav"

        if self._audio_enhancer is not None:
            try:
                audio_bytes = await asyncio.to_thread(
                    self._audio_enhancer,
                    audio_bytes,
                    mime_type,
                )
            except asyncio.CancelledError:
                raise
            except Exception as exc:  # noqa: BLE001 - speech enhancer failure must never break voice turn
                logger.warning(
                    "STT audio enhancer failed (%s); forwarding original audio.",
                    type(exc).__name__,
                )

        encoded_b64 = base64.b64encode(audio_bytes).decode("ascii")
        stt_request = AIExecutionRequest(
            capability=AICapability.STT,
            action="transcribe",
            locale=language.strip() if isinstance(language, str) and language.strip() else "vi-VN",
            payload={
                "audio_bytes_b64": encoded_b64,
                "mime_type": mime_type,
                "language": language,
                "duration_ms": duration_ms,
            },
        )
        encoded_b64 = ""

        stt_start = time.monotonic()
        try:
            stt_result = await self._ai_router.execute(stt_request)
        except asyncio.CancelledError:
            raise
        except Exception as exc:
            error_msg = str(exc) or "Không thể nhận diện giọng nói."
            await self._session_hub.broadcast(
                conversation_id,
                EventEnvelope.create(
                    event_type=EventType.ERROR,
                    conversation_id=conversation_id,
                    turn_id=resolved_turn_id,
                    payload={"code": "stt_router_error", "message": error_msg},
                ),
            )
            raise OrchestratorTurnError("stt_router_error", error_msg) from exc
        finally:
            stt_request.payload.clear()

        stt_latency_ms = max(0, int((time.monotonic() - stt_start) * 1000))

        if not stt_result.success:
            err_code = str(stt_result.data.get("error_code", "stt_execution_failed"))
            err_message = stt_result.error_message or "Không thể nhận diện giọng nói."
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

        raw_transcript = stt_result.data.get("transcript")
        if not isinstance(raw_transcript, dict):
            err_message = "Dữ liệu nhận diện giọng nói không hợp lệ."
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

        transcript = TranscriptResult.model_validate(raw_transcript)
        if not transcript.text.strip():
            return VoiceTurnOutcome(
                conversation_id=conversation_id,
                turn_id=resolved_turn_id,
                transcript=transcript,
                ignored_empty=True,
                turn_outcome=None,
                stt_latency_ms=stt_latency_ms,
            )

        recent = self._recent_assistant_utterances.get(conversation_id)
        if (
            self._self_echo_checker is not None
            and recent is not None
            and (time.monotonic() - recent[1]) <= 20.0
            and self._self_echo_checker(
                transcript.text,
                transcript.detected_language,
                recent[0],
            )
        ):
            return VoiceTurnOutcome(
                conversation_id=conversation_id,
                turn_id=resolved_turn_id,
                transcript=TranscriptResult(
                    text="",
                    detected_language="und",
                    language_confidence=0.0,
                    provider="self_echo_guard",
                    duration_ms=duration_ms,
                ),
                ignored_empty=True,
                turn_outcome=None,
                stt_latency_ms=stt_latency_ms,
            )

        self._session_hub.cancel_active_turns(
            conversation_id,
            exclude_turn_id=resolved_turn_id,
        )

        await self._session_hub.broadcast(
            conversation_id,
            EventEnvelope.create(
                event_type=EventType.STT_FINAL,
                conversation_id=conversation_id,
                turn_id=resolved_turn_id,
                payload={
                    "turn_id": resolved_turn_id,
                    "text": transcript.text,
                    "detected_language": transcript.detected_language,
                    "confidence": transcript.language_confidence,
                    "provider": transcript.provider,
                    "stt_latency_ms": stt_latency_ms,
                },
            ),
        )

        turn_outcome = await self.handle_user_text(
            conversation_id,
            transcript.text,
            character_id=character_id,
            turn_id=resolved_turn_id,
            stt_latency_ms=stt_latency_ms,
            turn_started_at=stt_start,
            user_locale=transcript.detected_language,
        )
        return VoiceTurnOutcome(
            conversation_id=conversation_id,
            turn_id=resolved_turn_id,
            transcript=transcript,
            ignored_empty=False,
            turn_outcome=turn_outcome,
            stt_latency_ms=stt_latency_ms,
        )
