"""Whisper STT hallucination & background noise filter plus language resolution.

Pure, side-effect-free helpers shared by `GroqWhisperSTTProvider`,
`LocalWhisperSTTProvider`, `ByokDirectStrategy`, and `LocalAccessStrategy`.
"""

from __future__ import annotations

import re
from typing import Any

_UNCONDITIONAL_HALLUCINATION_PHRASES: tuple[str, ...] = (
    "thank you for watching",
    "thanks for watching",
    "please subscribe",
    "like and subscribe",
    "subtitles by",
    "amara org",
    "mbc news",
    "ご視聴ありがとうございました",
    "チャンネル登録",
    "cảm ơn các bạn đã theo dõi",
    "cảm ơn đã xem",
    "hãy đăng ký kênh",
    "ghiền mì gõ",
    "hãy subscribe",
    "subscribe cho kênh",
    "để không bỏ lỡ những video",
    "đăng ký kênh để không bỏ lỡ",
    "bấm chuông thông báo",
    "nhấn chuông thông báo",
    "nhớ bấm chuông",
    "like và share",
    "like và subscribe",
    "hẹn gặp lại các bạn trong những video",
    "cảm ơn các bạn đã xem",
    "cảm ơn các bạn đã lắng nghe",
    "cảm ơn vì đã xem",
    "vietsub bởi",
    "phụ đề bởi",
)

_JAPANESE_SINGLE_CHAR_NOISE: frozenset[str] = frozenset({"ん", "っ", "ー", "あ", "う", "え"})

_LOW_CONFIDENCE_FILLERS: frozenset[str] = frozenset(
    {
        "thank you",
        "thanks",
        "okay",
        "ok",
        "you",
        "bye",
        "goodbye",
        "i'm going to go",
        "i'm going to go ahead and get it",
        "yeah",
        "um",
        "uh",
        "hmm",
    }
)

_PUNCTUATION_STRIP_RE = re.compile(r'[.,!?;:…—–\-"()\[\]{}~♪♫*/\\|]+')
_WHITESPACE_RE = re.compile(r"\s+")


def _as_optional_float(value: Any) -> float | None:
    if isinstance(value, (int, float)) and not isinstance(value, bool):
        return float(value)
    return None


def _normalize_for_hallucination_check(text: str) -> str:
    lowered = text.lower().replace("’", "'")
    stripped = _PUNCTUATION_STRIP_RE.sub(" ", lowered)
    return _WHITESPACE_RE.sub(" ", stripped).strip()


def resolve_stt_language(
    request_language: Any,
    extra_config: dict[str, Any] | None = None,
) -> str | None:
    """Resolve effective 2-letter STT language hint, or `None` for Whisper auto-detect."""
    if isinstance(request_language, str) and request_language.strip():
        raw = request_language
    else:
        configured = (extra_config or {}).get("stt_language", "vi")
        raw = configured if isinstance(configured, str) and configured.strip() else "vi"

    candidate = raw.strip().lower()
    if candidate == "auto":
        return None
    short = candidate.split("-", 1)[0].split("_", 1)[0].strip().lower()
    if len(short) == 2 and short.isalpha():
        return short
    return None


def _is_meaningless_short_repetition(normalized: str) -> bool:
    """Return True when text consists primarily of >= 3 consecutive repeats of one short word."""
    tokens = normalized.split()
    if len(tokens) < 3:
        return False
    best_run = 1
    current_run = 1
    best_token = tokens[0]
    for idx in range(1, len(tokens)):
        if tokens[idx] == tokens[idx - 1]:
            current_run += 1
            if current_run > best_run:
                best_run = current_run
                best_token = tokens[idx]
        else:
            current_run = 1
    return best_run >= 3 and len(best_token) <= 4 and (best_run / len(tokens)) >= 0.75


def filter_whisper_transcript(
    raw_text: str,
    *,
    segments: list[dict[str, Any]] | None = None,
    duration_ms: int = 0,
) -> str:
    """Filter Whisper acoustic noise, YouTube caption hallucinations, and low-confidence fillers."""
    no_speech_probs: list[float] = []
    avg_logprobs: list[float] = []

    dict_segments = [seg for seg in segments if isinstance(seg, dict)] if segments else []
    if dict_segments:
        kept_texts: list[str] = []
        for seg in dict_segments:
            seg_text = seg.get("text")
            if not isinstance(seg_text, str) or not seg_text.strip():
                continue

            seg_normalized = _normalize_for_hallucination_check(seg_text)
            if not seg_normalized:
                continue
            if seg_normalized in _JAPANESE_SINGLE_CHAR_NOISE:
                continue
            if any(phrase in seg_normalized for phrase in _UNCONDITIONAL_HALLUCINATION_PHRASES):
                continue

            no_speech_prob = _as_optional_float(seg.get("no_speech_prob"))
            compression_ratio = _as_optional_float(seg.get("compression_ratio"))
            avg_logprob = _as_optional_float(seg.get("avg_logprob"))

            if no_speech_prob is not None and no_speech_prob >= 0.78:
                continue
            if compression_ratio is not None and compression_ratio > 2.4:
                continue
            if (
                avg_logprob is not None
                and avg_logprob <= -1.15
                and no_speech_prob is not None
                and no_speech_prob >= 0.55
            ):
                continue

            kept_texts.append(seg_text.strip())
            if no_speech_prob is not None:
                no_speech_probs.append(no_speech_prob)
            if avg_logprob is not None:
                avg_logprobs.append(avg_logprob)

        if not kept_texts:
            return ""
        candidate_text = " ".join(kept_texts).strip()
    else:
        candidate_text = raw_text.strip() if isinstance(raw_text, str) else ""

    if not candidate_text:
        return ""

    normalized = _normalize_for_hallucination_check(candidate_text)
    if not normalized:
        return ""
    if normalized in _JAPANESE_SINGLE_CHAR_NOISE:
        return ""
    if any(phrase in normalized for phrase in _UNCONDITIONAL_HALLUCINATION_PHRASES):
        return ""

    mean_no_speech = sum(no_speech_probs) / len(no_speech_probs) if no_speech_probs else None
    mean_avg_logprob = sum(avg_logprobs) / len(avg_logprobs) if avg_logprobs else None

    if normalized in _LOW_CONFIDENCE_FILLERS:
        if no_speech_probs or avg_logprobs:
            if (mean_no_speech is not None and mean_no_speech >= 0.35) or (
                mean_avg_logprob is not None and mean_avg_logprob <= -0.70
            ):
                return ""
        elif 0 < duration_ms <= 2200:
            return ""

    if _is_meaningless_short_repetition(normalized):
        if no_speech_probs or avg_logprobs:
            if (mean_no_speech is not None and mean_no_speech >= 0.35) or (
                mean_avg_logprob is not None and mean_avg_logprob <= -0.70
            ):
                return ""
        elif 0 < duration_ms <= 2200:
            return ""

    return candidate_text
