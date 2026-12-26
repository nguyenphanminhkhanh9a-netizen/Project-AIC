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
    "시청해 주셔서 감사합니다",
    "구독과 좋아요",
    "mbc 뉴스",
    "感谢收看",
    "请订阅",
    "字幕由",
    "谢谢观看",
    "merci d'avoir regardé",
    "abonnez-vous",
    "sous-titres réalisés",
    "vielen dank fürs zuschauen",
    "untertitel von",
    "gracias por ver",
    "suscríbete al canal",
    "subtítulos realizados",
    "ขอบคุณที่รับชม",
    "ฝากกดไลค์กดแชร์",
    "terima kasih telah menonton",
    "terima kasih sudah menonton",
)

_STT_CONTEXT_PROMPTS: dict[str, str] = {
    "vi": "Hội thoại riêng với Nakano Miku.",
    "en": "Conversation with Nakano Miku.",
    "ja": "中野三玖との会話。",
    "ko": "나카노 미쿠와의 대화.",
    "zh": "与中野三玖的对话。",
    "fr": "Conversation avec Nakano Miku.",
    "de": "Gespräch mit Nakano Miku.",
    "es": "Conversación con Nakano Miku.",
    "th": "บทสนทนากับ Nakano Miku",
}
_STT_AUTO_CONTEXT_PROMPT = "Nakano Miku."
_PROMPT_TRAILING_PUNCT_CHARS = " \t\r\n.,。，、:：;；!?…—–-"


def build_stt_context_prompt(language_hint: str | None) -> str:
    """Return concise neutral context prompt for Whisper without biasing auto-detect."""
    if isinstance(language_hint, str) and language_hint.strip():
        short = language_hint.strip().split("-", 1)[0].split("_", 1)[0].lower()
        if short in _STT_CONTEXT_PROMPTS:
            return _STT_CONTEXT_PROMPTS[short]
    return _STT_AUTO_CONTEXT_PROMPT


def _strip_prompt_echo_prefix(text: str, raw_prompt: str) -> str:
    """Strip 1+ consecutive leading echoes of a full context prompt (case-insensitive)."""
    core = raw_prompt.strip().rstrip(_PROMPT_TRAILING_PUNCT_CHARS)
    if not core:
        return text.strip()
    core_pattern = re.escape(core)
    trailing_re = re.compile(
        rf"^\s*{core_pattern}(?:[\s.,。，、:：;；!?…—–-]+|$)",
        re.IGNORECASE,
    )
    remaining = text.strip()
    while remaining:
        match = trailing_re.match(remaining)
        if match is None:
            break
        remaining = remaining[match.end() :].strip()
    return remaining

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
        "terima kasih",
        "terima kasih banyak",
    }
)

_SHORT_NOISE_INTERJECTIONS: frozenset[str] = frozenset(
    {
        "huh",
        "uh",
        "um",
        "hmm",
        "mm",
        "mhm",
        "ah",
        "eh",
        "oh",
        "ha",
        "ơ",
        "à",
        "ừm",
        "hả",
    }
)

_JP_CHAR_RE = re.compile(r"[\u3040-\u309f\u30a0-\u30ff\u4e00-\u9fff]")
_ECHO_STRIP_RE = re.compile(r"[\s.,!?;:…—–\-\"'()\[\]{}~♪♫*/\\|。，、！？「」『』・（）【】〜]+")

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
    prompt_hint: str | None = None,
) -> str:
    """Filter Whisper acoustic noise, YouTube caption hallucinations, and prompt echoes."""
    no_speech_probs: list[float] = []
    avg_logprobs: list[float] = []
    raw_prompt = prompt_hint.strip() if isinstance(prompt_hint, str) else ""
    norm_prompt = _normalize_for_hallucination_check(raw_prompt) if raw_prompt else ""
    auto_prompt_norm = _normalize_for_hallucination_check(_STT_AUTO_CONTEXT_PROMPT)
    strip_prompt_prefix = bool(raw_prompt and norm_prompt and norm_prompt != auto_prompt_norm)

    dict_segments = [seg for seg in segments if isinstance(seg, dict)] if segments else []
    if dict_segments:
        kept_texts: list[str] = []
        for seg in dict_segments:
            seg_text = seg.get("text")
            if not isinstance(seg_text, str) or not seg_text.strip():
                continue
            if strip_prompt_prefix:
                seg_text = _strip_prompt_echo_prefix(seg_text, raw_prompt)
                if not seg_text:
                    continue

            seg_normalized = _normalize_for_hallucination_check(seg_text)
            if not seg_normalized:
                continue
            if seg_normalized in _JAPANESE_SINGLE_CHAR_NOISE:
                continue
            if any(phrase in seg_normalized for phrase in _UNCONDITIONAL_HALLUCINATION_PHRASES):
                continue
            if norm_prompt and norm_prompt != auto_prompt_norm and seg_normalized == norm_prompt:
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
        if candidate_text and strip_prompt_prefix:
            candidate_text = _strip_prompt_echo_prefix(candidate_text, raw_prompt)

    if not candidate_text:
        return ""

    normalized = _normalize_for_hallucination_check(candidate_text)
    if not normalized:
        return ""
    if normalized in _JAPANESE_SINGLE_CHAR_NOISE:
        return ""
    if any(phrase in normalized for phrase in _UNCONDITIONAL_HALLUCINATION_PHRASES):
        return ""
    if norm_prompt and norm_prompt != auto_prompt_norm and normalized == norm_prompt:
        return ""

    mean_no_speech = sum(no_speech_probs) / len(no_speech_probs) if no_speech_probs else None
    mean_avg_logprob = sum(avg_logprobs) / len(avg_logprobs) if avg_logprobs else None

    if norm_prompt == auto_prompt_norm and normalized == auto_prompt_norm:
        if no_speech_probs or avg_logprobs:
            if (mean_no_speech is not None and mean_no_speech >= 0.25) or (
                mean_avg_logprob is not None and mean_avg_logprob <= -0.50
            ):
                return ""
        elif 0 < duration_ms <= 2500:
            return ""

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


def filter_gemini_transcript(
    raw_text: str,
    *,
    confidence: float | None = None,
    duration_ms: int = 0,
) -> str:
    """Filter Gemini STT hallucinations, very low-confidence noise, and short interjections."""
    candidate = raw_text.strip() if isinstance(raw_text, str) else ""
    if not candidate:
        return ""
    normalized = _normalize_for_hallucination_check(candidate)
    if not normalized:
        return ""
    if normalized in _JAPANESE_SINGLE_CHAR_NOISE:
        return ""
    if any(phrase in normalized for phrase in _UNCONDITIONAL_HALLUCINATION_PHRASES):
        return ""
    if _is_meaningless_short_repetition(normalized):
        return ""
    if confidence is not None and confidence < 0.35:
        return ""
    if normalized in _SHORT_NOISE_INTERJECTIONS and (
        confidence is None or confidence < 0.85 or (0 < duration_ms <= 1600)
    ):
        return ""
    if normalized in _LOW_CONFIDENCE_FILLERS and confidence is not None and confidence < 0.78:
        return ""
    return candidate


def _has_tight_subsequence(needle: str, haystack: str, max_extra: int = 3) -> bool:
    """Return True if `needle` appears in order inside a window of length <= len(needle) + max_extra."""
    n_len = len(needle)
    h_len = len(haystack)
    if n_len == 0 or n_len > h_len:
        return False
    max_window = n_len + max_extra
    for start in range(h_len):
        if haystack[start] != needle[0]:
            continue
        limit = min(h_len, start + max_window)
        j = 1
        idx = start + 1
        while j < n_len and idx < limit:
            if haystack[idx] == needle[j]:
                j += 1
            idx += 1
        if j == n_len:
            return True
    return False


def _longest_common_substring_len(a: str, b: str) -> int:
    if not a or not b:
        return 0
    prev = [0] * (len(b) + 1)
    best = 0
    for ch_a in a:
        curr = [0] * (len(b) + 1)
        for j, ch_b in enumerate(b, start=1):
            if ch_a == ch_b:
                val = prev[j - 1] + 1
                curr[j] = val
                best = max(best, val)
        prev = curr
    return best


def is_likely_assistant_self_echo(
    transcript_text: str,
    detected_language: str | None,
    recent_assistant_text: str | None,
) -> bool:
    """Conservatively detect short Japanese fragments echoed back from the assistant's last line."""
    _ = detected_language
    if not isinstance(transcript_text, str) or not isinstance(recent_assistant_text, str):
        return False
    clean_t = _ECHO_STRIP_RE.sub("", transcript_text)
    clean_a = _ECHO_STRIP_RE.sub("", recent_assistant_text)
    if not clean_t or not clean_a or len(clean_t) > 14:
        return False
    if _JP_CHAR_RE.search(clean_t) is None:
        return False
    if clean_t in clean_a:
        return True
    if len(clean_t) >= 2 and _has_tight_subsequence(clean_t, clean_a, max_extra=3):
        return True
    if len(clean_t) >= 3:
        lcs = _longest_common_substring_len(clean_t, clean_a)
        if lcs >= 3 and lcs >= 0.70 * len(clean_t):
            return True
    return False
