"""Incremental streaming JSON parser for speculative early Japanese TTS (PR #92).

Parses partial SSE text deltas from OpenAI-compatible and Gemini LLM streams:
- Strips `<think>...</think>` blocks incrementally (even when tags split across chunks).
- Decodes JSON escapes (`\\"`, `\\\\`, `\\/`, `\\b`, `\\f`, `\\n`, `\\r`, `\\t`, `\\uXXXX`).
- Fires `on_first_clause(clause_ja, emotion, intensity)` AT MOST ONCE, ONLY after both
  `emotion` and `intensity` have been parsed before `reply_ja`, matching the exact
  boundary rules of `split_japanese_sentences(..., min_chunk_chars=6, first_clause_max_chars=42)`.
"""

from __future__ import annotations

import re

from app.core.streaming_context import (
    FirstClauseCallback,
    active_first_clause_callback,
)
from app.orchestrator.sentence_splitter import (
    _split_first_clause,
    split_japanese_sentences,
)
from app.providers.gemini_llm import _normalize_emotion, _normalize_intensity

__all__ = [
    "FirstClauseCallback",
    "IncrementalTurnClauseExtractor",
    "active_first_clause_callback",
]

_MIN_CHUNK_CHARS = 6
_FIRST_CLAUSE_MAX_CHARS = 42
_SENTENCE_END_CHARS = frozenset("。！？!?\n")
_CLOSING_TAIL_CHARS = frozenset("。！？!?」』）)")
_PUNCT_ONLY_RE = re.compile(r"^[\s。！？!?、…・.,;:「」『』（）()~♪♫\-—_]+$")

_SIMPLE_ESCAPES = {
    '"': '"',
    "\\": "\\",
    "/": "/",
    "b": "\b",
    "f": "\f",
    "n": "\n",
    "r": "\r",
    "t": "\t",
}


class IncrementalTurnClauseExtractor:
    """Extracts `(first_clause_ja, emotion, intensity)` from streamed JSON deltas."""

    def __init__(self, on_first_clause: FirstClauseCallback) -> None:
        self._on_first_clause = on_first_clause
        self._fired = False

        # Incremental <think>...</think> stripper state
        self._in_think = False
        self._tag_buf = ""

        # Accumulated cleaned JSON text (after <think> stripping)
        self._clean_buf = ""
        self._cursor = 0
        self._in_object = False
        self._done = False

        # Top-level JSON field scanner state
        self._phase = "seek_key"  # seek_key | read_key | seek_colon | seek_value | skip_value
        self._current_key = ""
        self._str_chars: list[str] = []
        self._str_escape = False
        self._unicode_hex: str | None = None
        self._pending_high_surrogate: int | None = None
        self._num_buf = ""
        self._skip_depth = 0
        self._skip_in_str = False
        self._skip_escape = False

        # Parsed fields
        self._has_emotion = False
        self._emotion = "neutral"
        self._has_intensity = False
        self._intensity = 0.5
        self._reply_started = False
        self._reply_closed = False
        self._reply_chars: list[str] = []
        self._seen_sentence_end = False
        self._seen_lookahead_after_end = False

    @property
    def fired(self) -> bool:
        return self._fired

    def feed(self, delta: str) -> None:
        """Feed one raw text delta from an SSE stream."""
        if self._fired or self._done or not delta:
            return
        cleaned = self._strip_think_incremental(delta)
        if not cleaned:
            return
        self._clean_buf += cleaned
        self._scan()

    def _strip_think_incremental(self, chunk: str) -> str:
        """Strip `<think>...</think>` blocks safely across arbitrary chunk boundaries."""
        data = self._tag_buf + chunk
        self._tag_buf = ""
        out: list[str] = []
        i = 0
        n = len(data)

        while i < n:
            if self._in_think:
                idx = data.lower().find("</think>", i)
                if idx == -1:
                    # Keep up to 7 trailing chars in case `</think>` splits across chunks
                    hold = min(7, n - i)
                    tail = data[n - hold :]
                    if "<" in tail:
                        self._tag_buf = tail
                    return ""
                self._in_think = False
                i = idx + len("</think>")
            else:
                lt = data.find("<", i)
                if lt == -1:
                    out.append(data[i:])
                    break
                out.append(data[i:lt])
                rem = data[lt:]
                rem_lower = rem.lower()
                if rem_lower.startswith("<think>"):
                    self._in_think = True
                    i = lt + len("<think>")
                    continue
                if "<think>".startswith(rem_lower):
                    # Partial prefix of `<think>` at end of chunk; hold back until next delta
                    self._tag_buf = rem
                    break
                out.append("<")
                i = lt + 1

        return "".join(out)

    def _reset_string_reader(self) -> None:
        self._str_chars.clear()
        self._str_escape = False
        self._unicode_hex = None
        self._pending_high_surrogate = None

    def _read_json_string_step(self, ch: str) -> tuple[bool, str | None]:
        """Advance string decoder by one char. Returns `(closed, decoded_char_or_None)`."""
        if self._unicode_hex is not None:
            if ch in "0123456789abcdefABCDEF":
                self._unicode_hex += ch
                if len(self._unicode_hex) == 4:
                    code = int(self._unicode_hex, 16)
                    self._unicode_hex = None
                    if self._pending_high_surrogate is not None:
                        high = self._pending_high_surrogate
                        self._pending_high_surrogate = None
                        if 0xDC00 <= code <= 0xDFFF:
                            combined = chr(0x10000 + ((high - 0xD800) << 10) + (code - 0xDC00))
                            self._str_chars.append(combined)
                            return False, combined
                        # Drop unpaired high surrogate and handle current code normally
                    if 0xD800 <= code <= 0xDBFF:
                        self._pending_high_surrogate = code
                        return False, None
                    if 0xDC00 <= code <= 0xDFFF:
                        # Ignore orphan low surrogate safely
                        return False, None
                    decoded = chr(code)
                    self._str_chars.append(decoded)
                    return False, decoded
                return False, None
            # Invalid escape sequence; abort cleanly
            self._unicode_hex = None
            self._pending_high_surrogate = None
            return False, None

        if self._str_escape:
            self._str_escape = False
            if ch == "u":
                self._unicode_hex = ""
                return False, None
            self._pending_high_surrogate = None
            decoded = _SIMPLE_ESCAPES.get(ch, ch)
            self._str_chars.append(decoded)
            return False, decoded

        if ch == "\\":
            self._str_escape = True
            return False, None
        self._pending_high_surrogate = None
        if ch == '"':
            return True, None

        self._str_chars.append(ch)
        return False, ch

    def _scan(self) -> None:
        buf = self._clean_buf
        n = len(buf)
        while self._cursor < n and not self._fired and not self._done:
            ch = buf[self._cursor]
            self._cursor += 1

            if not self._in_object:
                if ch == "{":
                    self._in_object = True
                    self._phase = "seek_key"
                continue

            if self._phase == "seek_key":
                if ch == '"':
                    self._reset_string_reader()
                    self._phase = "read_key"
                elif ch == "}":
                    self._done = True
                continue

            if self._phase == "read_key":
                closed, _ = self._read_json_string_step(ch)
                if closed:
                    self._current_key = "".join(self._str_chars)
                    self._phase = "seek_colon"
                continue

            if self._phase == "seek_colon":
                if ch == ":":
                    self._phase = "seek_value"
                continue

            if self._phase == "seek_value":
                if ch in " \t\r\n":
                    continue
                if ch == '"':
                    self._reset_string_reader()
                    if self._current_key == "reply_ja":
                        self._reply_started = True
                        self._reply_chars.clear()
                        self._seen_sentence_end = False
                        self._seen_lookahead_after_end = False
                    self._phase = "read_value_str"
                elif ch in "-0123456789":
                    self._num_buf = ch
                    self._phase = "read_value_num"
                elif ch in "{[":
                    self._skip_depth = 1
                    self._skip_in_str = False
                    self._skip_escape = False
                    self._phase = "skip_nested"
                else:
                    self._phase = "skip_literal"
                continue

            if self._phase == "read_value_str":
                closed, decoded = self._read_json_string_step(ch)
                if self._current_key == "reply_ja":
                    if decoded is not None:
                        self._reply_chars.append(decoded)
                        self._on_reply_char(decoded)
                    if closed:
                        self._reply_closed = True
                        self._try_emit_on_close()
                        self._phase = "seek_key"
                elif closed:
                    if self._current_key == "emotion":
                        self._emotion = _normalize_emotion("".join(self._str_chars))
                        self._has_emotion = True
                    self._phase = "seek_key"
                continue

            if self._phase == "read_value_num":
                if ch in "0123456789.eE+-":
                    self._num_buf += ch
                    continue
                if self._current_key == "intensity":
                    try:
                        self._intensity = _normalize_intensity(float(self._num_buf))
                        self._has_intensity = True
                    except ValueError:
                        pass
                self._num_buf = ""
                if ch == "}":
                    self._done = True
                else:
                    self._phase = "seek_key"
                continue

            if self._phase == "skip_nested":
                if self._skip_in_str:
                    if self._skip_escape:
                        self._skip_escape = False
                    elif ch == "\\":
                        self._skip_escape = True
                    elif ch == '"':
                        self._skip_in_str = False
                    continue
                if ch == '"':
                    self._skip_in_str = True
                elif ch in "{[":
                    self._skip_depth += 1
                elif ch in "}]":
                    self._skip_depth -= 1
                    if self._skip_depth <= 0:
                        self._phase = "seek_key"
                continue

            if self._phase == "skip_literal":
                if ch == ",":
                    self._phase = "seek_key"
                elif ch == "}":
                    self._done = True
                continue

    def _can_emit(self) -> bool:
        return (
            not self._fired
            and self._has_emotion
            and self._has_intensity
            and self._reply_started
        )

    def _emit_if_valid(self, clause: str) -> None:
        cleaned = clause.strip()
        if not cleaned or _PUNCT_ONLY_RE.match(cleaned):
            return
        self._fired = True
        self._on_first_clause(cleaned, self._emotion, self._intensity)

    def _on_reply_char(self, ch: str) -> None:
        if not self._can_emit():
            return

        if not self._seen_sentence_end:
            if ch in _SENTENCE_END_CHARS:
                self._seen_sentence_end = True
            else:
                # Rule (b): long single clause (> 42 chars) with no sentence end yet
                acc = "".join(self._reply_chars).strip()
                if len(acc) > _FIRST_CLAUSE_MAX_CHARS:
                    pair = _split_first_clause(
                        acc,
                        min_chunk_chars=_MIN_CHUNK_CHARS,
                        first_clause_max_chars=_FIRST_CLAUSE_MAX_CHARS,
                    )
                    if pair is not None and len(pair[1]) >= _MIN_CHUNK_CHARS:
                        self._emit_if_valid(pair[0])
            return

        # We already saw at least one sentence-ending char
        if ch in _CLOSING_TAIL_CHARS:
            return

        # First lookahead char NOT in closing punctuation tail
        self._seen_lookahead_after_end = True
        # Strip the single lookahead char to inspect the completed sentence prefix
        prefix = "".join(self._reply_chars[:-1]).strip()
        if len(prefix) < _MIN_CHUNK_CHARS:
            # Too short (e.g. `うん。`, `えっ！`): keep accumulating into the next sentence
            self._seen_sentence_end = ch in _SENTENCE_END_CHARS
            self._seen_lookahead_after_end = False
            return

        parts = split_japanese_sentences(
            prefix,
            min_chunk_chars=_MIN_CHUNK_CHARS,
            first_clause_max_chars=_FIRST_CLAUSE_MAX_CHARS,
        )
        if parts and len(parts[0]) >= _MIN_CHUNK_CHARS:
            self._emit_if_valid(parts[0])

    def _try_emit_on_close(self) -> None:
        if not self._can_emit():
            return
        full_reply = "".join(self._reply_chars).strip()
        if not full_reply:
            return
        parts = split_japanese_sentences(
            full_reply,
            min_chunk_chars=_MIN_CHUNK_CHARS,
            first_clause_max_chars=_FIRST_CLAUSE_MAX_CHARS,
        )
        if parts:
            self._emit_if_valid(parts[0])
