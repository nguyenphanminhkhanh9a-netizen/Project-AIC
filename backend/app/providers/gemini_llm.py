"""Google Gemini LLM provider adapter implementing `LLMProvider` (M1 Task 1.2).

Calls official Gemini REST API `POST {base_url}/v1beta/models/{model_id}:generateContent`
via `httpx.AsyncClient` with `x-goog-api-key` header (never URL query params).
Enforces structured JSON parsing, defensive emotion/intensity normalization,
and bounded retries for transient network/5xx failures without ever leaking raw API keys.
"""

from __future__ import annotations

import asyncio
import json
import math
import re
from collections.abc import Sequence
from typing import Any, Literal

import httpx

from app.core.tool_runtime import (
    MAX_TOOL_CALLS_PER_ROUND,
    MAX_TOOL_RESULT_CHARS,
    MAX_TOOL_ROUNDS,
    ToolDeclaration,
    ToolRuntime,
    active_tool_runtime,
)
from app.domain.actions import ALLOWED_APP_ACTION_TYPES, parse_app_actions
from app.domain.contracts import (
    DEFAULT_OUTPUT_LANGUAGE,
    AssistantTurn,
    EmotionState,
    TTSConfig,
)
from app.domain.songbook import parse_music_action
from app.providers.gemini import DEFAULT_GEMINI_BASE_URL

ALLOWED_EMOTIONS: frozenset[str] = frozenset(
    {"neutral", "happy", "shy", "pout", "comforting"}
)

LLMErrorCode = Literal[
    "invalid_api_key",
    "quota_exceeded",
    "model_not_found",
    "network_error",
    "invalid_model_output",
]

_FENCE_RE = re.compile(r"^```(?:json)?\s*|\s*```$", re.IGNORECASE)
_TRANSIENT_HTTP_STATUSES = frozenset({500, 502, 503, 504})


class LLMProviderError(RuntimeError):
    """Structured error raised by an LLM provider adapter (never contains secrets)."""

    def __init__(self, error_code: LLMErrorCode, message: str) -> None:
        self.error_code = error_code
        self.message = message
        super().__init__(message)


def _strip_markdown_fences(raw_text: str) -> str:
    cleaned = raw_text.strip()
    if cleaned.startswith("```"):
        cleaned = _FENCE_RE.sub("", cleaned).strip()
    return cleaned


def _normalize_emotion(raw_emotion: Any) -> str:
    if not isinstance(raw_emotion, str):
        return "neutral"
    candidate = raw_emotion.strip().lower()
    if candidate in ALLOWED_EMOTIONS:
        return candidate
    return "neutral"


def _normalize_intensity(raw_intensity: Any) -> float:
    if isinstance(raw_intensity, bool):
        return 0.5
    try:
        value = float(raw_intensity)
    except (TypeError, ValueError):
        return 0.5
    if math.isnan(value):  # NaN guard
        return 0.5
    return max(0.0, min(1.0, value))


def _convert_schema_to_gemini(schema: dict[str, Any]) -> dict[str, Any]:
    out: dict[str, Any] = {}
    for key, val in schema.items():
        if key == "type" and isinstance(val, str):
            out[key] = val.upper()
        elif isinstance(val, dict):
            out[key] = _convert_schema_to_gemini(val)
        elif isinstance(val, list):
            out[key] = [
                _convert_schema_to_gemini(item) if isinstance(item, dict) else item
                for item in val
            ]
        else:
            out[key] = val
    return out


def _to_gemini_tools(decls: Sequence[ToolDeclaration]) -> list[dict[str, Any]]:
    return [
        {
            "functionDeclarations": [
                {
                    "name": decl.name,
                    "description": decl.description,
                    "parameters": _convert_schema_to_gemini(decl.parameters),
                }
                for decl in decls
            ]
        }
    ]


def _flatten_gemini_tool_history(
    contents: list[dict[str, Any]],
) -> list[dict[str, Any]]:
    """Strip `functionCall`/`functionResponse` parts while preserving tool results as user text."""
    flattened: list[dict[str, Any]] = []
    summaries: list[str] = []
    for item in contents:
        raw_parts = item.get("parts")
        if not isinstance(raw_parts, list):
            flattened.append(dict(item))
            continue
        kept_parts: list[dict[str, Any]] = []
        for part in raw_parts:
            if not isinstance(part, dict):
                continue
            if "functionCall" in part:
                continue
            if "functionResponse" in part:
                fr = part.get("functionResponse")
                if isinstance(fr, dict):
                    fr_name = str(fr.get("name") or "tool")
                    fr_resp = json.dumps(fr.get("response") or {}, ensure_ascii=False)
                    summaries.append(f"{fr_name}: {fr_resp[:MAX_TOOL_RESULT_CHARS]}")
                continue
            kept_parts.append(part)
        if kept_parts:
            flattened.append({**item, "parts": kept_parts})

    if summaries:
        note = "\n\n[Tool Results]\n" + "\n".join(summaries)[:MAX_TOOL_RESULT_CHARS]
        for idx in range(len(flattened) - 1, -1, -1):
            if flattened[idx].get("role") == "user":
                parts = list(flattened[idx].get("parts") or [])
                parts.append({"text": note.strip()})
                flattened[idx] = {**flattened[idx], "parts": parts}
                break
        else:
            flattened.append({"role": "user", "parts": [{"text": note.strip()}]})
    return flattened


def _extract_gemini_function_call_parts(payload: Any) -> list[dict[str, Any]]:
    if not isinstance(payload, dict):
        return []
    candidates = payload.get("candidates")
    if not isinstance(candidates, list) or not candidates:
        return []
    first = candidates[0]
    if not isinstance(first, dict):
        return []
    content = first.get("content")
    parts = content.get("parts") if isinstance(content, dict) else None
    if not isinstance(parts, list):
        return []
    return [
        p
        for p in parts
        if isinstance(p, dict) and isinstance(p.get("functionCall"), dict)
    ]


def _build_gemini_contents(
    prompt: str,
    context: list[dict[str, Any]] | None,
) -> list[dict[str, Any]]:
    contents: list[dict[str, Any]] = []
    if context:
        for item in context:
            role_raw = str(item.get("role", "user")).strip().lower()
            gemini_role = "model" if role_raw in ("assistant", "model") else "user"
            text_val = item.get("text")
            if isinstance(text_val, str) and text_val.strip():
                contents.append(
                    {
                        "role": gemini_role,
                        "parts": [{"text": text_val}],
                    }
                )
    contents.append(
        {
            "role": "user",
            "parts": [{"text": prompt}],
        }
    )
    return contents


def _parse_gemini_response_json(payload: Any) -> AssistantTurn:
    if not isinstance(payload, dict):
        raise LLMProviderError("invalid_model_output", "Phản hồi từ Gemini không đúng định dạng JSON.")

    candidates = payload.get("candidates")
    if not isinstance(candidates, list) or not candidates:
        raise LLMProviderError("invalid_model_output", "Gemini không trả về nội dung phản hồi.")

    first = candidates[0]
    if not isinstance(first, dict):
        raise LLMProviderError("invalid_model_output", "Cấu trúc candidate từ Gemini không hợp lệ.")

    content = first.get("content")
    parts = content.get("parts") if isinstance(content, dict) else None
    if not isinstance(parts, list) or not parts:
        raise LLMProviderError("invalid_model_output", "Gemini trả về nội dung rỗng.")

    raw_text = ""
    for part in parts:
        if isinstance(part, dict) and isinstance(part.get("text"), str):
            raw_text += part["text"]

    cleaned = _strip_markdown_fences(raw_text)
    if not cleaned:
        raise LLMProviderError("invalid_model_output", "Gemini trả về chuỗi JSON rỗng.")

    try:
        parsed = json.loads(cleaned)
    except json.JSONDecodeError as exc:
        raise LLMProviderError(
            "invalid_model_output",
            "Không thể phân tích JSON có cấu trúc từ phản hồi Gemini.",
        ) from exc

    if not isinstance(parsed, dict):
        raise LLMProviderError("invalid_model_output", "JSON phản hồi từ Gemini phải là object.")

    reply_ja = parsed.get("reply_ja")
    if not isinstance(reply_ja, str) or not reply_ja.strip():
        raise LLMProviderError("invalid_model_output", "Phản hồi Gemini thiếu trường reply_ja.")

    raw_sub_vi = parsed.get("subtitle_vi")
    subtitle_vi = (
        raw_sub_vi.strip()
        if isinstance(raw_sub_vi, str) and raw_sub_vi.strip()
        else reply_ja.strip()
    )

    emotion_label = _normalize_emotion(parsed.get("emotion"))
    intensity = _normalize_intensity(parsed.get("intensity"))
    music_action = parse_music_action(parsed.get("music_action"))
    actions = parse_app_actions(parsed.get("actions"))

    return AssistantTurn(
        text=reply_ja.strip(),
        output_language=DEFAULT_OUTPUT_LANGUAGE,
        subtitle_translations={"vi-VN": subtitle_vi},
        emotion=EmotionState(label=emotion_label, intensity=intensity),
        scene="default",
        animation="speaking",
        effects=[],
        tts=TTSConfig(enabled=False),
        music_action=music_action,
        actions=actions,
    )


class GeminiLLMProvider:
    """Google Gemini REST API adapter conforming to `LLMProvider` Protocol."""

    provider_id: str = "gemini"

    def __init__(
        self,
        *,
        api_key: str,
        model_id: str = "gemini-2.5-flash",
        base_url: str = DEFAULT_GEMINI_BASE_URL,
        timeout_seconds: float = 30.0,
        max_retries: int = 2,
        max_output_tokens: int = 320,
        client: httpx.AsyncClient | None = None,
        transport: httpx.AsyncBaseTransport | None = None,
    ) -> None:
        if not api_key or not api_key.strip():
            raise LLMProviderError("invalid_api_key", "API key Google Gemini bị thiếu hoặc rỗng.")
        self._api_key = api_key.strip()
        self._model_id = model_id
        self._base_url = base_url.strip().rstrip("/")
        self._timeout_seconds = timeout_seconds
        self._max_retries = max(0, max_retries)
        self._max_output_tokens = max_output_tokens
        self._client = client
        self._transport = transport

    async def _send_with_client(
        self,
        client: httpx.AsyncClient,
        target_url: str,
        request_body: dict[str, Any],
        *,
        has_thinking_config: bool,
        stop_on_400: bool = False,
    ) -> httpx.Response:
        response: httpx.Response | None = None
        last_error: LLMProviderError | None = None
        allow_thinking = has_thinking_config

        for attempt in range(self._max_retries + 1):
            payload = request_body
            if not allow_thinking:
                gen_cfg = dict(request_body.get("generationConfig", {}))
                gen_cfg.pop("thinkingConfig", None)
                schema = gen_cfg.get("responseSchema")
                if isinstance(schema, dict) and "propertyOrdering" in schema:
                    schema_copy = dict(schema)
                    schema_copy.pop("propertyOrdering", None)
                    gen_cfg["responseSchema"] = schema_copy
                payload = {**request_body, "generationConfig": gen_cfg}
            try:
                response = await client.post(
                    target_url,
                    headers={
                        "x-goog-api-key": self._api_key,
                        "Content-Type": "application/json",
                        "Accept": "application/json",
                    },
                    json=payload,
                    timeout=httpx.Timeout(self._timeout_seconds),
                )
            except httpx.TimeoutException:
                last_error = LLMProviderError(
                    "network_error",
                    "Kết nối tới Google Gemini API bị quá thời gian chờ (timeout).",
                )
            except httpx.RequestError:
                last_error = LLMProviderError(
                    "network_error",
                    "Không thể kết nối mạng tới Google Gemini API.",
                )
            else:
                if response.status_code == 400 and stop_on_400:
                    last_error = None
                    break
                if response.status_code == 400 and allow_thinking:
                    # Fallback cleanly if model rejects thinkingConfig
                    allow_thinking = False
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
                "Không thể kết nối tới Google Gemini API.",
            )
        return response

    async def _send_stream_with_client(
        self,
        client: httpx.AsyncClient,
        stream_url: str,
        request_body: dict[str, Any],
        on_first_clause: Any,
    ) -> dict[str, Any] | None:
        from app.providers.streaming_turn_parser import IncrementalTurnClauseExtractor

        text_parts: list[str] = []
        fc_parts: list[dict[str, Any]] = []

        for attempt in range(self._max_retries + 1):
            extractor = IncrementalTurnClauseExtractor(on_first_clause)
            text_parts = []
            fc_parts = []
            retry_transient = False

            try:
                async with client.stream(
                    "POST",
                    stream_url,
                    headers={
                        "x-goog-api-key": self._api_key,
                        "Content-Type": "application/json",
                        "Accept": "text/event-stream",
                    },
                    json=request_body,
                    timeout=httpx.Timeout(self._timeout_seconds),
                ) as response:
                    if response.status_code == 400:
                        return None
                    if response.status_code in _TRANSIENT_HTTP_STATUSES and attempt < self._max_retries:
                        retry_transient = True
                    else:
                        if response.status_code in (401, 403):
                            raise LLMProviderError(
                                "invalid_api_key",
                                "Google Gemini API key không hợp lệ hoặc bị từ chối quyền truy cập.",
                            )
                        if response.status_code == 404:
                            raise LLMProviderError(
                                "model_not_found",
                                f"Model '{self._model_id}' không tồn tại hoặc không hỗ trợ streamGenerateContent trên Google Gemini API (HTTP 404).",
                            )
                        if response.status_code == 429:
                            raise LLMProviderError(
                                "quota_exceeded",
                                "Google Gemini API key đã vượt hạn mức (quota/rate limit).",
                            )
                        if response.status_code != 200:
                            raise LLMProviderError(
                                "network_error",
                                f"Google Gemini API trả về mã lỗi HTTP {response.status_code}.",
                            )

                        content_type = (response.headers.get("content-type") or "").lower()
                        if "application/json" in content_type:
                            raw_bytes = await response.aread()
                            try:
                                parsed = json.loads(raw_bytes.decode("utf-8"))
                            except ValueError as exc:
                                raise LLMProviderError(
                                    "invalid_model_output",
                                    "Phản hồi HTTP từ Google Gemini không phải JSON hợp lệ.",
                                ) from exc
                            if isinstance(parsed, dict):
                                return parsed
                            raise LLMProviderError(
                                "invalid_model_output",
                                "Phản hồi HTTP từ Google Gemini không phải JSON hợp lệ.",
                            )

                        async for line in response.aiter_lines():
                            stripped = line.strip()
                            if not stripped or not stripped.startswith("data:"):
                                continue
                            data_str = stripped[5:].strip()
                            if not data_str or data_str == "[DONE]":
                                continue
                            try:
                                chunk = json.loads(data_str)
                            except json.JSONDecodeError:
                                continue
                            if not isinstance(chunk, dict):
                                continue
                            candidates = chunk.get("candidates")
                            if not isinstance(candidates, list) or not candidates:
                                continue
                            first = candidates[0]
                            if not isinstance(first, dict):
                                continue
                            content = first.get("content")
                            parts = content.get("parts") if isinstance(content, dict) else None
                            if not isinstance(parts, list):
                                continue
                            for part in parts:
                                if not isinstance(part, dict):
                                    continue
                                if part.get("thought") is True:
                                    continue
                                if isinstance(part.get("functionCall"), dict):
                                    fc_parts.append(part)
                                    continue
                                piece = part.get("text")
                                if isinstance(piece, str) and piece:
                                    text_parts.append(piece)
                                    if not fc_parts:
                                        extractor.feed(piece)
            except httpx.TimeoutException as exc:
                if not text_parts and not fc_parts and not extractor.fired and attempt < self._max_retries:
                    await asyncio.sleep(0.05 * (attempt + 1))
                    continue
                raise LLMProviderError(
                    "network_error",
                    "Kết nối tới Google Gemini API bị quá thời gian chờ (timeout).",
                ) from exc
            except httpx.RequestError as exc:
                if not text_parts and not fc_parts and not extractor.fired and attempt < self._max_retries:
                    await asyncio.sleep(0.05 * (attempt + 1))
                    continue
                raise LLMProviderError(
                    "network_error",
                    "Không thể kết nối mạng tới Google Gemini API.",
                ) from exc

            if retry_transient:
                await asyncio.sleep(0.05 * (attempt + 1))
                continue
            break

        assembled_parts: list[dict[str, Any]] = list(fc_parts)
        if text_parts:
            assembled_parts.append({"text": "".join(text_parts)})
        elif not assembled_parts:
            assembled_parts.append({"text": ""})
        return {
            "candidates": [
                {
                    "content": {
                        "parts": assembled_parts,
                    }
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
        thinking_budget: int | None = None,
        tool_runtime: ToolRuntime | None = None,
    ) -> AssistantTurn:
        """Call Gemini `:generateContent` / `:streamGenerateContent` and return `AssistantTurn`."""
        from app.providers.streaming_turn_parser import active_first_clause_callback

        if not prompt or not prompt.strip():
            raise ValueError("Prompt must not be empty.")

        target_url = f"{self._base_url}/v1beta/models/{self._model_id}:generateContent"
        stream_url = f"{self._base_url}/v1beta/models/{self._model_id}:streamGenerateContent?alt=sse"
        generation_config: dict[str, Any] = {
            "responseMimeType": "application/json",
            "responseSchema": {
                "type": "OBJECT",
                "properties": {
                    "reply_ja": {"type": "STRING"},
                    "subtitle_vi": {"type": "STRING"},
                    "emotion": {
                        "type": "STRING",
                        "enum": sorted(ALLOWED_EMOTIONS),
                    },
                    "intensity": {"type": "NUMBER"},
                    "music_action": {
                        "type": "OBJECT",
                        "nullable": True,
                        "properties": {
                            "type": {"type": "STRING", "enum": ["play", "stop"]},
                            "song_id": {"type": "STRING", "nullable": True},
                            "trigger": {
                                "type": "STRING",
                                "enum": ["user_request", "comfort_accepted"],
                                "nullable": True,
                            },
                        },
                        "required": ["type"],
                    },
                    "actions": {
                        "type": "ARRAY",
                        "nullable": True,
                        "items": {
                            "type": "OBJECT",
                            "properties": {
                                "type": {
                                    "type": "STRING",
                                    "enum": sorted(ALLOWED_APP_ACTION_TYPES),
                                },
                                "scene_id": {"type": "STRING", "nullable": True},
                                "outfit_id": {"type": "STRING", "nullable": True},
                                "song_id": {"type": "STRING", "nullable": True},
                                "trigger": {
                                    "type": "STRING",
                                    "enum": ["user_request", "comfort_accepted"],
                                    "nullable": True,
                                },
                                "volume": {"type": "NUMBER", "nullable": True},
                                "user_name": {"type": "STRING", "nullable": True},
                                "user_pronoun": {"type": "STRING", "nullable": True},
                                "assistant_pronoun": {"type": "STRING", "nullable": True},
                                "title": {"type": "STRING", "nullable": True},
                                "due_at": {"type": "STRING", "nullable": True},
                                "delay_seconds": {"type": "INTEGER", "nullable": True},
                                "delay_minutes": {"type": "INTEGER", "nullable": True},
                                "repeat_rule": {
                                    "type": "STRING",
                                    "enum": ["none", "daily"],
                                    "nullable": True,
                                },
                                "reminder_id": {"type": "STRING", "nullable": True},
                                "title_query": {"type": "STRING", "nullable": True},
                                "new_title": {"type": "STRING", "nullable": True},
                                "scope": {
                                    "type": "STRING",
                                    "enum": ["completed", "all"],
                                    "nullable": True,
                                },
                            },
                            "required": ["type"],
                        },
                    },
                },
                "propertyOrdering": [
                    "emotion",
                    "intensity",
                    "reply_ja",
                    "subtitle_vi",
                    "music_action",
                    "actions",
                ],
                "required": ["reply_ja", "subtitle_vi", "emotion", "intensity"],
            },
            "temperature": 0.7,
            "maxOutputTokens": self._max_output_tokens,
        }
        model_lower = self._model_id.strip().lower()
        is_gemini_25 = model_lower.startswith("gemini-2.5")
        has_thinking_config = False
        if thinking_budget is not None and is_gemini_25:
            generation_config["thinkingConfig"] = {"thinkingBudget": int(thinking_budget)}
            has_thinking_config = True
        elif model_lower.startswith("gemini-2.5-flash"):
            generation_config["thinkingConfig"] = {"thinkingBudget": 0}
            has_thinking_config = True

        contents: list[dict[str, Any]] = _build_gemini_contents(prompt.strip(), context)
        effective_cb = (
            on_first_clause
            if on_first_clause is not None
            else active_first_clause_callback.get()
        )
        effective_tools_rt = (
            tool_runtime if tool_runtime is not None else active_tool_runtime.get()
        )
        gemini_tools = (
            _to_gemini_tools(effective_tools_rt.declarations)
            if effective_tools_rt is not None and effective_tools_rt.declarations
            else None
        )

        def _make_body(
            use_tools: bool,
            *,
            tool_mode: str = "AUTO",
            override_contents: list[dict[str, Any]] | None = None,
        ) -> dict[str, Any]:
            req_contents = override_contents if override_contents is not None else contents
            if use_tools and gemini_tools:
                gen_cfg = {
                    k: v
                    for k, v in generation_config.items()
                    if k not in ("responseMimeType", "responseSchema")
                }
                body: dict[str, Any] = {
                    "contents": req_contents,
                    "generationConfig": gen_cfg,
                    "tools": gemini_tools,
                    "toolConfig": {"functionCallingConfig": {"mode": tool_mode}},
                }
            else:
                body = {
                    "contents": req_contents,
                    "generationConfig": generation_config,
                }
            if system_instruction and system_instruction.strip():
                body["systemInstruction"] = {
                    "parts": [{"text": system_instruction.strip()}],
                }
            return body

        async def _call_gemini(
            use_tools: bool,
            *,
            allow_stream: bool,
            tool_mode: str = "AUTO",
            override_contents: list[dict[str, Any]] | None = None,
        ) -> tuple[dict[str, Any] | None, int]:
            req_body = _make_body(
                use_tools,
                tool_mode=tool_mode,
                override_contents=override_contents,
            )
            if allow_stream and effective_cb is not None:
                if self._client is not None:
                    s_json = await self._send_stream_with_client(
                        self._client,
                        stream_url,
                        req_body,
                        effective_cb,
                    )
                else:
                    async with httpx.AsyncClient(
                        timeout=httpx.Timeout(self._timeout_seconds),
                        follow_redirects=False,
                        transport=self._transport,
                    ) as client:
                        s_json = await self._send_stream_with_client(
                            client,
                            stream_url,
                            req_body,
                            effective_cb,
                        )
                if s_json is not None:
                    return s_json, 200
                if use_tools:
                    return None, 400
            if self._client is not None:
                response = await self._send_with_client(
                    self._client,
                    target_url,
                    req_body,
                    has_thinking_config=has_thinking_config,
                    stop_on_400=use_tools,
                )
            else:
                async with httpx.AsyncClient(
                    timeout=httpx.Timeout(self._timeout_seconds),
                    follow_redirects=False,
                    transport=self._transport,
                ) as client:
                    response = await self._send_with_client(
                        client,
                        target_url,
                        req_body,
                        has_thinking_config=has_thinking_config,
                        stop_on_400=use_tools,
                    )
            if response.status_code == 400 and use_tools:
                return None, 400
            if response.status_code in (400, 401, 403):
                raise LLMProviderError(
                    "invalid_api_key",
                    "Google Gemini API key không hợp lệ hoặc bị từ chối quyền truy cập.",
                )
            if response.status_code == 404:
                raise LLMProviderError(
                    "model_not_found",
                    f"Model '{self._model_id}' không tồn tại hoặc không hỗ trợ generateContent trên Google Gemini API (HTTP 404). Vui lòng mở tab Cài đặt và chọn một model khả dụng.",
                )
            if response.status_code == 429:
                raise LLMProviderError(
                    "quota_exceeded",
                    "Google Gemini API key đã vượt hạn mức (quota/rate limit).",
                )
            if response.status_code != 200:
                raise LLMProviderError(
                    "network_error",
                    f"Google Gemini API trả về mã lỗi HTTP {response.status_code}.",
                )
            try:
                return response.json(), 200
            except ValueError as exc:
                raise LLMProviderError(
                    "invalid_model_output",
                    "Phản hồi HTTP từ Google Gemini không phải JSON hợp lệ.",
                ) from exc

        if gemini_tools is None or effective_tools_rt is None:
            response_json, _ = await _call_gemini(False, allow_stream=True)
            assert response_json is not None
            return _parse_gemini_response_json(response_json)

        allow_tools = True
        has_tool_history = False
        for round_idx in range(MAX_TOOL_ROUNDS + 1):
            is_final_capped_round = round_idx == MAX_TOOL_ROUNDS
            if allow_tools and not is_final_capped_round:
                use_tools = True
                tool_mode = "AUTO"
            elif allow_tools and is_final_capped_round and has_tool_history:
                use_tools = True
                tool_mode = "NONE"
            else:
                use_tools = False
                tool_mode = "AUTO"

            response_json, status_code = await _call_gemini(
                use_tools,
                allow_stream=True,
                tool_mode=tool_mode,
            )
            if status_code == 400 and use_tools:
                allow_tools = False
                fb_contents = (
                    _flatten_gemini_tool_history(contents) if has_tool_history else contents
                )
                fb_json, _ = await _call_gemini(
                    False,
                    allow_stream=False,
                    override_contents=fb_contents,
                )
                assert fb_json is not None
                return _parse_gemini_response_json(fb_json)

            assert response_json is not None
            can_execute_tools = use_tools and tool_mode != "NONE"
            fc_parts = (
                _extract_gemini_function_call_parts(response_json) if can_execute_tools else []
            )
            if fc_parts:
                bounded_fc = fc_parts[:MAX_TOOL_CALLS_PER_ROUND]
                fn_responses: list[dict[str, Any]] = []
                for part in bounded_fc:
                    fc = part.get("functionCall") or {}
                    fc_name = str(fc.get("name") or "").strip()
                    raw_args = fc.get("args")
                    fc_args = raw_args if isinstance(raw_args, dict) else {}
                    res_dict = await effective_tools_rt.execute(fc_name, fc_args)
                    res_json = json.dumps(res_dict, ensure_ascii=False)
                    if len(res_json) > MAX_TOOL_RESULT_CHARS:
                        res_dict = {"truncated": True, "preview": res_json[:MAX_TOOL_RESULT_CHARS]}
                    fn_responses.append(
                        {
                            "functionResponse": {
                                "name": fc_name,
                                "response": res_dict,
                            }
                        }
                    )
                contents.append({"role": "model", "parts": bounded_fc})
                contents.append({"role": "user", "parts": fn_responses})
                has_tool_history = True
                continue

            try:
                return _parse_gemini_response_json(response_json)
            except LLMProviderError as exc:
                if exc.error_code == "invalid_model_output" and use_tools:
                    allow_tools = False
                    fb_contents = (
                        _flatten_gemini_tool_history(contents) if has_tool_history else contents
                    )
                    fb_json, _ = await _call_gemini(
                        False,
                        allow_stream=False,
                        override_contents=fb_contents,
                    )
                    assert fb_json is not None
                    return _parse_gemini_response_json(fb_json)
                raise

        raise LLMProviderError(
            "invalid_model_output",
            "Google Gemini không trả về câu trả lời cuối cùng sau giới hạn gọi công cụ.",
        )
