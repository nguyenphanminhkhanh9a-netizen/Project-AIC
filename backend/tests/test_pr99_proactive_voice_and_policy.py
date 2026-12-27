"""Regression tests for PR #99: Migration V9, stale cleanup, delay_seconds, addressing & TTS."""

from __future__ import annotations

import asyncio
from datetime import UTC, datetime, timedelta
from pathlib import Path
from unittest.mock import AsyncMock

import pytest

from app.core.session_hub import SessionHub
from app.domain.actions import parse_app_actions
from app.domain.addressing import UserAddressingProfile
from app.orchestrator.action_registry import ActionExecutionContext, AppActionRegistry
from app.proactive.scheduler import ProactiveScheduler
from app.proactive.service import (
    CharacterTemplateMessageGenerator,
    ProactiveService,
    _has_vietnamese_diacritics,
)
from app.storage.database import DatabaseManager
from app.storage.migrations import get_current_version, run_migrations
from app.storage.repositories import (
    CharacterRecord,
    CharacterRepository,
    ConversationRecord,
    ConversationRepository,
    ProactiveRuleRepository,
    ReminderRecord,
    ReminderRepository,
)


@pytest.mark.asyncio
async def test_migration_v9_adds_quiet_hours_enabled_idempotently(tmp_path: Path) -> None:
    db = DatabaseManager(db_path=str(tmp_path / "mig_v9.db"))
    async with db.get_connection() as conn:
        assert await run_migrations(conn) == 9
        assert await get_current_version(conn) == 9
        # Re-run is idempotent
        assert await run_migrations(conn) == 9
        rule = await ProactiveRuleRepository(conn).get_or_create_default("miku_nakano")
        assert rule.quiet_hours_enabled is True
        rule.quiet_hours_enabled = False
        updated = await ProactiveRuleRepository(conn).upsert(rule)
        assert updated.quiet_hours_enabled is False


@pytest.mark.asyncio
async def test_scheduler_default_tick_interval_is_10s(tmp_path: Path) -> None:
    db = DatabaseManager(db_path=str(tmp_path / "sched.db"))
    service = ProactiveService(db_manager=db)
    scheduler = ProactiveScheduler(service=service)
    assert scheduler.tick_interval_seconds == 10.0


@pytest.mark.asyncio
async def test_stale_reminders_cleanup_oneshot_and_daily(tmp_path: Path) -> None:
    db = DatabaseManager(db_path=str(tmp_path / "stale.db"))
    service = ProactiveService(db_manager=db)
    await service.update_settings(
        "miku_nakano",
        enabled=True,
        reminders_enabled=True,
        timezone="UTC",
        cooldown_minutes=0,
        max_messages_per_day=5,
    )

    now_dt = datetime(2026, 12, 27, 12, 0, tzinfo=UTC)
    stale_oneshot = await service.create_reminder(
        character_id="miku_nakano",
        title="Nhắc cũ tuần trước",
        due_at=(now_dt - timedelta(hours=30)).isoformat(),
        repeat_rule="none",
    )
    stale_daily = await service.create_reminder(
        character_id="miku_nakano",
        title="Uống nước mỗi sáng",
        due_at=(now_dt - timedelta(days=3, hours=3)).isoformat(),
        repeat_rule="daily",
    )
    fresh_oneshot = await service.create_reminder(
        character_id="miku_nakano",
        title="Uống nước ngay",
        due_at=(now_dt - timedelta(minutes=2)).isoformat(),
        repeat_rule="none",
    )

    res = await service.evaluate_due_triggers("miku_nakano", now=now_dt)
    assert res.delivered_count == 1
    assert res.outcomes[0].reminder_id == fresh_oneshot.id

    async with db.get_connection() as conn:
        repo = ReminderRepository(conn)
        oneshot_after = await repo.get(stale_oneshot.id)
        assert oneshot_after is not None
        assert oneshot_after.status == "dismissed"
        assert oneshot_after.snoozed_until is None

        daily_after = await repo.get(stale_daily.id)
        assert daily_after is not None
        assert daily_after.status == "pending"
        assert datetime.fromisoformat(daily_after.due_at) > now_dt


def test_delay_seconds_validation_and_prompt_directive_cleanup() -> None:
    actions = parse_app_actions(
        [
            {
                "type": "reminder.create",
                "params": {"title": "Uống nước", "delay_seconds": 30, "delay_minutes": 0},
            }
        ]
    )
    assert len(actions) == 1
    assert actions[0].params["delay_seconds"] == 30

    assert parse_app_actions([{"type": "reminder.create", "params": {"title": "X", "delay_seconds": 5}}]) == []
    assert parse_app_actions([{"type": "reminder.create", "params": {"title": "X", "delay_seconds": True}}]) == []
    assert parse_app_actions([{"type": "reminder.create", "params": {"title": "X", "delay_seconds": 90000}}]) == []

    directives = "\n".join(AppActionRegistry.build_prompt_directives())
    assert "Always split pronoun and proper name cleanly" in directives
    assert "Khánh" not in directives
    assert "Minh" in directives
    assert "delay_seconds" in directives


@pytest.mark.asyncio
async def test_action_registry_executes_delay_seconds(tmp_path: Path) -> None:
    db = DatabaseManager(db_path=str(tmp_path / "act_sec.db"))
    proactive = ProactiveService(db_manager=db)
    registry = AppActionRegistry()
    actions = parse_app_actions(
        [{"type": "reminder.create", "params": {"title": "Đứng dậy vươn vai", "delay_seconds": 30}}]
    )
    before = datetime.now(UTC)
    summary = await registry.execute_actions(
        actions,
        ActionExecutionContext(
            db_manager=db,
            character_id="miku_nakano",
            conversation_id="conv-1",
            turn_id="turn-1",
            proactive_service=proactive,
        ),
    )
    assert len(summary.emitted_events) == 1
    due_at = datetime.fromisoformat(summary.emitted_events[0]["reminder"]["due_at"])
    delta_s = (due_at - before).total_seconds()
    assert 20 <= delta_s <= 45


def test_addressing_aware_templates_and_clean_japanese_tts() -> None:
    gen = CharacterTemplateMessageGenerator()
    addr = UserAddressingProfile(
        user_name="anh Minh",
        user_pronoun="anh",
        assistant_pronoun="em",
    )
    reminder = ReminderRecord(id="r1", character_id="miku_nakano", title="Uống nước", reminder_type="scheduled")
    msg = gen.generate(
        character_id="miku_nakano",
        trigger_type="reminder",
        reminder=reminder,
        addressing=addr,
    )
    assert "anh Minh" in msg.subtitle_vi
    assert "anh anh Minh" not in msg.subtitle_vi
    assert "em nhắc anh" in msg.subtitle_vi
    assert _has_vietnamese_diacritics(msg.reply_ja) is False
    assert "お水" in msg.reply_ja


@pytest.mark.asyncio
async def test_proactive_tts_synthesizer_runs_outside_tx_and_falls_back(tmp_path: Path) -> None:
    db = DatabaseManager(db_path=str(tmp_path / "tts_pro.db"))
    hub = SessionHub()
    ws = AsyncMock()
    await hub.connect("conv-tts", ws)

    async with db.get_connection() as conn:
        await run_migrations(conn)
        await CharacterRepository(conn).create(CharacterRecord(id="miku_nakano", display_name="Nakano Miku"))
        await ConversationRepository(conn).create(
            ConversationRecord(id="conv-tts", character_id="miku_nakano")
        )

    tx_seen_during_tts: list[bool] = []

    async def _ok_tts(char_id: str, reply_ja: str, emotion: str, intensity: float) -> str | None:
        tx_seen_during_tts.append(char_id == "miku_nakano" and len(reply_ja) > 0)
        return "aud-proactive-123"

    service = ProactiveService(db_manager=db, session_hub=hub, tts_synthesizer=_ok_tts)
    await service.update_settings("miku_nakano", enabled=True, reminders_enabled=True, timezone="UTC")
    now_dt = datetime(2026, 12, 27, 10, 0, tzinfo=UTC)
    await service.create_reminder(
        character_id="miku_nakano",
        title="Uống nước",
        due_at=now_dt.isoformat(),
    )

    res = await service.evaluate_due_triggers("miku_nakano", now=now_dt)
    assert res.delivered_count == 1
    assert tx_seen_during_tts == [True]
    sent_envelope = ws.send_json.call_args[0][0]
    assert sent_envelope["payload"]["audio_id"] == "aud-proactive-123"

    # Error fallback delivers text-only with audio_id=None
    async def _failing_tts(_c: str, _t: str, _e: str, _i: float) -> str | None:
        await asyncio.sleep(0)
        raise RuntimeError("ONNX boom")

    service.set_tts_synthesizer(_failing_tts)
    ws.send_json.reset_mock()
    await service.create_reminder(
        character_id="miku_nakano",
        title="Nghỉ mắt",
        due_at=(now_dt + timedelta(minutes=1)).isoformat(),
    )
    res2 = await service.evaluate_due_triggers("miku_nakano", now=now_dt + timedelta(minutes=1))
    assert res2.delivered_count == 1
    sent_envelope2 = ws.send_json.call_args[0][0]
    assert sent_envelope2["payload"]["audio_id"] is None


@pytest.mark.asyncio
async def test_daily_reminder_defaults_to_0600_and_handles_explicit_clock_time(
    tmp_path: Path,
) -> None:
    from zoneinfo import ZoneInfo

    db = DatabaseManager(db_path=str(tmp_path / "daily_rules.db"))
    proactive = ProactiveService(db_manager=db)
    registry = AppActionRegistry()
    tz = ZoneInfo("Asia/Ho_Chi_Minh")

    # 1. No time + repeat_rule="daily" parses cleanly (fail-closed preserved for none)
    assert parse_app_actions([{"type": "reminder.create", "params": {"title": "No time"}}]) == []
    daily_actions = parse_app_actions(
        [{"type": "reminder.create", "params": {"title": "Uống vitamin", "repeat_rule": "daily"}}]
    )
    assert len(daily_actions) == 1
    assert daily_actions[0].params["repeat_rule"] == "daily"

    summary1 = await registry.execute_actions(
        daily_actions,
        ActionExecutionContext(
            db_manager=db,
            character_id="miku_nakano",
            conversation_id="c1",
            turn_id="t1",
            proactive_service=proactive,
            timezone_name="Asia/Ho_Chi_Minh",
            user_text="Nhắc anh hằng ngày uống vitamin",
        ),
    )
    assert len(summary1.emitted_events) == 1
    due1 = datetime.fromisoformat(summary1.emitted_events[0]["reminder"]["due_at"]).astimezone(tz)
    assert (due1.hour, due1.minute) == (6, 0)
    assert summary1.emitted_events[0]["reminder"]["repeat_rule"] == "daily"

    # 2. LLM emits delay_minutes=1440 & repeat_rule="none" while user says "hằng ngày" without time
    hallucinated_24h = parse_app_actions(
        [
            {
                "type": "reminder.create",
                "params": {"title": "Tập thể dục", "delay_minutes": 1440, "repeat_rule": "none"},
            }
        ]
    )
    summary2 = await registry.execute_actions(
        hallucinated_24h,
        ActionExecutionContext(
            db_manager=db,
            character_id="miku_nakano",
            conversation_id="c1",
            turn_id="t2",
            proactive_service=proactive,
            timezone_name="Asia/Ho_Chi_Minh",
            user_text="Nhắc anh mỗi ngày tập thể dục",
        ),
    )
    assert len(summary2.emitted_events) == 1
    due2 = datetime.fromisoformat(summary2.emitted_events[0]["reminder"]["due_at"]).astimezone(tz)
    assert (due2.hour, due2.minute) == (6, 0)
    assert summary2.emitted_events[0]["reminder"]["repeat_rule"] == "daily"

    # 3. Past clock time with repeat_rule="daily" rolls forward instead of rejecting
    past_today = (datetime.now(UTC) - timedelta(hours=2)).replace(microsecond=0).isoformat()
    explicit_daily = parse_app_actions(
        [
            {
                "type": "reminder.create",
                "params": {
                    "title": "Uống thuốc sáng",
                    "due_at": past_today,
                    "repeat_rule": "daily",
                },
            }
        ]
    )
    summary3 = await registry.execute_actions(
        explicit_daily,
        ActionExecutionContext(
            db_manager=db,
            character_id="miku_nakano",
            conversation_id="c1",
            turn_id="t3",
            proactive_service=proactive,
            timezone_name="Asia/Ho_Chi_Minh",
            user_text="Nhắc anh 7 giờ sáng hằng ngày uống thuốc sáng",
        ),
    )
    assert len(summary3.emitted_events) == 1
    due3 = datetime.fromisoformat(summary3.emitted_events[0]["reminder"]["due_at"])
    assert due3 > datetime.now(UTC)


@pytest.mark.asyncio
async def test_prompt_directives_include_newest_sanitized_reminders_and_delete_action(
    tmp_path: Path,
) -> None:
    db = DatabaseManager(db_path=str(tmp_path / "rem_del.db"))
    proactive = ProactiveService(db_manager=db)
    registry = AppActionRegistry()

    base_ts = datetime(2026, 12, 27, 8, 0, tzinfo=UTC)
    for i in range(18):
        rec = await proactive.create_reminder(
            character_id="miku_nakano",
            title=f"Nhắc số {i} {{bad}}" if i == 17 else f"Nhắc số {i}",
            due_at=(base_ts + timedelta(hours=i + 1)).isoformat(),
        )
        if i == 0:
            await proactive.complete_reminder(rec.id)

    sora_rem = await proactive.create_reminder(
        character_id="sora_kurosaki",
        title="Riêng của Sora",
        due_at=(base_ts + timedelta(hours=5)).isoformat(),
    )

    miku_rems = await proactive.list_reminders("miku_nakano", limit=50)
    directives = "\n".join(
        AppActionRegistry.build_prompt_directives(reminders=miku_rems)
    )
    assert "Current reminders for this character" in directives
    assert "{bad}" not in directives
    assert "Nhắc số 17" in directives
    assert "reminder.delete" in directives
    assert "reminder.update" in directives
    assert "Listing reminders" in directives
    # Capped at 15 newest items
    assert len([line for line in directives.splitlines() if "[internal_id:" in line]) == 15

    # Delete by ID rejects cross-character ID
    cross_del = parse_app_actions([{"type": "reminder.delete", "reminder_id": sora_rem.id}])
    res_cross = await registry.execute_actions(
        cross_del,
        ActionExecutionContext(
            db_manager=db,
            character_id="miku_nakano",
            conversation_id="c1",
            turn_id="td1",
            proactive_service=proactive,
        ),
    )
    assert res_cross.emitted_events == []

    # Delete by unaccented Vietnamese title_query deletes 1 item
    title_del = parse_app_actions([{"type": "reminder.delete", "title_query": "nhac so 16"}])
    res_title = await registry.execute_actions(
        title_del,
        ActionExecutionContext(
            db_manager=db,
            character_id="miku_nakano",
            conversation_id="c1",
            turn_id="td2",
            proactive_service=proactive,
        ),
    )
    assert len(res_title.emitted_events) == 1
    assert res_title.emitted_events[0]["action"] == "reminder.delete"
    assert res_title.emitted_events[0]["deleted_count"] == 1

    # Delete completed only
    done_del = parse_app_actions([{"type": "reminder.delete", "scope": "completed"}])
    res_done = await registry.execute_actions(
        done_del,
        ActionExecutionContext(
            db_manager=db,
            character_id="miku_nakano",
            conversation_id="c1",
            turn_id="td3",
            proactive_service=proactive,
        ),
    )
    assert len(res_done.emitted_events) == 1
    assert res_done.emitted_events[0]["deleted_count"] == 1

    # Delete all remaining for miku_nakano without touching sora_kurosaki
    all_del = parse_app_actions([{"type": "reminder.delete", "scope": "all"}])
    res_all = await registry.execute_actions(
        all_del,
        ActionExecutionContext(
            db_manager=db,
            character_id="miku_nakano",
            conversation_id="c1",
            turn_id="td4",
            proactive_service=proactive,
        ),
    )
    assert res_all.emitted_events[0]["deleted_count"] == 16
    assert await proactive.list_reminders("miku_nakano") == []
    assert len(await proactive.list_reminders("sora_kurosaki")) == 1


@pytest.mark.asyncio
async def test_reminder_update_validation_isolation_reactivation_and_sensitivity(
    tmp_path: Path,
) -> None:
    db = DatabaseManager(db_path=str(tmp_path / "rem_upd.db"))
    proactive = ProactiveService(db_manager=db)
    registry = AppActionRegistry()

    # Fail-closed validation: missing locator or missing update field -> []
    assert parse_app_actions([{"type": "reminder.update", "params": {"new_title": "X"}}]) == []
    assert parse_app_actions([{"type": "reminder.update", "params": {"reminder_id": "r1"}}]) == []

    now_dt = datetime.now(UTC)
    miku_rem = await proactive.create_reminder(
        character_id="miku_nakano",
        title="Uống nước buổi sáng",
        due_at=(now_dt + timedelta(hours=1)).isoformat(),
        repeat_rule="none",
    )
    await proactive.snooze_reminder(miku_rem.id, minutes=15, now=now_dt)

    sora_rem = await proactive.create_reminder(
        character_id="sora_kurosaki",
        title="Lời nhắc của Sora",
        due_at=(now_dt + timedelta(hours=2)).isoformat(),
        repeat_rule="none",
    )

    # Cross-character ID rejected
    cross_upd = parse_app_actions(
        [{"type": "reminder.update", "reminder_id": sora_rem.id, "new_title": "Đổi trộm"}]
    )
    res_cross = await registry.execute_actions(
        cross_upd,
        ActionExecutionContext(
            db_manager=db,
            character_id="miku_nakano",
            conversation_id="c1",
            turn_id="tu1",
            proactive_service=proactive,
        ),
    )
    assert res_cross.emitted_events == []

    # Sensitive new_title blocked
    sens_upd = parse_app_actions(
        [
            {
                "type": "reminder.update",
                "reminder_id": miku_rem.id,
                "new_title": "api key sk-1234567890abcdef1234567890abcdef",
            }
        ]
    )
    res_sens = await registry.execute_actions(
        sens_upd,
        ActionExecutionContext(
            db_manager=db,
            character_id="miku_nakano",
            conversation_id="c1",
            turn_id="tu2",
            proactive_service=proactive,
        ),
    )
    assert res_sens.emitted_events == []

    # Update by unaccented Vietnamese title_query: rename + reschedule + daily -> reactivates snoozed to pending
    future_iso = (now_dt + timedelta(hours=3)).replace(microsecond=0).isoformat()
    ok_upd = parse_app_actions(
        [
            {
                "type": "reminder.update",
                "title_query": "uong nuoc buoi sang",
                "new_title": "Uống nước ấm",
                "due_at": future_iso,
                "repeat_rule": "daily",
            }
        ]
    )
    res_ok = await registry.execute_actions(
        ok_upd,
        ActionExecutionContext(
            db_manager=db,
            character_id="miku_nakano",
            conversation_id="c1",
            turn_id="tu3",
            proactive_service=proactive,
        ),
    )
    assert len(res_ok.emitted_events) == 1
    ev = res_ok.emitted_events[0]
    assert ev["action"] == "reminder.update"
    assert ev["reminder"]["id"] == miku_rem.id
    assert ev["reminder"]["title"] == "Uống nước ấm"
    assert ev["reminder"]["repeat_rule"] == "daily"
    assert ev["reminder"]["status"] == "pending"


