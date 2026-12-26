"""Zero-latency deterministic 2-lane LLM routing (`auto` / `fast` / `deep`) for PR #92.

Selects between a fast companion chat lane and a deep reasoning / emotional support lane
using the same provider and API key (ADR-014 compliant).
"""

from __future__ import annotations

import re
from collections.abc import Mapping
from dataclasses import dataclass
from typing import Any

from app.core.streaming_context import VALID_RESPONSE_MODES, LlmLane, LlmResponseMode
from app.providers.openai_compatible_llm import (
    _is_reasoning_model,
    is_safe_fast_lane_prompt,
    needs_deep_reasoning,
)

__all__ = [
    "VALID_RESPONSE_MODES",
    "LlmExecutionPlan",
    "LlmLane",
    "LlmResponseMode",
    "resolve_llm_execution_plan",
]

_SAFE_MODEL_ID_RE = re.compile(r"^[a-zA-Z0-9][a-zA-Z0-9._:/-]{0,127}$")

_GROQ_FAST_DEFAULT = "llama-3.3-70b-versatile"
_GROQ_DEEP_DEFAULT = "openai/gpt-oss-120b"
_OPENROUTER_FAST_DEFAULT = "meta-llama/llama-3.3-70b-instruct:free"
_OPENROUTER_DEEP_DEFAULT = "qwen/qwen3-32b:free"


@dataclass(frozen=True)
class LlmExecutionPlan:
    """Resolved per-turn LLM routing decision."""

    lane: LlmLane
    effective_model_id: str
    thinking_budget: int | None
    reasoning_effort_override: str | None
    response_mode: LlmResponseMode


def _clean_model_override(raw: Any) -> str | None:
    if not isinstance(raw, str):
        return None
    candidate = raw.strip()
    if not candidate:
        return None
    if not _SAFE_MODEL_ID_RE.match(candidate) or ".." in candidate or "//" in candidate:
        return None
    return candidate


def resolve_llm_execution_plan(
    *,
    provider: str,
    model_id: str,
    extra_config: Mapping[str, Any] | None,
    prompt: str,
    context: list[dict[str, Any]] | None = None,
) -> LlmExecutionPlan:
    """Resolve lane, model ID, and thinking/reasoning budget with 0ms heuristic overhead."""
    clean_provider = (provider or "").strip().lower()
    clean_model = (model_id or "").strip()
    extra = extra_config if isinstance(extra_config, Mapping) else {}

    raw_mode = extra.get("response_mode", "auto")
    if raw_mode == "fast":
        response_mode: LlmResponseMode = "fast"
    elif raw_mode == "deep":
        response_mode = "deep"
    else:
        response_mode = "auto"

    fast_override = _clean_model_override(extra.get("fast_model_id"))
    deep_override = _clean_model_override(extra.get("deep_model_id"))

    if clean_provider == "groq":
        if _is_reasoning_model(clean_model):
            fast_model = fast_override or _GROQ_FAST_DEFAULT
            deep_model = deep_override or clean_model
        else:
            fast_model = fast_override or clean_model
            deep_model = deep_override or _GROQ_DEEP_DEFAULT
    elif clean_provider == "openrouter":
        if _is_reasoning_model(clean_model):
            fast_model = fast_override or _OPENROUTER_FAST_DEFAULT
            deep_model = deep_override or clean_model
        else:
            fast_model = fast_override or clean_model
            deep_model = deep_override or _OPENROUTER_DEEP_DEFAULT
    elif clean_provider == "gemini":
        fast_model = fast_override or clean_model
        deep_model = deep_override or clean_model
    else:
        # Ollama / local / unknown
        fast_model = fast_override or clean_model
        deep_model = deep_override or clean_model

    if response_mode == "fast":
        lane: LlmLane = "fast"
    elif response_mode == "deep":
        lane = "deep"
    else:
        is_deep = (not is_safe_fast_lane_prompt(prompt)) and needs_deep_reasoning(prompt, context)
        lane = "deep" if is_deep else "fast"

    effective_model_id = deep_model if lane == "deep" else fast_model

    thinking_budget: int | None = None
    if clean_provider == "gemini" and effective_model_id.lower().startswith("gemini-2.5"):
        thinking_budget = 1024 if lane == "deep" else 0

    reasoning_effort_override: str | None = None
    if lane == "fast" and _is_reasoning_model(effective_model_id):
        reasoning_effort_override = "low"

    return LlmExecutionPlan(
        lane=lane,
        effective_model_id=effective_model_id,
        thinking_budget=thinking_budget,
        reasoning_effort_override=reasoning_effort_override,
        response_mode=response_mode,
    )
