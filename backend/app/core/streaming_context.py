"""Shared streaming & routing ContextVar/types decoupled from `app.providers` (ADR-014).

Allows `app.orchestrator` to coordinate speculative early TTS callbacks and thinking-lane
labels without ever importing concrete modules from `app.providers`.
"""

from __future__ import annotations

from collections.abc import Callable
from contextvars import ContextVar
from typing import Any, Literal

FirstClauseCallback = Callable[[str, str, float], None]
LlmResponseMode = Literal["auto", "fast", "deep"]
LlmLane = Literal["fast", "deep"]
VALID_RESPONSE_MODES: frozenset[str] = frozenset({"auto", "fast", "deep"})

LlmLaneResolver = Callable[
    [str, str, dict[str, Any] | None, str, list[dict[str, Any]] | None],
    LlmLane,
]

active_first_clause_callback: ContextVar[FirstClauseCallback | None] = ContextVar(
    "active_first_clause_callback",
    default=None,
)
