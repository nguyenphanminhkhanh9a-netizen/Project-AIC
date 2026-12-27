"""Contextual proactive check-in generator for `inactivity` & `bedtime` triggers (PR #100).

Design invariants:
- Gentle, warm, zero guilt-tripping or clingy wording.
- 1-2 short sentences (`subtitle_vi` <= 160 target / 240 hard limit, `reply_ja` <= 90 target /
  160 hard limit).
- Natural Japanese in `reply_ja` (must contain JP chars, zero Vietnamese diacritics, zero
  3+ ASCII letter words).
- Fail-closed: returns `None` on timeout, error, malformed JSON, sensitive content, or invalid
  fields so `ProactiveService` falls back cleanly to `CharacterTemplateMessageGenerator`.
"""

from __future__ import annotations

import asyncio
import math
import re
from collections.abc import Awaitable, Callable
from dataclasses import dataclass, field
from typing import Any, Literal

from app.domain.addressing import UserAddressingProfile
from app.memory.sensitivity_filter import SensitivityFilter
from app.proactive.service import ProactiveGeneratedMessage

FastJsonLlmCaller = Callable[[str, str], Awaitable[dict[str, Any] | None]]

PROACTIVE_ALLOWED_EMOTIONS: frozenset[str] = frozenset(
    {"neutral", "happy", "shy", "comforting", "pout"}
)
PROACTIVE_MAX_SUBTITLE_VI_CHARS = 240
PROACTIVE_MIN_SUBTITLE_VI_CHARS = 4
PROACTIVE_MAX_REPLY_JA_CHARS = 160
PROACTIVE_GEN_TIMEOUT_SECONDS = 8.0

_JA_CHAR_RE = re.compile(r"[\u3040-\u309f\u30a0-\u30ff\u4e00-\u9fff]")
_VI_DIACRITIC_RE = re.compile(
    r"[àáạảãâầấậẩẫăằắặẳẵèéẹẻẽêềếệểễìíịỉĩòóọỏõôồốộổỗơờớợởỡùúụủũưừứựửữỳýỵỷỹđ]",
    re.IGNORECASE,
)
_ASCII_WORD_RE = re.compile(r"[A-Za-z]{3,}")


@dataclass(frozen=True)
class ContextualProactiveInput:
    """Context supplied to `ContextualProactiveGenerator` (read outside DB tx)."""

    character_id: str
    character_name: str
    persona_intro: str
    trigger_type: Literal["inactivity", "bedtime"]
    local_time_hhmm: str
    inactivity_minutes: int | None = None
    addressing: UserAddressingProfile = field(default_factory=UserAddressingProfile)
    active_memories: tuple[str, ...] = ()
    recent_delivered_subtitles: tuple[str, ...] = ()


def _clamp_intensity(raw: object, default: float = 0.65) -> float:
    if isinstance(raw, bool) or not isinstance(raw, (int, float)):
        return default
    val = float(raw)
    if not math.isfinite(val):
        return default
    return max(0.4, min(0.85, val))


def _format_addressing_hint(addressing: UserAddressingProfile) -> str:
    u_pro = (addressing.user_pronoun or "cậu").strip() or "cậu"
    self_ref = (addressing.assistant_pronoun or "mình").strip() or "mình"
    u_name = (addressing.user_name or "").strip()
    if u_name:
        return (
            f"In `subtitle_vi`, primarily call the user '{u_pro}' and refer to yourself as '{self_ref}' "
            f"(only occasionally use '{u_name}'; NEVER mechanically repeat '{u_pro} {u_name}' every time). "
            f"In `reply_ja`, translate '{u_pro}' and '{self_ref}' into natural Japanese equivalents "
            "(NEVER leak Vietnamese/Latin words like 'vua', 'anh', 'em') and transliterate "
            f"'{u_name}' into Katakana if mentioned."
        )
    return (
        f"In `subtitle_vi`, call the user '{u_pro}' and refer to yourself as '{self_ref}'. "
        f"In `reply_ja`, translate '{u_pro}' and '{self_ref}' into natural Japanese equivalents "
        "(NEVER leak Vietnamese/Latin words like 'vua', 'anh', 'em')."
    )


class ContextualProactiveGenerator:
    """Generates gentle, character-consistent check-in messages using a fast JSON LLM."""

    def __init__(
        self,
        *,
        llm_caller: FastJsonLlmCaller,
        sensitivity_filter: SensitivityFilter | None = None,
        timeout_seconds: float = PROACTIVE_GEN_TIMEOUT_SECONDS,
    ) -> None:
        self._llm_caller = llm_caller
        self._sensitivity_filter = (
            sensitivity_filter if sensitivity_filter is not None else SensitivityFilter()
        )
        self._timeout_seconds = max(0.5, float(timeout_seconds))

    async def generate(
        self,
        ctx: ContextualProactiveInput,
    ) -> ProactiveGeneratedMessage | None:
        """Generate a validated bilingual check-in, or return `None` to trigger fallback."""
        persona_snippet = " ".join((ctx.persona_intro or "").split()).strip()[:500]
        addressing_hint = _format_addressing_hint(ctx.addressing)

        situation = (
            f"It is bedtime ({ctx.local_time_hhmm}). Gently wish the user a calm night / rest."
            if ctx.trigger_type == "bedtime"
            else (
                f"It is {ctx.local_time_hhmm}. The user has been quiet for about "
                f"{ctx.inactivity_minutes or 120} minutes. Send a soft, low-pressure check-in."
            )
        )

        system_prompt = (
            f"You are {ctx.character_name}. Stay in character: {persona_snippet}\n"
            f"Addressing: {addressing_hint}\n"
            "STRICT ANTI-ANNOYANCE RULES:\n"
            "1. Write 1-2 short, gentle, warm, zero-pressure sentences.\n"
            "2. NEVER guilt-trip, complain about silence, act clingy, or demand a reply.\n"
            "3. `subtitle_vi`: natural Vietnamese, <= 160 characters.\n"
            "4. `reply_ja`: natural Japanese ONLY, <= 90 characters (NO Vietnamese, NO English words).\n"
            "5. If relevant memories are provided, you may subtly reference AT MOST ONE detail; "
            "never list or recite memories.\n"
            "6. Avoid repeating wording or ideas from recent messages.\n"
            "7. Respond with VALID JSON ONLY:\n"
            "{\"reply_ja\": \"...\", \"subtitle_vi\": \"...\", "
            "\"emotion\": \"neutral|happy|shy|comforting|pout\", \"intensity\": 0.65}"
        )

        mem_block = (
            "\n".join(f"- {m[:120]}" for m in ctx.active_memories[:6] if m.strip())
            if ctx.active_memories
            else "(none)"
        )
        recent_block = (
            "\n".join(f"- {s[:160]}" for s in ctx.recent_delivered_subtitles[:5] if s.strip())
            if ctx.recent_delivered_subtitles
            else "(none)"
        )
        user_prompt = (
            f"Situation: {situation}\n"
            f"Optional context memories (use at most 1 subtly, or ignore):\n{mem_block}\n"
            f"Recent messages to avoid repeating:\n{recent_block}\n"
            "Return JSON only."
        )

        try:
            raw = await asyncio.wait_for(
                self._llm_caller(system_prompt, user_prompt),
                timeout=self._timeout_seconds,
            )
        except asyncio.CancelledError:
            raise
        except Exception:  # noqa: BLE001 - fail-closed to offline template fallback
            return None

        if not isinstance(raw, dict):
            return None

        raw_ja = raw.get("reply_ja")
        raw_vi = raw.get("subtitle_vi")
        raw_emotion = raw.get("emotion")
        if not isinstance(raw_ja, str) or not isinstance(raw_vi, str):
            return None

        reply_ja = " ".join(raw_ja.split()).strip()
        subtitle_vi = " ".join(raw_vi.split()).strip()
        if not reply_ja or len(reply_ja) > PROACTIVE_MAX_REPLY_JA_CHARS:
            return None
        if (
            len(subtitle_vi) < PROACTIVE_MIN_SUBTITLE_VI_CHARS
            or len(subtitle_vi) > PROACTIVE_MAX_SUBTITLE_VI_CHARS
        ):
            return None

        if _JA_CHAR_RE.search(reply_ja) is None:
            return None
        if _VI_DIACRITIC_RE.search(reply_ja) is not None:
            return None
        if _ASCII_WORD_RE.search(reply_ja) is not None:
            return None

        if not isinstance(raw_emotion, str):
            return None
        emotion = raw_emotion.strip().lower()
        if emotion not in PROACTIVE_ALLOWED_EMOTIONS:
            return None

        if not self._sensitivity_filter.check_text(reply_ja).allowed:
            return None
        if not self._sensitivity_filter.check_text(subtitle_vi).allowed:
            return None

        intensity = _clamp_intensity(raw.get("intensity"), default=0.65)
        return ProactiveGeneratedMessage(
            reply_ja=reply_ja,
            subtitle_vi=subtitle_vi,
            emotion=emotion,
            intensity=intensity,
        )
