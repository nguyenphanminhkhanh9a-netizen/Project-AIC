"""Proactive Companion Engine package (M5 Task 5.1)."""

from app.proactive.policy_engine import (
    PolicyDecision,
    PolicyDecisionKind,
    ProactivePolicyEngine,
    ProactiveTriggerType,
    ensure_utc,
    is_within_quiet_hours,
    local_day_bounds_utc,
    validate_hhmm,
    validate_timezone,
)
from app.proactive.scheduler import ProactiveScheduler
from app.proactive.service import (
    EvaluatedTriggerOutcome,
    EvaluateTriggersResult,
    MikuTemplateMessageGenerator,
    ProactiveGeneratedMessage,
    ProactiveMessageGenerator,
    ProactiveService,
)

__all__ = [
    "EvaluateTriggersResult",
    "EvaluatedTriggerOutcome",
    "MikuTemplateMessageGenerator",
    "PolicyDecision",
    "PolicyDecisionKind",
    "ProactiveGeneratedMessage",
    "ProactiveMessageGenerator",
    "ProactivePolicyEngine",
    "ProactiveScheduler",
    "ProactiveService",
    "ProactiveTriggerType",
    "ensure_utc",
    "is_within_quiet_hours",
    "local_day_bounds_utc",
    "validate_hhmm",
    "validate_timezone",
]
