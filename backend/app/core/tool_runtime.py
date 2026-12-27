"""Provider-agnostic native tool calling contracts and turn-scoped ContextVar (PR #101).

Strictly free of `app.providers` and `credential_store` imports (ADR-014 compliant).
"""

from __future__ import annotations

from collections.abc import Sequence
from contextvars import ContextVar
from dataclasses import dataclass
from typing import Any, Protocol, runtime_checkable

MAX_TOOL_ROUNDS = 2
MAX_TOOL_CALLS_PER_ROUND = 4
MAX_TOOL_RESULT_CHARS = 3500


@dataclass(frozen=True)
class ToolDeclaration:
    """Normalized JSON-Schema tool declaration shared across OpenAI-compatible & Gemini adapters."""

    name: str
    description: str
    parameters: dict[str, Any]


@runtime_checkable
class ToolRuntime(Protocol):
    """Turn-scoped tool execution contract invoked by LLM provider adapters."""

    @property
    def declarations(self) -> Sequence[ToolDeclaration]: ...

    async def execute(self, name: str, arguments: dict[str, Any]) -> dict[str, Any]: ...


active_tool_runtime: ContextVar[ToolRuntime | None] = ContextVar(
    "active_tool_runtime",
    default=None,
)
