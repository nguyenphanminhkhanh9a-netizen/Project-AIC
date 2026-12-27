"""Proactive Companion Service (M5 Task 5.1).

Coordinates:
- Per-character `asyncio.Lock` serialization & atomic SQLite transactions
- Settings & Reminder CRUD, `complete_reminder`, `snooze_reminder`
- Trigger discovery (due reminders, bedtime schedule, inactivity window)
- Mandatory pre-generation `ProactivePolicyEngine` gating (ADR-009 / NFR-21)
- Offline Miku Nakano bilingual template generator (zero cloud LLM quota)
- Duplicate blocked-decision log suppression
- `SessionHub` fan-out broadcast of `proactive.message` on `allowed=True`
"""

from __future__ import annotations

import asyncio
import logging
import re
import time
from collections.abc import Awaitable, Callable
from dataclasses import dataclass, field
from datetime import UTC, datetime, timedelta
from pathlib import Path
from typing import TYPE_CHECKING, Literal, Protocol
from uuid import uuid4

import aiosqlite

from app.core.session_hub import SessionHub
from app.domain.addressing import UserAddressingProfile, get_user_addressing_profile
from app.domain.events import EventEnvelope, EventType
from app.orchestrator.prompt_composer import PromptComposer
from app.proactive.policy_engine import (
    ProactivePolicyEngine,
    ensure_utc,
    local_day_bounds_utc,
    validate_hhmm,
    validate_timezone,
)
from app.storage.database import DatabaseManager
from app.storage.migrations import run_migrations
from app.storage.repositories import (
    MemoryRepository,
    ProactiveEventRecord,
    ProactiveEventRepository,
    ProactiveRuleRecord,
    ProactiveRuleRepository,
    RelationshipProfileRepository,
    ReminderRecord,
    ReminderRepository,
)

if TYPE_CHECKING:
    from app.proactive.contextual_generator import ContextualProactiveGenerator

logger = logging.getLogger("project_aic.proactive.service")

VALID_REMINDER_TYPES = frozenset({"scheduled", "bedtime", "break", "custom"})
VALID_REPEAT_RULES = frozenset({"none", "daily"})
VALID_REMINDER_STATUSES = frozenset({"pending", "snoozed", "completed", "dismissed"})


def _parse_iso_utc(value: str) -> datetime:
    normalized = value.strip()
    if normalized.endswith(("Z", "z")):
        normalized = normalized[:-1] + "+00:00"
    parsed = datetime.fromisoformat(normalized)
    return ensure_utc(parsed)


@dataclass(frozen=True)
class ProactiveGeneratedMessage:
    """Bilingual character message produced by an offline or adapter generator."""

    reply_ja: str
    subtitle_vi: str
    emotion: str = "neutral"
    intensity: float = 0.65


class ProactiveMessageGenerator(Protocol):
    """Protocol for generating proactive bilingual character messages."""

    def generate(
        self,
        *,
        character_id: str,
        trigger_type: str,
        reminder: ReminderRecord | None = None,
    ) -> ProactiveGeneratedMessage:
        """Generate a short bilingual Japanese/Vietnamese companion message."""
        ...


ProactiveTTSSynthesizer = Callable[[str, str, str, float], Awaitable[str | None]]

_JA_CHAR_RE = re.compile(r"[\u3040-\u309f\u30a0-\u30ff\u4e00-\u9fff]")
_VI_DIACRITIC_RE = re.compile(
    r"[àáạảãâầấậẩẫăằắặẳẵèéẹẻẽêềếệểễìíịỉĩòóọỏõôồốộổỗơờớợởỡùúụủũưừứựửữỳýỵỷỹđ]",
    re.IGNORECASE,
)


def _has_japanese_chars(text: str) -> bool:
    return _JA_CHAR_RE.search(text) is not None


def _has_vietnamese_diacritics(text: str) -> bool:
    return _VI_DIACRITIC_RE.search(text) is not None


def _format_user_ref(addressing: UserAddressingProfile | None) -> tuple[str, str, str, str]:
    addr = addressing if addressing is not None else UserAddressingProfile()
    u_pro = (addr.user_pronoun or "cậu").strip() or "cậu"
    self_ref = (addr.assistant_pronoun or "mình").strip() or "mình"
    raw_name = (addr.user_name or "").strip()
    if raw_name and raw_name.lower().startswith(f"{u_pro.lower()} "):
        user_ref = raw_name
    else:
        user_ref = u_pro
    u_pro_cap = u_pro[:1].upper() + u_pro[1:]
    return user_ref, u_pro, u_pro_cap, self_ref


def _build_reminder_reply_ja(character_id: str, reminder: ReminderRecord) -> str:
    title = reminder.title.strip()
    is_sora = character_id == "sora_kurosaki"
    if title and _has_japanese_chars(title) and not _has_vietnamese_diacritics(title):
        if is_sora:
            if reminder.reminder_type == "break":
                return f"少し深呼吸しよう。「{title}」の時間だよ、焦らなくていいからね。"
            if reminder.reminder_type == "bedtime":
                return f"そろそろ夜も深いし、「{title}」を済ませて休もう。"
            return f"「{title}」の時間だよ。落ち着いて一緒に進めようか。"
        if reminder.reminder_type == "break":
            return f"少し休憩しない？「{title}」の時間だよ。"
        if reminder.reminder_type == "bedtime":
            return f"そろそろ寝る時間だよ。「{title}」を忘れないでね。"
        return f"約束の時間だよ。「{title}」、そろそろ始めようか。"

    low = title.lower()
    if "uống nước" in low or "uong nuoc" in low:
        return (
            "お水を飲む時間だよ。少しひと息ついて水分とろうか。"
            if is_sora
            else "ねえ、お水を飲む時間だよ。ちゃんと水分とってね。"
        )
    if "uống thuốc" in low or "uong thuoc" in low:
        return (
            "お薬の時間だよ。忘れずにちゃんと飲もうね。"
            if is_sora
            else "ねえ、お薬の時間だよ。忘れずに飲んでね。"
        )
    if (
        reminder.reminder_type == "break"
        or any(k in low for k in ("nghỉ", "nghi", "mắt", "mat", "giãn cơ", "gian co"))
    ):
        return (
            "少し深呼吸して休憩しようか。目を休めてね。"
            if is_sora
            else "ねえ、少し休憩しよう？目を休めてね。"
        )
    if reminder.reminder_type == "bedtime" or "ngủ" in low or "ngu" in low:
        return (
            "そろそろ夜も深いし、ゆっくり休もうか。"
            if is_sora
            else "そろそろ寝る時間だよ。ゆっくり休んでね。"
        )
    return (
        "約束の時間だよ。落ち着いて確認しようか。"
        if is_sora
        else "ねえ、約束の時間だよ。忘れないように確認してね。"
    )


class CharacterTemplateMessageGenerator:
    """Offline character-aware bilingual template generator (zero cloud LLM quota)."""

    def generate(
        self,
        *,
        character_id: str,
        trigger_type: str,
        reminder: ReminderRecord | None = None,
        addressing: UserAddressingProfile | None = None,
    ) -> ProactiveGeneratedMessage:
        user_ref, u_pro, u_pro_cap, self_ref = _format_user_ref(addressing)

        if character_id == "sora_kurosaki":
            if trigger_type == "bedtime":
                return ProactiveGeneratedMessage(
                    reply_ja="星も綺麗な夜だよ。温かいものでも飲んで、ゆっくり休もうか。",
                    subtitle_vi=f"Đêm nay muộn rồi {user_ref} ơi. Uống chút gì ấm rồi nghỉ ngơi sớm nhé.",
                    emotion="comforting",
                    intensity=0.7,
                )

            if trigger_type == "inactivity":
                return ProactiveGeneratedMessage(
                    reply_ja="コーヒーを淹れながら思い出してね。今、少し息抜きできそう？",
                    subtitle_vi=f"Đang pha cà phê thì {self_ref} nhớ tới {user_ref}. Giờ {u_pro} có rảnh nghỉ một chút không?",
                    emotion="comforting",
                    intensity=0.6,
                )

            if trigger_type == "reminder" and reminder is not None:
                title = reminder.title.strip()
                reply_ja = _build_reminder_reply_ja(character_id, reminder)
                if reminder.reminder_type == "break":
                    return ProactiveGeneratedMessage(
                        reply_ja=reply_ja,
                        subtitle_vi=f'{user_ref} nghỉ một chút nhé. Đến giờ "{title}" rồi đấy.',
                        emotion="comforting",
                        intensity=0.65,
                    )
                if reminder.reminder_type == "bedtime":
                    return ProactiveGeneratedMessage(
                        reply_ja=reply_ja,
                        subtitle_vi=f'Khuya rồi {user_ref} ơi, nhớ "{title}" rồi đi nghỉ nhé.',
                        emotion="comforting",
                        intensity=0.7,
                    )
                return ProactiveGeneratedMessage(
                    reply_ja=reply_ja,
                    subtitle_vi=f'Đến giờ rồi {user_ref} ơi. Đừng quên "{title}" nhé, {self_ref} nhắc {u_pro} đấy.',
                    emotion="happy",
                    intensity=0.65,
                )

            return ProactiveGeneratedMessage(
                reply_ja="今、少しだけ時間ある？夜風にあたりながら話そうか。",
                subtitle_vi=f"Bây giờ {user_ref} có rảnh một chút không? Trò chuyện với {self_ref} nhé.",
                emotion="neutral",
                intensity=0.55,
            )

        if trigger_type == "bedtime":
            return ProactiveGeneratedMessage(
                reply_ja="もう遅い時間だよ。無理しないで、そろそろ休もうね。",
                subtitle_vi=f"Muộn rồi {user_ref} ơi. Đừng cố quá sức, nghỉ ngơi sớm nhé.",
                emotion="comforting",
                intensity=0.7,
            )

        if trigger_type == "inactivity":
            return ProactiveGeneratedMessage(
                reply_ja="…あの、少し静かだったから気になって。無理してない？",
                subtitle_vi=f"…{user_ref} ơi, nãy giờ thấy im ắng nên {self_ref} hơi lo. {u_pro_cap} vẫn ổn chứ?",
                emotion="shy",
                intensity=0.6,
            )

        if trigger_type == "reminder" and reminder is not None:
            title = reminder.title.strip()
            reply_ja = _build_reminder_reply_ja(character_id, reminder)
            if reminder.reminder_type == "break":
                return ProactiveGeneratedMessage(
                    reply_ja=reply_ja,
                    subtitle_vi=f'{user_ref} nghỉ một chút nhé? Đến giờ "{title}" rồi đấy.',
                    emotion="comforting",
                    intensity=0.65,
                )
            if reminder.reminder_type == "bedtime":
                return ProactiveGeneratedMessage(
                    reply_ja=reply_ja,
                    subtitle_vi=f'Khuya rồi {user_ref} ơi, nhớ "{title}" rồi nghỉ ngơi nhé.',
                    emotion="comforting",
                    intensity=0.7,
                )
            return ProactiveGeneratedMessage(
                reply_ja=reply_ja,
                subtitle_vi=f'Đến giờ rồi {user_ref} ơi. Đừng quên "{title}" nhé, {self_ref} nhắc {u_pro} đấy.',
                emotion="happy",
                intensity=0.65,
            )

        return ProactiveGeneratedMessage(
            reply_ja="…ねえ、今少しだけ時間ある？",
            subtitle_vi=f"…{user_ref} ơi, bây giờ {u_pro} có rảnh một chút không?",
            emotion="neutral",
            intensity=0.55,
        )


MikuTemplateMessageGenerator = CharacterTemplateMessageGenerator


@dataclass(frozen=True)
class EvaluatedTriggerOutcome:
    """Per-trigger evaluation result produced during `evaluate_due_triggers`."""

    trigger_type: str
    dedupe_key: str
    allowed: bool
    decision: str
    reason_code: str
    reminder_id: str | None = None
    event_id: str | None = None
    logged: bool = False


@dataclass(frozen=True)
class EvaluateTriggersResult:
    """Summary of one `evaluate_due_triggers` pass for a character."""

    character_id: str
    evaluated_at: str
    evaluated_count: int = 0
    delivered_count: int = 0
    deferred_count: int = 0
    dropped_count: int = 0
    broadcast_deliveries: int = 0
    outcomes: list[EvaluatedTriggerOutcome] = field(default_factory=list)


@dataclass(frozen=True)
class _PendingContextualJob:
    trigger_type: Literal["inactivity", "bedtime"]
    dedupe_key: str
    reason_code: str
    local_time_hhmm: str
    inactivity_minutes: int | None
    addressing: UserAddressingProfile
    active_memories: tuple[str, ...]
    recent_delivered_subtitles: tuple[str, ...]


class ProactiveService:
    """Async service managing proactive policies, reminders, events, and WebSocket fan-out."""

    def __init__(
        self,
        *,
        db_manager: DatabaseManager,
        session_hub: SessionHub | None = None,
        policy_engine: ProactivePolicyEngine | None = None,
        message_generator: ProactiveMessageGenerator | None = None,
        tts_synthesizer: ProactiveTTSSynthesizer | None = None,
        contextual_generator: ContextualProactiveGenerator | None = None,
        characters_dir: Path | None = None,
        inactivity_startup_grace_seconds: float = 0.0,
    ) -> None:
        self._db_manager = db_manager
        self._session_hub = session_hub
        self._policy_engine = (
            policy_engine if policy_engine is not None else ProactivePolicyEngine()
        )
        self._message_generator: ProactiveMessageGenerator = (
            message_generator
            if message_generator is not None
            else CharacterTemplateMessageGenerator()
        )
        self._tts_synthesizer = tts_synthesizer
        self._contextual_generator = contextual_generator
        self._characters_dir = characters_dir
        self._inactivity_startup_grace_seconds = max(0.0, float(inactivity_startup_grace_seconds))
        self._started_at_monotonic = time.monotonic()
        self._locks: dict[tuple[int, str, str], asyncio.Lock] = {}

    def set_session_hub(self, session_hub: SessionHub | None) -> None:
        """Attach or replace the active `SessionHub` used for WebSocket broadcasts."""
        self._session_hub = session_hub

    def set_tts_synthesizer(self, tts_synthesizer: ProactiveTTSSynthesizer | None) -> None:
        """Attach or replace the optional async TTS synthesizer for proactive voice delivery."""
        self._tts_synthesizer = tts_synthesizer

    def set_contextual_generator(
        self,
        contextual_generator: ContextualProactiveGenerator | None,
    ) -> None:
        """Attach or replace the optional contextual LLM generator for check-ins."""
        self._contextual_generator = contextual_generator

    def set_characters_dir(self, characters_dir: Path | None) -> None:
        """Attach or replace the character pack directory used for persona loading."""
        self._characters_dir = characters_dir

    def set_inactivity_startup_grace_seconds(self, grace_seconds: float) -> None:
        """Configure the startup grace window during which `inactivity` checks are skipped."""
        self._inactivity_startup_grace_seconds = max(0.0, float(grace_seconds))

    def _get_lock(self, character_id: str) -> asyncio.Lock:
        loop_id = id(asyncio.get_running_loop())
        db_key = (
            f"memory:{id(self._db_manager)}"
            if self._db_manager.is_memory
            else self._db_manager.db_path
        )
        key = (loop_id, db_key, character_id)
        lock = self._locks.get(key)
        if lock is None:
            lock = asyncio.Lock()
            self._locks[key] = lock
        return lock

    async def get_settings(self, character_id: str = "miku_nakano") -> ProactiveRuleRecord:
        """Fetch or initialize safe opt-in proactive settings for `character_id`."""
        async with self._db_manager.get_connection() as conn:
            await run_migrations(conn)
            return await ProactiveRuleRepository(conn).get_or_create_default(character_id)

    async def update_settings(
        self,
        character_id: str = "miku_nakano",
        *,
        enabled: bool | None = None,
        timezone: str | None = None,
        quiet_hours_enabled: bool | None = None,
        quiet_hours_start: str | None = None,
        quiet_hours_end: str | None = None,
        max_messages_per_day: int | None = None,
        cooldown_minutes: int | None = None,
        inactivity_enabled: bool | None = None,
        inactivity_minutes: int | None = None,
        reminders_enabled: bool | None = None,
        bedtime_enabled: bool | None = None,
        bedtime_time: str | None = None,
    ) -> ProactiveRuleRecord:
        """Validate and persist updated proactive settings for `character_id`."""
        if timezone is not None:
            validate_timezone(timezone)
        if quiet_hours_start is not None:
            validate_hhmm(quiet_hours_start)
        if quiet_hours_end is not None:
            validate_hhmm(quiet_hours_end)
        if bedtime_time is not None:
            validate_hhmm(bedtime_time)
        if max_messages_per_day is not None and max_messages_per_day < 0:
            raise ValueError("max_messages_per_day must be >= 0.")
        if cooldown_minutes is not None and cooldown_minutes < 0:
            raise ValueError("cooldown_minutes must be >= 0.")
        if inactivity_minutes is not None and inactivity_minutes < 1:
            raise ValueError("inactivity_minutes must be >= 1.")

        async with (
            self._get_lock(character_id),
            self._db_manager.transaction() as conn,
        ):
            await run_migrations(conn)
            repo = ProactiveRuleRepository(conn)
            rule = await repo.get_or_create_default(character_id, commit=False)
            if enabled is not None:
                rule.enabled = enabled
            if timezone is not None:
                rule.timezone = timezone
            if quiet_hours_enabled is not None:
                rule.quiet_hours_enabled = quiet_hours_enabled
            if quiet_hours_start is not None:
                rule.quiet_hours_start = quiet_hours_start
            if quiet_hours_end is not None:
                rule.quiet_hours_end = quiet_hours_end
            if max_messages_per_day is not None:
                rule.max_messages_per_day = max_messages_per_day
            if cooldown_minutes is not None:
                rule.cooldown_minutes = cooldown_minutes
            if inactivity_enabled is not None:
                rule.inactivity_enabled = inactivity_enabled
            if inactivity_minutes is not None:
                rule.inactivity_minutes = inactivity_minutes
            if reminders_enabled is not None:
                rule.reminders_enabled = reminders_enabled
            if bedtime_enabled is not None:
                rule.bedtime_enabled = bedtime_enabled
            if bedtime_time is not None:
                rule.bedtime_time = bedtime_time
            rule.updated_at = datetime.now(UTC).isoformat()
            return await repo.upsert(rule, commit=False)

    async def list_reminders(
        self,
        character_id: str = "miku_nakano",
        *,
        status: str | None = None,
        limit: int = 200,
        offset: int = 0,
    ) -> list[ReminderRecord]:
        """List persisted reminders for `character_id`."""
        async with self._db_manager.get_connection() as conn:
            await run_migrations(conn)
            return await ReminderRepository(conn).list_by_character(
                character_id,
                status=status,
                limit=limit,
                offset=offset,
            )

    async def create_reminder(
        self,
        *,
        character_id: str = "miku_nakano",
        title: str,
        reminder_type: str = "scheduled",
        due_at: str,
        repeat_rule: str = "none",
    ) -> ReminderRecord:
        """Create and persist a new reminder record."""
        clean_title = title.strip()
        if not clean_title:
            raise ValueError("Reminder title must not be blank.")
        if reminder_type not in VALID_REMINDER_TYPES:
            raise ValueError(f"Unsupported reminder_type: {reminder_type!r}")
        if repeat_rule not in VALID_REPEAT_RULES:
            raise ValueError(f"Unsupported repeat_rule: {repeat_rule!r}")
        due_dt = _parse_iso_utc(due_at)
        now_iso = datetime.now(UTC).isoformat()

        record = ReminderRecord(
            id=str(uuid4()),
            character_id=character_id,
            title=clean_title,
            reminder_type=reminder_type,
            due_at=due_dt.isoformat(),
            repeat_rule=repeat_rule,
            status="pending",
            snoozed_until=None,
            last_triggered_at=None,
            created_at=now_iso,
            updated_at=now_iso,
        )

        async with (
            self._get_lock(character_id),
            self._db_manager.transaction() as conn,
        ):
            await run_migrations(conn)
            return await ReminderRepository(conn).create(record, commit=False)

    async def update_reminder(
        self,
        reminder_id: str,
        *,
        title: str | None = None,
        reminder_type: str | None = None,
        due_at: str | None = None,
        repeat_rule: str | None = None,
        status: str | None = None,
        snoozed_until: str | None = None,
    ) -> ReminderRecord | None:
        """Update an existing reminder by ID. Returns None if not found."""
        if title is not None and not title.strip():
            raise ValueError("Reminder title must not be blank.")
        if reminder_type is not None and reminder_type not in VALID_REMINDER_TYPES:
            raise ValueError(f"Unsupported reminder_type: {reminder_type!r}")
        if repeat_rule is not None and repeat_rule not in VALID_REPEAT_RULES:
            raise ValueError(f"Unsupported repeat_rule: {repeat_rule!r}")
        if status is not None and status not in VALID_REMINDER_STATUSES:
            raise ValueError(f"Unsupported reminder status: {status!r}")

        parsed_due = _parse_iso_utc(due_at).isoformat() if due_at is not None else None
        parsed_snooze = (
            _parse_iso_utc(snoozed_until).isoformat() if snoozed_until is not None else None
        )

        async with self._db_manager.get_connection() as conn:
            await run_migrations(conn)
            existing = await ReminderRepository(conn).get(reminder_id)
        if existing is None:
            return None

        async with (
            self._get_lock(existing.character_id),
            self._db_manager.transaction() as conn,
        ):
            repo = ReminderRepository(conn)
            record = await repo.get(reminder_id)
            if record is None:
                return None
            if title is not None:
                record.title = title.strip()
            if reminder_type is not None:
                record.reminder_type = reminder_type
            if parsed_due is not None:
                record.due_at = parsed_due
            if repeat_rule is not None:
                record.repeat_rule = repeat_rule
            if status is not None:
                record.status = status
                if status != "snoozed" and snoozed_until is None:
                    record.snoozed_until = None
            if parsed_snooze is not None:
                record.snoozed_until = parsed_snooze
            record.updated_at = datetime.now(UTC).isoformat()
            return await repo.update(record, commit=False)

    async def delete_reminder(self, reminder_id: str) -> bool:
        """Delete a reminder by ID. Returns True if a row was removed."""
        async with self._db_manager.get_connection() as conn:
            await run_migrations(conn)
            existing = await ReminderRepository(conn).get(reminder_id)
        if existing is None:
            return False

        async with (
            self._get_lock(existing.character_id),
            self._db_manager.transaction() as conn,
        ):
            return await ReminderRepository(conn).delete(reminder_id, commit=False)

    async def complete_reminder(self, reminder_id: str) -> ReminderRecord | None:
        """Mark a reminder completed and clear any snooze timestamp."""
        async with self._db_manager.get_connection() as conn:
            await run_migrations(conn)
            existing = await ReminderRepository(conn).get(reminder_id)
        if existing is None:
            return None

        async with (
            self._get_lock(existing.character_id),
            self._db_manager.transaction() as conn,
        ):
            repo = ReminderRepository(conn)
            record = await repo.get(reminder_id)
            if record is None:
                return None
            record.status = "completed"
            record.snoozed_until = None
            record.updated_at = datetime.now(UTC).isoformat()
            return await repo.update(record, commit=False)

    async def snooze_reminder(
        self,
        reminder_id: str,
        *,
        minutes: int = 30,
        now: datetime | None = None,
    ) -> ReminderRecord | None:
        """Defer a reminder for `minutes` into the future."""
        if minutes < 1 or minutes > 1440:
            raise ValueError("Snooze minutes must be between 1 and 1440.")
        now_dt = ensure_utc(now) if now is not None else datetime.now(UTC)

        async with self._db_manager.get_connection() as conn:
            await run_migrations(conn)
            existing = await ReminderRepository(conn).get(reminder_id)
        if existing is None:
            return None

        async with (
            self._get_lock(existing.character_id),
            self._db_manager.transaction() as conn,
        ):
            repo = ReminderRepository(conn)
            record = await repo.get(reminder_id)
            if record is None:
                return None
            record.status = "snoozed"
            record.snoozed_until = (now_dt + timedelta(minutes=minutes)).isoformat()
            record.updated_at = now_dt.isoformat()
            return await repo.update(record, commit=False)

    async def list_events(
        self,
        character_id: str = "miku_nakano",
        *,
        decision: str | None = None,
        trigger_type: str | None = None,
        limit: int = 100,
        offset: int = 0,
    ) -> list[ProactiveEventRecord]:
        """List proactive decision/delivery events newest-first."""
        async with self._db_manager.get_connection() as conn:
            await run_migrations(conn)
            return await ProactiveEventRepository(conn).list_by_character(
                character_id,
                decision=decision,
                trigger_type=trigger_type,
                limit=limit,
                offset=offset,
            )

    async def list_enabled_character_ids(self) -> list[str]:
        """Return character IDs with `proactive_rules.enabled = 1`."""
        async with self._db_manager.get_connection() as conn:
            await run_migrations(conn)
            cursor = await conn.execute(
                "SELECT character_id FROM proactive_rules WHERE enabled = 1 ORDER BY character_id ASC;"
            )
            rows = await cursor.fetchall()
            return [str(row["character_id"]) for row in rows]

    @staticmethod
    async def _get_latest_activity_utc(
        conn: aiosqlite.Connection,
        character_id: str,
    ) -> datetime | None:
        """Find the latest user/conversation activity timestamp for `character_id`."""
        candidates: list[datetime] = []

        msg_cursor = await conn.execute(
            """
            SELECT m.created_at
            FROM messages m
            JOIN conversations c ON c.id = m.conversation_id
            WHERE c.character_id = ?
            ORDER BY m.created_at DESC, m.rowid DESC
            LIMIT 1;
            """,
            (character_id,),
        )
        msg_row = await msg_cursor.fetchone()
        if msg_row is not None and msg_row["created_at"]:
            try:
                candidates.append(_parse_iso_utc(str(msg_row["created_at"])))
            except ValueError:
                pass

        conv_cursor = await conn.execute(
            """
            SELECT updated_at
            FROM conversations
            WHERE character_id = ?
            ORDER BY updated_at DESC, rowid DESC
            LIMIT 1;
            """,
            (character_id,),
        )
        conv_row = await conv_cursor.fetchone()
        if conv_row is not None and conv_row["updated_at"]:
            try:
                candidates.append(_parse_iso_utc(str(conv_row["updated_at"])))
            except ValueError:
                pass

        return max(candidates) if candidates else None

    async def _resolve_target_conversation_ids(
        self,
        character_id: str,
    ) -> list[str]:
        """Match active `SessionHub` conversations belonging to `character_id`."""
        if self._session_hub is None:
            return []
        active_ids = await self._session_hub.list_active_conversation_ids()
        if not active_ids:
            return []

        placeholders = ", ".join("?" for _ in active_ids)
        conv_char_map: dict[str, str] = {}
        async with self._db_manager.get_connection() as conn:
            cursor = await conn.execute(
                f"SELECT id, character_id FROM conversations WHERE id IN ({placeholders});",
                tuple(active_ids),
            )
            rows = await cursor.fetchall()
            for row in rows:
                conv_char_map[str(row["id"])] = str(row["character_id"])

        targets: list[str] = []
        for conv_id in active_ids:
            mapped_char = conv_char_map.get(conv_id)
            if mapped_char == character_id or (
                mapped_char is None and character_id == "miku_nakano"
            ):
                targets.append(conv_id)
        return targets

    async def evaluate_due_triggers(
        self,
        character_id: str = "miku_nakano",
        *,
        now: datetime | None = None,
        respect_startup_grace: bool | None = None,
    ) -> EvaluateTriggersResult:
        """Evaluate all due triggers for `character_id` under strict ADR-009 policy gating."""
        now_dt = ensure_utc(now) if now is not None else datetime.now(UTC)
        now_iso = now_dt.isoformat()
        effective_grace = (now is None) if respect_startup_grace is None else respect_startup_grace
        in_startup_grace = (
            effective_grace
            and self._inactivity_startup_grace_seconds > 0
            and (time.monotonic() - self._started_at_monotonic)
            < self._inactivity_startup_grace_seconds
        )

        pending_broadcasts: list[tuple[ProactiveEventRecord, ProactiveGeneratedMessage]] = []
        pending_contextual_jobs: list[_PendingContextualJob] = []
        outcomes: list[EvaluatedTriggerOutcome] = []
        delivered_count = 0
        deferred_count = 0
        dropped_count = 0
        provisional_delivered_today_delta = 0
        provisional_last_delivered_dt: datetime | None = None

        use_contextual_pipeline = (
            self._contextual_generator is not None
            and isinstance(self._message_generator, CharacterTemplateMessageGenerator)
        )

        # Phase 1: Policy gating + DB snapshot inside lock/TX (zero external LLM calls here)
        async with (
            self._get_lock(character_id),
            self._db_manager.transaction() as conn,
        ):
            await run_migrations(conn)
            rule_repo = ProactiveRuleRepository(conn)
            reminder_repo = ReminderRepository(conn)
            event_repo = ProactiveEventRepository(conn)

            rule = await rule_repo.get_or_create_default(character_id, commit=False)
            try:
                addressing_profile = await get_user_addressing_profile(conn)
            except Exception:  # noqa: BLE001 - fallback to default addressing if unavailable
                addressing_profile = UserAddressingProfile()
            tz = validate_timezone(rule.timezone)
            local_now = now_dt.astimezone(tz)
            local_time_hhmm = f"{local_now.hour:02d}:{local_now.minute:02d}"
            day_start_utc, day_end_utc = local_day_bounds_utc(now_dt, rule.timezone)
            day_start_iso = day_start_utc.isoformat()
            day_end_iso = day_end_utc.isoformat()

            async def _evaluate_candidate(
                *,
                trigger_type: str,
                dedupe_key: str,
                reminder: ReminderRecord | None = None,
                inactivity_elapsed_minutes: int | None = None,
            ) -> None:
                nonlocal delivered_count, deferred_count, dropped_count
                nonlocal provisional_delivered_today_delta, provisional_last_delivered_dt

                snoozed_until_dt: datetime | None = None
                if (
                    reminder is not None
                    and reminder.status == "snoozed"
                    and reminder.snoozed_until is not None
                ):
                    try:
                        snoozed_until_dt = _parse_iso_utc(reminder.snoozed_until)
                    except ValueError:
                        snoozed_until_dt = None

                dedupe_delivered = await event_repo.has_delivered_dedupe_key(
                    character_id, dedupe_key
                )
                scope_types = ("inactivity",) if trigger_type == "inactivity" else None
                last_delivered = await event_repo.get_last_delivered(
                    character_id,
                    trigger_types=scope_types,
                )
                last_delivered_dt: datetime | None = None
                if last_delivered is not None:
                    try:
                        last_delivered_dt = _parse_iso_utc(last_delivered.created_at)
                    except ValueError:
                        last_delivered_dt = None
                if (
                    trigger_type == "inactivity"
                    and provisional_last_delivered_dt is not None
                    and (
                        last_delivered_dt is None
                        or provisional_last_delivered_dt > last_delivered_dt
                    )
                ):
                    last_delivered_dt = provisional_last_delivered_dt

                delivered_today = await event_repo.count_delivered_between(
                    character_id,
                    day_start_iso,
                    day_end_iso,
                    trigger_types=scope_types,
                )
                if trigger_type == "inactivity":
                    delivered_today += provisional_delivered_today_delta

                # ADR-009 / NFR-21 invariant: Policy Engine MUST run BEFORE generation & broadcast.
                policy_decision = self._policy_engine.evaluate(
                    rule=rule,
                    trigger_type=trigger_type,
                    now=now_dt,
                    snoozed_until=snoozed_until_dt,
                    dedupe_already_delivered=dedupe_delivered,
                    last_delivered_at=last_delivered_dt,
                    delivered_today_count=delivered_today,
                )

                if policy_decision.allowed:
                    if use_contextual_pipeline and trigger_type in ("inactivity", "bedtime"):
                        rel_profile = await RelationshipProfileRepository(conn).get(character_id)
                        memory_snippets: tuple[str, ...] = ()
                        if rel_profile is None or rel_profile.memory_enabled:
                            mem_rows = await MemoryRepository(conn).list_active_for_retrieval(
                                character_id,
                                limit=6,
                            )
                            memory_snippets = tuple(
                                m.content.strip() for m in mem_rows if m.content.strip()
                            )
                        recent_rows = await event_repo.list_by_character(
                            character_id,
                            decision="delivered",
                            limit=5,
                        )
                        recent_subtitles = tuple(
                            ev.subtitle_vi.strip()
                            for ev in recent_rows
                            if ev.subtitle_vi.strip()
                        )
                        pending_contextual_jobs.append(
                            _PendingContextualJob(
                                trigger_type=trigger_type,  # type: ignore[arg-type]
                                dedupe_key=dedupe_key,
                                reason_code=policy_decision.reason_code,
                                local_time_hhmm=local_time_hhmm,
                                inactivity_minutes=inactivity_elapsed_minutes,
                                addressing=addressing_profile,
                                active_memories=memory_snippets,
                                recent_delivered_subtitles=recent_subtitles,
                            )
                        )
                        if trigger_type == "inactivity":
                            provisional_delivered_today_delta += 1
                            provisional_last_delivered_dt = now_dt
                        return

                    if isinstance(self._message_generator, CharacterTemplateMessageGenerator):
                        generated = self._message_generator.generate(
                            character_id=character_id,
                            trigger_type=trigger_type,
                            reminder=reminder,
                            addressing=addressing_profile,
                        )
                    else:
                        generated = self._message_generator.generate(
                            character_id=character_id,
                            trigger_type=trigger_type,
                            reminder=reminder,
                        )
                    event_record = ProactiveEventRecord(
                        id=str(uuid4()),
                        character_id=character_id,
                        trigger_type=trigger_type,
                        dedupe_key=dedupe_key,
                        decision="delivered",
                        reason_code=policy_decision.reason_code,
                        reminder_id=reminder.id if reminder is not None else None,
                        message_ja=generated.reply_ja,
                        subtitle_vi=generated.subtitle_vi,
                        emotion=generated.emotion,
                        created_at=now_iso,
                    )
                    await event_repo.append(event_record, commit=False)

                    if reminder is not None:
                        reminder.last_triggered_at = now_iso
                        reminder.snoozed_until = None
                        reminder.updated_at = now_iso
                        if reminder.repeat_rule == "daily":
                            next_due = _parse_iso_utc(reminder.due_at) + timedelta(days=1)
                            while next_due <= now_dt:
                                next_due += timedelta(days=1)
                            reminder.due_at = next_due.isoformat()
                            reminder.status = "pending"
                        else:
                            reminder.status = "completed"
                        await reminder_repo.update(reminder, commit=False)

                    pending_broadcasts.append((event_record, generated))
                    delivered_count += 1
                    outcomes.append(
                        EvaluatedTriggerOutcome(
                            trigger_type=trigger_type,
                            dedupe_key=dedupe_key,
                            allowed=True,
                            decision="delivered",
                            reason_code=policy_decision.reason_code,
                            reminder_id=reminder.id if reminder is not None else None,
                            event_id=event_record.id,
                            logged=True,
                        )
                    )
                    return

                # Blocked by policy: NEVER call generator or WebSocket; deduplicate blocked log rows.
                if policy_decision.decision == "deferred":
                    deferred_count += 1
                else:
                    dropped_count += 1

                already_logged = await event_repo.has_logged_decision(
                    character_id,
                    dedupe_key,
                    policy_decision.decision,
                    policy_decision.reason_code,
                )
                logged_event_id: str | None = None
                if not already_logged:
                    blocked_event = ProactiveEventRecord(
                        id=str(uuid4()),
                        character_id=character_id,
                        trigger_type=trigger_type,
                        dedupe_key=dedupe_key,
                        decision=policy_decision.decision,
                        reason_code=policy_decision.reason_code,
                        reminder_id=reminder.id if reminder is not None else None,
                        message_ja="",
                        subtitle_vi="",
                        emotion="neutral",
                        created_at=now_iso,
                    )
                    await event_repo.append(blocked_event, commit=False)
                    logged_event_id = blocked_event.id

                outcomes.append(
                    EvaluatedTriggerOutcome(
                        trigger_type=trigger_type,
                        dedupe_key=dedupe_key,
                        allowed=False,
                        decision=policy_decision.decision,
                        reason_code=policy_decision.reason_code,
                        reminder_id=reminder.id if reminder is not None else None,
                        event_id=logged_event_id,
                        logged=not already_logged,
                    )
                )

            # 1. Due reminders (with >24h stale reminder auto-cleanup)
            stale_cutoff = now_dt - timedelta(hours=24)
            due_reminders = await reminder_repo.list_due(character_id, now_iso)
            for reminder in due_reminders:
                effective_due_dt: datetime | None = None
                if reminder.status == "snoozed" and reminder.snoozed_until is not None:
                    try:
                        effective_due_dt = _parse_iso_utc(reminder.snoozed_until)
                    except ValueError:
                        effective_due_dt = None
                if effective_due_dt is None:
                    try:
                        effective_due_dt = _parse_iso_utc(reminder.due_at)
                    except ValueError:
                        effective_due_dt = None

                if effective_due_dt is not None and effective_due_dt < stale_cutoff:
                    if reminder.repeat_rule == "none":
                        reminder.status = "dismissed"
                        reminder.snoozed_until = None
                        reminder.updated_at = now_iso
                        await reminder_repo.update(reminder, commit=False)
                        continue
                    if reminder.repeat_rule == "daily":
                        try:
                            next_due = _parse_iso_utc(reminder.due_at)
                        except ValueError:
                            next_due = now_dt
                        while next_due <= now_dt:
                            next_due += timedelta(days=1)
                        reminder.due_at = next_due.isoformat()
                        reminder.status = "pending"
                        reminder.snoozed_until = None
                        reminder.updated_at = now_iso
                        await reminder_repo.update(reminder, commit=False)
                        continue

                await _evaluate_candidate(
                    trigger_type="reminder",
                    dedupe_key=f"reminder:{reminder.id}:{reminder.due_at}",
                    reminder=reminder,
                )

            # 2. Daily bedtime check
            bed_h, bed_m = validate_hhmm(rule.bedtime_time)
            if (local_now.hour * 60 + local_now.minute) >= (bed_h * 60 + bed_m):
                await _evaluate_candidate(
                    trigger_type="bedtime",
                    dedupe_key=f"bedtime:{character_id}:{local_now.date().isoformat()}",
                )

            # 3. Inactivity check since latest conversation/message activity
            # Skip during startup grace window or if the latest activity is stale (> 72h).
            if not in_startup_grace:
                latest_activity_dt = await self._get_latest_activity_utc(conn, character_id)
                if (
                    latest_activity_dt is not None
                    and latest_activity_dt + timedelta(minutes=rule.inactivity_minutes) <= now_dt
                    and (now_dt - latest_activity_dt) <= timedelta(hours=72)
                ):
                    elapsed_min = max(
                        1,
                        int((now_dt - latest_activity_dt).total_seconds() // 60),
                    )
                    await _evaluate_candidate(
                        trigger_type="inactivity",
                        dedupe_key=f"inactivity:{character_id}:{latest_activity_dt.isoformat()}",
                        inactivity_elapsed_minutes=elapsed_min,
                    )

        # Phase 2: Contextual LLM generation strictly OUTSIDE DB lock and transaction
        resolved_contextual: list[tuple[_PendingContextualJob, ProactiveGeneratedMessage]] = []
        if pending_contextual_jobs and self._contextual_generator is not None:
            from app.proactive.contextual_generator import ContextualProactiveInput

            persona_name = character_id
            persona_intro = "Gentle, warm, low-pressure AI companion."
            if self._characters_dir is not None:
                pack_dir = self._characters_dir / character_id
                try:
                    loaded = PromptComposer.load_persona(pack_dir)
                    persona_name = loaded.display_name or character_id
                    persona_intro = loaded.system_prompt_intro or persona_intro
                except Exception:  # noqa: BLE001 - safe fallback when pack missing in tests
                    logger.debug("Persona load failed for character=%s", character_id)

            for job in pending_contextual_jobs:
                ctx = ContextualProactiveInput(
                    character_id=character_id,
                    character_name=persona_name,
                    persona_intro=persona_intro,
                    trigger_type=job.trigger_type,
                    local_time_hhmm=job.local_time_hhmm,
                    inactivity_minutes=job.inactivity_minutes,
                    addressing=job.addressing,
                    active_memories=job.active_memories,
                    recent_delivered_subtitles=job.recent_delivered_subtitles,
                )
                generated_opt: ProactiveGeneratedMessage | None = None
                try:
                    generated_opt = await self._contextual_generator.generate(ctx)
                except asyncio.CancelledError:
                    raise
                except Exception:
                    logger.warning(
                        "Contextual proactive generation failed for character=%s trigger=%s; falling back to template.",
                        character_id,
                        job.trigger_type,
                        exc_info=True,
                    )
                    generated_opt = None

                if generated_opt is None:
                    assert isinstance(self._message_generator, CharacterTemplateMessageGenerator)
                    generated_opt = self._message_generator.generate(
                        character_id=character_id,
                        trigger_type=job.trigger_type,
                        reminder=None,
                        addressing=job.addressing,
                    )
                resolved_contextual.append((job, generated_opt))

        # Phase 3: Re-check dedupe & policy in a brief lock/TX before persisting check-ins
        if resolved_contextual:
            async with (
                self._get_lock(character_id),
                self._db_manager.transaction() as conn,
            ):
                rule_repo = ProactiveRuleRepository(conn)
                event_repo = ProactiveEventRepository(conn)
                rule = await rule_repo.get_or_create_default(character_id, commit=False)
                day_start_utc, day_end_utc = local_day_bounds_utc(now_dt, rule.timezone)
                day_start_iso = day_start_utc.isoformat()
                day_end_iso = day_end_utc.isoformat()

                for job, generated in resolved_contextual:
                    dedupe_delivered = await event_repo.has_delivered_dedupe_key(
                        character_id, job.dedupe_key
                    )
                    scope_types = ("inactivity",) if job.trigger_type == "inactivity" else None
                    last_delivered = await event_repo.get_last_delivered(
                        character_id,
                        trigger_types=scope_types,
                    )
                    last_delivered_dt = None
                    if last_delivered is not None:
                        try:
                            last_delivered_dt = _parse_iso_utc(last_delivered.created_at)
                        except ValueError:
                            last_delivered_dt = None
                    delivered_today = await event_repo.count_delivered_between(
                        character_id,
                        day_start_iso,
                        day_end_iso,
                        trigger_types=scope_types,
                    )
                    recheck = self._policy_engine.evaluate(
                        rule=rule,
                        trigger_type=job.trigger_type,
                        now=now_dt,
                        dedupe_already_delivered=dedupe_delivered,
                        last_delivered_at=last_delivered_dt,
                        delivered_today_count=delivered_today,
                    )
                    if not recheck.allowed:
                        if recheck.decision == "deferred":
                            deferred_count += 1
                        else:
                            dropped_count += 1
                        outcomes.append(
                            EvaluatedTriggerOutcome(
                                trigger_type=job.trigger_type,
                                dedupe_key=job.dedupe_key,
                                allowed=False,
                                decision=recheck.decision,
                                reason_code=recheck.reason_code,
                                reminder_id=None,
                                event_id=None,
                                logged=False,
                            )
                        )
                        continue

                    event_record = ProactiveEventRecord(
                        id=str(uuid4()),
                        character_id=character_id,
                        trigger_type=job.trigger_type,
                        dedupe_key=job.dedupe_key,
                        decision="delivered",
                        reason_code=recheck.reason_code,
                        reminder_id=None,
                        message_ja=generated.reply_ja,
                        subtitle_vi=generated.subtitle_vi,
                        emotion=generated.emotion,
                        created_at=now_iso,
                    )
                    await event_repo.append(event_record, commit=False)
                    pending_broadcasts.append((event_record, generated))
                    delivered_count += 1
                    outcomes.append(
                        EvaluatedTriggerOutcome(
                            trigger_type=job.trigger_type,
                            dedupe_key=job.dedupe_key,
                            allowed=True,
                            decision="delivered",
                            reason_code=recheck.reason_code,
                            reminder_id=None,
                            event_id=event_record.id,
                            logged=True,
                        )
                    )

        # Phase 4: Synthesize TTS & broadcast outside DB transaction to avoid holding SQLite locks
        broadcast_deliveries = 0
        if pending_broadcasts and self._session_hub is not None:
            target_conv_ids = await self._resolve_target_conversation_ids(character_id)
            if target_conv_ids:
                for event_record, generated in pending_broadcasts:
                    audio_id: str | None = None
                    if self._tts_synthesizer is not None:
                        try:
                            audio_id = await asyncio.wait_for(
                                self._tts_synthesizer(
                                    character_id,
                                    generated.reply_ja,
                                    generated.emotion,
                                    generated.intensity,
                                ),
                                timeout=12.0,
                            )
                        except asyncio.CancelledError:
                            raise
                        except Exception:
                            logger.warning(
                                "Proactive TTS synthesis failed or timed out for event=%s; delivering text-only.",
                                event_record.id,
                                exc_info=True,
                            )
                            audio_id = None
                    for conv_id in target_conv_ids:
                        envelope = EventEnvelope.create(
                            event_type=EventType.PROACTIVE_MESSAGE,
                            conversation_id=conv_id,
                            payload={
                                "event_id": event_record.id,
                                "character_id": character_id,
                                "trigger_type": event_record.trigger_type,
                                "reminder_id": event_record.reminder_id,
                                "reply_ja": generated.reply_ja,
                                "subtitle_vi": generated.subtitle_vi,
                                "emotion": generated.emotion,
                                "intensity": generated.intensity,
                                "audio_id": audio_id,
                            },
                        )
                        broadcast_deliveries += await self._session_hub.broadcast(conv_id, envelope)

        return EvaluateTriggersResult(
            character_id=character_id,
            evaluated_at=now_iso,
            evaluated_count=len(outcomes),
            delivered_count=delivered_count,
            deferred_count=deferred_count,
            dropped_count=dropped_count,
            broadcast_deliveries=broadcast_deliveries,
            outcomes=outcomes,
        )
