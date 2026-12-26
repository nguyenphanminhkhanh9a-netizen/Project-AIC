"""Google Gemini Audio STT provider adapter implementing `STTProvider` (M2 Task 2.1).

Calls official Gemini REST API `POST {base_url}/v1beta/models/{model_id}:generateContent`
with `inlineData` base64 audio and `x-goog-api-key` header (never URL query params).
Enforces hard audio size/duration limits, structured JSON parsing, silence/noise filtering,
and bounded retries without ever leaking raw API keys, audio bytes, or transcripts.
"""

from __future__ import annotations

import asyncio
import base64
import json
import math
import re
from typing import Any, Literal

import httpx

from app.domain.contracts import (
    MAX_STT_AUDIO_BYTES,
    MAX_STT_DURATION_MS,
    TranscriptResult,
)
from app.providers.gemini import DEFAULT_GEMINI_BASE_URL
from app.providers.stt_noise_filter import filter_gemini_transcript

ALLOWED_STT_MIME_TYPES: frozenset[str] = frozenset(
    {
        "audio/wav",
        "audio/x-wav",
        "audio/webm",
        "audio/ogg",
        "audio/mpeg",
        "audio/mp4",
    }
)

STTErrorCode = Literal[
    "invalid_api_key",
    "quota_exceeded",
    "model_not_found",
    "network_error",
    "invalid_model_output",
    "empty_audio",
    "audio_too_large",
    "audio_too_long",
    "unsupported_audio_format",
    "local_stt_not_installed",
]

_FENCE_RE = re.compile(r"^```(?:json)?\s*|\s*```$", re.IGNORECASE)
_TRANSIENT_HTTP_STATUSES = frozenset({500, 502, 503, 504})

DEFAULT_GEMINI_STT_MODEL = "gemini-3.1-flash-lite-preview"
FALLBACK_GEMINI_STT_MODELS: tuple[str, ...] = (
    "gemini-3.1-flash-lite-preview",
    "gemini-3-flash-preview",
)

_STT_SYSTEM_INSTRUCTION = (
    "You are an accurate multilingual Speech-to-Text transcriber supporting Vietnamese (vi-VN), "
    "English (en-US), Japanese (ja-JP), Korean (ko-KR), Chinese (zh-CN), French (fr-FR), "
    "German (de-DE), Spanish (es-ES), Thai (th-TH), and any other spoken language, including "
    "code-switching (e.g. Vietnamese mixed with English song titles or Japanese phrases). "
    "Ignore background music, singing lyrics in background audio, and ambient noise. "
    "Transcribe ONLY the clear foreground human speaker verbatim in the original spoken language(s). "
    "Do NOT translate. Return the accurate primary BCP-47 tag in detected_language. "
    "If the audio contains only silence, background music, ambient noise, keyboard clicks, or "
    "breathing with no meaningful foreground speech, return "
    '{"text": "", "detected_language": "und", "confidence": 0.0}. '
    "Return strictly valid JSON matching the schema."
)


class STTProviderError(RuntimeError):
    """Structured error raised by an STT provider adapter (never contains secrets or audio)."""

    def __init__(self, error_code: STTErrorCode, message: str) -> None:
        self.error_code = error_code
        self.message = message
        super().__init__(message)


def normalize_audio_mime_type(raw_mime: str | None) -> str:
    """Strip codec parameters, lowercase, and validate audio MIME type."""
    if not isinstance(raw_mime, str) or not raw_mime.strip():
        raise STTProviderError(
            "unsupported_audio_format",
            "Thiếu định dạng MIME âm thanh hợp lệ.",
        )
    base_mime = raw_mime.split(";", 1)[0].strip().lower()
    if base_mime not in ALLOWED_STT_MIME_TYPES:
        raise STTProviderError(
            "unsupported_audio_format",
            f"Định dạng âm thanh '{base_mime}' không được hỗ trợ cho STT.",
        )
    return base_mime


def _strip_markdown_fences(raw_text: str) -> str:
    cleaned = raw_text.strip()
    if cleaned.startswith("```"):
        cleaned = _FENCE_RE.sub("", cleaned).strip()
    return cleaned


def _normalize_language(raw_lang: Any, fallback: str | None = None) -> str:
    if isinstance(raw_lang, str):
        candidate = raw_lang.strip()
        if 2 <= len(candidate) <= 10:
            return candidate
    if isinstance(fallback, str) and 2 <= len(fallback.strip()) <= 10:
        return fallback.strip()
    return "und"


def _normalize_confidence(raw_conf: Any) -> float | None:
    if raw_conf is None or isinstance(raw_conf, bool):
        return None
    try:
        value = float(raw_conf)
    except (TypeError, ValueError):
        return None
    if math.isnan(value) or math.isinf(value):
        return None
    return max(0.0, min(1.0, value))


def _parse_stt_response_json(
    payload: Any,
    *,
    duration_ms: int,
    fallback_language: str | None,
) -> TranscriptResult:
    if not isinstance(payload, dict):
        raise STTProviderError(
            "invalid_model_output",
            "Phản hồi STT từ Gemini không đúng định dạng JSON.",
        )

    candidates = payload.get("candidates")
    if not isinstance(candidates, list) or not candidates:
        raise STTProviderError(
            "invalid_model_output",
            "Gemini STT không trả về nội dung nhận diện.",
        )

    first = candidates[0]
    if not isinstance(first, dict):
        raise STTProviderError(
            "invalid_model_output",
            "Cấu trúc candidate STT từ Gemini không hợp lệ.",
        )

    content = first.get("content")
    parts = content.get("parts") if isinstance(content, dict) else None
    if not isinstance(parts, list) or not parts:
        raise STTProviderError(
            "invalid_model_output",
            "Gemini STT trả về nội dung rỗng.",
        )

    raw_text = ""
    for part in parts:
        if isinstance(part, dict) and isinstance(part.get("text"), str):
            raw_text += part["text"]

    cleaned = _strip_markdown_fences(raw_text)
    if not cleaned:
        raise STTProviderError(
            "invalid_model_output",
            "Gemini STT trả về chuỗi JSON rỗng.",
        )

    try:
        parsed = json.loads(cleaned)
    except json.JSONDecodeError as exc:
        raise STTProviderError(
            "invalid_model_output",
            "Không thể phân tích JSON có cấu trúc từ phản hồi Gemini STT.",
        ) from exc

    if not isinstance(parsed, dict):
        raise STTProviderError(
            "invalid_model_output",
            "JSON phản hồi từ Gemini STT phải là object.",
        )

    raw_transcript = parsed.get("text")
    raw_text_str = raw_transcript.strip() if isinstance(raw_transcript, str) else ""
    detected_language = _normalize_language(parsed.get("detected_language"), fallback_language)
    confidence = _normalize_confidence(parsed.get("confidence"))
    text = filter_gemini_transcript(raw_text_str, confidence=confidence, duration_ms=duration_ms)
    if not text:
        detected_language = "und"
        confidence = 0.0

    return TranscriptResult(
        text=text,
        detected_language=detected_language,
        language_confidence=confidence,
        provider="gemini",
        duration_ms=max(0, duration_ms),
    )


class GeminiSTTProvider:
    """Google Gemini Audio STT REST adapter conforming to `STTProvider` Protocol."""

    provider_id: str = "gemini"

    def __init__(
        self,
        *,
        api_key: str,
        model_id: str = DEFAULT_GEMINI_STT_MODEL,
        base_url: str = DEFAULT_GEMINI_BASE_URL,
        timeout_seconds: float = 10.0,
        max_retries: int = 1,
        client: httpx.AsyncClient | None = None,
        transport: httpx.AsyncBaseTransport | None = None,
    ) -> None:
        if not api_key or not api_key.strip():
            raise STTProviderError("invalid_api_key", "API key Google Gemini bị thiếu hoặc rỗng.")
        self._api_key = api_key.strip()
        self._model_id = model_id
        self._base_url = base_url.strip().rstrip("/")
        self._timeout_seconds = timeout_seconds
        self._max_retries = max(0, max_retries)
        self._client = client
        self._transport = transport

    async def _post_with_retries(
        self,
        client: httpx.AsyncClient,
        target_url: str,
        request_body: dict[str, Any],
    ) -> tuple[httpx.Response | None, STTProviderError | None]:
        response: httpx.Response | None = None
        last_error: STTProviderError | None = None
        thinking_fallback_used = False

        for attempt in range(self._max_retries + 1):
            try:
                response = await client.post(
                    target_url,
                    headers={
                        "x-goog-api-key": self._api_key,
                        "Content-Type": "application/json",
                        "Accept": "application/json",
                    },
                    json=request_body,
                    timeout=httpx.Timeout(self._timeout_seconds),
                )
            except httpx.TimeoutException:
                last_error = STTProviderError(
                    "network_error",
                    "Kết nối STT tới Google Gemini API bị quá thời gian chờ (timeout).",
                )
                # Do not retry slow >=10s timeouts so caller can fail over fast.
                if self._timeout_seconds >= 10.0:
                    break
            except httpx.RequestError:
                last_error = STTProviderError(
                    "network_error",
                    "Không thể kết nối mạng tới Google Gemini STT.",
                )
            else:
                if (
                    response.status_code == 400
                    and not thinking_fallback_used
                    and isinstance(request_body.get("generationConfig"), dict)
                    and "thinkingConfig" in request_body["generationConfig"]
                ):
                    body_text = ""
                    try:
                        body_text = response.text.lower()
                    except (UnicodeDecodeError, ValueError, RuntimeError):
                        body_text = ""
                    if "thinking" in body_text or "thinkinglevel" in body_text:
                        request_body["generationConfig"].pop("thinkingConfig", None)
                        thinking_fallback_used = True
                        try:
                            response = await client.post(
                                target_url,
                                headers={
                                    "x-goog-api-key": self._api_key,
                                    "Content-Type": "application/json",
                                    "Accept": "application/json",
                                },
                                json=request_body,
                                timeout=httpx.Timeout(self._timeout_seconds),
                            )
                        except httpx.TimeoutException:
                            return None, STTProviderError(
                                "network_error",
                                "Kết nối STT tới Google Gemini API bị quá thời gian chờ (timeout).",
                            )
                        except httpx.RequestError:
                            return None, STTProviderError(
                                "network_error",
                                "Không thể kết nối mạng tới Google Gemini STT.",
                            )
                if (
                    response.status_code in _TRANSIENT_HTTP_STATUSES
                    and attempt < self._max_retries
                ):
                    await asyncio.sleep(0.05 * (attempt + 1))
                    continue
                last_error = None
                break

            if attempt < self._max_retries:
                await asyncio.sleep(0.05 * (attempt + 1))

        return response, last_error

    async def transcribe(
        self,
        audio_data: bytes,
        language: str | None = None,
        *,
        mime_type: str = "audio/webm",
        duration_ms: int = 0,
    ) -> TranscriptResult:
        """Transcribe raw audio bytes via Gemini `:generateContent` inlineData."""
        if not audio_data:
            raise STTProviderError("empty_audio", "Dữ liệu âm thanh đầu vào đang rỗng.")
        if len(audio_data) > MAX_STT_AUDIO_BYTES:
            raise STTProviderError(
                "audio_too_large",
                f"Đoạn âm thanh vượt quá giới hạn tối đa {MAX_STT_AUDIO_BYTES // (1024 * 1024)} MB.",
            )
        if duration_ms < 0 or duration_ms > MAX_STT_DURATION_MS:
            raise STTProviderError(
                "audio_too_long",
                f"Thời lượng đoạn nói vượt quá giới hạn tối đa {MAX_STT_DURATION_MS // 1000} giây.",
            )

        normalized_mime = normalize_audio_mime_type(mime_type)
        b64_audio = base64.b64encode(audio_data).decode("ascii")

        hint = (
            f"Preferred language hint: {language.strip()}."
            if isinstance(language, str) and language.strip()
            else (
                "Auto-detect the foreground speaker's language (including code-switching across "
                "Vietnamese, English, Japanese, Korean, Chinese, or any other language) and "
                "return its BCP-47 tag."
            )
        )

        generation_config: dict[str, Any] = {
            "responseMimeType": "application/json",
            "responseSchema": {
                "type": "OBJECT",
                "properties": {
                    "text": {"type": "STRING"},
                    "detected_language": {"type": "STRING"},
                    "confidence": {"type": "NUMBER"},
                },
                "required": ["text", "detected_language", "confidence"],
            },
            "temperature": 0.0,
        }
        if self._model_id.startswith("gemini-3"):
            generation_config["thinkingConfig"] = {"thinkingLevel": "minimal"}

        target_url = f"{self._base_url}/v1beta/models/{self._model_id}:generateContent"
        request_body: dict[str, Any] = {
            "systemInstruction": {
                "parts": [{"text": _STT_SYSTEM_INSTRUCTION}],
            },
            "contents": [
                {
                    "role": "user",
                    "parts": [
                        {
                            "text": (
                                f"Transcribe the speech in this audio clip accurately. {hint} "
                                "If there is no speech, return empty text."
                            ),
                        },
                        {
                            "inlineData": {
                                "mimeType": normalized_mime,
                                "data": b64_audio,
                            },
                        },
                    ],
                }
            ],
            "generationConfig": generation_config,
        }

        response: httpx.Response | None = None
        last_error: STTProviderError | None = None

        try:
            if self._client is not None:
                response, last_error = await self._post_with_retries(
                    self._client,
                    target_url,
                    request_body,
                )
            else:
                async with httpx.AsyncClient(
                    timeout=httpx.Timeout(self._timeout_seconds),
                    follow_redirects=False,
                    transport=self._transport,
                ) as temp_client:
                    response, last_error = await self._post_with_retries(
                        temp_client,
                        target_url,
                        request_body,
                    )
        finally:
            b64_audio = ""
            request_body.clear()

        if last_error is not None or response is None:
            raise last_error or STTProviderError(
                "network_error",
                "Không thể kết nối tới Google Gemini STT.",
            )

        if response.status_code in (401, 403):
            raise STTProviderError(
                "invalid_api_key",
                "Google Gemini API key không hợp lệ hoặc bị từ chối quyền truy cập STT.",
            )
        if response.status_code == 400:
            body_text = ""
            try:
                body_text = response.text.lower()
            except (UnicodeDecodeError, ValueError, RuntimeError):
                body_text = ""
            if "api_key_invalid" in body_text or "api key not valid" in body_text:
                raise STTProviderError(
                    "invalid_api_key",
                    "Google Gemini API key không hợp lệ hoặc bị từ chối quyền truy cập STT.",
                )
            raise STTProviderError(
                "unsupported_audio_format",
                "Google Gemini STT từ chối dữ liệu âm thanh (HTTP 400).",
            )
        if response.status_code == 404:
            raise STTProviderError(
                "model_not_found",
                f"Model '{self._model_id}' không tồn tại hoặc không hỗ trợ nhận diện âm thanh trên Google Gemini API (HTTP 404).",
            )
        if response.status_code == 429:
            raise STTProviderError(
                "quota_exceeded",
                "Google Gemini API key đã vượt hạn mức (quota/rate limit) cho STT.",
            )
        if response.status_code != 200:
            raise STTProviderError(
                "network_error",
                f"Google Gemini STT trả về mã lỗi HTTP {response.status_code}.",
            )

        try:
            response_json = response.json()
        except ValueError as exc:
            raise STTProviderError(
                "invalid_model_output",
                "Phản hồi HTTP từ Google Gemini STT không phải JSON hợp lệ.",
            ) from exc

        return _parse_stt_response_json(
            response_json,
            duration_ms=duration_ms,
            fallback_language=language,
        )
