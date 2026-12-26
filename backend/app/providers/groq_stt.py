"""Groq Whisper STT provider adapter implementing `STTProvider` (M2/M6 Fast Brain).

Calls `POST {base_url}/audio/transcriptions` using `multipart/form-data` with
`whisper-large-v3-turbo` in RAM only (zero disk writes, buffer cleared in `finally`).
"""

from __future__ import annotations

import asyncio
from typing import Any

import httpx

from app.domain.contracts import (
    MAX_STT_AUDIO_BYTES,
    MAX_STT_DURATION_MS,
    TranscriptResult,
)
from app.providers.gemini_stt import STTProviderError, normalize_audio_mime_type
from app.providers.openai_compatible_llm import GROQ_DEFAULT_BASE_URL, redact_secret
from app.providers.stt_noise_filter import build_stt_context_prompt, filter_whisper_transcript

DEFAULT_GROQ_STT_MODEL = "whisper-large-v3-turbo"
SUPPORTED_GROQ_STT_MODELS: tuple[str, ...] = (
    "whisper-large-v3-turbo",
    "whisper-large-v3",
)

_TRANSIENT_HTTP_STATUSES = frozenset({500, 502, 503, 504})

_MIME_TO_EXT: dict[str, str] = {
    "audio/wav": "wav",
    "audio/x-wav": "wav",
    "audio/webm": "webm",
    "audio/ogg": "ogg",
    "audio/mpeg": "mp3",
    "audio/mp4": "m4a",
}

_WHISPER_LANG_MAP: dict[str, str] = {
    "vietnamese": "vi-VN",
    "vi": "vi-VN",
    "english": "en-US",
    "en": "en-US",
    "japanese": "ja-JP",
    "ja": "ja-JP",
    "korean": "ko-KR",
    "ko": "ko-KR",
    "chinese": "zh-CN",
    "mandarin": "zh-CN",
    "zh": "zh-CN",
    "french": "fr-FR",
    "fr": "fr-FR",
    "german": "de-DE",
    "de": "de-DE",
    "spanish": "es-ES",
    "es": "es-ES",
    "thai": "th-TH",
    "th": "th-TH",
}


def _normalize_whisper_language(raw_lang: Any, fallback: str | None = None) -> str:
    if isinstance(raw_lang, str):
        candidate = raw_lang.strip().lower()
        if candidate in _WHISPER_LANG_MAP:
            return _WHISPER_LANG_MAP[candidate]
        if 2 <= len(candidate) <= 10:
            return raw_lang.strip()
    if isinstance(fallback, str) and 2 <= len(fallback.strip()) <= 10:
        return fallback.strip()
    return "und"


class GroqWhisperSTTProvider:
    """Groq Whisper REST API adapter conforming to `STTProvider` Protocol."""

    provider_id: str = "groq"

    def __init__(
        self,
        *,
        api_key: str,
        model_id: str = DEFAULT_GROQ_STT_MODEL,
        base_url: str = GROQ_DEFAULT_BASE_URL,
        timeout_seconds: float = 20.0,
        max_retries: int = 1,
        client: httpx.AsyncClient | None = None,
        transport: httpx.AsyncBaseTransport | None = None,
    ) -> None:
        if not api_key or not api_key.strip():
            raise STTProviderError("invalid_api_key", "API key Groq bị thiếu hoặc rỗng.")
        self._api_key = api_key.strip()
        self._model_id = model_id.strip() or DEFAULT_GROQ_STT_MODEL
        self._base_url = base_url.strip().rstrip("/")
        self._timeout_seconds = timeout_seconds
        self._max_retries = max(0, max_retries)
        self._client = client
        self._transport = transport

    async def _post_transcription(
        self,
        client: httpx.AsyncClient,
        target_url: str,
        *,
        files: dict[str, Any],
        data: dict[str, str],
    ) -> httpx.Response:
        response: httpx.Response | None = None
        last_error: STTProviderError | None = None

        for attempt in range(self._max_retries + 1):
            try:
                response = await client.post(
                    target_url,
                    headers={
                        "Authorization": f"Bearer {self._api_key}",
                        "Accept": "application/json",
                    },
                    files=files,
                    data=data,
                    timeout=httpx.Timeout(self._timeout_seconds),
                )
            except httpx.TimeoutException:
                last_error = STTProviderError(
                    "network_error",
                    "Kết nối tới Groq Whisper STT bị quá thời gian chờ (timeout).",
                )
            except httpx.RequestError:
                last_error = STTProviderError(
                    "network_error",
                    "Không thể kết nối mạng tới Groq Whisper STT.",
                )
            else:
                if response.status_code in _TRANSIENT_HTTP_STATUSES and attempt < self._max_retries:
                    await asyncio.sleep(0.05 * (attempt + 1))
                    continue
                last_error = None
                break

            if attempt < self._max_retries:
                await asyncio.sleep(0.05 * (attempt + 1))

        if last_error is not None or response is None:
            raise last_error or STTProviderError(
                "network_error",
                "Không thể kết nối tới Groq Whisper STT.",
            )
        return response

    async def transcribe(
        self,
        audio_bytes: bytes,
        *,
        language: str | None = None,
        mime_type: str = "audio/webm",
        duration_ms: int = 0,
    ) -> TranscriptResult:
        """Transcribe audio bytes strictly in RAM via Groq Whisper API."""
        if not audio_bytes:
            raise STTProviderError("empty_audio", "Dữ liệu âm thanh trống.")
        if len(audio_bytes) > MAX_STT_AUDIO_BYTES:
            raise STTProviderError(
                "audio_too_large",
                f"Đoạn âm thanh vượt quá giới hạn {MAX_STT_AUDIO_BYTES // (1024 * 1024)} MB.",
            )
        if duration_ms > MAX_STT_DURATION_MS:
            raise STTProviderError(
                "audio_too_long",
                f"Đoạn âm thanh vượt quá giới hạn {MAX_STT_DURATION_MS // 1000} giây.",
            )

        clean_mime = normalize_audio_mime_type(mime_type)
        ext = _MIME_TO_EXT.get(clean_mime, "webm")
        target_url = f"{self._base_url}/audio/transcriptions"

        data_fields: dict[str, str] = {
            "model": self._model_id,
            "response_format": "verbose_json",
            "temperature": "0",
        }
        short_lang_hint: str | None = None
        if isinstance(language, str) and language.strip():
            short_lang = language.strip().split("-")[0].lower()
            if len(short_lang) == 2:
                data_fields["language"] = short_lang
                short_lang_hint = short_lang
        prompt_hint: str | None = None
        if short_lang_hint is not None:
            prompt_hint = build_stt_context_prompt(short_lang_hint)
            data_fields["prompt"] = prompt_hint

        local_buf = bytearray(audio_bytes)
        try:
            files_payload = {
                "file": (f"speech.{ext}", bytes(local_buf), clean_mime),
            }
            if self._client is not None:
                response = await self._post_transcription(
                    self._client,
                    target_url,
                    files=files_payload,
                    data=data_fields,
                )
            else:
                async with httpx.AsyncClient(
                    timeout=httpx.Timeout(self._timeout_seconds),
                    follow_redirects=False,
                    transport=self._transport,
                ) as temp_client:
                    response = await self._post_transcription(
                        temp_client,
                        target_url,
                        files=files_payload,
                        data=data_fields,
                    )
        finally:
            local_buf.clear()

        if response.status_code in (401, 403):
            raise STTProviderError(
                "invalid_api_key",
                "Groq API key không hợp lệ hoặc bị từ chối quyền truy cập.",
            )
        if response.status_code == 404:
            raise STTProviderError(
                "model_not_found",
                f"Model STT '{self._model_id}' không tồn tại trên Groq.",
            )
        if response.status_code == 429:
            raise STTProviderError(
                "quota_exceeded",
                "Groq API key đã vượt hạn mức (quota/rate limit).",
            )
        if response.status_code != 200:
            raise STTProviderError(
                "network_error",
                redact_secret(
                    f"Groq Whisper STT trả về mã lỗi HTTP {response.status_code}.",
                    self._api_key,
                ),
            )

        try:
            payload = response.json()
        except ValueError as exc:
            raise STTProviderError(
                "invalid_model_output",
                "Phản hồi HTTP từ Groq Whisper STT không phải JSON hợp lệ.",
            ) from exc

        if not isinstance(payload, dict):
            raise STTProviderError(
                "invalid_model_output",
                "Phản hồi từ Groq Whisper STT không đúng định dạng JSON.",
            )

        raw_text = payload.get("text")
        raw_segments = payload.get("segments")
        segments = raw_segments if isinstance(raw_segments, list) else None
        clean_text = filter_whisper_transcript(
            raw_text if isinstance(raw_text, str) else "",
            segments=segments,
            duration_ms=duration_ms,
            prompt_hint=prompt_hint,
        )
        detected_lang = (
            _normalize_whisper_language(payload.get("language"), fallback=language)
            if clean_text
            else "und"
        )

        return TranscriptResult(
            text=clean_text,
            detected_language=detected_lang,
            language_confidence=0.92 if clean_text else 0.0,
            provider="groq",
            duration_ms=max(0, int(duration_ms)),
        )
