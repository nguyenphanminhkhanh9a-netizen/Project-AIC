"""Japanese sentence splitter for sentence-level streaming TTS (M2 Task 2.2).

Splits Japanese responses (`ja-JP`) on natural sentence boundaries (`。`, `！`, `？`,
`!`, `?`, newlines) while preserving closing quotation/parenthesis characters and
merging short fragments (e.g. `< 6` chars like `「うん…」` or `えっ！`) into adjacent
sentences so TTS prosody stays natural.
"""

from __future__ import annotations

import re

_SENTENCE_SPLIT_RE = re.compile(r"([^\n。！？!?]+(?:[。！？!?]+[」』）\)]*|\n+|$))")
_TRAILING_CLOSING_CHARS = frozenset("」』）)\"'”’")
_MID_SENTENCE_PAUSE_CHARS = frozenset("、…・,;—–")


def is_mid_sentence_pause_chunk(chunk: str) -> bool:
    """Return True when `chunk` ends with a mid-sentence pause punctuation mark."""
    if not isinstance(chunk, str):
        return False
    cleaned = chunk.strip()
    while cleaned and cleaned[-1] in _TRAILING_CLOSING_CHARS:
        cleaned = cleaned[:-1].rstrip()
    if not cleaned:
        return False
    return cleaned[-1] in _MID_SENTENCE_PAUSE_CHARS


def _split_first_clause(
    sentence: str,
    *,
    min_chunk_chars: int,
    first_clause_max_chars: int,
) -> tuple[str, str] | None:
    if len(sentence) <= first_clause_max_chars:
        return None
    breaks = [idx + 1 for idx, ch in enumerate(sentence) if ch in {"、", "…", "・"}]
    best_under: tuple[int, str, str] | None = None
    first_near: tuple[str, str] | None = None
    for pos in breaks:
        left = sentence[:pos].strip()
        right = sentence[pos:].strip()
        if len(left) < min_chunk_chars or len(right) < min_chunk_chars:
            continue
        if len(left) <= first_clause_max_chars:
            if best_under is None or len(left) > best_under[0]:
                best_under = (len(left), left, right)
        elif first_near is None and len(left) <= first_clause_max_chars + 8:
            first_near = (left, right)
    if best_under is not None:
        return (best_under[1], best_under[2])
    return first_near


def _split_long_chunk(
    chunk: str,
    *,
    min_chunk_chars: int,
    max_chunk_chars: int,
) -> list[str]:
    """Iteratively split a chunk longer than `max_chunk_chars` at natural pauses."""
    result: list[str] = []
    remaining = chunk.strip()
    while len(remaining) > max_chunk_chars:
        breaks = [idx + 1 for idx, ch in enumerate(remaining) if ch in {"、", "…"}]
        best_under: tuple[int, str, str] | None = None
        first_near: tuple[str, str] | None = None
        for pos in breaks:
            left = remaining[:pos].strip()
            right = remaining[pos:].strip()
            if len(left) < min_chunk_chars or len(right) < min_chunk_chars:
                continue
            if len(left) <= max_chunk_chars:
                if best_under is None or len(left) > best_under[0]:
                    best_under = (len(left), left, right)
            elif first_near is None and len(left) <= max_chunk_chars + 10:
                first_near = (left, right)
        chosen = (best_under[1], best_under[2]) if best_under is not None else first_near
        if chosen is None:
            break
        result.append(chosen[0])
        remaining = chosen[1]
    if remaining:
        result.append(remaining)
    return result


def split_japanese_sentences(
    text: str,
    *,
    min_chunk_chars: int = 6,
    first_clause_max_chars: int | None = None,
    max_chunk_chars: int | None = None,
) -> list[str]:
    """Split Japanese text into natural TTS-ready sentence chunks."""
    cleaned = text.strip() if isinstance(text, str) else ""
    if not cleaned:
        return []

    raw_parts: list[str] = []
    for match in _SENTENCE_SPLIT_RE.finditer(cleaned):
        part = match.group(0).strip()
        if part:
            raw_parts.append(part)

    if not raw_parts:
        merged = [cleaned]
    elif min_chunk_chars <= 1 or len(raw_parts) == 1:
        merged = raw_parts
    else:
        merged = []
        pending_short = ""

        for part in raw_parts:
            candidate = f"{pending_short}{part}" if pending_short else part
            if len(candidate) < min_chunk_chars:
                pending_short = candidate
                continue
            merged.append(candidate)
            pending_short = ""

        if pending_short:
            if merged:
                merged[-1] = f"{merged[-1]}{pending_short}"
            else:
                merged.append(pending_short)

    if first_clause_max_chars is not None and merged and len(merged[0]) > first_clause_max_chars:
        clause_pair = _split_first_clause(
            merged[0],
            min_chunk_chars=min_chunk_chars,
            first_clause_max_chars=first_clause_max_chars,
        )
        if clause_pair is not None:
            merged = [clause_pair[0], clause_pair[1], *merged[1:]]

    if max_chunk_chars is not None and merged:
        if first_clause_max_chars is not None:
            tail: list[str] = []
            for item in merged[1:]:
                tail.extend(
                    _split_long_chunk(
                        item,
                        min_chunk_chars=min_chunk_chars,
                        max_chunk_chars=max_chunk_chars,
                    )
                )
            merged = [merged[0], *tail]
        else:
            expanded: list[str] = []
            for item in merged:
                expanded.extend(
                    _split_long_chunk(
                        item,
                        min_chunk_chars=min_chunk_chars,
                        max_chunk_chars=max_chunk_chars,
                    )
                )
            merged = expanded

    return merged
