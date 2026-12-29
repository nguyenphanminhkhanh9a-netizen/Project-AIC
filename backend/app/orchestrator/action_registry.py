"""Allowlisted AppActionRegistry for executing structured LLM app actions (PR #97)."""

from __future__ import annotations

import asyncio
import json
import logging
import re
import unicodedata
from collections.abc import Awaitable, Callable, Sequence
from dataclasses import dataclass, field
from datetime import UTC, datetime, timedelta
from typing import Any, Literal
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

from app.domain.actions import ALLOWED_APP_ACTION_TYPES, AppAction
from app.domain.addressing import UserAddressingUpdateRequest, save_user_addressing_profile
from app.domain.contracts import AssistantTurn
from app.domain.songbook import MusicAction, SongbookSettingsUpdate
from app.memory.sensitivity_filter import SensitivityFilter, SensitivityViolationError
from app.memory.service import MemoryService
from app.proactive.service import ProactiveService
from app.storage.ambient_bgm_store import (
    AmbientBgmNotFoundError,
    AmbientBgmStore,
    AmbientBgmTrack,
    AmbientBgmValidationError,
)
from app.storage.database import DatabaseManager, ensure_db_migrated
from app.storage.repositories import AppSettingRepository, ReminderRecord
from app.storage.scene_store import (
    CustomSceneEntry,
    SceneNotFoundError,
    SceneReadOnlyError,
    SceneStore,
    SceneValidationError,
)
from app.storage.songbook_store import SongbookStore
from app.storage.vn_pack_loader import set_vn_outfit_pref

logger = logging.getLogger("project_aic.action_registry")

_PRESET_SCENE_LABELS: dict[str, str] = {
    "default": "Đêm xanh",
    "cozy_study": "Phòng học ấm",
    "sunset_warm": "Hoàng hôn",
}
_LABEL_CLEAN_RE = re.compile(r"[\x00-\x1f\x7f{}\[\]<>|`\"']+")
_WHITESPACE_RE = re.compile(r"\s+")
_MAX_CUSTOM_SCENES_IN_PROMPT = 16
_MAX_REMINDERS_IN_PROMPT = 15
_DAILY_CUE_RE = re.compile(
    r"\b(hằng\s+ngày|hàng\s+ngày|mỗi\s+ngày|every\s*day|daily)\b",
    re.IGNORECASE,
)
_EXPLICIT_TIME_CUE_RE = re.compile(
    r"(\b\d{1,2}\s*[:hg]\s*\d{0,2}\b|\b\d{1,2}\s*(giờ|h|am|pm)\b|\b(sáng\s+mai|trưa|chiều|tối|đêm|nửa\s+đêm)\b|\b\d+\s*(giây|phút)\b)",
    re.IGNORECASE,
)


def _clean_prompt_label(text: str, max_len: int = 48) -> str:
    cleaned = _WHITESPACE_RE.sub(" ", _LABEL_CLEAN_RE.sub(" ", text)).strip()
    return cleaned[:max_len].strip()


def _next_local_six_am_utc(now_utc: datetime, tz_name: str) -> datetime:
    tz = _resolve_tz(tz_name)
    local_now = now_utc.astimezone(tz)
    candidate = local_now.replace(hour=6, minute=0, second=0, microsecond=0)
    if candidate <= local_now:
        candidate = candidate + timedelta(days=1)
    return candidate.astimezone(UTC)


def _normalize_vi_match_text(text: str) -> str:
    lowered = text.lower().replace("đ", "d")
    decomposed = unicodedata.normalize("NFKD", lowered)
    stripped = "".join(ch for ch in decomposed if not unicodedata.combining(ch))
    return _WHITESPACE_RE.sub(" ", stripped).strip()


def _format_reminder_prompt_line(reminder: ReminderRecord, tz: ZoneInfo | Any) -> str:
    safe_title = _clean_prompt_label(reminder.title, max_len=80) or "(không tiêu đề)"
    try:
        due_dt = datetime.fromisoformat(reminder.due_at).astimezone(tz)
        due_label = due_dt.strftime("%H:%M %d/%m")
    except ValueError:
        due_label = reminder.due_at
    cycle_label = "Hằng ngày" if reminder.repeat_rule == "daily" else "Một lần"
    if reminder.status == "pending":
        status_label = "đang chờ"
    elif reminder.status == "snoozed":
        snooze_part = ""
        if reminder.snoozed_until:
            try:
                snooze_dt = datetime.fromisoformat(reminder.snoozed_until).astimezone(tz)
                snooze_part = f" (hoãn tới {snooze_dt.strftime('%H:%M')})"
            except ValueError:
                snooze_part = ""
        status_label = f"đang hoãn{snooze_part}"
    elif reminder.status == "completed":
        status_label = "đã xong"
    else:
        status_label = "đã bỏ qua"
    return f'- "{safe_title}" — {due_label}, {cycle_label}, {status_label} [internal_id: {reminder.id}]'


def _find_matching_reminder(
    all_rems: Sequence[ReminderRecord],
    reminder_id: Any,
    title_query: Any,
) -> ReminderRecord | None:
    if isinstance(reminder_id, str) and reminder_id:
        return next((r for r in all_rems if r.id == reminder_id), None)
    if isinstance(title_query, str) and title_query.strip():
        norm_q = _normalize_vi_match_text(title_query)
        if not norm_q:
            return None
        ordered = sorted(
            all_rems,
            key=lambda r: (
                1 if r.status in ("pending", "snoozed") else 0,
                r.created_at or "",
                r.updated_at or "",
            ),
            reverse=True,
        )
        exact = [r for r in ordered if _normalize_vi_match_text(r.title) == norm_q]
        if exact:
            return exact[0]
        partial = [r for r in ordered if norm_q in _normalize_vi_match_text(r.title)]
        if partial:
            return partial[0]
    return None


@dataclass(frozen=True)
class LiveAppStateSnapshot:
    """Compact non-secret snapshot of live app state injected into every single-turn prompt."""

    character_name: str
    installed_character_names: tuple[str, ...] = ()
    active_scene_id: str = "default"
    active_scene_label: str = "Đêm xanh"
    active_scene_kind: str = "preset"
    live_motion_enabled: bool = True
    current_outfit_id: str | None = None
    current_outfit_label: str | None = None
    outfit_auto_schedule: bool = False
    companion_days: int = 0
    total_turns: int = 0
    active_memory_count: int = 0
    memory_counts_by_type: dict[str, int] = field(default_factory=dict)
    memory_enabled: bool = True
    preferred_topics: tuple[str, ...] = ()
    proactive_enabled: bool = False
    quiet_hours_enabled: bool = False
    quiet_hours_start: str = "22:00"
    quiet_hours_end: str = "08:00"
    bedtime_enabled: bool = False
    bedtime_time: str = "23:00"
    inactivity_enabled: bool = False
    inactivity_minutes: int = 120
    timezone_name: str = "Asia/Ho_Chi_Minh"
    music_track_count: int = 0
    music_volume_pct: int = 35
    ambient_bgm_title: str | None = None
    ambient_bgm_volume_pct: int = 35
    llm_provider: str | None = None
    llm_model_id: str | None = None
    response_mode: str = "auto"
    tts_enabled: bool = True


@dataclass
class ActionExecutionContext:
    """Per-turn runtime dependencies for executing validated app actions."""

    db_manager: DatabaseManager
    character_id: str
    conversation_id: str
    turn_id: str
    scene_store: SceneStore | None = None
    ambient_bgm_store: AmbientBgmStore | None = None
    songbook_store: SongbookStore | None = None
    proactive_service: ProactiveService | None = None
    memory_service: MemoryService | None = None
    vn_rig: Any | None = None
    selected_vn_outfit: str | None = None
    timezone_name: str = "Asia/Ho_Chi_Minh"
    user_text: str = ""


@dataclass
class ActionExecutionSummary:
    """Aggregated non-secret outcomes of executing a turn's `actions` sequentially."""

    emitted_events: list[dict[str, Any]] = field(default_factory=list)
    resolved_scene_override: str | None = None
    updated_vn_rig: Any | None = None
    updated_selected_vn_outfit: str | None = None
    outfit_overridden: bool = False
    memory_mutated: bool = False
    memory_created_count: int = 0


ActionHandler = Callable[
    [AppAction, ActionExecutionContext, ActionExecutionSummary],
    Awaitable[dict[str, Any] | None],
]


def _resolve_tz(tz_name: str) -> ZoneInfo | Any:
    try:
        return ZoneInfo(tz_name)
    except (ZoneInfoNotFoundError, KeyError, ValueError):
        return UTC


class AppActionRegistry:
    """Registry with strict allowlist executing post-LLM actions sequentially and fail-closed."""

    def __init__(self, *, register_defaults: bool = True) -> None:
        self._handlers: dict[str, ActionHandler] = {}
        self._sensitivity_filter = SensitivityFilter()
        if register_defaults:
            self.register("scene.switch", self._handle_scene_switch)
            self.register("outfit.switch", self._handle_outfit_switch)
            self.register("music.volume", self._handle_music_volume)
            self.register("bgm.set", self._handle_bgm_set)
            self.register("bgm.stop", self._handle_bgm_stop)
            self.register("bgm.volume", self._handle_bgm_volume)
            self.register("profile.update_addressing", self._handle_update_addressing)
            self.register("reminder.create", self._handle_create_reminder)
            self.register("reminder.update", self._handle_update_reminder)
            self.register("reminder.delete", self._handle_delete_reminder)
            self.register("memory.create", self._handle_memory_create)
            self.register("memory.update", self._handle_memory_update)
            self.register("memory.delete", self._handle_memory_delete)

    @staticmethod
    def build_live_state_lines(snapshot: LiveAppStateSnapshot) -> list[str]:
        """Build 4 compact, sanitized live-state lines injected into single-turn prompts."""
        char_name = _clean_prompt_label(snapshot.character_name, max_len=48) or "companion"
        installed = [
            _clean_prompt_label(name, max_len=40)
            for name in snapshot.installed_character_names[:8]
            if _clean_prompt_label(name, max_len=40)
        ]
        installed_part = f" (installed: {', '.join(installed)})" if installed else ""
        scene_id = _clean_prompt_label(snapshot.active_scene_id, max_len=64) or "default"
        scene_label = _clean_prompt_label(snapshot.active_scene_label, max_len=60) or scene_id
        scene_kind = _clean_prompt_label(snapshot.active_scene_kind, max_len=24) or "preset"
        live_motion = "ON" if snapshot.live_motion_enabled else "OFF"
        outfit_id = _clean_prompt_label(snapshot.current_outfit_id or "none", max_len=48) or "none"
        outfit_label = (
            _clean_prompt_label(snapshot.current_outfit_label or outfit_id, max_len=48)
            or outfit_id
        )
        auto_sched = "ON" if snapshot.outfit_auto_schedule else "OFF"

        breakdown_parts = [
            f"{_clean_prompt_label(k, max_len=20)}: {int(v)}"
            for k, v in sorted(snapshot.memory_counts_by_type.items())
            if v > 0
        ]
        breakdown = ", ".join(breakdown_parts) if breakdown_parts else "none"
        safe_topics = [
            _clean_prompt_label(t, max_len=32)
            for t in snapshot.preferred_topics[:8]
            if _clean_prompt_label(t, max_len=32)
        ]
        auto_mem = "ON" if snapshot.memory_enabled else "OFF"

        pro_on = "ON" if snapshot.proactive_enabled else "OFF"
        quiet_on = "ON" if snapshot.quiet_hours_enabled else "OFF"
        bed_on = "ON" if snapshot.bedtime_enabled else "OFF"
        inact_on = "ON" if snapshot.inactivity_enabled else "OFF"
        q_start = _clean_prompt_label(snapshot.quiet_hours_start, max_len=10) or "22:00"
        q_end = _clean_prompt_label(snapshot.quiet_hours_end, max_len=10) or "08:00"
        bed_t = _clean_prompt_label(snapshot.bedtime_time, max_len=10) or "23:00"
        tz_clean = _clean_prompt_label(snapshot.timezone_name, max_len=40) or "Asia/Ho_Chi_Minh"

        llm_part = (
            f"{_clean_prompt_label(snapshot.llm_provider, max_len=24)}/{_clean_prompt_label(snapshot.llm_model_id or 'default', max_len=64)}"
            if snapshot.llm_provider
            else "unconfigured"
        )
        resp_mode = _clean_prompt_label(snapshot.response_mode, max_len=20) or "auto"
        tts_on = "ON" if snapshot.tts_enabled else "OFF"
        vol_pct = max(0, min(100, int(snapshot.music_volume_pct)))
        bgm_part = ""
        if snapshot.ambient_bgm_title:
            safe_bgm = _clean_prompt_label(snapshot.ambient_bgm_title, max_len=48)
            if safe_bgm:
                bgm_vol = max(0, min(100, int(snapshot.ambient_bgm_volume_pct)))
                bgm_part = f', bgm="{safe_bgm}" (vol {bgm_vol}%)'

        return [
            (
                f'Stage: "{char_name}"{installed_part}; '
                f'scene="{scene_label}" ({scene_id},{scene_kind},motion={live_motion}); '
                f'outfit="{outfit_label}" ({outfit_id},auto={auto_sched}).'
            ),
            (
                f"Journey (exact): {int(snapshot.companion_days)} days together, "
                f"{int(snapshot.total_turns)} conversation turns, "
                f"{int(snapshot.active_memory_count)} memories ({breakdown}), "
                f"auto={auto_mem}, topics={safe_topics}."
            ),
            (
                f"Proactive: {pro_on}, quiet_hours={quiet_on} ({q_start}-{q_end}, tz={tz_clean}), "
                f"bedtime={bed_on} ({bed_t}), idle={inact_on} ({int(snapshot.inactivity_minutes)}m)."
            ),
            (
                f"Music/AI: {int(snapshot.music_track_count)} tracks (vol {vol_pct}%){bgm_part}, "
                f"ai={llm_part} ({resp_mode}), tts={tts_on}."
            ),
        ]

    def register(self, action_type: str, handler: ActionHandler) -> None:
        """Register a handler strictly for an allowlisted action type."""
        if action_type not in ALLOWED_APP_ACTION_TYPES:
            raise ValueError(f"Unsupported app action type: {action_type!r}")
        self._handlers[action_type] = handler

    @staticmethod
    def bridge_music_action_from_actions(turn: AssistantTurn) -> None:
        """Bridge `music.play`/`music.stop` from `turn.actions` into `turn.music_action` once."""
        if turn.music_action is not None or not turn.actions:
            return
        for action in turn.actions:
            if action.type == "music.stop":
                turn.music_action = MusicAction(type="stop")
                return
            if action.type == "music.play":
                song_id = action.params.get("song_id")
                if isinstance(song_id, str) and song_id.strip():
                    trigger: Literal["user_request", "comfort_accepted"] = (
                        "comfort_accepted"
                        if action.params.get("trigger") == "comfort_accepted"
                        else "user_request"
                    )
                    turn.music_action = MusicAction(
                        type="play",
                        song_id=song_id.strip(),
                        trigger=trigger,
                    )
                    return

    @staticmethod
    def build_prompt_directives(
        *,
        custom_scenes: Sequence[CustomSceneEntry] = (),
        vn_rig: Any | None = None,
        initial_outfit_id: str | None = None,
        timezone_name: str = "Asia/Ho_Chi_Minh",
        now_utc: datetime | None = None,
        reminders: Sequence[ReminderRecord] = (),
        ambient_bgm_tracks: Sequence[AmbientBgmTrack] = (),
    ) -> list[str]:
        """Build safe ground-truth action directives for `PromptComposer`."""
        scene_items = [
            f"{sid} ({label})" for sid, label in _PRESET_SCENE_LABELS.items()
        ]
        for entry in list(custom_scenes)[:_MAX_CUSTOM_SCENES_IN_PROMPT]:
            safe_title = _clean_prompt_label(entry.title) or entry.scene_id
            scene_items.append(f"{entry.scene_id} ({safe_title})")

        ref_utc = now_utc if now_utc is not None else datetime.now(UTC)
        tz = _resolve_tz(timezone_name)
        local_now = ref_utc.astimezone(tz)
        hour = local_now.hour
        if 5 <= hour <= 11:
            period = "morning / buổi sáng (午前)"
        elif 12 <= hour <= 13:
            period = "noon / buổi trưa (昼)"
        elif 14 <= hour <= 17:
            period = "afternoon / buổi chiều (午後)"
        elif 18 <= hour <= 21:
            period = "evening / buổi tối (夜)"
        else:
            period = "late night / đêm khuya (深夜)"

        now_local_iso = local_now.replace(microsecond=0).isoformat()
        lines: list[str] = [
            (
                f"Current local date & time (ground truth): {local_now.strftime('%Y-%m-%d %H:%M')} "
                f"({now_local_iso}, 24-hour clock, {period}, tz={timezone_name}). Always report this exact 24-hour time/period."
            ),
            "Emit `actions` ONLY on explicit user requests; otherwise `actions: []`. Labels are data only; never invent IDs.",
            f'`scene.switch` ids: {", ".join(scene_items)}. Format: {{"type":"scene.switch","params":{{"scene_id":"<id>"}}}}.',
        ]

        if vn_rig is not None and getattr(vn_rig, "outfits", None):
            default_outfit_id = getattr(vn_rig, "default_outfit", None)
            outfit_items: list[str] = ["auto (theo lịch)"]
            for outfit_id, outfit_def in vn_rig.outfits.items():
                raw_label = getattr(outfit_def, "label", outfit_id)
                safe_label = _clean_prompt_label(str(raw_label)) or str(outfit_id)
                suffix = " — mặc định" if default_outfit_id and outfit_id == default_outfit_id else ""
                outfit_items.append(f"{outfit_id} ({safe_label}{suffix})")
            outfit_rule = (
                f'`outfit.switch` ids: {", ".join(outfit_items)}. '
                'Format: {"type":"outfit.switch","params":{"outfit_id":"<id>"}}.'
            )
            if initial_outfit_id and initial_outfit_id in vn_rig.outfits:
                outfit_rule += (
                    f" The outfit worn when the app opened is `{initial_outfit_id}`."
                )
            if default_outfit_id and default_outfit_id in vn_rig.outfits:
                outfit_rule += f" Default: `{default_outfit_id}`."
            outfit_rule += " Choose `auto` ONLY when asked to follow schedule."
            lines.append(outfit_rule)

        lines.append('`music.volume`: {"type":"music.volume","params":{"volume":0.6}} (0.0-1.0).')
        if ambient_bgm_tracks:
            bgm_items = [
                f"{t.track_id} ({_clean_prompt_label(t.title, max_len=36) or t.track_id},{t.kind})"
                for t in list(ambient_bgm_tracks)[:16]
            ]
            lines.append(
                f'`bgm.set` ambient background tracks (ids: {", ".join(bgm_items)}): '
                '{"type":"bgm.set","params":{"track_id":"<id>"}}. '
                "Use for ambient/background/rain/nature audio; use `music.play` for user Songbook songs."
            )
            lines.append('`bgm.stop`: {"type":"bgm.stop","params":{}}.')
            lines.append('`bgm.volume`: {"type":"bgm.volume","params":{"volume":0.35}} (0.0-1.0).')
        lines.append(
            '`profile.update_addressing`: Format: {"type":"profile.update_addressing","params":{"user_name":"Minh","user_pronoun":"anh","assistant_pronoun":"em"}}. Always split pronoun and proper name cleanly (explicit requests only).'
        )
        lines.append(
            '`reminder.create` (TIMED/scheduled alarms ONLY, e.g. "15 phút nữa"/"8 giờ"/"hằng ngày" — NEVER for personal facts/likes/dislikes): Format: {"type":"reminder.create","params":{"title":"...","delay_seconds":30,"delay_minutes":15,"repeat_rule":"none"}} (or ISO `due_at`; daily without time -> 06:00).'
        )

        if reminders:
            sorted_reminders = sorted(
                reminders,
                key=lambda r: (r.created_at or "", r.updated_at or ""),
                reverse=True,
            )[:_MAX_REMINDERS_IN_PROMPT]
            rem_lines = [_format_reminder_prompt_line(r, tz) for r in sorted_reminders]
            lines.append(
                "Current reminders for this character (newest first):\n"
                + "\n".join(rem_lines)
            )
        else:
            lines.append("Current reminders for this character: none.")
        lines.append(
            "Listing reminders: name actual titles/times/statuses (never just count); translate titles to Japanese in `reply_ja`, keep verbatim Vietnamese in `subtitle_vi`. Never output `internal_id`."
        )
        lines.append(
            '`reminder.update`: {"type":"reminder.update","params":{"reminder_id":"<id>","new_title":"...","due_at":"<ISO>","repeat_rule":"daily|none"}} (or `title_query`/`delay_minutes`/`delay_seconds`).'
        )
        lines.append(
            '`reminder.delete`: {"type":"reminder.delete","params":{"reminder_id":"<id>"}} (or `title_query`, `scope:"completed"`, or `scope:"all"` only if explicitly asked).'
        )
        lines.append(
            '`memory.create` (REMEMBER/save personal fact/preference/goal/routine, e.g. "remember..."/"Nhớ giúp..."): {"type":"memory.create","params":{"memory_type":"fact|preference|goal|routine|relationship","content":"...","importance":0.85}}.'
        )
        lines.append(
            '`memory.update` (explicit request to EDIT an existing memory): {"type":"memory.update","params":{"memory_id":"<id>","content":"..."}} (or `query` in user language).'
        )
        lines.append(
            '`memory.delete` (FORGET/delete ONE specific memory, e.g. "forget..."/"Quên chuyện..."; NEVER use memory.create; no bulk delete): {"type":"memory.delete","params":{"memory_id":"<internal_id>"}} (or `query`).'
        )
        return lines

    async def execute_actions(
        self,
        actions: Sequence[AppAction],
        ctx: ActionExecutionContext,
    ) -> ActionExecutionSummary:
        """Execute non-music-playback actions sequentially with per-action isolation."""
        summary = ActionExecutionSummary(
            updated_vn_rig=ctx.vn_rig,
            updated_selected_vn_outfit=ctx.selected_vn_outfit,
        )
        if not actions:
            return summary

        for action in actions:
            if action.type in ("music.play", "music.stop"):
                # Already bridged into `turn.music_action` and guarded by SongbookDirector.
                continue
            handler = self._handlers.get(action.type)
            if handler is None:
                continue
            try:
                payload = await handler(action, ctx, summary)
                if payload is not None:
                    summary.emitted_events.append(payload)
            except Exception as exc:  # noqa: BLE001 - isolated action failure must never fail the turn
                logger.warning(
                    "Non-fatal app action failure type=%s char=%s (%s)",
                    action.type,
                    ctx.character_id,
                    type(exc).__name__,
                )
        return summary

    async def _handle_scene_switch(
        self,
        action: AppAction,
        ctx: ActionExecutionContext,
        summary: ActionExecutionSummary,
    ) -> dict[str, Any] | None:
        from app.api.v1.scenes import STAGE_SCENE_PREF_KEY, _parse_stored_scene_pref

        scene_id = str(action.params.get("scene_id", "")).strip()
        if not scene_id:
            return None

        if scene_id in _PRESET_SCENE_LABELS:
            async with ctx.db_manager.get_connection() as conn:
                await ensure_db_migrated(ctx.db_manager, conn)
                repo = AppSettingRepository(conn)
                _cur_preset, _cur_custom, live_motion, _has = _parse_stored_scene_pref(
                    await repo.get(STAGE_SCENE_PREF_KEY)
                )
                await repo.set(
                    STAGE_SCENE_PREF_KEY,
                    json.dumps(
                        {
                            "preset_scene": scene_id,
                            "custom_scene_id": None,
                            "live_motion_enabled": live_motion,
                        },
                        ensure_ascii=False,
                    ),
                )
            summary.resolved_scene_override = scene_id
            return {
                "action": "scene.switch",
                "preset_scene": scene_id,
                "custom_scene_id": None,
                "label": _PRESET_SCENE_LABELS[scene_id],
            }

        if ctx.scene_store is None:
            return None
        try:
            entry, _path = await asyncio.to_thread(ctx.scene_store.resolve_media_path, scene_id)
        except (SceneNotFoundError, SceneValidationError, SceneReadOnlyError, ValueError):
            return None

        async with ctx.db_manager.get_connection() as conn:
            await ensure_db_migrated(ctx.db_manager, conn)
            repo = AppSettingRepository(conn)
            cur_preset, _cur_custom, live_motion, _has = _parse_stored_scene_pref(
                await repo.get(STAGE_SCENE_PREF_KEY)
            )
            await repo.set(
                STAGE_SCENE_PREF_KEY,
                json.dumps(
                    {
                        "preset_scene": cur_preset,
                        "custom_scene_id": entry.scene_id,
                        "live_motion_enabled": live_motion,
                    },
                    ensure_ascii=False,
                ),
            )
        return {
            "action": "scene.switch",
            "preset_scene": cur_preset,
            "custom_scene_id": entry.scene_id,
            "label": entry.title,
        }

    async def _handle_outfit_switch(
        self,
        action: AppAction,
        ctx: ActionExecutionContext,
        summary: ActionExecutionSummary,
    ) -> dict[str, Any] | None:
        if ctx.vn_rig is None:
            return None
        outfit_id = str(action.params.get("outfit_id", "")).strip()
        if not outfit_id:
            return None

        if outfit_id == "auto":
            async with ctx.db_manager.get_connection() as conn:
                await ensure_db_migrated(ctx.db_manager, conn)
                await set_vn_outfit_pref(conn, ctx.character_id, None, True)
            summary.updated_vn_rig = ctx.vn_rig.model_copy(
                update={
                    "outfit_schedule": ctx.vn_rig.outfit_schedule.model_copy(
                        update={"enabled": True}
                    )
                }
            )
            summary.updated_selected_vn_outfit = None
            summary.outfit_overridden = True
            return {
                "action": "outfit.switch",
                "character_id": ctx.character_id,
                "outfit_id": None,
                "schedule_enabled": True,
                "label": "Tự động theo khung giờ",
            }

        outfits = getattr(ctx.vn_rig, "outfits", None)
        if not isinstance(outfits, dict) or outfit_id not in outfits:
            return None

        outfit_def = outfits[outfit_id]
        label = str(getattr(outfit_def, "label", outfit_id))
        async with ctx.db_manager.get_connection() as conn:
            await ensure_db_migrated(ctx.db_manager, conn)
            await set_vn_outfit_pref(conn, ctx.character_id, outfit_id, False)
        summary.updated_vn_rig = ctx.vn_rig.model_copy(
            update={
                "outfit_schedule": ctx.vn_rig.outfit_schedule.model_copy(
                    update={"enabled": False}
                )
            }
        )
        summary.updated_selected_vn_outfit = outfit_id
        summary.outfit_overridden = True
        return {
            "action": "outfit.switch",
            "character_id": ctx.character_id,
            "outfit_id": outfit_id,
            "schedule_enabled": False,
            "label": label,
        }

    async def _handle_music_volume(
        self,
        action: AppAction,
        ctx: ActionExecutionContext,
        summary: ActionExecutionSummary,
    ) -> dict[str, Any] | None:
        _ = summary
        if ctx.songbook_store is None:
            return None
        raw_vol = action.params.get("volume")
        if isinstance(raw_vol, bool) or not isinstance(raw_vol, (int, float)):
            return None
        vol = round(max(0.0, min(1.0, float(raw_vol))), 2)
        async with ctx.db_manager.get_connection() as conn:
            await ensure_db_migrated(ctx.db_manager, conn)
            await ctx.songbook_store.update_settings(
                conn,
                ctx.character_id,
                SongbookSettingsUpdate(music_volume=vol),
            )
        return {
            "action": "music.volume",
            "character_id": ctx.character_id,
            "volume": vol,
        }

    async def _handle_bgm_set(
        self,
        action: AppAction,
        ctx: ActionExecutionContext,
        summary: ActionExecutionSummary,
    ) -> dict[str, Any] | None:
        from app.api.v1.ambient_bgm import AMBIENT_BGM_PREF_KEY, parse_stored_ambient_bgm_pref

        _ = summary
        if ctx.ambient_bgm_store is None:
            return None
        track_id = str(action.params.get("track_id", "")).strip()
        if not track_id:
            return None
        try:
            entry, _ = await asyncio.to_thread(ctx.ambient_bgm_store.resolve_audio_path, track_id)
        except (AmbientBgmNotFoundError, AmbientBgmValidationError):
            return None

        async with ctx.db_manager.get_connection() as conn:
            await ensure_db_migrated(ctx.db_manager, conn)
            repo = AppSettingRepository(conn)
            current = parse_stored_ambient_bgm_pref(await repo.get(AMBIENT_BGM_PREF_KEY))
            await repo.set(
                AMBIENT_BGM_PREF_KEY,
                json.dumps(
                    {
                        "active_track_id": entry.track_id,
                        "volume": current.volume,
                        "play_mode": current.play_mode,
                        "auto_resume": current.auto_resume,
                    },
                    ensure_ascii=False,
                ),
            )
        return {
            "action": "bgm.set",
            "track_id": entry.track_id,
            "title": entry.title,
            "kind": entry.kind,
            "audio_url": f"/api/v1/ambient-bgm/{entry.track_id}/audio",
        }

    async def _handle_bgm_stop(
        self,
        action: AppAction,
        ctx: ActionExecutionContext,
        summary: ActionExecutionSummary,
    ) -> dict[str, Any] | None:
        from app.api.v1.ambient_bgm import AMBIENT_BGM_PREF_KEY, parse_stored_ambient_bgm_pref

        _ = action, summary
        async with ctx.db_manager.get_connection() as conn:
            await ensure_db_migrated(ctx.db_manager, conn)
            repo = AppSettingRepository(conn)
            current = parse_stored_ambient_bgm_pref(await repo.get(AMBIENT_BGM_PREF_KEY))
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
        return {"action": "bgm.stop"}

    async def _handle_bgm_volume(
        self,
        action: AppAction,
        ctx: ActionExecutionContext,
        summary: ActionExecutionSummary,
    ) -> dict[str, Any] | None:
        from app.api.v1.ambient_bgm import AMBIENT_BGM_PREF_KEY, parse_stored_ambient_bgm_pref

        _ = summary
        raw_vol = action.params.get("volume")
        if isinstance(raw_vol, bool) or not isinstance(raw_vol, (int, float)):
            return None
        vol = round(max(0.0, min(1.0, float(raw_vol))), 2)
        async with ctx.db_manager.get_connection() as conn:
            await ensure_db_migrated(ctx.db_manager, conn)
            repo = AppSettingRepository(conn)
            current = parse_stored_ambient_bgm_pref(await repo.get(AMBIENT_BGM_PREF_KEY))
            await repo.set(
                AMBIENT_BGM_PREF_KEY,
                json.dumps(
                    {
                        "active_track_id": current.active_track_id,
                        "volume": vol,
                        "play_mode": current.play_mode,
                        "auto_resume": current.auto_resume,
                    },
                    ensure_ascii=False,
                ),
            )
        return {
            "action": "bgm.volume",
            "volume": vol,
        }

    async def _handle_update_addressing(
        self,
        action: AppAction,
        ctx: ActionExecutionContext,
        summary: ActionExecutionSummary,
    ) -> dict[str, Any] | None:
        _ = summary
        kwargs: dict[str, Any] = {}
        for key in ("user_name", "user_pronoun", "assistant_pronoun"):
            if key in action.params:
                kwargs[key] = action.params[key]
        if not kwargs:
            return None
        update = UserAddressingUpdateRequest(**kwargs)
        async with ctx.db_manager.get_connection() as conn:
            await ensure_db_migrated(ctx.db_manager, conn)
            updated = await save_user_addressing_profile(conn, update)
        return {
            "action": "profile.update_addressing",
            "profile": updated.model_dump(mode="json"),
        }

    async def _handle_create_reminder(
        self,
        action: AppAction,
        ctx: ActionExecutionContext,
        summary: ActionExecutionSummary,
    ) -> dict[str, Any] | None:
        _ = summary
        if ctx.proactive_service is None:
            return None
        title = str(action.params.get("title", "")).strip()
        if not title:
            return None

        check = self._sensitivity_filter.check_text(title)
        if not check.allowed:
            logger.info("Blocked sensitive reminder.create action (category=%s)", check.matched_category)
            return None

        repeat_rule = "daily" if action.params.get("repeat_rule") == "daily" else "none"
        if repeat_rule == "none" and (
            _DAILY_CUE_RE.search(ctx.user_text) or _DAILY_CUE_RE.search(title)
        ):
            repeat_rule = "daily"

        has_daily_without_explicit_time = bool(
            repeat_rule == "daily"
            and ctx.user_text
            and _DAILY_CUE_RE.search(ctx.user_text)
            and not _EXPLICIT_TIME_CUE_RE.search(ctx.user_text)
        )

        now_utc = datetime.now(UTC)
        due_dt: datetime | None = None
        if "due_at" in action.params and isinstance(action.params["due_at"], str):
            raw_iso = action.params["due_at"].strip().replace("Z", "+00:00")
            try:
                parsed = datetime.fromisoformat(raw_iso)
            except ValueError:
                return None
            if parsed.tzinfo is None:
                parsed = parsed.replace(tzinfo=_resolve_tz(ctx.timezone_name))
            due_dt = parsed.astimezone(UTC)
            if repeat_rule == "daily":
                while due_dt <= now_utc:
                    due_dt += timedelta(days=1)
            elif due_dt < now_utc - timedelta(minutes=5):
                return None

        if due_dt is None and (
            "delay_seconds" in action.params or "delay_minutes" in action.params
        ):
            if has_daily_without_explicit_time and "due_at" not in action.params:
                due_dt = _next_local_six_am_utc(now_utc, ctx.timezone_name)
            else:
                if "delay_seconds" in action.params:
                    delay_sec = action.params["delay_seconds"]
                    if (
                        not isinstance(delay_sec, bool)
                        and isinstance(delay_sec, int)
                        and 10 <= delay_sec <= 86400
                    ):
                        due_dt = now_utc + timedelta(seconds=delay_sec)
                if due_dt is None and "delay_minutes" in action.params:
                    delay_min = action.params["delay_minutes"]
                    if (
                        not isinstance(delay_min, bool)
                        and isinstance(delay_min, int)
                        and 1 <= delay_min <= 10080
                    ):
                        due_dt = now_utc + timedelta(minutes=delay_min)

        if due_dt is None and repeat_rule == "daily":
            due_dt = _next_local_six_am_utc(now_utc, ctx.timezone_name)

        if due_dt is None:
            return None

        record = await ctx.proactive_service.create_reminder(
            character_id=ctx.character_id,
            title=title,
            due_at=due_dt.isoformat(),
            repeat_rule=repeat_rule,
        )
        current_rule = await ctx.proactive_service.get_settings(ctx.character_id)
        if not current_rule.enabled or not current_rule.reminders_enabled:
            await ctx.proactive_service.update_settings(
                ctx.character_id,
                enabled=True,
                reminders_enabled=True,
            )
        return {
            "action": "reminder.create",
            "reminder": {
                "id": record.id,
                "title": record.title,
                "due_at": record.due_at,
                "repeat_rule": record.repeat_rule,
            },
        }

    async def _handle_update_reminder(
        self,
        action: AppAction,
        ctx: ActionExecutionContext,
        summary: ActionExecutionSummary,
    ) -> dict[str, Any] | None:
        _ = summary
        if ctx.proactive_service is None:
            return None

        all_rems = await ctx.proactive_service.list_reminders(ctx.character_id, limit=200)
        target = _find_matching_reminder(
            all_rems,
            action.params.get("reminder_id"),
            action.params.get("title_query"),
        )
        if target is None:
            return None

        new_title_raw = action.params.get("new_title")
        new_title: str | None = None
        if isinstance(new_title_raw, str) and new_title_raw.strip():
            new_title = new_title_raw.strip()
            check = self._sensitivity_filter.check_text(new_title)
            if not check.allowed:
                logger.info(
                    "Blocked sensitive reminder.update action (category=%s)",
                    check.matched_category,
                )
                return None

        req_repeat_raw = action.params.get("repeat_rule")
        req_repeat: str | None = (
            req_repeat_raw if req_repeat_raw in ("daily", "none") else None
        )
        effective_repeat = req_repeat or target.repeat_rule

        now_utc = datetime.now(UTC)
        next_due_iso: str | None = None

        if "due_at" in action.params and isinstance(action.params["due_at"], str):
            raw_iso = action.params["due_at"].strip().replace("Z", "+00:00")
            try:
                parsed = datetime.fromisoformat(raw_iso)
            except ValueError:
                return None
            if parsed.tzinfo is None:
                parsed = parsed.replace(tzinfo=_resolve_tz(ctx.timezone_name))
            parsed_utc = parsed.astimezone(UTC)
            if effective_repeat == "daily":
                while parsed_utc <= now_utc:
                    parsed_utc += timedelta(days=1)
            elif parsed_utc < now_utc - timedelta(minutes=5):
                return None
            next_due_iso = parsed_utc.isoformat()
        elif "delay_seconds" in action.params:
            delay_sec = action.params["delay_seconds"]
            if (
                not isinstance(delay_sec, bool)
                and isinstance(delay_sec, int)
                and 10 <= delay_sec <= 86400
            ):
                next_due_iso = (now_utc + timedelta(seconds=delay_sec)).isoformat()
        elif "delay_minutes" in action.params:
            delay_min = action.params["delay_minutes"]
            if (
                not isinstance(delay_min, bool)
                and isinstance(delay_min, int)
                and 1 <= delay_min <= 10080
            ):
                next_due_iso = (now_utc + timedelta(minutes=delay_min)).isoformat()
        elif req_repeat == "daily":
            try:
                parsed_target = datetime.fromisoformat(target.due_at)
                if parsed_target.tzinfo is None:
                    parsed_target = parsed_target.replace(tzinfo=UTC)
                parsed_target_utc = parsed_target.astimezone(UTC)
                if parsed_target_utc <= now_utc:
                    while parsed_target_utc <= now_utc:
                        parsed_target_utc += timedelta(days=1)
                    next_due_iso = parsed_target_utc.isoformat()
            except ValueError:
                next_due_iso = _next_local_six_am_utc(now_utc, ctx.timezone_name).isoformat()

        next_status: str | None = (
            "pending"
            if next_due_iso is not None
            and target.status in ("snoozed", "completed", "dismissed")
            else None
        )

        updated = await ctx.proactive_service.update_reminder(
            target.id,
            title=new_title,
            due_at=next_due_iso,
            repeat_rule=req_repeat,
            status=next_status,
        )
        if updated is None:
            return None

        return {
            "action": "reminder.update",
            "reminder": {
                "id": updated.id,
                "title": updated.title,
                "due_at": updated.due_at,
                "repeat_rule": updated.repeat_rule,
                "status": updated.status,
            },
        }

    async def _handle_delete_reminder(
        self,
        action: AppAction,
        ctx: ActionExecutionContext,
        summary: ActionExecutionSummary,
    ) -> dict[str, Any] | None:
        _ = summary
        if ctx.proactive_service is None:
            return None

        all_rems = await ctx.proactive_service.list_reminders(ctx.character_id, limit=200)
        targets: list[ReminderRecord] = []

        reminder_id = action.params.get("reminder_id")
        scope = action.params.get("scope")
        title_query = action.params.get("title_query")

        if isinstance(reminder_id, str) and reminder_id:
            match = _find_matching_reminder(all_rems, reminder_id, None)
            if match is not None:
                targets = [match]
        elif scope == "completed":
            targets = [r for r in all_rems if r.status in ("completed", "dismissed")]
        elif scope == "all":
            targets = list(all_rems)
        elif isinstance(title_query, str) and title_query.strip():
            match = _find_matching_reminder(all_rems, None, title_query)
            if match is not None:
                targets = [match]

        if not targets:
            return None

        deleted_ids: list[str] = []
        deleted_titles: list[str] = []
        for target in targets:
            ok = await ctx.proactive_service.delete_reminder(target.id)
            if ok:
                deleted_ids.append(target.id)
                deleted_titles.append(target.title)

        if not deleted_ids:
            return None

        return {
            "action": "reminder.delete",
            "deleted_count": len(deleted_ids),
            "reminder_ids": deleted_ids,
            "titles": deleted_titles,
        }

    async def _resolve_memory_target_id(
        self,
        ctx: ActionExecutionContext,
        params: dict[str, Any],
    ) -> str | None:
        if ctx.memory_service is None:
            return None
        raw_id = params.get("memory_id")
        if isinstance(raw_id, str) and raw_id.strip():
            target_id = raw_id.strip()
            active_items = await ctx.memory_service.list_memories(
                ctx.character_id,
                status="active",
                limit=500,
            )
            if any(item.id == target_id for item in active_items):
                return target_id
        raw_query = params.get("query")
        if isinstance(raw_query, str) and raw_query.strip():
            res = await ctx.memory_service.search_memories(
                ctx.character_id,
                query=raw_query.strip(),
                limit=1,
            )
            found = res.get("items") or []
            if found and isinstance(found[0], dict) and isinstance(found[0].get("id"), str):
                return str(found[0]["id"])
        return None

    async def _handle_memory_create(
        self,
        action: AppAction,
        ctx: ActionExecutionContext,
        summary: ActionExecutionSummary,
    ) -> dict[str, Any] | None:
        if ctx.memory_service is None:
            return None
        content = str(action.params.get("content") or "").strip()
        if not content:
            return None
        mem_type = str(action.params.get("memory_type") or "fact").strip().lower()
        raw_imp = action.params.get("importance")
        importance = (
            max(0.0, min(1.0, float(raw_imp)))
            if isinstance(raw_imp, (int, float)) and not isinstance(raw_imp, bool)
            else 0.85
        )
        try:
            created = await ctx.memory_service.create_manual_memory(
                character_id=ctx.character_id,
                memory_type=mem_type,
                content=content,
                importance=importance,
                reason="chat_action_create",
            )
        except SensitivityViolationError:
            return None
        summary.memory_mutated = True
        summary.memory_created_count += 1
        return {
            "action": "memory.create",
            "memory": {
                "id": created.id,
                "content": created.content[:120],
                "memory_type": created.memory_type,
            },
        }

    async def _handle_memory_update(
        self,
        action: AppAction,
        ctx: ActionExecutionContext,
        summary: ActionExecutionSummary,
    ) -> dict[str, Any] | None:
        if ctx.memory_service is None:
            return None
        target_id = await self._resolve_memory_target_id(ctx, action.params)
        if target_id is None:
            return None
        raw_content = action.params.get("content")
        content_opt = (
            str(raw_content).strip()
            if isinstance(raw_content, str) and raw_content.strip()
            else None
        )
        raw_imp = action.params.get("importance")
        imp_opt = (
            max(0.0, min(1.0, float(raw_imp)))
            if isinstance(raw_imp, (int, float)) and not isinstance(raw_imp, bool)
            else None
        )
        if content_opt is None and imp_opt is None:
            return None
        try:
            updated = await ctx.memory_service.update_memory(
                target_id,
                content=content_opt,
                importance=imp_opt,
                reason="chat_action_update",
            )
        except SensitivityViolationError:
            return None
        if updated is None:
            return None
        summary.memory_mutated = True
        return {
            "action": "memory.update",
            "memory": {
                "id": updated.id,
                "content": updated.content[:120],
                "memory_type": updated.memory_type,
            },
        }

    async def _handle_memory_delete(
        self,
        action: AppAction,
        ctx: ActionExecutionContext,
        summary: ActionExecutionSummary,
    ) -> dict[str, Any] | None:
        if ctx.memory_service is None:
            return None
        target_id = await self._resolve_memory_target_id(ctx, action.params)
        if target_id is None:
            return None
        deleted = await ctx.memory_service.delete_memory(
            target_id,
            reason="chat_action_delete",
        )
        if deleted is None:
            return None
        summary.memory_mutated = True
        return {
            "action": "memory.delete",
            "memory": {
                "id": deleted.id,
                "content": deleted.content[:120],
                "memory_type": deleted.memory_type,
            },
        }
