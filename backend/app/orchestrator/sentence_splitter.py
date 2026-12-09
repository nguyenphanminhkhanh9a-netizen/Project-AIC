"""Japanese sentence splitter for sentence-level streaming TTS (M2 Task 2.2).

Splits Japanese responses (`ja-JP`) on natural sentence boundaries (`。`, `！`, `？`,
`!`, `?`, newlines) while preserving closing quotation/parenthesis characters and
merging short fragments (e.g. `< 6` chars like `「うん…」` or `えっ！`) into adjacent
sentences so TTS prosody stays natural.
"""

from __future__ import annotations

import re

_SENTENCE_SPLIT_RE = re.compile(r"([^\n。！？!?]+(?:[。！？!?]+[」』）\)]*|\n+|$))")


def split_japanese_sentences(text: str, *, min_chunk_chars: int = 6) -> list[str]:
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
        return [cleaned]
    if min_chunk_chars <= 1 or len(raw_parts) == 1:
        return raw_parts

    merged: list[str] = []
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

    return merged
