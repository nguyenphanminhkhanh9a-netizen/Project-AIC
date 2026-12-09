"""Offline, deterministic memory extractor for Vietnamese and English user turns.

Extracts strictly from `user_text` (never from `assistant_text`), rejects
interrogative clauses, applies clause-scoped hedging confidence downgrades,
and maps canonical memory keys for automatic background memory storage.
"""

from __future__ import annotations

import re
import unicodedata
from collections.abc import Sequence
from dataclasses import dataclass
from typing import Literal, Protocol, runtime_checkable

MemoryTypeLiteral = Literal["preference", "fact", "goal", "routine", "relationship"]

_HEDGED_CONFIDENCE = 0.50

_SENTENCE_SPLIT_RE = re.compile(r"(?<=[.!?;。\n])\s+|\n+")
_CLAUSE_SPLIT_RE = re.compile(
    r",\s+(?=(?:còn|nhưng|mà|and|but|also|besides)\b|"
    r"(?:mình|tôi|tên|mục tiêu|mỗi|gọi|xưng hô|trả lời|nói|"
    r"i\b|i'm\b|my\b|call me|keep\b|speak\b))",
    re.IGNORECASE,
)

_LEADING_CONJUNCTION_RE = re.compile(
    r"^(?:nhưng|còn|mà|và|thật ra|thực ra|and|but|also|besides|so|then|actually)\b[,:\s]*",
    re.IGNORECASE,
)

_VN_INTERROGATIVE_RE = re.compile(
    r"(?<!\w)(?:gì|nào|ở đâu|bao nhiêu|tại sao|vì sao|khi nào|lúc nào|"
    r"bao giờ|đúng không|phải không|thế nào|ra sao|hay sao)(?!\w)",
    re.IGNORECASE,
)
_EN_INTERROGATIVE_START_RE = re.compile(
    r"^(?:what|who|where|when|which|why|how|do\s+i|did\s+i|am\s+i|"
    r"are\s+you|do\s+you|can\s+you|could\s+you|would\s+you|should\s+i)\b",
    re.IGNORECASE,
)
_EN_INTERROGATIVE_PHRASE_RE = re.compile(
    r"\b(?:what|who|where|when|which|why)\s+"
    r"(?:do|did|does|is|are|am|was|were|can|could|would|should)\b",
    re.IGNORECASE,
)

_HEDGING_RE = re.compile(
    r"(?<!\w)(?:có\s+lẽ|chắc\s+là|hình\s+như(?:\s+là)?|không\s+chắc|có\s+thể|"
    r"maybe|perhaps|might|probably|not\s+sure)(?!\w)",
    re.IGNORECASE,
)

# Relationship patterns
_ADDRESSING_RE = re.compile(
    r"^(?:hãy\s+)?(?:gọi\s+(?:mình|tôi)|xưng\s+hô)\s+là\s+(.+)$",
    re.IGNORECASE,
)
_COMM_STYLE_VN_RE = re.compile(
    r"^(?:hãy\s+)?(?:trả\s+lời|nói)\s+ngắn\s+gọn(?:\s+thôi)?$",
    re.IGNORECASE,
)
_COMM_STYLE_EN_RE = re.compile(
    r"^(?:please\s+)?(?:keep\s+(?:responses?|replies|it)\s+short|"
    r"(?:speak|talk)\s+casually)$",
    re.IGNORECASE,
)

# Fact patterns
_NAME_VN_RE = re.compile(
    r"^(?:tên\s+(?:của\s+)?(?:mình|tôi)|(?:mình|tôi)\s+tên)\s+là\s+(.+)$",
    re.IGNORECASE,
)
_NAME_EN_RE = re.compile(
    r"^(?:my\s+name\s+is|i\s+am\s+called|i'm\s+called|call\s+me)\s+(.+)$",
    re.IGNORECASE,
)
_PROJECT_VN_RE = re.compile(
    r"^(?:mình|tôi)\s+đang\s+làm\s+(?:dự\s+án\s+)?(.+)$",
    re.IGNORECASE,
)
_PROJECT_EN_RE = re.compile(
    r"^(?:i\s+am\s+working\s+on|i'm\s+working\s+on|my\s+project\s+is)\s+(.+)$",
    re.IGNORECASE,
)
_LOCATION_VN_RE = re.compile(
    r"^(?:mình|tôi)\s+(?:đang\s+)?(?:sống\s+ở|ở)\s+(.+)$",
    re.IGNORECASE,
)
_LOCATION_EN_RE = re.compile(
    r"^i\s+(?:currently\s+)?live\s+in\s+(.+)$",
    re.IGNORECASE,
)
_ROLE_EN_RE = re.compile(
    r"^(?:i\s+am\s+(?:a|an)|i'm\s+(?:a|an)|i\s+work\s+as(?:\s+(?:a|an))?)\s+(.+)$",
    re.IGNORECASE,
)
_ROLE_VN_RE = re.compile(
    r"^(?:mình|tôi)\s+là\s+(.+)$",
    re.IGNORECASE,
)

# Routine patterns
_SLEEP_ROUTINE_VN_RE = re.compile(
    r"^(?:mình|tôi)\s+(?:hay|thường)\s+thức\s+khuya(?:\s+.*)?$",
    re.IGNORECASE,
)
_SLEEP_ROUTINE_EN_RE = re.compile(
    r"^i\s+(?:often|usually)\s+stay\s+up\s+late(?:\s+.*)?$",
    re.IGNORECASE,
)
_ROUTINE_VN_RE = re.compile(
    r"^(?:mỗi\s+(?:sáng|tối|ngày)\s+(?:mình|tôi)|(?:mình|tôi)\s+(?:hay|thường))\s+(.+)$",
    re.IGNORECASE,
)
_ROUTINE_EN_RE = re.compile(
    r"^(?:every\s+(?:morning|night|day)\s+i|i\s+(?:usually|often))\s+(.+)$",
    re.IGNORECASE,
)

# Goal patterns
_GOAL_VN_RE = re.compile(
    r"^(?:mục\s+tiêu\s+(?:của\s+)?(?:mình|tôi)\s+là|(?:mình|tôi)\s+(?:muốn|dự\s+định))\s+(.+)$",
    re.IGNORECASE,
)
_GOAL_EN_RE = re.compile(
    r"^(?:my\s+goal\s+is(?:\s+to)?|i\s+(?:want|plan)\s+to)\s+(.+)$",
    re.IGNORECASE,
)

# Preference patterns (dislikes checked before likes)
_DISLIKE_VN_RE = re.compile(
    r"^(?:mình|tôi)\s+(?:không\s+thích|ghét)\s+(.+)$",
    re.IGNORECASE,
)
_DISLIKE_EN_RE = re.compile(
    r"^i\s+(?:do\s+not\s+like|don't\s+like|dislike|hate)\s+(.+)$",
    re.IGNORECASE,
)
_FAVORITE_EN_RE = re.compile(
    r"^my\s+favou?rite\s+([a-zA-Z]+)\s+is\s+(.+)$",
    re.IGNORECASE,
)
_LIKE_VN_RE = re.compile(
    r"^(?:mình|tôi)\s+(?:rất\s+thích|yêu\s+thích|thích)\s+(.+)$",
    re.IGNORECASE,
)
_LIKE_EN_RE = re.compile(
    r"^i\s+(?:really\s+like|love|like)\s+(.+)$",
    re.IGNORECASE,
)

# Canonical preference category keyword patterns (priority: drink -> food -> music -> topic -> color)
_DRINK_KW_RE = re.compile(
    r"(?<!\w)(?:cà\s+phê|cafe|trà\s+sữa|trà|matcha|soda|nước\s+cam|sữa|"
    r"coffee|tea|juice|milk\s+tea|drink|beverage)(?!\w)",
    re.IGNORECASE,
)
_FOOD_KW_RE = re.compile(
    r"(?<!\w)(?:phở|bún|cơm|bánh|sushi|ramen|pizza|pasta|food|món|dish)(?!\w)",
    re.IGNORECASE,
)
_MUSIC_KW_RE = re.compile(
    r"(?<!\w)(?:nhạc|bài\s+hát|ca\s+sĩ|music|song|rock|jazz|lofi|pop|singer|band)(?!\w)",
    re.IGNORECASE,
)
_TOPIC_KW_RE = re.compile(
    r"(?<!\w)(?:lịch\s+sử|chiến\s+quốc|history|sengoku|anime|manga|"
    r"coding|lập\s+trình|topic|subject)(?!\w)",
    re.IGNORECASE,
)
_COLOR_KW_RE = re.compile(
    r"(?<!\w)(?:màu|xanh|đỏ|vàng|tím|hồng|đen|trắng|"
    r"blue|red|green|purple|pink|black|white|colou?r)(?!\w)",
    re.IGNORECASE,
)


@dataclass(frozen=True)
class ExtractedMemory:
    """Typed memory candidate produced by a `MemoryExtractor`."""

    memory_type: MemoryTypeLiteral
    memory_key: str
    content: str
    confidence: float
    importance: float
    source_message_ids: tuple[str, ...] = ()
    change_reason: str = "extracted_from_turn"
    topic: str | None = None


@runtime_checkable
class MemoryExtractor(Protocol):
    """Protocol for pluggable automatic memory extractors."""

    async def extract(
        self,
        *,
        character_id: str,
        user_text: str,
        assistant_text: str | None = None,
        source_message_ids: Sequence[str] = (),
    ) -> list[ExtractedMemory]:
        """Extract memory candidates from a single conversation turn."""
        ...


def normalize_memory_key(raw: str) -> str:
    """Normalize arbitrary text into a bounded ASCII snake_case memory key."""
    nfkc = unicodedata.normalize("NFKC", raw)
    nfkc = nfkc.replace("đ", "d").replace("Đ", "D")
    nfd = unicodedata.normalize("NFD", nfkc)
    ascii_ish = "".join(ch for ch in nfd if unicodedata.category(ch) != "Mn")
    slug = re.sub(r"[^a-z0-9]+", "_", ascii_ish.lower()).strip("_")
    slug = slug[:64].rstrip("_")
    return slug or "memory_custom"


def normalize_memory_content(text: str) -> str:
    """Normalize memory content for deterministic duplicate comparison."""
    collapsed = " ".join(text.split())
    return collapsed.rstrip(".!?。！？ ").lower()


def _clean_extracted_value(raw: str) -> str:
    cleaned = " ".join(raw.split()).strip(" .!?;:,\"'")
    return cleaned


def _split_clauses(text: str) -> list[str]:
    if not text or not text.strip():
        return []
    clauses: list[str] = []
    for sentence in _SENTENCE_SPLIT_RE.split(text.strip()):
        sentence_clean = sentence.strip()
        if not sentence_clean:
            continue
        if sentence_clean.endswith(("?", "？")):
            clauses.append(sentence_clean)
            continue
        for sub in _CLAUSE_SPLIT_RE.split(sentence_clean):
            sub_clean = sub.strip()
            if sub_clean:
                clauses.append(sub_clean)
    return clauses


def _is_interrogative(clause: str) -> bool:
    stripped = clause.strip()
    if not stripped:
        return True
    if stripped.endswith(("?", "？")):
        return True
    body = stripped.rstrip(".!;。 ")
    if _EN_INTERROGATIVE_START_RE.search(body):
        return True
    if _VN_INTERROGATIVE_RE.search(body):
        return True
    return bool(_EN_INTERROGATIVE_PHRASE_RE.search(body))


def _resolve_preference_key(value: str, *, category: str | None = None) -> str:
    probe = f"{category} {value}".strip() if category else value
    if _DRINK_KW_RE.search(probe):
        return "favorite_drink"
    if _FOOD_KW_RE.search(probe):
        return "favorite_food"
    if _MUSIC_KW_RE.search(probe):
        return "favorite_music"
    if _TOPIC_KW_RE.search(probe):
        return "favorite_topic"
    if _COLOR_KW_RE.search(probe):
        return "favorite_color"
    if category:
        return normalize_memory_key(f"favorite_{category}")
    return normalize_memory_key(f"preference_{value}")


class RuleBasedMemoryExtractor:
    """100% offline, deterministic Vietnamese & English memory extractor."""

    async def extract(
        self,
        *,
        character_id: str,
        user_text: str,
        assistant_text: str | None = None,
        source_message_ids: Sequence[str] = (),
    ) -> list[ExtractedMemory]:
        """Extract structured memory candidates strictly from `user_text`."""
        _ = character_id
        _ = assistant_text  # Explicitly ignored: never extract user facts from assistant text
        if not user_text or not user_text.strip():
            return []

        msg_ids = tuple(source_message_ids)
        results: list[ExtractedMemory] = []

        for raw_clause in _split_clauses(user_text):
            if _is_interrogative(raw_clause):
                continue

            hedged = bool(_HEDGING_RE.search(raw_clause))
            working = raw_clause.strip().rstrip(".!?;。 ")
            working = _LEADING_CONJUNCTION_RE.sub("", working).strip()
            if hedged:
                working = _HEDGING_RE.sub(" ", working)
                working = _LEADING_CONJUNCTION_RE.sub("", working).strip()
            working = " ".join(working.split())
            if not working:
                continue

            candidate = self._match_clause(working, hedged=hedged, source_message_ids=msg_ids)
            if candidate is not None:
                results.append(candidate)

        return results

    def _match_clause(
        self,
        clause: str,
        *,
        hedged: bool,
        source_message_ids: tuple[str, ...],
    ) -> ExtractedMemory | None:
        def conf(base: float) -> float:
            return _HEDGED_CONFIDENCE if hedged else base

        # 1. Relationship: addressing & communication style
        if m := _ADDRESSING_RE.match(clause):
            val = _clean_extracted_value(m.group(1))
            if val:
                return ExtractedMemory(
                    memory_type="relationship",
                    memory_key="preferred_addressing",
                    content=f"Gọi người dùng là {val}",
                    confidence=conf(0.86),
                    importance=0.85,
                    source_message_ids=source_message_ids,
                )

        if _COMM_STYLE_VN_RE.match(clause) or _COMM_STYLE_EN_RE.match(clause):
            return ExtractedMemory(
                memory_type="relationship",
                memory_key="communication_style",
                content=clause,
                confidence=conf(0.86),
                importance=0.85,
                source_message_ids=source_message_ids,
            )

        # 2. Facts: name, project, location, role
        if m := (_NAME_VN_RE.match(clause) or _NAME_EN_RE.match(clause)):
            val = _clean_extracted_value(m.group(1))
            if val:
                return ExtractedMemory(
                    memory_type="fact",
                    memory_key="user_name",
                    content=f"Tên người dùng là {val}",
                    confidence=conf(0.92),
                    importance=0.90,
                    source_message_ids=source_message_ids,
                )

        if m := (_PROJECT_VN_RE.match(clause) or _PROJECT_EN_RE.match(clause)):
            val = _clean_extracted_value(m.group(1))
            if val:
                return ExtractedMemory(
                    memory_type="fact",
                    memory_key="user_project",
                    content=f"Đang làm dự án {val}",
                    confidence=conf(0.86),
                    importance=0.80,
                    source_message_ids=source_message_ids,
                    topic=val[:80],
                )

        if m := (_LOCATION_VN_RE.match(clause) or _LOCATION_EN_RE.match(clause)):
            val = _clean_extracted_value(m.group(1))
            if val:
                return ExtractedMemory(
                    memory_type="fact",
                    memory_key="user_location",
                    content=f"Sống ở {val}",
                    confidence=conf(0.85),
                    importance=0.70,
                    source_message_ids=source_message_ids,
                )

        if m := (_ROLE_EN_RE.match(clause) or _ROLE_VN_RE.match(clause)):
            val = _clean_extracted_value(m.group(1))
            if val:
                return ExtractedMemory(
                    memory_type="fact",
                    memory_key="user_role",
                    content=f"Vai trò/nghề nghiệp: {val}",
                    confidence=conf(0.85),
                    importance=0.75,
                    source_message_ids=source_message_ids,
                )

        # 3. Routines: sleep routine -> general routine
        if _SLEEP_ROUTINE_VN_RE.match(clause) or _SLEEP_ROUTINE_EN_RE.match(clause):
            return ExtractedMemory(
                memory_type="routine",
                memory_key="sleep_routine",
                content=clause,
                confidence=conf(0.82),
                importance=0.70,
                source_message_ids=source_message_ids,
            )

        if m := (_ROUTINE_VN_RE.match(clause) or _ROUTINE_EN_RE.match(clause)):
            val = _clean_extracted_value(m.group(1))
            if val:
                key = normalize_memory_key(f"routine_{val}")
                return ExtractedMemory(
                    memory_type="routine",
                    memory_key=key,
                    content=clause,
                    confidence=conf(0.80),
                    importance=0.68,
                    source_message_ids=source_message_ids,
                )

        # 4. Goals
        if m := (_GOAL_VN_RE.match(clause) or _GOAL_EN_RE.match(clause)):
            val = _clean_extracted_value(m.group(1))
            if val:
                slug = normalize_memory_key(val)
                key = normalize_memory_key(f"user_goal_{slug}") if slug != "memory_custom" else "user_goal"
                return ExtractedMemory(
                    memory_type="goal",
                    memory_key=key,
                    content=f"Mục tiêu: {val}",
                    confidence=conf(0.82),
                    importance=0.80,
                    source_message_ids=source_message_ids,
                    topic=val[:80],
                )

        # 5. Preferences: dislikes first, then "my favorite <cat> is X", then likes
        if m := (_DISLIKE_VN_RE.match(clause) or _DISLIKE_EN_RE.match(clause)):
            val = _clean_extracted_value(m.group(1))
            if val:
                return ExtractedMemory(
                    memory_type="preference",
                    memory_key=normalize_memory_key(f"dislike_{val}"),
                    content=f"Không thích {val}",
                    confidence=conf(0.84),
                    importance=0.72,
                    source_message_ids=source_message_ids,
                )

        if m := _FAVORITE_EN_RE.match(clause):
            category = _clean_extracted_value(m.group(1))
            val = _clean_extracted_value(m.group(2))
            if val:
                key = _resolve_preference_key(val, category=category)
                return ExtractedMemory(
                    memory_type="preference",
                    memory_key=key,
                    content=f"Thích {val}",
                    confidence=conf(0.90),
                    importance=0.75,
                    source_message_ids=source_message_ids,
                    topic=val[:80] if key != "favorite_color" else None,
                )

        if m := (_LIKE_VN_RE.match(clause) or _LIKE_EN_RE.match(clause)):
            val = _clean_extracted_value(m.group(1))
            if val:
                key = _resolve_preference_key(val)
                return ExtractedMemory(
                    memory_type="preference",
                    memory_key=key,
                    content=f"Thích {val}",
                    confidence=conf(0.85),
                    importance=0.75,
                    source_message_ids=source_message_ids,
                    topic=val[:80] if key != "favorite_color" else None,
                )

        return None


class CompositeMemoryExtractor:
    """Combines multiple `MemoryExtractor` implementations sequentially."""

    def __init__(self, extractors: Sequence[MemoryExtractor]) -> None:
        self._extractors = tuple(extractors)

    async def extract(
        self,
        *,
        character_id: str,
        user_text: str,
        assistant_text: str | None = None,
        source_message_ids: Sequence[str] = (),
    ) -> list[ExtractedMemory]:
        """Run configured extractors and merge unique `(memory_key, normalized_content)` items."""
        merged: dict[tuple[str, str], ExtractedMemory] = {}
        for extractor in self._extractors:
            extracted = await extractor.extract(
                character_id=character_id,
                user_text=user_text,
                assistant_text=assistant_text,
                source_message_ids=source_message_ids,
            )
            for item in extracted:
                dedup_key = (item.memory_key, normalize_memory_content(item.content))
                existing = merged.get(dedup_key)
                if existing is None or item.confidence > existing.confidence:
                    merged[dedup_key] = item
        return list(merged.values())
