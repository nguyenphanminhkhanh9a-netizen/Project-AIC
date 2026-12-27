"""Deterministic Proactive Policy Engine (ADR-009 & NFR-21).

Enforces the strict 7-step pre-generation guardrail pipeline:
1. Global toggle (`enabled`)
2. Per-type toggle (`inactivity_enabled`, `reminders_enabled`, `bedtime_enabled`)
3. Active snooze state (`snoozed_until`)
4. Local quiet hours in user's IANA `timezone` (overnight & same-day)
5. Duplicate suppression (`dedupe_key`)
6. Cooldown window (`cooldown_minutes`)
7. Local-calendar-day daily message cap (`max_messages_per_day`)

Only when `evaluate(...)` returns `allowed=True` may a caller invoke content
generation or broadcast a `proactive.message` event.
"""

from __future__ import annotations

import re
from dataclasses import dataclass
from datetime import UTC, datetime, time, timedelta
from typing import Literal
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

from app.storage.repositories import ProactiveRuleRecord

ProactiveTriggerType = Literal["inactivity", "reminder", "bedtime"]
PolicyDecisionKind = Literal["delivered", "deferred", "dropped"]

_HHMM_RE = re.compile(r"^([01]\d|2[0-3]):([0-5]\d)$")
_VALID_TRIGGER_TYPES = frozenset({"inactivity", "reminder", "bedtime"})


def ensure_utc(dt: datetime) -> datetime:
    """Normalize a datetime to timezone-aware UTC (naive assumed UTC)."""
    if dt.tzinfo is None:
        return dt.replace(tzinfo=UTC)
    return dt.astimezone(UTC)


def validate_timezone(tz: str) -> ZoneInfo:
    """Validate an IANA timezone identifier using standard `zoneinfo.ZoneInfo`."""
    if not isinstance(tz, str) or not tz or tz.strip() != tz:
        raise ValueError(f"Invalid IANA timezone: {tz!r}")
    if "\\" in tz or ".." in tz or tz.startswith("/"):
        raise ValueError(f"Invalid IANA timezone: {tz!r}")
    try:
        return ZoneInfo(tz)
    except (ZoneInfoNotFoundError, KeyError, ValueError) as exc:
        raise ValueError(f"Unknown IANA timezone: {tz!r}") from exc


def validate_hhmm(value: str) -> tuple[int, int]:
    """Validate a strict 24-hour `HH:MM` time string (`00:00`..`23:59`)."""
    if not isinstance(value, str):
        raise TypeError(f"Expected str for HH:MM time value, got {type(value).__name__}")
    match = _HHMM_RE.fullmatch(value)
    if match is None:
        raise ValueError(f"Time must match 24-hour HH:MM format (00:00..23:59), got {value!r}")
    return int(match.group(1)), int(match.group(2))


def local_day_bounds_utc(now: datetime, timezone_name: str) -> tuple[datetime, datetime]:
    """Return `[start_utc, end_utc)` bounds for `now`'s local calendar day in `timezone_name`."""
    tz = validate_timezone(timezone_name)
    local_now = ensure_utc(now).astimezone(tz)
    local_date = local_now.date()
    local_start = datetime.combine(local_date, time(0, 0), tzinfo=tz)
    local_end = datetime.combine(local_date + timedelta(days=1), time(0, 0), tzinfo=tz)
    return local_start.astimezone(UTC), local_end.astimezone(UTC)


def is_within_quiet_hours(
    now: datetime,
    *,
    timezone_name: str,
    quiet_hours_start: str,
    quiet_hours_end: str,
) -> bool:
    """Return True if `now` falls within `[start, end)` in the user's local timezone.

    Handles both overnight spans (e.g. `22:00` -> `08:00`) and same-day spans
    (e.g. `13:00` -> `14:00`). Start is inclusive and end is exclusive. Equal
    start and end disables quiet hours.
    """
    tz = validate_timezone(timezone_name)
    start_h, start_m = validate_hhmm(quiet_hours_start)
    end_h, end_m = validate_hhmm(quiet_hours_end)

    start_minutes = start_h * 60 + start_m
    end_minutes = end_h * 60 + end_m
    if start_minutes == end_minutes:
        return False

    local_now = ensure_utc(now).astimezone(tz)
    current_minutes = local_now.hour * 60 + local_now.minute

    if start_minutes < end_minutes:
        return start_minutes <= current_minutes < end_minutes
    return current_minutes >= start_minutes or current_minutes < end_minutes


@dataclass(frozen=True)
class PolicyDecision:
    """Deterministic result from `ProactivePolicyEngine.evaluate`."""

    allowed: bool
    decision: PolicyDecisionKind
    reason_code: str


class ProactivePolicyEngine:
    """Pure, deterministic 7-step proactive policy evaluator (ADR-009 / NFR-21)."""

    def evaluate(
        self,
        *,
        rule: ProactiveRuleRecord,
        trigger_type: str,
        now: datetime,
        snoozed_until: datetime | None = None,
        dedupe_already_delivered: bool = False,
        last_delivered_at: datetime | None = None,
        delivered_today_count: int = 0,
    ) -> PolicyDecision:
        """Evaluate whether a candidate proactive trigger is allowed to deliver."""
        now_utc = ensure_utc(now)

        # 1. Global opt-in toggle
        if not rule.enabled:
            return PolicyDecision(
                allowed=False,
                decision="dropped",
                reason_code="global_disabled",
            )

        # 2. Per-trigger-type toggle
        if trigger_type not in _VALID_TRIGGER_TYPES:
            return PolicyDecision(
                allowed=False,
                decision="dropped",
                reason_code="trigger_type_disabled",
            )
        type_enabled_map = {
            "inactivity": rule.inactivity_enabled,
            "reminder": rule.reminders_enabled,
            "bedtime": rule.bedtime_enabled,
        }
        if not type_enabled_map[trigger_type]:
            return PolicyDecision(
                allowed=False,
                decision="dropped",
                reason_code="trigger_type_disabled",
            )

        # 3. Snooze deferral state
        if snoozed_until is not None and now_utc < ensure_utc(snoozed_until):
            return PolicyDecision(
                allowed=False,
                decision="deferred",
                reason_code="snoozed",
            )

        # Group 1 — User-configured reminders & bedtime bypass quiet hours, cooldown, and daily cap
        if trigger_type in ("reminder", "bedtime"):
            if dedupe_already_delivered:
                return PolicyDecision(
                    allowed=False,
                    decision="dropped",
                    reason_code="duplicate_suppressed",
                )
            return PolicyDecision(
                allowed=True,
                decision="delivered",
                reason_code="allowed",
            )

        # Group 2 — Automatic inactivity check-ins keep all remaining guardrails
        # 4. Quiet hours in user's local IANA timezone (only when enabled)
        if rule.quiet_hours_enabled and is_within_quiet_hours(
            now_utc,
            timezone_name=rule.timezone,
            quiet_hours_start=rule.quiet_hours_start,
            quiet_hours_end=rule.quiet_hours_end,
        ):
            return PolicyDecision(
                allowed=False,
                decision="deferred",
                reason_code="quiet_hours",
            )

        # 5. Duplicate suppression for identical dedupe_key
        if dedupe_already_delivered:
            return PolicyDecision(
                allowed=False,
                decision="dropped",
                reason_code="duplicate_suppressed",
            )

        # 6. Cooldown window since most recent delivered proactive message
        if rule.cooldown_minutes > 0 and last_delivered_at is not None:
            cooldown_ends = ensure_utc(last_delivered_at) + timedelta(
                minutes=rule.cooldown_minutes
            )
            if cooldown_ends > now_utc:
                return PolicyDecision(
                    allowed=False,
                    decision="deferred",
                    reason_code="cooldown_active",
                )

        # 7. Daily cap in user's local calendar day
        if delivered_today_count >= rule.max_messages_per_day:
            return PolicyDecision(
                allowed=False,
                decision="deferred",
                reason_code="daily_cap_reached",
            )

        return PolicyDecision(
            allowed=True,
            decision="delivered",
            reason_code="allowed",
        )
