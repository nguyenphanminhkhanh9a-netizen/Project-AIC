"""Unit tests for the ADR-009 / NFR-21 Proactive Policy Engine."""

from __future__ import annotations

from datetime import UTC, datetime, timedelta

import pytest

from app.proactive.policy_engine import (
    ProactivePolicyEngine,
    is_within_quiet_hours,
    local_day_bounds_utc,
    validate_hhmm,
    validate_timezone,
)
from app.storage.repositories import ProactiveRuleRecord


def _enabled_rule(**overrides: object) -> ProactiveRuleRecord:
    defaults: dict[str, object] = {
        "character_id": "miku_nakano",
        "enabled": True,
        "timezone": "Asia/Ho_Chi_Minh",
        "quiet_hours_start": "22:00",
        "quiet_hours_end": "08:00",
        "max_messages_per_day": 2,
        "cooldown_minutes": 240,
        "inactivity_enabled": True,
        "inactivity_minutes": 120,
        "reminders_enabled": True,
        "bedtime_enabled": True,
        "bedtime_time": "23:00",
    }
    defaults.update(overrides)
    return ProactiveRuleRecord(**defaults)  # type: ignore[arg-type]


class TestPolicyValidators:
    """Tests for IANA timezone and strict HH:MM validators."""

    def test_validate_timezone_accepts_iana_and_rejects_invalid(self) -> None:
        assert validate_timezone("Asia/Ho_Chi_Minh").key == "Asia/Ho_Chi_Minh"
        assert validate_timezone("UTC").key == "UTC"
        assert validate_timezone("America/New_York").key == "America/New_York"

        for bad_tz in ("", "   ", "Asia/Invalid_City", " Mars/Olympus", "../UTC", "UTC+7"):
            with pytest.raises(ValueError):
                validate_timezone(bad_tz)

    def test_validate_hhmm_strict_24h_format(self) -> None:
        assert validate_hhmm("00:00") == (0, 0)
        assert validate_hhmm("08:05") == (8, 5)
        assert validate_hhmm("22:00") == (22, 0)
        assert validate_hhmm("23:59") == (23, 59)

        for bad_time in ("", "8:00", "24:00", "23:60", "12:00 ", " 12:00", "ab:cd"):
            with pytest.raises(ValueError):
                validate_hhmm(bad_time)


class TestQuietHoursAndTimezone:
    """Tests for overnight & same-day quiet hours across IANA timezones."""

    def test_overnight_quiet_hours_in_asia_ho_chi_minh(self) -> None:
        # Asia/Ho_Chi_Minh is UTC+7
        # 21:59 local = 14:59 UTC (allowed)
        assert (
            is_within_quiet_hours(
                datetime(2026, 12, 9, 14, 59, tzinfo=UTC),
                timezone_name="Asia/Ho_Chi_Minh",
                quiet_hours_start="22:00",
                quiet_hours_end="08:00",
            )
            is False
        )
        # 22:00 local = 15:00 UTC (start inclusive -> quiet)
        assert (
            is_within_quiet_hours(
                datetime(2026, 12, 9, 15, 0, tzinfo=UTC),
                timezone_name="Asia/Ho_Chi_Minh",
                quiet_hours_start="22:00",
                quiet_hours_end="08:00",
            )
            is True
        )
        # 02:30 local = 19:30 UTC previous day (quiet)
        assert (
            is_within_quiet_hours(
                datetime(2026, 12, 9, 19, 30, tzinfo=UTC),
                timezone_name="Asia/Ho_Chi_Minh",
                quiet_hours_start="22:00",
                quiet_hours_end="08:00",
            )
            is True
        )
        # 07:59 local = 00:59 UTC (quiet)
        assert (
            is_within_quiet_hours(
                datetime(2026, 12, 10, 0, 59, tzinfo=UTC),
                timezone_name="Asia/Ho_Chi_Minh",
                quiet_hours_start="22:00",
                quiet_hours_end="08:00",
            )
            is True
        )
        # 08:00 local = 01:00 UTC (end exclusive -> allowed)
        assert (
            is_within_quiet_hours(
                datetime(2026, 12, 10, 1, 0, tzinfo=UTC),
                timezone_name="Asia/Ho_Chi_Minh",
                quiet_hours_start="22:00",
                quiet_hours_end="08:00",
            )
            is False
        )

    def test_same_day_quiet_hours_and_timezone_shift(self) -> None:
        # 15:30 UTC is 22:30 in Asia/Ho_Chi_Minh (quiet under 22:00-08:00),
        # while in UTC it is 15:30 (outside 22:00-08:00).
        ts = datetime(2026, 12, 9, 15, 30, tzinfo=UTC)
        assert (
            is_within_quiet_hours(
                ts,
                timezone_name="Asia/Ho_Chi_Minh",
                quiet_hours_start="22:00",
                quiet_hours_end="08:00",
            )
            is True
        )
        assert (
            is_within_quiet_hours(
                ts,
                timezone_name="UTC",
                quiet_hours_start="22:00",
                quiet_hours_end="08:00",
            )
            is False
        )

        # Same-day lunch break quiet hours 13:00 -> 14:00 UTC
        assert (
            is_within_quiet_hours(
                datetime(2026, 12, 9, 13, 0, tzinfo=UTC),
                timezone_name="UTC",
                quiet_hours_start="13:00",
                quiet_hours_end="14:00",
            )
            is True
        )
        assert (
            is_within_quiet_hours(
                datetime(2026, 12, 9, 13, 59, tzinfo=UTC),
                timezone_name="UTC",
                quiet_hours_start="13:00",
                quiet_hours_end="14:00",
            )
            is True
        )
        assert (
            is_within_quiet_hours(
                datetime(2026, 12, 9, 14, 0, tzinfo=UTC),
                timezone_name="UTC",
                quiet_hours_start="13:00",
                quiet_hours_end="14:00",
            )
            is False
        )
        assert (
            is_within_quiet_hours(
                datetime(2026, 12, 9, 12, 59, tzinfo=UTC),
                timezone_name="UTC",
                quiet_hours_start="13:00",
                quiet_hours_end="14:00",
            )
            is False
        )

    def test_equal_quiet_hours_disables_quiet_window(self) -> None:
        assert (
            is_within_quiet_hours(
                datetime(2026, 12, 9, 12, 0, tzinfo=UTC),
                timezone_name="UTC",
                quiet_hours_start="00:00",
                quiet_hours_end="00:00",
            )
            is False
        )

    def test_local_day_bounds_utc(self) -> None:
        # 2026-12-09T17:30:00Z is 2026-12-10 00:30:00+07:00 in Asia/Ho_Chi_Minh
        start_utc, end_utc = local_day_bounds_utc(
            datetime(2026, 12, 9, 17, 30, tzinfo=UTC),
            "Asia/Ho_Chi_Minh",
        )
        assert start_utc == datetime(2026, 12, 9, 17, 0, tzinfo=UTC)
        assert end_utc == datetime(2026, 12, 10, 17, 0, tzinfo=UTC)


class TestProactivePolicyEngineOrderAndRules:
    """Tests for all 7 policy gates and strict evaluation precedence."""

    def test_global_disabled_takes_precedence_and_drops(self) -> None:
        engine = ProactivePolicyEngine()
        rule = _enabled_rule(enabled=False)
        res = engine.evaluate(
            rule=rule,
            trigger_type="reminder",
            now=datetime(2026, 12, 9, 15, 30, tzinfo=UTC),  # also in quiet hours
            snoozed_until=datetime(2026, 12, 9, 16, 0, tzinfo=UTC),
            dedupe_already_delivered=True,
        )
        assert res.allowed is False
        assert res.decision == "dropped"
        assert res.reason_code == "global_disabled"

    @pytest.mark.parametrize(
        ("trigger_type", "override_field"),
        [
            ("inactivity", "inactivity_enabled"),
            ("reminder", "reminders_enabled"),
            ("bedtime", "bedtime_enabled"),
        ],
    )
    def test_per_type_toggle_disabled_drops(
        self, trigger_type: str, override_field: str
    ) -> None:
        engine = ProactivePolicyEngine()
        rule = _enabled_rule(**{override_field: False})
        res = engine.evaluate(
            rule=rule,
            trigger_type=trigger_type,
            now=datetime(2026, 12, 9, 5, 0, tzinfo=UTC),  # 12:00 HCM (outside quiet hours)
        )
        assert res.allowed is False
        assert res.decision == "dropped"
        assert res.reason_code == "trigger_type_disabled"

    def test_snoozed_defers_until_expiry_then_allows(self) -> None:
        engine = ProactivePolicyEngine()
        rule = _enabled_rule()
        snoozed_until = datetime(2026, 12, 9, 6, 0, tzinfo=UTC)  # 13:00 HCM

        before = engine.evaluate(
            rule=rule,
            trigger_type="reminder",
            now=datetime(2026, 12, 9, 5, 59, tzinfo=UTC),
            snoozed_until=snoozed_until,
        )
        assert before.allowed is False
        assert before.decision == "deferred"
        assert before.reason_code == "snoozed"

        at_expiry = engine.evaluate(
            rule=rule,
            trigger_type="reminder",
            now=snoozed_until,
            snoozed_until=snoozed_until,
        )
        assert at_expiry.allowed is True
        assert at_expiry.decision == "delivered"
        assert at_expiry.reason_code == "allowed"

    def test_quiet_hours_defers_before_duplicate_and_cooldown(self) -> None:
        engine = ProactivePolicyEngine()
        rule = _enabled_rule(timezone="Asia/Ho_Chi_Minh")
        res = engine.evaluate(
            rule=rule,
            trigger_type="inactivity",
            now=datetime(2026, 12, 9, 16, 0, tzinfo=UTC),  # 23:00 HCM (quiet)
            dedupe_already_delivered=True,
            last_delivered_at=datetime(2026, 12, 9, 15, 50, tzinfo=UTC),
            delivered_today_count=5,
        )
        assert res.allowed is False
        assert res.decision == "deferred"
        assert res.reason_code == "quiet_hours"

    def test_quiet_hours_disabled_allows_inactivity_during_quiet_window(self) -> None:
        engine = ProactivePolicyEngine()
        rule = _enabled_rule(timezone="Asia/Ho_Chi_Minh", quiet_hours_enabled=False)
        res = engine.evaluate(
            rule=rule,
            trigger_type="inactivity",
            now=datetime(2026, 12, 9, 16, 0, tzinfo=UTC),  # 23:00 HCM (would be quiet)
            delivered_today_count=0,
        )
        assert res.allowed is True
        assert res.decision == "delivered"
        assert res.reason_code == "allowed"

    @pytest.mark.parametrize("trigger_type", ["reminder", "bedtime"])
    def test_user_reminders_and_bedtime_bypass_quiet_hours_cooldown_and_daily_cap(
        self, trigger_type: str
    ) -> None:
        engine = ProactivePolicyEngine()
        rule = _enabled_rule(
            timezone="Asia/Ho_Chi_Minh",
            quiet_hours_enabled=True,
            quiet_hours_start="22:00",
            quiet_hours_end="08:00",
            cooldown_minutes=240,
            max_messages_per_day=0,
        )
        res = engine.evaluate(
            rule=rule,
            trigger_type=trigger_type,
            now=datetime(2026, 12, 9, 16, 0, tzinfo=UTC),  # 23:00 HCM (quiet)
            dedupe_already_delivered=False,
            last_delivered_at=datetime(2026, 12, 9, 15, 55, tzinfo=UTC),
            delivered_today_count=99,
        )
        assert res.allowed is True
        assert res.decision == "delivered"
        assert res.reason_code == "allowed"

    def test_duplicate_suppression_drops(self) -> None:
        engine = ProactivePolicyEngine()
        rule = _enabled_rule()
        res = engine.evaluate(
            rule=rule,
            trigger_type="reminder",
            now=datetime(2026, 12, 9, 5, 0, tzinfo=UTC),  # 12:00 HCM
            dedupe_already_delivered=True,
            last_delivered_at=datetime(2026, 12, 9, 4, 50, tzinfo=UTC),
            delivered_today_count=5,
        )
        assert res.allowed is False
        assert res.decision == "dropped"
        assert res.reason_code == "duplicate_suppressed"

    def test_cooldown_window_defers_until_elapsed(self) -> None:
        engine = ProactivePolicyEngine()
        rule = _enabled_rule(cooldown_minutes=240)
        last_sent = datetime(2026, 12, 9, 2, 0, tzinfo=UTC)  # 09:00 HCM

        during_cooldown = engine.evaluate(
            rule=rule,
            trigger_type="inactivity",
            now=last_sent + timedelta(minutes=239),
            last_delivered_at=last_sent,
            delivered_today_count=1,
        )
        assert during_cooldown.allowed is False
        assert during_cooldown.decision == "deferred"
        assert during_cooldown.reason_code == "cooldown_active"

        exact_end = engine.evaluate(
            rule=rule,
            trigger_type="inactivity",
            now=last_sent + timedelta(minutes=240),
            last_delivered_at=last_sent,
            delivered_today_count=1,
        )
        assert exact_end.allowed is True
        assert exact_end.decision == "delivered"
        assert exact_end.reason_code == "allowed"

    def test_daily_cap_enforced_including_zero_cap(self) -> None:
        engine = ProactivePolicyEngine()
        rule = _enabled_rule(max_messages_per_day=2, cooldown_minutes=60)

        under_cap = engine.evaluate(
            rule=rule,
            trigger_type="inactivity",
            now=datetime(2026, 12, 9, 6, 0, tzinfo=UTC),
            delivered_today_count=1,
        )
        assert under_cap.allowed is True

        at_cap = engine.evaluate(
            rule=rule,
            trigger_type="inactivity",
            now=datetime(2026, 12, 9, 6, 0, tzinfo=UTC),
            delivered_today_count=2,
        )
        assert at_cap.allowed is False
        assert at_cap.decision == "deferred"
        assert at_cap.reason_code == "daily_cap_reached"

        zero_cap = engine.evaluate(
            rule=_enabled_rule(max_messages_per_day=0),
            trigger_type="inactivity",
            now=datetime(2026, 12, 9, 6, 0, tzinfo=UTC),
            delivered_today_count=0,
        )
        assert zero_cap.allowed is False
        assert zero_cap.decision == "deferred"
        assert zero_cap.reason_code == "daily_cap_reached"
