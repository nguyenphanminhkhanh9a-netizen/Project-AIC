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
from typing import Any, Literal

import httpx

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
    {
        "neutral",
        "happy",
        "shy",
        "pout",
        "comforting",
        "sad",
        "surprised",
        "thinking",
        "angry",
    }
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
_GEMINI_3_PLUS_RE = re.compile(r"^gemini-(?:[3-9]|\d{2,})(?:\.|-)")
DEFAULT_GEMINI_MAX_OUTPUT_TOKENS = 1536


def _resolve_gemini_max_output_tokens(
    base_max_tokens: int,
    model_id: str,
    *,
    is_deep_lane: bool,
    thinking_budget: int | None,
) -> int:
    model_lower = model_id.strip().lower()
    is_always_thinking = bool(_GEMINI_3_PLUS_RE.match(model_lower)) or model_lower.startswith(
        "gemini-2.5-pro"
    )
    is_thinking_active = is_always_thinking or (
        model_lower.startswith("gemini-2.5")
        and thinking_budget is not None
        and thinking_budget > 0
    )
    if is_thinking_active:
        floor = 3072 if is_deep_lane else 2048
    else:
        floor = 2560 if is_deep_lane else 1536
    return max(base_max_tokens, floor)


def parse_rate_limit_headers(headers: httpx.Headers) -> tuple[float | None, bool]:
    """Extract `(retry_after_seconds, is_daily_exhausted)` from HTTP 429 headers."""
    retry_after: float | None = None
    raw_retry = (headers.get("retry-after") or "").strip()
    if raw_retry:
        try:
            parsed = float(raw_retry)
            if math.isfinite(parsed) and parsed > 0:
                retry_after = min(parsed, 3600.0)
        except ValueError:
            retry_after = None
    remaining_req = (headers.get("x-ratelimit-remaining-requests") or "").strip()
    is_daily_exhausted = remaining_req == "0"
    return retry_after, is_daily_exhausted


class LLMProviderError(RuntimeError):
    """Structured error raised by an LLM provider adapter (never contains secrets)."""

    def __init__(
        self,
        error_code: LLMErrorCode,
        message: str,
        *,
        retry_after_seconds: float | None = None,
        is_daily_exhausted: bool = False,
    ) -> None:
        self.error_code = error_code
        self.message = message
        self.retry_after_seconds = retry_after_seconds
        self.is_daily_exhausted = is_daily_exhausted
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
        max_output_tokens: int = DEFAULT_GEMINI_MAX_OUTPUT_TOKENS,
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

        for attempt in range(self._max_retries + 1):
            extractor = IncrementalTurnClauseExtractor(on_first_clause)
            text_parts = []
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
                            retry_after_s, daily_exhausted = parse_rate_limit_headers(
                                response.headers
                            )
                            raise LLMProviderError(
                                "quota_exceeded",
                                "Google Gemini API key đã vượt hạn mức (quota/rate limit).",
                                retry_after_seconds=retry_after_s,
                                is_daily_exhausted=daily_exhausted,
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
                            raw_err = chunk.get("error")
                            if raw_err:
                                if isinstance(raw_err, dict):
                                    err_parts = [
                                        str(raw_err.get(k)).strip()
                                        for k in ("message", "status", "code")
                                        if raw_err.get(k) is not None and str(raw_err.get(k)).strip()
                                    ]
                                    err_detail = (
                                        " | ".join(err_parts)
                                        if err_parts
                                        else json.dumps(raw_err, ensure_ascii=False)
                                    )
                                else:
                                    err_detail = str(raw_err).strip()
                                safe_detail = (
                                    err_detail.replace(self._api_key, "[REDACTED]")
                                    if self._api_key
                                    else err_detail
                                )
                                lowered_err = safe_detail.lower()
                                if any(
                                    tok in lowered_err
                                    for tok in (
                                        "resource_exhausted",
                                        "quota",
                                        "rate_limit",
                                        "rate limit",
                                        "429",
                                        "too many requests",
                                    )
                                ):
                                    raise LLMProviderError(
                                        "quota_exceeded",
                                        "Google Gemini API key đã vượt hạn mức (quota/rate limit).",
                                    )
                                if "not_found" in lowered_err or "404" in lowered_err:
                                    raise LLMProviderError(
                                        "model_not_found",
                                        f"Model '{self._model_id}' không tồn tại hoặc không hỗ trợ streamGenerateContent trên Google Gemini API (HTTP 404).",
                                    )
                                raise LLMProviderError(
                                    "network_error",
                                    f"Google Gemini trả về lỗi trong luồng phản hồi: {safe_detail[:200]}",
                                )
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
                                piece = part.get("text")
                                if isinstance(piece, str) and piece:
                                    text_parts.append(piece)
                                    extractor.feed(piece)
            except httpx.TimeoutException as exc:
                if not text_parts and not extractor.fired and attempt < self._max_retries:
                    await asyncio.sleep(0.05 * (attempt + 1))
                    continue
                raise LLMProviderError(
                    "network_error",
                    "Kết nối tới Google Gemini API bị quá thời gian chờ (timeout).",
                ) from exc
            except httpx.RequestError as exc:
                if not text_parts and not extractor.fired and attempt < self._max_retries:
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

        return {
            "candidates": [
                {
                    "content": {
                        "parts": [{"text": "".join(text_parts)}],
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
        is_deep_lane: bool = False,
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
                                "track_id": {"type": "STRING", "nullable": True},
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
                                "memory_id": {"type": "STRING", "nullable": True},
                                "query": {"type": "STRING", "nullable": True},
                                "memory_type": {
                                    "type": "STRING",
                                    "enum": ["preference", "fact", "goal", "routine", "relationship"],
                                    "nullable": True,
                                },
                                "content": {"type": "STRING", "nullable": True},
                                "importance": {"type": "NUMBER", "nullable": True},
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
            "maxOutputTokens": _resolve_gemini_max_output_tokens(
                self._max_output_tokens,
                self._model_id,
                is_deep_lane=is_deep_lane,
                thinking_budget=thinking_budget,
            ),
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
        request_body: dict[str, Any] = {
            "contents": contents,
            "generationConfig": generation_config,
        }
        if system_instruction and system_instruction.strip():
            request_body["systemInstruction"] = {
                "parts": [{"text": system_instruction.strip()}],
            }

        if effective_cb is not None:
            if self._client is not None:
                s_json = await self._send_stream_with_client(
                    self._client,
                    stream_url,
                    request_body,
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
                        request_body,
                        effective_cb,
                    )
            if s_json is not None:
                return _parse_gemini_response_json(s_json)

        if self._client is not None:
            response = await self._send_with_client(
                self._client,
                target_url,
                request_body,
                has_thinking_config=has_thinking_config,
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
                    request_body,
                    has_thinking_config=has_thinking_config,
                )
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
            retry_after_s, daily_exhausted = parse_rate_limit_headers(response.headers)
            raise LLMProviderError(
                "quota_exceeded",
                "Google Gemini API key đã vượt hạn mức (quota/rate limit).",
                retry_after_seconds=retry_after_s,
                is_daily_exhausted=daily_exhausted,
            )
        if response.status_code != 200:
            raise LLMProviderError(
                "network_error",
                f"Google Gemini API trả về mã lỗi HTTP {response.status_code}.",
            )
        try:
            response_json = response.json()
        except ValueError as exc:
            raise LLMProviderError(
                "invalid_model_output",
                "Phản hồi HTTP từ Google Gemini không phải JSON hợp lệ.",
            ) from exc
        return _parse_gemini_response_json(response_json)
