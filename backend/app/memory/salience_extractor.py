"""Selective silent LLM-based salience memory extractor (PR #100).

Only runs asynchronously in the background AFTER `TURN_COMPLETED` (0ms chat latency).
Strict design invariants:
- 85-95% of turns should return `[]` (only durable, high-importance personal facts/goals/
  preferences/relationships/routines explicitly stated by the user).
- NEVER passes `assistant_text` to prevent persisting assistant hallucinations.
- Reuses existing `memory_key` values when updating or reinforcing known facts.
- Hard-rejects secrets, PII, medical diagnoses, ephemeral moods, 1-shot reminders,
  app control commands, pure questions, and short small talk.
"""

from __future__ import annotations

import math
import re
from collections.abc import Awaitable, Callable, Sequence
from typing import Any, cast

from app.memory.extractor import (
    ExtractedMemory,
    MemoryTypeLiteral,
    normalize_memory_key,
)
from app.memory.sensitivity_filter import SensitivityFilter
from app.storage.repositories import MemoryRecord

FastJsonLlmCaller = Callable[[str, str], Awaitable[dict[str, Any] | None]]

SALIENCE_MIN_IMPORTANCE = 0.80
SALIENCE_MIN_CONFIDENCE = 0.70
SALIENCE_MAX_CANDIDATES_PER_TURN = 2
SALIENCE_MAX_AUTO_WRITES_PER_HOUR = 4
ALLOWED_MEMORY_TYPES: frozenset[str] = frozenset(
    {"fact", "goal", "preference", "relationship", "routine"}
)

_MIN_USER_TEXT_CHARS = 12
_MIN_USER_TEXT_WORDS = 3
_MAX_EXISTING_MEMORIES_IN_PROMPT = 15
_MAX_CANDIDATE_CONTENT_CHARS = 160
_MIN_CANDIDATE_CONTENT_CHARS = 4

_SENTENCE_SPLIT_RE = re.compile(r"(?<=[.!?\n。！？])\s+|\n+")
_APP_COMMAND_PREFIX_RE = re.compile(
    r"^(?:"
    r"nhắc\s+(?:anh|em|mình|tôi|bạn|cậu|tớ)|"
    r"đặt\s+(?:lời\s+)?nhắc|"
    r"hẹn\s+(?:lời\s+)?nhắc|"
    r"x[oó]a\s+(?:lời\s+)?nhắc|"
    r"đổi\s+(?:cảnh|nền|khung\s+cảnh|trang\s+phục|áo|đồ)|"
    r"thay\s+(?:đồ|áo|trang\s+phục)|"
    r"(?:bật|mở|phát|tắt|dừng|chuyển)\s+(?:bài|nhạc)|"
    r"(?:giảm|tăng)\s+âm\s+lượng|"
    r"nghe\s+nhạc"
    r")\b",
    re.IGNORECASE,
)

_SALIENCE_SYSTEM_PROMPT = (
    "You are a strict, selective long-term memory filter for a personal companion app.\n"
    "Analyze ONLY the user's message. Decide if it contains any DURABLE, long-term personal "
    "fact, goal, preference, relationship detail, or recurring routine worth remembering for "
    "months.\n"
    "STRICT RULES:\n"
    "1. Return {\"memories\": []} for 85-95% of messages. Be conservative.\n"
    "2. ONLY save items with importance >= 0.80 and confidence >= 0.70.\n"
    "3. Return at most 2 items.\n"
    "4. If an item updates or matches an existing memory, REUSE the exact existing memory_key.\n"
    "5. HARD REJECT: temporary moods/tiredness/hunger, one-shot reminders/tasks, questions, "
    "greetings, small talk, jokes, app control commands, API keys, passwords, OTP, bank/card "
    "numbers, private addresses/phone numbers, medical diagnoses, or anything uncertain.\n"
    "6. Write `content` concisely in Vietnamese (<= 140 chars), third-person neutral or "
    "direct factual note (no fluff).\n"
    "7. Respond with VALID JSON ONLY matching this schema:\n"
    "{\"memories\": [{\"memory_type\": \"fact|goal|preference|relationship|routine\", "
    "\"memory_key\": \"snake_case_key\", \"content\": \"...\", "
    "\"topic\": \"2-3 word concise noun phrase in the user's language (e.g. 'Chứng chỉ AWS', 'Hải sản', 'Matcha tea' — never a bare 1-word verb) (optional)\", "
    "\"importance\": 0.85, \"confidence\": 0.85}]}"
)


def should_run_salience_extraction(
    user_text: str,
    *,
    sensitivity_filter: SensitivityFilter | None = None,
) -> bool:
    """0ms pre-filter deciding whether `user_text` warrants background salience LLM review."""
    clean = " ".join((user_text or "").split()).strip()
    if len(clean) < _MIN_USER_TEXT_CHARS:
        return False
    if len(clean.split()) < _MIN_USER_TEXT_WORDS:
        return False

    if _APP_COMMAND_PREFIX_RE.match(clean):
        return False

    if clean.endswith(("?", "？")):
        parts = [p.strip() for p in _SENTENCE_SPLIT_RE.split(clean) if p.strip()]
        has_declarative = any(
            not p.endswith(("?", "？")) and len(p) >= _MIN_USER_TEXT_CHARS for p in parts
        )
        if not has_declarative:
            return False

    active_filter = sensitivity_filter if sensitivity_filter is not None else SensitivityFilter()
    return active_filter.check_text(clean).allowed


def _parse_bounded_float(raw: Any, minimum: float) -> float | None:
    if isinstance(raw, bool) or not isinstance(raw, (int, float)):
        return None
    val = float(raw)
    if not math.isfinite(val):
        return None
    if val < minimum:
        return None
    return min(1.0, val)


class SelectiveSalienceMemoryExtractor:
    """Extracts at most 2 high-salience durable memories per turn via a fast JSON LLM call."""

    def __init__(
        self,
        *,
        llm_caller: FastJsonLlmCaller,
        sensitivity_filter: SensitivityFilter | None = None,
    ) -> None:
        self._llm_caller = llm_caller
        self._sensitivity_filter = (
            sensitivity_filter if sensitivity_filter is not None else SensitivityFilter()
        )

    async def extract_salient(
        self,
        *,
        character_id: str,
        user_text: str,
        existing_memories: Sequence[MemoryRecord] = (),
        source_message_ids: Sequence[str] = (),
    ) -> list[ExtractedMemory]:
        """Call fast JSON LLM on `user_text` only and return strictly validated candidates."""
        del character_id  # Reserved for future per-character scoping; keys are scoped in DB.
        clean_user = " ".join((user_text or "").split()).strip()
        if not should_run_salience_extraction(
            clean_user,
            sensitivity_filter=self._sensitivity_filter,
        ):
            return []

        memory_lines: list[str] = []
        for mem in existing_memories[:_MAX_EXISTING_MEMORIES_IN_PROMPT]:
            safe_content = " ".join((mem.content or "").split()).strip()[:120]
            if not safe_content:
                continue
            memory_lines.append(
                f"- key={mem.memory_key} | type={mem.memory_type} | {safe_content}"
            )
        existing_block = (
            "\n".join(memory_lines) if memory_lines else "(chưa có ký ức nào)"
        )

        user_prompt = (
            f"Existing active memories:\n{existing_block}\n\n"
            f"User message:\n{clean_user}\n\n"
            "Return JSON only."
        )

        raw_result = await self._llm_caller(_SALIENCE_SYSTEM_PROMPT, user_prompt)
        if not isinstance(raw_result, dict):
            return []
        raw_memories = raw_result.get("memories")
        if not isinstance(raw_memories, list) or not raw_memories:
            return []

        validated: list[ExtractedMemory] = []
        seen_keys: set[str] = set()
        msg_ids = tuple(str(mid) for mid in source_message_ids if str(mid))

        for item in raw_memories:
            if len(validated) >= SALIENCE_MAX_CANDIDATES_PER_TURN:
                break
            if not isinstance(item, dict):
                continue

            raw_type = item.get("memory_type")
            if not isinstance(raw_type, str):
                continue
            mem_type = raw_type.strip().lower()
            if mem_type not in ALLOWED_MEMORY_TYPES:
                continue

            raw_key = item.get("memory_key")
            if not isinstance(raw_key, str) or not raw_key.strip():
                continue
            mem_key = normalize_memory_key(raw_key)
            if not mem_key or mem_key in seen_keys:
                continue

            raw_content = item.get("content")
            if not isinstance(raw_content, str):
                continue
            content = " ".join(raw_content.split()).strip()
            if (
                len(content) < _MIN_CANDIDATE_CONTENT_CHARS
                or len(content) > _MAX_CANDIDATE_CONTENT_CHARS
            ):
                continue

            importance = _parse_bounded_float(
                item.get("importance"),
                SALIENCE_MIN_IMPORTANCE,
            )
            confidence = _parse_bounded_float(
                item.get("confidence"),
                SALIENCE_MIN_CONFIDENCE,
            )
            if importance is None or confidence is None:
                continue

            if not self._sensitivity_filter.check_text(content).allowed:
                continue

            clean_topic: str | None = None
            raw_topic = item.get("topic")
            if isinstance(raw_topic, str):
                cand_topic = " ".join(raw_topic.split()).strip()
                if (
                    3 <= len(cand_topic) <= 32
                    and 1 <= len(cand_topic.split()) <= 3
                    and self._sensitivity_filter.check_text(cand_topic).allowed
                ):
                    clean_topic = cand_topic

            seen_keys.add(mem_key)
            validated.append(
                ExtractedMemory(
                    memory_type=cast(MemoryTypeLiteral, mem_type),
                    memory_key=mem_key,
                    content=content,
                    confidence=confidence,
                    importance=importance,
                    source_message_ids=msg_ids,
                    change_reason="salience_llm_extracted",
                    topic=clean_topic,
                )
            )

        return validated
