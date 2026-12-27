"""Integration, API, WebSocket, and Scheduler tests for Proactive Companion Engine (M5 Task 5.1)."""

from __future__ import annotations

import asyncio
from datetime import UTC, datetime, timedelta
from pathlib import Path
from typing import Any

from fastapi.testclient import TestClient

from app.core.config import settings
from app.core.session_hub import SessionHub
from app.main import create_app
from app.proactive.scheduler import ProactiveScheduler
from app.proactive.service import (
    EvaluateTriggersResult,
    MikuTemplateMessageGenerator,
    ProactiveGeneratedMessage,
    ProactiveService,
)
from app.storage.database import DatabaseManager
from app.storage.migrations import run_migrations
from app.storage.repositories import (
    CharacterRecord,
    CharacterRepository,
    ConversationRecord,
    ConversationRepository,
    MessageRecord,
    MessageRepository,
    ProactiveEventRecord,
    ProactiveEventRepository,
    ReminderRecord,
)


class _SpyGenerator:
    """Test double verifying generator is never invoked when policy blocks."""

    def __init__(self) -> None:
        self.calls: list[tuple[str, str, str | None]] = []
        self._inner = MikuTemplateMessageGenerator()

    def generate(
        self,
        *,
        character_id: str,
        trigger_type: str,
        reminder: ReminderRecord | None = None,
    ) -> ProactiveGeneratedMessage:
        self.calls.append((character_id, trigger_type, reminder.id if reminder else None))
        return self._inner.generate(
            character_id=character_id,
            trigger_type=trigger_type,
            reminder=reminder,
        )


def _auth_headers() -> dict[str, str]:
    return {"X-AIC-Session-Token": settings.session_token}


def _make_test_app(tmp_path: Path, *, tick_interval_seconds: float = 30.0) -> Any:
    db_path = str(tmp_path / "proactive_test.db")
    application = create_app()
    application.state.db_manager = DatabaseManager(db_path=db_path)
    application.state.proactive_tick_interval_seconds = tick_interval_seconds
    return application


class TestProactiveApiAuthAndValidation:
    """Verify 401 session auth enforcement on all 10 endpoints and input validation."""

    def test_all_proactive_endpoints_require_session_token(self, tmp_path: Path) -> None:
        app = _make_test_app(tmp_path)
        endpoints: list[tuple[str, str, dict[str, Any] | None]] = [
            ("GET", "/api/v1/proactive/settings", None),
            ("PATCH", "/api/v1/proactive/settings", {"enabled": True}),
            ("GET", "/api/v1/proactive/reminders", None),
            (
                "POST",
                "/api/v1/proactive/reminders",
                {
                    "title": "Test",
                    "due_at": "2026-12-09T10:00:00+00:00",
                },
            ),
            ("PATCH", "/api/v1/proactive/reminders/rem-1", {"title": "Updated"}),
            ("DELETE", "/api/v1/proactive/reminders/rem-1", None),
            ("POST", "/api/v1/proactive/reminders/rem-1/complete", None),
            ("POST", "/api/v1/proactive/reminders/rem-1/snooze", {"minutes": 15}),
            ("GET", "/api/v1/proactive/events", None),
            ("POST", "/api/v1/proactive/evaluate", {}),
        ]
        with TestClient(app) as client:
            for method, path, body in endpoints:
                no_tok = client.request(method, path, json=body)
                assert no_tok.status_code == 401, f"{method} {path} did not reject missing token"

                bad_tok = client.request(
                    method,
                    path,
                    json=body,
                    headers={"X-AIC-Session-Token": "wrong-token"},
                )
                assert bad_tok.status_code == 401, f"{method} {path} did not reject invalid token"

    def test_settings_defaults_validation_and_persistence(self, tmp_path: Path) -> None:
        app = _make_test_app(tmp_path)
        with TestClient(app) as client:
            res = client.get("/api/v1/proactive/settings", headers=_auth_headers())
            assert res.status_code == 200
            data = res.json()
            assert data["character_id"] == "miku_nakano"
            assert data["enabled"] is False
            assert data["inactivity_enabled"] is False
            assert data["reminders_enabled"] is False
            assert data["bedtime_enabled"] is False
            assert data["timezone"] == "Asia/Ho_Chi_Minh"
            assert data["quiet_hours_start"] == "22:00"
            assert data["quiet_hours_end"] == "08:00"
            assert data["max_messages_per_day"] == 2
            assert data["cooldown_minutes"] == 240

            # Invalid IANA timezone -> 422
            bad_tz = client.patch(
                "/api/v1/proactive/settings",
                headers=_auth_headers(),
                json={"timezone": "Mars/Olympus"},
            )
            assert bad_tz.status_code == 422

            # Invalid HH:MM -> 422
            for field_name in ("quiet_hours_start", "quiet_hours_end", "bedtime_time"):
                bad_hhmm = client.patch(
                    "/api/v1/proactive/settings",
                    headers=_auth_headers(),
                    json={field_name: "25:00"},
                )
                assert bad_hhmm.status_code == 422

            # Negative caps / invalid inactivity_minutes -> 422
            assert (
                client.patch(
                    "/api/v1/proactive/settings",
                    headers=_auth_headers(),
                    json={"max_messages_per_day": -1},
                ).status_code
                == 422
            )
            assert (
                client.patch(
                    "/api/v1/proactive/settings",
                    headers=_auth_headers(),
                    json={"cooldown_minutes": -5},
                ).status_code
                == 422
            )
            assert (
                client.patch(
                    "/api/v1/proactive/settings",
                    headers=_auth_headers(),
                    json={"inactivity_minutes": 0},
                ).status_code
                == 422
            )

            # Valid update persists
            patched = client.patch(
                "/api/v1/proactive/settings",
                headers=_auth_headers(),
                json={
                    "enabled": True,
                    "timezone": "UTC",
                    "quiet_hours_start": "23:00",
                    "quiet_hours_end": "07:00",
                    "max_messages_per_day": 4,
                    "cooldown_minutes": 60,
                    "reminders_enabled": True,
                    "bedtime_enabled": True,
                    "bedtime_time": "22:30",
                },
            )
            assert patched.status_code == 200
            updated = patched.json()
            assert updated["enabled"] is True
            assert updated["timezone"] == "UTC"
            assert updated["quiet_hours_start"] == "23:00"
            assert updated["quiet_hours_end"] == "07:00"
            assert updated["max_messages_per_day"] == 4
            assert updated["cooldown_minutes"] == 60
            assert updated["reminders_enabled"] is True
            assert updated["bedtime_enabled"] is True
            assert updated["bedtime_time"] == "22:30"

            refetched = client.get("/api/v1/proactive/settings", headers=_auth_headers())
            assert refetched.status_code == 200
            assert refetched.json()["timezone"] == "UTC"
            assert refetched.json()["enabled"] is True

    def test_reminder_crud_complete_and_snooze_api(self, tmp_path: Path) -> None:
        app = _make_test_app(tmp_path)
        with TestClient(app) as client:
            created_res = client.post(
                "/api/v1/proactive/reminders",
                headers=_auth_headers(),
                json={
                    "title": "  Uống trà matcha  ",
                    "reminder_type": "break",
                    "due_at": "2026-12-09T05:00:00+00:00",
                    "repeat_rule": "none",
                },
            )
            assert created_res.status_code == 200
            rem = created_res.json()
            rem_id = rem["id"]
            assert rem["title"] == "Uống trà matcha"
            assert rem["status"] == "pending"

            # Blank title -> 422
            blank_res = client.post(
                "/api/v1/proactive/reminders",
                headers=_auth_headers(),
                json={"title": "   ", "due_at": "2026-12-09T05:00:00+00:00"},
            )
            assert blank_res.status_code == 422

            # List
            list_res = client.get("/api/v1/proactive/reminders", headers=_auth_headers())
            assert list_res.status_code == 200
            assert list_res.json()["total"] == 1

            # Empty PATCH -> 400
            assert (
                client.patch(
                    f"/api/v1/proactive/reminders/{rem_id}",
                    headers=_auth_headers(),
                    json={},
                ).status_code
                == 400
            )

            # Valid PATCH
            patch_res = client.patch(
                f"/api/v1/proactive/reminders/{rem_id}",
                headers=_auth_headers(),
                json={"title": "Nghỉ giải lao", "repeat_rule": "daily"},
            )
            assert patch_res.status_code == 200
            assert patch_res.json()["title"] == "Nghỉ giải lao"
            assert patch_res.json()["repeat_rule"] == "daily"

            # Snooze out-of-range -> 422
            assert (
                client.post(
                    f"/api/v1/proactive/reminders/{rem_id}/snooze",
                    headers=_auth_headers(),
                    json={"minutes": 0},
                ).status_code
                == 422
            )

            # Valid snooze
            snooze_res = client.post(
                f"/api/v1/proactive/reminders/{rem_id}/snooze",
                headers=_auth_headers(),
                json={"minutes": 45},
            )
            assert snooze_res.status_code == 200
            assert snooze_res.json()["status"] == "snoozed"
            assert snooze_res.json()["snoozed_until"] is not None

            # Complete clears snoozed_until
            complete_res = client.post(
                f"/api/v1/proactive/reminders/{rem_id}/complete",
                headers=_auth_headers(),
            )
            assert complete_res.status_code == 200
            assert complete_res.json()["status"] == "completed"
            assert complete_res.json()["snoozed_until"] is None

            # Filter by status
            completed_list = client.get(
                "/api/v1/proactive/reminders?status=completed",
                headers=_auth_headers(),
            )
            assert completed_list.json()["total"] == 1

            # Delete & 404 checks
            del_res = client.delete(
                f"/api/v1/proactive/reminders/{rem_id}",
                headers=_auth_headers(),
            )
            assert del_res.status_code == 200
            assert del_res.json() == {"deleted": True, "reminder_id": rem_id}
            assert (
                client.delete(
                    f"/api/v1/proactive/reminders/{rem_id}",
                    headers=_auth_headers(),
                ).status_code
                == 404
            )
            assert (
                client.post(
                    f"/api/v1/proactive/reminders/{rem_id}/complete",
                    headers=_auth_headers(),
                ).status_code
                == 404
            )


class TestProactiveServiceAndWebSocketDelivery:
    """Verify ADR-009 pre-generation gating, duplicate suppression, snooze, and WS delivery."""

    async def test_policy_rejection_never_calls_generator_or_ws_and_dedupes_logs(
        self, tmp_path: Path
    ) -> None:
        db = DatabaseManager(db_path=str(tmp_path / "gate.db"))
        hub = SessionHub()
        spy = _SpyGenerator()
        service = ProactiveService(db_manager=db, session_hub=hub, message_generator=spy)

        due_time = datetime(2026, 12, 9, 5, 0, tzinfo=UTC)  # 12:00 HCM (outside quiet hours)
        await service.create_reminder(
            character_id="miku_nakano",
            title="Học lịch sử Chiến Quốc",
            reminder_type="scheduled",
            due_at=due_time.isoformat(),
        )

        # Global disabled -> blocked, 0 generator calls, logged once
        r1 = await service.evaluate_due_triggers("miku_nakano", now=due_time)
        r2 = await service.evaluate_due_triggers("miku_nakano", now=due_time + timedelta(minutes=1))
        assert r1.delivered_count == 0
        assert r1.dropped_count == 1
        assert r1.outcomes[0].reason_code == "global_disabled"
        assert r1.outcomes[0].logged is True
        assert r2.outcomes[0].logged is False  # Duplicate blocked event suppressed
        assert spy.calls == []

        # Enable global but keep reminders_enabled=False -> blocked by trigger_type_disabled
        await service.update_settings("miku_nakano", enabled=True, reminders_enabled=False)
        r3 = await service.evaluate_due_triggers("miku_nakano", now=due_time + timedelta(minutes=2))
        assert r3.delivered_count == 0
        assert r3.outcomes[0].reason_code == "trigger_type_disabled"
        assert spy.calls == []

        events = await service.list_events("miku_nakano")
        assert len(events) == 2
        assert {e.reason_code for e in events} == {"global_disabled", "trigger_type_disabled"}

    async def test_snooze_defers_then_delivers_after_expiry_and_daily_repeat_advances(
        self, tmp_path: Path
    ) -> None:
        db = DatabaseManager(db_path=str(tmp_path / "snooze.db"))
        spy = _SpyGenerator()
        service = ProactiveService(db_manager=db, message_generator=spy)

        await service.update_settings(
            "miku_nakano",
            enabled=True,
            reminders_enabled=True,
            timezone="UTC",
            quiet_hours_start="22:00",
            quiet_hours_end="08:00",
            cooldown_minutes=0,
            max_messages_per_day=5,
        )

        due_dt = datetime(2026, 12, 9, 10, 0, tzinfo=UTC)
        rem = await service.create_reminder(
            character_id="miku_nakano",
            title="Uống nước",
            reminder_type="break",
            due_at=due_dt.isoformat(),
            repeat_rule="daily",
        )
        await service.snooze_reminder(rem.id, minutes=30, now=due_dt)

        # At 10:15 UTC -> still snoozed
        early = await service.evaluate_due_triggers(
            "miku_nakano", now=due_dt + timedelta(minutes=15)
        )
        assert early.delivered_count == 0
        assert early.deferred_count == 1
        assert early.outcomes[0].reason_code == "snoozed"
        assert spy.calls == []

        # At 10:30 UTC -> snooze expired -> delivered, and daily due_at advances +1 day
        on_time = await service.evaluate_due_triggers(
            "miku_nakano", now=due_dt + timedelta(minutes=30)
        )
        assert on_time.delivered_count == 1
        assert len(spy.calls) == 1

        reminders = await service.list_reminders("miku_nakano")
        assert len(reminders) == 1
        assert reminders[0].status == "pending"
        assert reminders[0].snoozed_until is None
        assert reminders[0].due_at == "2026-12-10T10:00:00+00:00"

        # Immediately re-evaluating at 10:31 UTC does not re-fire because due_at is tomorrow
        after = await service.evaluate_due_triggers(
            "miku_nakano", now=due_dt + timedelta(minutes=31)
        )
        assert after.evaluated_count == 0

    async def test_duplicate_suppression_in_service_when_dedupe_already_delivered(
        self, tmp_path: Path
    ) -> None:
        db = DatabaseManager(db_path=str(tmp_path / "dedupe.db"))
        spy = _SpyGenerator()
        service = ProactiveService(db_manager=db, message_generator=spy)
        await service.update_settings(
            "miku_nakano",
            enabled=True,
            bedtime_enabled=True,
            timezone="UTC",
            quiet_hours_start="00:00",
            quiet_hours_end="00:00",
            bedtime_time="21:00",
            cooldown_minutes=0,
            max_messages_per_day=5,
        )

        # First bedtime trigger at 21:05 UTC -> delivered
        t1 = datetime(2026, 12, 9, 21, 5, tzinfo=UTC)
        res1 = await service.evaluate_due_triggers("miku_nakano", now=t1)
        assert res1.delivered_count == 1
        assert len(spy.calls) == 1

        # Second evaluation same local day at 21:30 UTC -> duplicate_suppressed, generator not called
        t2 = datetime(2026, 12, 9, 21, 30, tzinfo=UTC)
        res2 = await service.evaluate_due_triggers("miku_nakano", now=t2)
        assert res2.delivered_count == 0
        assert res2.dropped_count == 1
        assert res2.outcomes[0].reason_code == "duplicate_suppressed"
        assert len(spy.calls) == 1

    async def test_inactivity_trigger_and_local_daily_cap_across_utc_midnight(
        self, tmp_path: Path
    ) -> None:
        db = DatabaseManager(db_path=str(tmp_path / "inactivity.db"))
        async with db.get_connection() as conn:
            await run_migrations(conn)
            await CharacterRepository(conn).create(
                CharacterRecord(id="miku_nakano", display_name="Nakano Miku")
            )
            await ConversationRepository(conn).create(
                ConversationRecord(
                    id="conv-inact",
                    character_id="miku_nakano",
                    created_at="2026-12-09T10:00:00+00:00",
                    updated_at="2026-12-09T10:00:00+00:00",
                )
            )
            await MessageRepository(conn).create(
                MessageRecord(
                    id="msg-inact",
                    conversation_id="conv-inact",
                    role="user",
                    text="こんにちは",
                    created_at="2026-12-09T10:00:00+00:00",
                )
            )
            # 1 delivered event earlier on same Asia/Ho_Chi_Minh local day (2026-12-09 18:00 HCM = 11:00 UTC)
            await ProactiveEventRepository(conn).append(
                ProactiveEventRecord(
                    id="ev-earlier",
                    character_id="miku_nakano",
                    trigger_type="inactivity",
                    dedupe_key="inactivity-earlier",
                    decision="delivered",
                    reason_code="allowed",
                    created_at="2026-12-09T11:00:00+00:00",
                )
            )

        service = ProactiveService(db_manager=db)
        await service.update_settings(
            "miku_nakano",
            enabled=True,
            inactivity_enabled=True,
            inactivity_minutes=120,
            timezone="Asia/Ho_Chi_Minh",
            quiet_hours_start="23:00",
            quiet_hours_end="07:00",
            cooldown_minutes=0,
            max_messages_per_day=1,
        )

        # 14:00 UTC = 21:00 HCM (same local day Dec 9) -> daily_cap_reached
        same_local_day = await service.evaluate_due_triggers(
            "miku_nakano", now=datetime(2026, 12, 9, 14, 0, tzinfo=UTC)
        )
        assert same_local_day.delivered_count == 0
        assert same_local_day.outcomes[0].reason_code == "daily_cap_reached"

        # 01:00 UTC Dec 10 = 08:00 HCM Dec 10 (new local day, outside quiet hours) -> delivered
        next_local_day = await service.evaluate_due_triggers(
            "miku_nakano", now=datetime(2026, 12, 10, 1, 0, tzinfo=UTC)
        )
        assert next_local_day.delivered_count == 1
        assert next_local_day.outcomes[0].trigger_type == "inactivity"

    def test_websocket_proactive_message_delivery_and_character_isolation(
        self, tmp_path: Path
    ) -> None:
        app = _make_test_app(tmp_path)
        with TestClient(app) as client:
            # Create conversation for miku_nakano via API, and seed a second character's
            # conversation in SQLite to verify zero cross-character broadcast leakage.
            miku_conv = client.post(
                "/api/v1/conversations",
                headers=_auth_headers(),
                json={"conversation_id": "conv-miku-ws", "character_id": "miku_nakano"},
            )
            assert miku_conv.status_code == 200

            async def _seed_other_conv() -> None:
                async with app.state.db_manager.get_connection() as conn:
                    await CharacterRepository(conn).create(
                        CharacterRecord(id="nino_nakano", display_name="Nakano Nino")
                    )
                    await ConversationRepository(conn).create(
                        ConversationRecord(id="conv-nino-ws", character_id="nino_nakano")
                    )

            asyncio.run(_seed_other_conv())

            client.patch(
                "/api/v1/proactive/settings",
                headers=_auth_headers(),
                json={
                    "character_id": "miku_nakano",
                    "enabled": True,
                    "reminders_enabled": True,
                    "timezone": "UTC",
                    "quiet_hours_start": "00:00",
                    "quiet_hours_end": "00:00",
                    "cooldown_minutes": 0,
                    "max_messages_per_day": 5,
                },
            )
            rem = client.post(
                "/api/v1/proactive/reminders",
                headers=_auth_headers(),
                json={
                    "character_id": "miku_nakano",
                    "title": "Pha matcha",
                    "reminder_type": "custom",
                    "due_at": "2026-12-09T10:00:00+00:00",
                },
            ).json()

            with (
                client.websocket_connect(
                    "/api/v1/ws/conversations/conv-miku-ws",
                    headers=_auth_headers(),
                ) as ws_miku,
                client.websocket_connect(
                    "/api/v1/ws/conversations/conv-nino-ws",
                    headers=_auth_headers(),
                ) as ws_nino,
            ):
                assert ws_miku.receive_json()["type"] == "session.ready"
                assert ws_nino.receive_json()["type"] == "session.ready"

                eval_res = client.post(
                    "/api/v1/proactive/evaluate",
                    headers=_auth_headers(),
                    json={
                        "character_id": "miku_nakano",
                        "now": "2026-12-09T10:05:00+00:00",
                    },
                )
                assert eval_res.status_code == 200
                body = eval_res.json()
                assert body["delivered_count"] == 1
                assert body["broadcast_deliveries"] == 1

                msg = ws_miku.receive_json()
                assert msg["type"] == "proactive.message"
                assert msg["conversation_id"] == "conv-miku-ws"
                payload = msg["payload"]
                assert payload["character_id"] == "miku_nakano"
                assert payload["trigger_type"] == "reminder"
                assert payload["reminder_id"] == rem["id"]
                assert payload["reply_ja"]
                assert payload["subtitle_vi"]
                assert payload["emotion"] == "happy"
                assert 0.0 <= payload["intensity"] <= 1.0
                assert payload["event_id"]

                # Nino's conversation must NOT receive Miku's proactive message
                ws_nino.send_json({"type": "client.ping", "conversation_id": "conv-nino-ws"})
                nino_msg = ws_nino.receive_json()
                assert nino_msg["type"] == "server.pong"


class TestProactiveSchedulerLifecycleAndFaultIsolation:
    """Verify ProactiveScheduler lifespan wiring, periodic ticks, and exception isolation."""

    def test_lifespan_starts_and_stops_scheduler_cleanly(self, tmp_path: Path) -> None:
        app = _make_test_app(tmp_path, tick_interval_seconds=0.05)
        with TestClient(app) as client:
            scheduler = app.state.proactive_scheduler
            assert isinstance(scheduler, ProactiveScheduler)
            assert scheduler.is_running is True
            assert client.get("/api/v1/health").status_code == 200

        assert app.state.proactive_scheduler.is_running is False

    async def test_scheduler_fault_isolation_continues_after_tick_exception(
        self, tmp_path: Path
    ) -> None:
        db = DatabaseManager(db_path=str(tmp_path / "sched_fault.db"))
        service = ProactiveService(db_manager=db)
        await service.update_settings(
            "miku_nakano",
            enabled=True,
            reminders_enabled=True,
            timezone="UTC",
            quiet_hours_start="00:00",
            quiet_hours_end="00:00",
            cooldown_minutes=0,
        )

        attempts = 0
        original_eval = service.evaluate_due_triggers

        async def flaky_eval(
            character_id: str = "miku_nakano",
            *,
            now: datetime | None = None,
            respect_startup_grace: bool | None = None,
        ) -> EvaluateTriggersResult:
            nonlocal attempts
            attempts += 1
            if attempts == 1:
                raise RuntimeError("Simulated transient tick failure")
            return await original_eval(
                character_id,
                now=now,
                respect_startup_grace=respect_startup_grace,
            )

        service.evaluate_due_triggers = flaky_eval  # type: ignore[method-assign]

        scheduler = ProactiveScheduler(
            service=service,
            tick_interval_seconds=0.02,
            character_ids=("miku_nakano",),
        )
        scheduler.start()
        try:
            for _ in range(40):
                if attempts >= 2:
                    break
                await asyncio.sleep(0.01)
            assert attempts >= 2
            assert scheduler.is_running is True
        finally:
            await scheduler.stop()
        assert scheduler.is_running is False

    async def test_migration_v5_idempotent_through_service(self, tmp_path: Path) -> None:
        db = DatabaseManager(db_path=str(tmp_path / "idem.db"))
        async with db.get_connection() as conn:
            assert await run_migrations(conn) == 9
            assert await run_migrations(conn) == 9
        service = ProactiveService(db_manager=db)
        rule = await service.get_settings("miku_nakano")
        assert rule.enabled is False
