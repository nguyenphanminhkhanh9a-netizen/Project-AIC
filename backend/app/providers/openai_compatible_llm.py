"""OpenAI-compatible LLM provider adapter implementing `LLMProvider` (M2/M6 Fast Brain).

Supports Groq (`https://api.groq.com/openai/v1`), OpenRouter (`https://openrouter.ai/api/v1`),
and Local Ollama (`http://127.0.0.1:11434/v1`) using a unified `/chat/completions` + `/models`
client with Keep-Alive connection reuse, `<think>` tag stripping, and zero secret leakage.
"""

from __future__ import annotations

import asyncio
import json
import re
import time
from collections.abc import Sequence
from datetime import UTC, datetime
from typing import Any

import httpx

from app.core.tool_runtime import (
    MAX_TOOL_CALLS_PER_ROUND,
    MAX_TOOL_RESULT_CHARS,
    MAX_TOOL_ROUNDS,
    ToolDeclaration,
    ToolRuntime,
    active_tool_runtime,
)
from app.domain.actions import AppAction, parse_app_actions
from app.domain.contracts import (
    DEFAULT_OUTPUT_LANGUAGE,
    AssistantTurn,
    EmotionState,
    TTSConfig,
)
from app.domain.songbook import MusicAction, parse_music_action
from app.providers.gemini import ProbeResult
from app.providers.gemini_llm import (
    ALLOWED_EMOTIONS,
    LLMProviderError,
    _normalize_emotion,
    _normalize_intensity,
)

GROQ_DEFAULT_BASE_URL = "https://api.groq.com/openai/v1"
OPENROUTER_DEFAULT_BASE_URL = "https://openrouter.ai/api/v1"
OLLAMA_DEFAULT_BASE_URL = "http://127.0.0.1:11434/v1"

OPENAI_COMPATIBLE_PROVIDERS: frozenset[str] = frozenset({"groq", "openrouter", "ollama"})

SUPPORTED_GROQ_MODELS: tuple[str, ...] = (
    "llama-3.3-70b-versatile",
    "openai/gpt-oss-120b",
    "openai/gpt-oss-20b",
    "qwen/qwen3-32b",
    "llama-3.1-8b-instant",
)

_GROQ_NON_CHAT_TOKENS: tuple[str, ...] = (
    "safeguard",
    "guard",
    "whisper",
    "tts",
    "playai",
    "orpheus",
    "moderation",
    "embedding",
)


def _is_non_chat_model(provider_id: str, model_id: str) -> bool:
    if provider_id.strip().lower() != "groq":
        return False
    lowered = model_id.strip().lower()
    return any(tok in lowered for tok in _GROQ_NON_CHAT_TOKENS)
SUPPORTED_OPENROUTER_MODELS: tuple[str, ...] = (
    "meta-llama/llama-3.3-70b-instruct:free",
    "google/gemma-3-27b-it:free",
    "qwen/qwen3-32b:free",
)
SUPPORTED_OLLAMA_MODELS: tuple[str, ...] = (
    "qwen2.5:7b",
    "gemma3:4b",
    "llama3.1:8b",
)

OPENAI_COMPATIBLE_DEFAULT_BASE_URLS: dict[str, str] = {
    "groq": GROQ_DEFAULT_BASE_URL,
    "openrouter": OPENROUTER_DEFAULT_BASE_URL,
    "ollama": OLLAMA_DEFAULT_BASE_URL,
}

OPENAI_COMPATIBLE_DEFAULT_MODELS: dict[str, str] = {
    "groq": SUPPORTED_GROQ_MODELS[0],
    "openrouter": SUPPORTED_OPENROUTER_MODELS[0],
    "ollama": SUPPORTED_OLLAMA_MODELS[0],
}

_THINK_BLOCK_RE = re.compile(r"<think>.*?</think>", re.IGNORECASE | re.DOTALL)
_UNCLOSED_THINK_RE = re.compile(r"<think>.*$", re.IGNORECASE | re.DOTALL)
_FENCE_RE = re.compile(r"^```(?:json)?\s*|\s*```$", re.IGNORECASE)
_WHITESPACE_COLLAPSE_RE = re.compile(r"\s+")
_TRANSIENT_HTTP_STATUSES = frozenset({500, 502, 503, 504})

_SAFE_FAST_LANE_PHRASES: frozenset[str] = frozenset(
    {
        "hello",
        "hi",
        "hey",
        "xin chào",
        "chào",
        "chào em",
        "chào bạn",
        "chào miku",
        "chào sora",
        "xin chào miku",
        "xin chào sora",
        "chào buổi sáng",
        "chào buổi trưa",
        "chào buổi tối",
        "ngủ ngon",
        "chúc ngủ ngon",
        "tạm biệt",
        "bye",
        "cảm ơn",
        "cảm ơn em",
        "cảm ơn nhiều",
        "thanks",
        "thank you",
        "ok",
        "okay",
        "ừ",
        "ừm",
        "vâng",
        "được rồi",
        "em ăn cơm chưa",
        "ăn cơm chưa",
        "bạn ăn cơm chưa",
        "em khỏe không",
        "bạn khỏe không",
        "miku ơi",
        "sora ơi",
    }
)


def is_safe_fast_lane_prompt(prompt: str) -> bool:
    """Return True ONLY for short, unambiguous greeting/social prompts."""
    if not isinstance(prompt, str):
        return False
    collapsed = _WHITESPACE_COLLAPSE_RE.sub(" ", prompt.strip().lower())
    norm = collapsed.rstrip("!?.…~♪♫,;: ")
    if not norm or len(norm) > 36 or len(norm.split()) > 6:
        return False
    return norm in _SAFE_FAST_LANE_PHRASES


_DEEP_REASONING_KEYWORDS: tuple[str, ...] = (
    "code",
    "python",
    "typescript",
    "javascript",
    "rust",
    "sql",
    "html",
    "css",
    "api",
    "bug",
    "lỗi",
    "debug",
    "thuật toán",
    "algorithm",
    "hàm",
    "class",
    "công thức",
    "toán",
    "tính",
    "chứng minh",
    "tại sao",
    "vì sao",
    "giải thích",
    "phân tích",
    "so sánh",
    "khác nhau",
    "ưu nhược điểm",
    "lập kế hoạch",
    "tư vấn",
    "nên chọn",
    "phân vân",
    "hướng dẫn",
    "cách làm",
    "why",
    "explain",
    "compare",
    "analyze",
    "plan",
    "buồn",
    "chán",
    "mệt mỏi",
    "áp lực",
    "stress",
    "lo lắng",
    "khóc",
    "cô đơn",
    "trầm cảm",
    "tâm sự",
    "khó khăn",
    "thất bại",
    "bỏ cuộc",
)
_DEEP_REASONING_KEYWORD_RE = re.compile(
    r"(?<!\w)(?:"
    + "|".join(re.escape(kw) for kw in _DEEP_REASONING_KEYWORDS)
    + r")(?!\w)",
    re.IGNORECASE,
)
_CONTINUATION_CUE_RE = re.compile(
    r"(?<!\w)(?:tiếp|tiếp tục|nữa đi|continue|more|go on)(?!\w)",
    re.IGNORECASE,
)
_MATH_EXPR_RE = re.compile(r"\d\s*[+\-*/=]\s*\d")


def _text_needs_deep_reasoning(text: str) -> bool:
    stripped = text.strip()
    if not stripped:
        return False
    if len(stripped) > 120:
        return True
    if "```" in stripped or _MATH_EXPR_RE.search(stripped):
        return True
    if _DEEP_REASONING_KEYWORD_RE.search(stripped):
        return True
    return len(stripped) <= 32 and bool(_CONTINUATION_CUE_RE.search(stripped))


def needs_deep_reasoning(
    prompt: str,
    context: list[dict[str, Any]] | None = None,
) -> bool:
    """Return True for coding, math, analysis, planning, emotional support, or long prompts."""
    texts: list[str] = []
    if isinstance(prompt, str) and prompt.strip():
        texts.append(prompt.strip())
    if context:
        trailing_user: list[str] = []
        for item in reversed(context):
            if not isinstance(item, dict):
                continue
            role = str(item.get("role", "")).strip().lower()
            if role != "user":
                break
            content = str(item.get("content", "")).strip()
            if content:
                trailing_user.append(content)
        texts.extend(reversed(trailing_user))

    if not texts:
        return False
    combined = " ".join(texts)
    if len(combined) > 120:
        return True
    return any(_text_needs_deep_reasoning(t) for t in texts)


def _is_gpt_oss_model(model_id: str) -> bool:
    return "gpt-oss" in model_id.lower()


def _is_qwen3_model(model_id: str) -> bool:
    return "qwen3" in model_id.lower()


def _is_reasoning_model(model_id: str) -> bool:
    lower = model_id.lower()
    return any(
        token in lower for token in ("gpt-oss", "qwen3", "deepseek-r1", "qwq", "/o1", "/o3")
    )

_PROVIDER_LABELS: dict[str, str] = {
    "groq": "Groq",
    "openrouter": "OpenRouter",
    "ollama": "Ollama Local",
}


def redact_secret(text: str, secret: str | None) -> str:
    """Scrub any non-empty secret substring from diagnostic messages."""
    if not text or not secret:
        return text
    trimmed = secret.strip()
    if not trimmed:
        return text
    return text.replace(trimmed, "[REDACTED]")


def _extract_outermost_json(text: str) -> str:
    start = text.find("{")
    end = text.rfind("}")
    if start != -1 and end != -1 and end > start:
        return text[start : end + 1]
    return text


def parse_openai_compatible_json(raw_text: str) -> dict[str, Any]:
    """Strip `<think>` reasoning blocks and markdown fences, then normalize the JSON dict."""
    if not isinstance(raw_text, str) or not raw_text.strip():
        raise LLMProviderError("invalid_model_output", "Model trả về nội dung rỗng.")

    cleaned = _THINK_BLOCK_RE.sub("", raw_text).strip()
    if "<think>" in cleaned.lower():
        cleaned = _UNCLOSED_THINK_RE.sub("", cleaned).strip()
    if cleaned.startswith("```"):
        cleaned = _FENCE_RE.sub("", cleaned).strip()
    cleaned = _extract_outermost_json(cleaned).strip()

    if not cleaned:
        raise LLMProviderError("invalid_model_output", "Model trả về chuỗi JSON rỗng.")

    try:
        parsed = json.loads(cleaned)
    except json.JSONDecodeError as exc:
        raise LLMProviderError(
            "invalid_model_output",
            "Không thể phân tích JSON có cấu trúc từ phản hồi AI.",
        ) from exc

    if not isinstance(parsed, dict):
        raise LLMProviderError("invalid_model_output", "JSON phản hồi từ AI phải là object.")

    raw_reply = parsed.get("reply_ja")
    if not isinstance(raw_reply, str) or not raw_reply.strip():
        raise LLMProviderError("invalid_model_output", "Phản hồi AI thiếu trường reply_ja.")
    reply_ja = raw_reply.strip()

    raw_sub_vi = parsed.get("subtitle_vi")
    subtitle_vi = (
        raw_sub_vi.strip()
        if isinstance(raw_sub_vi, str) and raw_sub_vi.strip()
        else reply_ja
    )

    emotion = _normalize_emotion(parsed.get("emotion"))
    intensity = _normalize_intensity(parsed.get("intensity"))
    music_action = parse_music_action(parsed.get("music_action"))
    actions = parse_app_actions(parsed.get("actions"))

    return {
        "reply_ja": reply_ja,
        "subtitle_vi": subtitle_vi,
        "emotion": emotion,
        "intensity": intensity,
        "music_action": music_action,
        "actions": actions,
    }


def _extract_partial_json_string_field(text: str, key: str) -> str | None:
    """Extract a string field value from a possibly truncated JSON object."""
    key_match = re.search(rf'"{re.escape(key)}"\s*:\s*"', text)
    if key_match is None:
        return None
    idx = key_match.end()
    chars: list[str] = []
    escape_map = {
        '"': '"',
        "\\": "\\",
        "/": "/",
        "b": "\b",
        "f": "\f",
        "n": "\n",
        "r": "\r",
        "t": "\t",
    }
    length = len(text)
    while idx < length:
        ch = text[idx]
        if ch == '"':
            break
        if ch == "\\":
            if idx + 1 >= length:
                break
            nxt = text[idx + 1]
            if nxt == "u":
                hex_part = text[idx + 2 : idx + 6]
                if len(hex_part) == 4 and all(c in "0123456789abcdefABCDEF" for c in hex_part):
                    chars.append(chr(int(hex_part, 16)))
                    idx += 6
                    continue
                break
            chars.append(escape_map.get(nxt, nxt))
            idx += 2
            continue
        chars.append(ch)
        idx += 1
    result = "".join(chars).strip()
    return result if result else None


def _recover_partial_music_action(cleaned: str) -> MusicAction | None:
    match = re.search(r'"music_action"\s*:\s*(\{[^{}]*\})', cleaned)
    if match is None:
        return None
    try:
        raw_obj = json.loads(match.group(1))
    except json.JSONDecodeError:
        return None
    return parse_music_action(raw_obj)


def _recover_partial_actions(cleaned: str) -> list[AppAction]:
    key_match = re.search(r'"actions"\s*:\s*\[', cleaned)
    if key_match is None:
        return []
    start_idx = key_match.end() - 1
    depth = 0
    in_str = False
    escaped = False
    for idx in range(start_idx, len(cleaned)):
        ch = cleaned[idx]
        if in_str:
            if escaped:
                escaped = False
            elif ch == "\\":
                escaped = True
            elif ch == '"':
                in_str = False
            continue
        if ch == '"':
            in_str = True
        elif ch == "[":
            depth += 1
        elif ch == "]":
            depth -= 1
            if depth == 0:
                try:
                    raw_list = json.loads(cleaned[start_idx : idx + 1])
                except json.JSONDecodeError:
                    return []
                return parse_app_actions(raw_list)
    return []


def _recover_partial_or_plain_turn(
    raw_content: str,
    finish_reason: str | None = None,
) -> dict[str, Any] | None:
    """Recover a valid turn dict from truncated JSON or plain-text model output."""
    if not isinstance(raw_content, str) or not raw_content.strip():
        return None

    cleaned = _THINK_BLOCK_RE.sub("", raw_content).strip()
    if "<think>" in cleaned.lower():
        cleaned = _UNCLOSED_THINK_RE.sub("", cleaned).strip()
    if cleaned.startswith("```"):
        cleaned = re.sub(r"^```(?:json)?\s*", "", cleaned, flags=re.IGNORECASE)
        cleaned = re.sub(r"\s*```$", "", cleaned).strip()

    if not cleaned:
        return None

    if cleaned.startswith("{"):
        reply_ja = _extract_partial_json_string_field(cleaned, "reply_ja")
        subtitle_vi = _extract_partial_json_string_field(cleaned, "subtitle_vi")
        if not reply_ja and not subtitle_vi:
            return None
        final_ja = reply_ja or subtitle_vi or ""
        final_vi = subtitle_vi or reply_ja or ""
        raw_emotion = _extract_partial_json_string_field(cleaned, "emotion")
        emotion = _normalize_emotion(raw_emotion)
        intensity_match = re.search(r'"intensity"\s*:\s*([0-9]+(?:\.[0-9]+)?)', cleaned)
        raw_intensity = float(intensity_match.group(1)) if intensity_match else 0.5
        intensity = _normalize_intensity(raw_intensity)
        return {
            "reply_ja": final_ja,
            "subtitle_vi": final_vi,
            "emotion": emotion,
            "intensity": intensity,
            "music_action": _recover_partial_music_action(cleaned),
            "actions": _recover_partial_actions(cleaned),
        }

    if cleaned.startswith("["):
        return None

    if len(cleaned) >= 2:
        _ = finish_reason
        return {
            "reply_ja": cleaned,
            "subtitle_vi": cleaned,
            "emotion": "neutral",
            "intensity": 0.55,
            "music_action": None,
            "actions": [],
        }

    return None


def _append_merged_message(
    messages: list[dict[str, str]],
    role: str,
    content: str,
    *,
    dedupe_identical_user: bool = False,
) -> None:
    clean = content.strip()
    if not clean:
        return
    if role == "user" and messages and messages[-1]["role"] == "user":
        prev = messages[-1]["content"]
        if dedupe_identical_user and prev.strip() == clean:
            return
        messages[-1]["content"] = f"{prev}\n{clean}"
        return
    messages.append({"role": role, "content": clean})


def _build_openai_messages(
    prompt: str,
    context: list[dict[str, Any]] | None,
    system_instruction: str | None,
    *,
    has_tools: bool = False,
) -> list[dict[str, str]]:
    messages: list[dict[str, str]] = []
    json_contract = (
        "Output ONLY a valid JSON object with keys strictly in this order: "
        f'"emotion" (one of {sorted(ALLOWED_EMOTIONS)}), '
        '"intensity" (float 0.0 to 1.0), '
        '"reply_ja" (Japanese speech), '
        '"subtitle_vi" (natural Vietnamese subtitle), '
        'optional "music_action" (null, or {"type":"play","song_id":"<exact id from Local Music Box>","trigger":"user_request"|"comfort_accepted"}, or {"type":"stop"}). '
        'optional "actions" (array of up to 3 objects {"type":"...","params":{...}} from [App Actions Registry], or []). '
        "Do not output any extra text outside JSON."
    )
    tool_safe_contract = (
        "Output ONLY a single raw `{ ... }` object with keys strictly in this order: "
        f'"emotion" (one of {sorted(ALLOWED_EMOTIONS)}), '
        '"intensity" (float 0.0 to 1.0), '
        '"reply_ja" (Japanese speech), '
        '"subtitle_vi" (natural Vietnamese subtitle), '
        'optional "music_action", optional "actions". '
        "No markdown fences or extra text outside `{ ... }`."
    )
    clean_sys = system_instruction.strip() if system_instruction else ""
    if clean_sys and "Response Output Contract" in clean_sys:
        messages.append({"role": "system", "content": clean_sys})
    elif clean_sys:
        contract = tool_safe_contract if has_tools else json_contract
        messages.append({"role": "system", "content": f"{clean_sys}\n\n{contract}"})
    else:
        messages.append(
            {"role": "system", "content": tool_safe_contract if has_tools else json_contract}
        )

    if context:
        for item in context:
            role_raw = str(item.get("role", "user")).strip().lower()
            oai_role = "assistant" if role_raw in ("assistant", "model") else "user"
            text_val = item.get("text")
            if isinstance(text_val, str) and text_val.strip():
                _append_merged_message(messages, oai_role, text_val)

    _append_merged_message(messages, "user", prompt, dedupe_identical_user=True)
    return messages


def _to_openai_tools(decls: Sequence[ToolDeclaration]) -> list[dict[str, Any]]:
    return [
        {
            "type": "function",
            "function": {
                "name": decl.name,
                "description": decl.description,
                "parameters": decl.parameters,
            },
        }
        for decl in decls
    ]


def _parse_tool_call_arguments(raw_args: Any) -> dict[str, Any]:
    if isinstance(raw_args, dict):
        return raw_args
    if isinstance(raw_args, str) and raw_args.strip():
        try:
            parsed = json.loads(raw_args)
            if isinstance(parsed, dict):
                return parsed
        except json.JSONDecodeError:
            return {}
    return {}


def _flatten_tool_history_for_non_tool_fallback(
    messages: list[dict[str, Any]],
) -> list[dict[str, Any]]:
    """Strip `tool_calls` and `role: 'tool'` turns while preserving tool results as plain context."""
    flattened: list[dict[str, Any]] = []
    summaries: list[str] = []
    for msg in messages:
        role = msg.get("role")
        if role == "tool":
            raw_content = str(msg.get("content") or "").strip()
            if raw_content:
                summaries.append(raw_content[:MAX_TOOL_RESULT_CHARS])
            continue
        if role == "assistant" and msg.get("tool_calls"):
            continue
        flattened.append(dict(msg))

    json_reminder = "Reply with a valid JSON object matching the output contract."
    if summaries:
        note = (
            "\n\n[Tool Results]\n"
            + "\n".join(summaries)[:MAX_TOOL_RESULT_CHARS]
            + f"\n\n{json_reminder}"
        )
    else:
        note = f"\n\n{json_reminder}"
    for idx in range(len(flattened) - 1, -1, -1):
        if flattened[idx].get("role") == "user":
            existing = str(flattened[idx].get("content") or "")
            flattened[idx] = {**flattened[idx], "content": f"{existing}{note}"}
            break
    else:
        flattened.append({"role": "user", "content": note.strip()})
    return flattened


def _extract_first_choice_tool_calls(payload: Any) -> list[dict[str, Any]]:
    if not isinstance(payload, dict):
        return []
    choices = payload.get("choices")
    if not isinstance(choices, list) or not choices:
        return []
    first = choices[0]
    if not isinstance(first, dict):
        return []
    message = first.get("message")
    if not isinstance(message, dict):
        return []
    raw_calls = message.get("tool_calls")
    if not isinstance(raw_calls, list):
        return []
    return [tc for tc in raw_calls if isinstance(tc, dict) and isinstance(tc.get("function"), dict)]


def _extract_first_choice_finish_reason(payload: Any) -> str | None:
    if not isinstance(payload, dict):
        return None
    choices = payload.get("choices")
    if not isinstance(choices, list) or not choices:
        return None
    first = choices[0]
    if not isinstance(first, dict):
        return None
    reason = first.get("finish_reason")
    return reason if isinstance(reason, str) else None


def _parse_chat_completion_payload(payload: Any) -> AssistantTurn:
    if not isinstance(payload, dict):
        raise LLMProviderError("invalid_model_output", "Phản hồi từ AI không đúng định dạng JSON.")

    choices = payload.get("choices")
    if not isinstance(choices, list) or not choices:
        raise LLMProviderError("invalid_model_output", "AI không trả về choices hợp lệ.")

    first = choices[0]
    if not isinstance(first, dict):
        raise LLMProviderError("invalid_model_output", "Cấu trúc choice từ AI không hợp lệ.")

    message = first.get("message")
    if not isinstance(message, dict):
        raise LLMProviderError("invalid_model_output", "Phản hồi AI thiếu message.")

    raw_content = message.get("content")
    if not isinstance(raw_content, str):
        raise LLMProviderError("invalid_model_output", "AI trả về nội dung rỗng.")

    finish_reason = first.get("finish_reason")
    finish_reason_str = finish_reason if isinstance(finish_reason, str) else None

    try:
        normalized = parse_openai_compatible_json(raw_content)
    except LLMProviderError:
        recovered = _recover_partial_or_plain_turn(raw_content, finish_reason_str)
        if recovered is None:
            raise
        normalized = recovered

    return AssistantTurn(
        text=normalized["reply_ja"],
        output_language=DEFAULT_OUTPUT_LANGUAGE,
        subtitle_translations={"vi-VN": normalized["subtitle_vi"]},
        emotion=EmotionState(label=normalized["emotion"], intensity=normalized["intensity"]),
        scene="default",
        animation="speaking",
        effects=[],
        tts=TTSConfig(enabled=False),
        music_action=normalized.get("music_action"),
        actions=normalized.get("actions") or [],
    )


class OpenAICompatibleLLMProvider:
    """OpenAI-compatible `/chat/completions` adapter conforming to `LLMProvider` Protocol."""

    def __init__(
        self,
        *,
        provider_id: str,
        model_id: str,
        base_url: str,
        api_key: str | None = None,
        timeout_seconds: float = 25.0,
        max_retries: int = 1,
        max_tokens: int = 320,
        temperature: float = 0.7,
        ollama_keep_alive: str = "15m",
        client: httpx.AsyncClient | None = None,
        transport: httpx.AsyncBaseTransport | None = None,
    ) -> None:
        clean_provider = provider_id.strip().lower()
        if clean_provider not in OPENAI_COMPATIBLE_PROVIDERS:
            raise LLMProviderError(
                "network_error",
                f"Provider '{provider_id}' không thuộc nhóm OpenAI-compatible được hỗ trợ.",
            )
        if clean_provider != "ollama" and (not api_key or not api_key.strip()):
            label = _PROVIDER_LABELS.get(clean_provider, clean_provider)
            raise LLMProviderError(
                "invalid_api_key",
                f"API key {label} bị thiếu hoặc rỗng.",
            )
        self.provider_id = clean_provider
        self._model_id = model_id.strip()
        self._base_url = base_url.strip().rstrip("/")
        self._api_key = api_key.strip() if api_key else None
        self._timeout_seconds = timeout_seconds
        self._max_retries = max(0, max_retries)
        self._max_tokens = max_tokens
        self._temperature = temperature
        self._ollama_keep_alive = ollama_keep_alive
        self._client = client
        self._transport = transport

    def _build_headers(self) -> dict[str, str]:
        headers = {
            "Content-Type": "application/json",
            "Accept": "application/json",
        }
        if self._api_key:
            headers["Authorization"] = f"Bearer {self._api_key}"
        if self.provider_id == "openrouter":
            headers["HTTP-Referer"] = "https://github.com/nguyenphanminhkhanh9a-netizen/Project-AIC"
            headers["X-Title"] = "Project AIC"
        return headers

    def _build_request_body(
        self,
        messages: list[dict[str, Any]],
        *,
        include_optional_flags: bool,
        fast_lane: bool = False,
        deep_reasoning: bool = True,
        retry_low_effort: bool = False,
        reasoning_effort_override: str | None = None,
        stream: bool = False,
        tools: list[dict[str, Any]] | None = None,
        tool_choice: str | None = None,
    ) -> dict[str, Any]:
        is_gpt_oss = _is_gpt_oss_model(self._model_id)
        is_qwen3 = _is_qwen3_model(self._model_id)
        is_reasoning = _is_reasoning_model(self._model_id)

        if fast_lane:
            effective_max_tokens = max(self._max_tokens, 640) if is_gpt_oss else self._max_tokens
        elif is_gpt_oss and not deep_reasoning and not retry_low_effort:
            effective_max_tokens = max(self._max_tokens, 896)
        elif is_reasoning:
            effective_max_tokens = max(self._max_tokens, 1536)
        else:
            effective_max_tokens = max(self._max_tokens, 768)

        body: dict[str, Any] = {
            "model": self._model_id,
            "messages": messages,
            "max_tokens": effective_max_tokens,
            "temperature": self._temperature,
        }
        if stream:
            body["stream"] = True
        if tools:
            body["tools"] = tools
            body["tool_choice"] = tool_choice if tool_choice is not None else "auto"
        elif include_optional_flags and any(
            "json" in str(m.get("content") or "").lower() for m in messages
        ):
            body["response_format"] = {"type": "json_object"}
        if include_optional_flags:
            if reasoning_effort_override is not None and is_reasoning:
                body["reasoning_effort"] = reasoning_effort_override
            elif fast_lane:
                if is_qwen3:
                    body["reasoning_effort"] = "none"
                elif is_gpt_oss:
                    body["reasoning_effort"] = "low"
            elif is_gpt_oss and not deep_reasoning and not retry_low_effort:
                body["reasoning_effort"] = "low"
            elif is_reasoning:
                body["reasoning_effort"] = "low" if retry_low_effort else "medium"
        if self.provider_id == "ollama":
            body["keep_alive"] = self._ollama_keep_alive
        return body

    async def _send_with_client(
        self,
        client: httpx.AsyncClient,
        target_url: str,
        headers: dict[str, str],
        messages: list[dict[str, Any]],
        *,
        fast_lane: bool,
        deep_reasoning: bool = True,
        retry_low_effort: bool = False,
        reasoning_effort_override: str | None = None,
        tools: list[dict[str, Any]] | None = None,
        tool_choice: str | None = None,
    ) -> httpx.Response:
        include_optional = True
        response: httpx.Response | None = None
        last_error: LLMProviderError | None = None
        label = _PROVIDER_LABELS.get(self.provider_id, self.provider_id)

        for attempt in range(self._max_retries + 1):
            body = self._build_request_body(
                messages,
                include_optional_flags=include_optional,
                fast_lane=fast_lane,
                deep_reasoning=deep_reasoning,
                retry_low_effort=retry_low_effort,
                reasoning_effort_override=reasoning_effort_override,
                tools=tools,
                tool_choice=tool_choice,
            )
            try:
                response = await client.post(
                    target_url,
                    headers=headers,
                    json=body,
                    timeout=httpx.Timeout(self._timeout_seconds),
                )
            except httpx.TimeoutException:
                last_error = LLMProviderError(
                    "network_error",
                    f"Kết nối tới {label} bị quá thời gian chờ (timeout).",
                )
            except httpx.RequestError:
                hint = (
                    " Hãy đảm bảo Ollama đang chạy trên máy (http://127.0.0.1:11434)."
                    if self.provider_id == "ollama"
                    else ""
                )
                last_error = LLMProviderError(
                    "network_error",
                    f"Không thể kết nối mạng tới {label}.{hint}",
                )
            else:
                if response.status_code == 400 and tools:
                    # Let caller disable tools cleanly and fall back to non-tool JSON
                    last_error = None
                    break
                if response.status_code == 400 and include_optional:
                    # Some models/endpoints reject `response_format` or `reasoning_effort`
                    include_optional = False
                    continue
                if response.status_code in _TRANSIENT_HTTP_STATUSES and attempt < self._max_retries:
                    await asyncio.sleep(0.05 * (attempt + 1))
                    continue
                last_error = None
                break

            if attempt < self._max_retries:
                await asyncio.sleep(0.05 * (attempt + 1))

        if last_error is not None or response is None:
            raise last_error or LLMProviderError(
                "network_error",
                f"Không thể kết nối tới {label}.",
            )
        return response

    async def _dispatch_chat_request(
        self,
        target_url: str,
        headers: dict[str, str],
        messages: list[dict[str, Any]],
        *,
        fast_lane: bool,
        deep_reasoning: bool = True,
        retry_low_effort: bool = False,
        reasoning_effort_override: str | None = None,
        tools: list[dict[str, Any]] | None = None,
        tool_choice: str | None = None,
    ) -> Any:
        if self._client is not None:
            response = await self._send_with_client(
                self._client,
                target_url,
                headers,
                messages,
                fast_lane=fast_lane,
                deep_reasoning=deep_reasoning,
                retry_low_effort=retry_low_effort,
                reasoning_effort_override=reasoning_effort_override,
                tools=tools,
                tool_choice=tool_choice,
            )
        else:
            async with httpx.AsyncClient(
                timeout=httpx.Timeout(self._timeout_seconds),
                follow_redirects=False,
                transport=self._transport,
            ) as temp_client:
                response = await self._send_with_client(
                    temp_client,
                    target_url,
                    headers,
                    messages,
                    fast_lane=fast_lane,
                    deep_reasoning=deep_reasoning,
                    retry_low_effort=retry_low_effort,
                    reasoning_effort_override=reasoning_effort_override,
                    tools=tools,
                    tool_choice=tool_choice,
                )

        if response.status_code == 400 and tools:
            return None

        label = _PROVIDER_LABELS.get(self.provider_id, self.provider_id)
        if response.status_code in (401, 403):
            raise LLMProviderError(
                "invalid_api_key",
                f"{label} API key không hợp lệ hoặc bị từ chối quyền truy cập.",
            )
        if response.status_code == 404:
            raise LLMProviderError(
                "model_not_found",
                redact_secret(
                    f"Model '{self._model_id}' không tồn tại hoặc chưa được cài trên {label} (HTTP 404).",
                    self._api_key,
                ),
            )
        if response.status_code == 429:
            raise LLMProviderError(
                "quota_exceeded",
                f"{label} đã vượt hạn mức tốc độ hoặc quota (HTTP 429).",
            )
        if response.status_code != 200:
            raise LLMProviderError(
                "network_error",
                redact_secret(
                    f"{label} trả về mã lỗi HTTP {response.status_code}.",
                    self._api_key,
                ),
            )

        try:
            return response.json()
        except ValueError as exc:
            raise LLMProviderError(
                "invalid_model_output",
                f"Phản hồi HTTP từ {label} không phải JSON hợp lệ.",
            ) from exc

    async def _dispatch_stream_chat_request(
        self,
        client: httpx.AsyncClient,
        target_url: str,
        headers: dict[str, str],
        messages: list[dict[str, Any]],
        *,
        fast_lane: bool,
        deep_reasoning: bool,
        reasoning_effort_override: str | None,
        on_first_clause: Any,
        tools: list[dict[str, Any]] | None = None,
        tool_choice: str | None = None,
    ) -> Any:
        from app.providers.streaming_turn_parser import IncrementalTurnClauseExtractor

        label = _PROVIDER_LABELS.get(self.provider_id, self.provider_id)
        body = self._build_request_body(
            messages,
            include_optional_flags=True,
            fast_lane=fast_lane,
            deep_reasoning=deep_reasoning,
            retry_low_effort=False,
            reasoning_effort_override=reasoning_effort_override,
            stream=True,
            tools=tools,
            tool_choice=tool_choice,
        )
        stream_headers = {**headers, "Accept": "text/event-stream"}
        content_parts: list[str] = []
        tool_calls_by_index: dict[int, dict[str, Any]] = {}
        last_finish_reason: str | None = None

        for attempt in range(self._max_retries + 1):
            extractor = IncrementalTurnClauseExtractor(on_first_clause)
            content_parts = []
            tool_calls_by_index = {}
            last_finish_reason = None
            retry_transient = False

            try:
                async with client.stream(
                    "POST",
                    target_url,
                    headers=stream_headers,
                    json=body,
                    timeout=httpx.Timeout(self._timeout_seconds),
                ) as response:
                    if response.status_code == 400:
                        return None  # Caller falls back cleanly to non-streaming / non-tool
                    if response.status_code in _TRANSIENT_HTTP_STATUSES and attempt < self._max_retries:
                        retry_transient = True
                    else:
                        if response.status_code in (401, 403):
                            raise LLMProviderError(
                                "invalid_api_key",
                                f"{label} API key không hợp lệ hoặc bị từ chối quyền truy cập.",
                            )
                        if response.status_code == 404:
                            raise LLMProviderError(
                                "model_not_found",
                                redact_secret(
                                    f"Model '{self._model_id}' không tồn tại hoặc chưa được cài trên {label} (HTTP 404).",
                                    self._api_key,
                                ),
                            )
                        if response.status_code == 429:
                            raise LLMProviderError(
                                "quota_exceeded",
                                f"{label} đã vượt hạn mức tốc độ hoặc quota (HTTP 429).",
                            )
                        if response.status_code != 200:
                            raise LLMProviderError(
                                "network_error",
                                redact_secret(
                                    f"{label} trả về mã lỗi HTTP {response.status_code}.",
                                    self._api_key,
                                ),
                            )

                        content_type = (response.headers.get("content-type") or "").lower()
                        if "application/json" in content_type:
                            raw_bytes = await response.aread()
                            try:
                                return json.loads(raw_bytes.decode("utf-8"))
                            except ValueError as exc:
                                raise LLMProviderError(
                                    "invalid_model_output",
                                    f"Phản hồi HTTP từ {label} không phải JSON hợp lệ.",
                                ) from exc

                        async for line in response.aiter_lines():
                            stripped = line.strip()
                            if not stripped or not stripped.startswith("data:"):
                                continue
                            data_str = stripped[5:].strip()
                            if data_str == "[DONE]":
                                break
                            try:
                                chunk = json.loads(data_str)
                            except json.JSONDecodeError:
                                continue
                            if not isinstance(chunk, dict):
                                continue
                            choices = chunk.get("choices")
                            if not isinstance(choices, list) or not choices:
                                continue
                            first = choices[0]
                            if not isinstance(first, dict):
                                continue
                            finish_reason = first.get("finish_reason")
                            if isinstance(finish_reason, str) and finish_reason:
                                last_finish_reason = finish_reason
                            delta = first.get("delta")
                            if not isinstance(delta, dict):
                                continue

                            raw_tcs = delta.get("tool_calls")
                            if isinstance(raw_tcs, list):
                                for tc_delta in raw_tcs:
                                    if not isinstance(tc_delta, dict):
                                        continue
                                    idx = int(tc_delta.get("index", 0) or 0)
                                    slot = tool_calls_by_index.setdefault(
                                        idx,
                                        {
                                            "id": "",
                                            "type": "function",
                                            "function": {"name": "", "arguments": ""},
                                        },
                                    )
                                    if isinstance(tc_delta.get("id"), str) and tc_delta["id"]:
                                        slot["id"] = tc_delta["id"]
                                    fn_delta = tc_delta.get("function")
                                    if isinstance(fn_delta, dict):
                                        if isinstance(fn_delta.get("name"), str):
                                            slot["function"]["name"] += fn_delta["name"]
                                        if isinstance(fn_delta.get("arguments"), str):
                                            slot["function"]["arguments"] += fn_delta["arguments"]

                            # Ignore delta.reasoning / delta.reasoning_content strictly
                            piece = delta.get("content")
                            if isinstance(piece, str) and piece:
                                content_parts.append(piece)
                                if not tool_calls_by_index:
                                    extractor.feed(piece)
            except httpx.TimeoutException as exc:
                if (
                    not content_parts
                    and not tool_calls_by_index
                    and not extractor.fired
                    and attempt < self._max_retries
                ):
                    await asyncio.sleep(0.05 * (attempt + 1))
                    continue
                raise LLMProviderError(
                    "network_error",
                    f"Kết nối tới {label} bị quá thời gian chờ (timeout).",
                ) from exc
            except httpx.RequestError as exc:
                if (
                    not content_parts
                    and not tool_calls_by_index
                    and not extractor.fired
                    and attempt < self._max_retries
                ):
                    await asyncio.sleep(0.05 * (attempt + 1))
                    continue
                hint = (
                    " Hãy đảm bảo Ollama đang chạy trên máy (http://127.0.0.1:11434)."
                    if self.provider_id == "ollama"
                    else ""
                )
                raise LLMProviderError(
                    "network_error",
                    f"Không thể kết nối mạng tới {label}.{hint}",
                ) from exc

            if retry_transient:
                await asyncio.sleep(0.05 * (attempt + 1))
                continue
            break

        message_obj: dict[str, Any] = {"content": "".join(content_parts)}
        if tool_calls_by_index:
            message_obj["tool_calls"] = [
                tool_calls_by_index[idx] for idx in sorted(tool_calls_by_index)
            ]
        return {
            "choices": [
                {
                    "message": message_obj,
                    "finish_reason": last_finish_reason,
                }
            ]
        }

    async def generate_turn(
        self,
        prompt: str,
        context: list[dict[str, Any]] | None = None,
        system_instruction: str | None = None,
        *,
        on_first_clause: Any = None,
        reasoning_effort_override: str | None = None,
        tool_runtime: ToolRuntime | None = None,
    ) -> AssistantTurn:
        """Call `{base_url}/chat/completions` (SSE streaming + optional native tool calling)."""
        from app.providers.streaming_turn_parser import active_first_clause_callback

        if not prompt or not prompt.strip():
            raise ValueError("Prompt must not be empty.")

        clean_prompt = prompt.strip()
        fast_lane = is_safe_fast_lane_prompt(clean_prompt)
        deep_reasoning = needs_deep_reasoning(clean_prompt, context)
        target_url = f"{self._base_url}/chat/completions"
        headers = self._build_headers()
        effective_cb = (
            on_first_clause
            if on_first_clause is not None
            else active_first_clause_callback.get()
        )
        effective_tools_rt = (
            tool_runtime if tool_runtime is not None else active_tool_runtime.get()
        )
        openai_tools = (
            _to_openai_tools(effective_tools_rt.declarations)
            if effective_tools_rt is not None and effective_tools_rt.declarations
            else None
        )
        messages: list[dict[str, Any]] = _build_openai_messages(
            clean_prompt,
            context,
            system_instruction,
            has_tools=bool(openai_tools),
        )

        async def _call_once(
            *,
            round_tools: list[dict[str, Any]] | None,
            allow_stream: bool,
            use_fast_lane: bool,
            retry_low: bool = False,
            tool_choice: str | None = None,
            override_messages: list[dict[str, Any]] | None = None,
        ) -> Any:
            req_messages = override_messages if override_messages is not None else messages
            resp_json: Any = None
            if allow_stream and effective_cb is not None:
                if self._client is not None:
                    resp_json = await self._dispatch_stream_chat_request(
                        self._client,
                        target_url,
                        headers,
                        req_messages,
                        fast_lane=use_fast_lane,
                        deep_reasoning=deep_reasoning,
                        reasoning_effort_override=reasoning_effort_override,
                        on_first_clause=effective_cb,
                        tools=round_tools,
                        tool_choice=tool_choice,
                    )
                else:
                    async with httpx.AsyncClient(
                        timeout=httpx.Timeout(self._timeout_seconds),
                        follow_redirects=False,
                        transport=self._transport,
                    ) as temp_client:
                        resp_json = await self._dispatch_stream_chat_request(
                            temp_client,
                            target_url,
                            headers,
                            req_messages,
                            fast_lane=use_fast_lane,
                            deep_reasoning=deep_reasoning,
                            reasoning_effort_override=reasoning_effort_override,
                            on_first_clause=effective_cb,
                            tools=round_tools,
                            tool_choice=tool_choice,
                        )
                if resp_json is None and round_tools is not None:
                    return None
            if resp_json is None:
                resp_json = await self._dispatch_chat_request(
                    target_url,
                    headers,
                    req_messages,
                    fast_lane=use_fast_lane,
                    deep_reasoning=deep_reasoning,
                    retry_low_effort=retry_low,
                    reasoning_effort_override=reasoning_effort_override,
                    tools=round_tools,
                    tool_choice=tool_choice,
                )
            return resp_json

        if openai_tools is None or effective_tools_rt is None:
            response_json = await _call_once(
                round_tools=None,
                allow_stream=True,
                use_fast_lane=fast_lane,
            )
            try:
                return _parse_chat_completion_payload(response_json)
            except LLMProviderError as exc:
                if (
                    exc.error_code == "invalid_model_output"
                    and _extract_first_choice_finish_reason(response_json) == "length"
                ):
                    retry_json = await _call_once(
                        round_tools=None,
                        allow_stream=False,
                        use_fast_lane=False,
                        retry_low=True,
                    )
                    return _parse_chat_completion_payload(retry_json)
                raise

        allow_tools = True
        has_tool_history = False
        for round_idx in range(MAX_TOOL_ROUNDS + 1):
            is_final_capped_round = round_idx == MAX_TOOL_ROUNDS
            if allow_tools and not is_final_capped_round:
                round_tools: list[dict[str, Any]] | None = openai_tools
                round_tool_choice: str | None = "auto"
            elif allow_tools and is_final_capped_round and has_tool_history:
                round_tools = openai_tools
                round_tool_choice = "none"
            else:
                round_tools = None
                round_tool_choice = None

            response_json = await _call_once(
                round_tools=round_tools,
                allow_stream=True,
                use_fast_lane=fast_lane and round_idx == 0,
                tool_choice=round_tool_choice,
            )
            if response_json is None and round_tools is not None:
                allow_tools = False
                fallback_msgs = _flatten_tool_history_for_non_tool_fallback(messages)
                response_json = await _call_once(
                    round_tools=None,
                    allow_stream=False,
                    use_fast_lane=fast_lane,
                    tool_choice=None,
                    override_messages=fallback_msgs,
                )
                return _parse_chat_completion_payload(response_json)

            can_execute_tools = round_tools is not None and round_tool_choice != "none"
            tool_calls = (
                _extract_first_choice_tool_calls(response_json) if can_execute_tools else []
            )
            if tool_calls:
                bounded_calls = tool_calls[:MAX_TOOL_CALLS_PER_ROUND]
                normalized_calls: list[dict[str, Any]] = []
                tool_results: list[tuple[str, str]] = []
                for idx, tc in enumerate(bounded_calls):
                    tc_id = str(tc.get("id") or f"call_{round_idx}_{idx}")
                    fn = tc.get("function") or {}
                    fn_name = str(fn.get("name") or "").strip()
                    fn_args_raw = fn.get("arguments")
                    fn_args_str = (
                        fn_args_raw
                        if isinstance(fn_args_raw, str)
                        else json.dumps(fn_args_raw or {}, ensure_ascii=False)
                    )
                    normalized_calls.append(
                        {
                            "id": tc_id,
                            "type": "function",
                            "function": {"name": fn_name, "arguments": fn_args_str},
                        }
                    )
                    parsed_args = _parse_tool_call_arguments(fn_args_raw)
                    res_dict = await effective_tools_rt.execute(fn_name, parsed_args)
                    res_json = json.dumps(res_dict, ensure_ascii=False)
                    if len(res_json) > MAX_TOOL_RESULT_CHARS:
                        res_json = json.dumps(
                            {
                                "truncated": True,
                                "preview": res_json[: max(256, MAX_TOOL_RESULT_CHARS - 64)],
                            },
                            ensure_ascii=False,
                        )
                    tool_results.append((tc_id, res_json))

                messages.append(
                    {
                        "role": "assistant",
                        "content": None,
                        "tool_calls": normalized_calls,
                    }
                )
                for tc_id, res_json in tool_results:
                    messages.append(
                        {
                            "role": "tool",
                            "tool_call_id": tc_id,
                            "content": res_json,
                        }
                    )
                has_tool_history = True
                continue

            try:
                return _parse_chat_completion_payload(response_json)
            except LLMProviderError as exc:
                if exc.error_code == "invalid_model_output" and round_tools is not None:
                    allow_tools = False
                    fallback_msgs = _flatten_tool_history_for_non_tool_fallback(messages)
                    fallback_json = await _call_once(
                        round_tools=None,
                        allow_stream=False,
                        use_fast_lane=fast_lane,
                        tool_choice=None,
                        override_messages=fallback_msgs,
                    )
                    return _parse_chat_completion_payload(fallback_json)
                if (
                    exc.error_code == "invalid_model_output"
                    and _extract_first_choice_finish_reason(response_json) == "length"
                ):
                    retry_msgs = _flatten_tool_history_for_non_tool_fallback(messages)
                    retry_json = await _call_once(
                        round_tools=None,
                        allow_stream=False,
                        use_fast_lane=False,
                        retry_low=True,
                        tool_choice=None,
                        override_messages=retry_msgs,
                    )
                    return _parse_chat_completion_payload(retry_json)
                raise

        raise LLMProviderError(
            "invalid_model_output",
            "Model không trả về câu trả lời cuối cùng sau giới hạn gọi công cụ.",
        )


async def probe_openai_compatible_connection(
    provider_id: str,
    base_url: str,
    api_key: str | None = None,
    *,
    timeout_seconds: float = 10.0,
    client: httpx.AsyncClient | None = None,
    transport: httpx.AsyncBaseTransport | None = None,
) -> ProbeResult:
    """Verify Groq / OpenRouter / Ollama connectivity via `GET {base_url}/models`."""
    checked_at = datetime.now(UTC).isoformat()
    clean_provider = provider_id.strip().lower()
    label = _PROVIDER_LABELS.get(clean_provider, clean_provider)

    if clean_provider != "ollama" and (not api_key or not api_key.strip()):
        return ProbeResult(
            ok=False,
            status="needs_reauth",
            error_code="invalid_api_key",
            message=f"API key {label} bị thiếu hoặc không hợp lệ.",
            checked_at=checked_at,
        )

    target_url = f"{base_url.strip().rstrip('/')}/models"
    headers = {"Accept": "application/json"}
    if api_key and api_key.strip():
        headers["Authorization"] = f"Bearer {api_key.strip()}"

    started = time.perf_counter()
    try:
        if client is not None:
            response = await client.get(
                target_url,
                headers=headers,
                timeout=httpx.Timeout(timeout_seconds),
            )
        else:
            async with httpx.AsyncClient(
                timeout=httpx.Timeout(timeout_seconds),
                follow_redirects=False,
                transport=transport,
            ) as temp_client:
                response = await temp_client.get(target_url, headers=headers)
    except httpx.TimeoutException:
        return ProbeResult(
            ok=False,
            status="connection_failed",
            error_code="network_error",
            message=f"Kết nối tới {label} bị quá thời gian chờ (timeout).",
            checked_at=checked_at,
        )
    except httpx.RequestError:
        hint = (
            " Hãy mở ứng dụng Ollama trên Windows hoặc chạy `ollama serve`."
            if clean_provider == "ollama"
            else ""
        )
        return ProbeResult(
            ok=False,
            status="connection_failed",
            error_code="network_error",
            message=f"Không thể kết nối tới {label}.{hint}",
            checked_at=checked_at,
        )

    latency_ms = round((time.perf_counter() - started) * 1000.0, 1)

    if response.status_code == 200:
        models: list[str] = []
        seen: set[str] = set()
        try:
            payload = response.json()
            raw_models = payload.get("data") if isinstance(payload, dict) else None
            if isinstance(raw_models, list):
                for item in raw_models:
                    if not isinstance(item, dict):
                        continue
                    raw_id = item.get("id")
                    if isinstance(raw_id, str):
                        clean_id = raw_id.strip()
                        if (
                            clean_id
                            and clean_id not in seen
                            and not _is_non_chat_model(clean_provider, clean_id)
                        ):
                            seen.add(clean_id)
                            models.append(clean_id)
                            if len(models) >= 60:
                                break
        except ValueError:
            models = []

        return ProbeResult(
            ok=True,
            status="configured",
            error_code=None,
            message=f"Đã kết nối thành công tới {label} ({latency_ms} ms, tìm thấy {len(models)} model).",
            checked_at=checked_at,
            available_models=models,
            latency_ms=latency_ms,
        )

    if response.status_code in (401, 403):
        return ProbeResult(
            ok=False,
            status="needs_reauth",
            error_code="invalid_api_key",
            message=f"{label} API key không hợp lệ hoặc đã bị thu hồi.",
            checked_at=checked_at,
            latency_ms=latency_ms,
        )

    if response.status_code == 429:
        return ProbeResult(
            ok=False,
            status="connection_failed",
            error_code="quota_exceeded",
            message=f"{label} API key đã vượt hạn mức (quota/rate limit).",
            checked_at=checked_at,
            latency_ms=latency_ms,
        )

    return ProbeResult(
        ok=False,
        status="connection_failed",
        error_code="network_error",
        message=redact_secret(f"{label} trả về mã lỗi HTTP {response.status_code}.", api_key),
        checked_at=checked_at,
        latency_ms=latency_ms,
    )
