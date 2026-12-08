"""Cloud TTS BYOK provider adapter & probe (M1 Task 1.3).

Supports HTTPS Cloud TTS endpoints (`openai_tts`, `fish_audio`, `gemini_tts`)
passing API keys strictly via HTTP headers (never in URL query string or logs)
with `SSRFGuard` enforcement.
"""

from __future__ import annotations

import base64
from datetime import UTC, datetime
from typing import Any

import httpx

from app.domain.contracts import AIAccessMode
from app.providers.gemini import ProbeResult, validate_provider_base_url
from app.providers.gpt_sovits_tts import TTSProviderError

CLOUD_TTS_DEFAULT_BASE_URLS: dict[str, str] = {
    "openai_tts": "https://api.openai.com",
    "fish_audio": "https://api.fish.audio",
    "gemini_tts": "https://generativelanguage.googleapis.com",
}

CLOUD_TTS_DEFAULT_MODELS: dict[str, str] = {
    "openai_tts": "gpt-4o-mini-tts",
    "fish_audio": "speech-1.5",
    "gemini_tts": "gemini-2.5-flash-preview-tts",
}


class CloudTTSProvider:
    """Cloud BYOK TTS adapter conforming to `TTSProvider` Protocol."""

    def __init__(
        self,
        *,
        provider_id: str,
        api_key: str,
        model_id: str | None = None,
        base_url: str | None = None,
        timeout_seconds: float = 30.0,
        transport: httpx.AsyncBaseTransport | None = None,
        resolve_dns: bool = True,
    ) -> None:
        if provider_id not in CLOUD_TTS_DEFAULT_BASE_URLS:
            raise TTSProviderError(
                "invalid_config",
                f"Cloud TTS provider '{provider_id}' không được hỗ trợ.",
            )
        if not api_key or not api_key.strip():
            raise TTSProviderError("invalid_api_key", "API key Cloud TTS bị thiếu hoặc rỗng.")

        self.provider_id = provider_id
        self._api_key = api_key.strip()
        self._model_id = (model_id or CLOUD_TTS_DEFAULT_MODELS[provider_id]).strip()
        raw_base = base_url or CLOUD_TTS_DEFAULT_BASE_URLS[provider_id]
        self._base_url = validate_provider_base_url(
            raw_base,
            AIAccessMode.BYOK_DIRECT,
            resolve_dns=resolve_dns,
        )
        self._timeout_seconds = timeout_seconds
        self._transport = transport
        self.mime_type: str = "audio/wav" if provider_id == "gemini_tts" else "audio/mpeg"

    def _build_request(self, text: str, voice_profile_id: str) -> tuple[str, dict[str, str], dict[str, Any]]:
        voice = voice_profile_id.strip() or "alloy"
        if self.provider_id == "openai_tts":
            return (
                f"{self._base_url}/v1/audio/speech",
                {
                    "Authorization": f"Bearer {self._api_key}",
                    "Content-Type": "application/json",
                },
                {
                    "model": self._model_id,
                    "input": text,
                    "voice": voice,
                    "response_format": "mp3",
                },
            )
        if self.provider_id == "fish_audio":
            return (
                f"{self._base_url}/v1/tts",
                {
                    "Authorization": f"Bearer {self._api_key}",
                    "Content-Type": "application/json",
                },
                {
                    "text": text,
                    "reference_id": voice,
                    "format": "mp3",
                },
            )
        # gemini_tts
        return (
            f"{self._base_url}/v1beta/models/{self._model_id}:generateContent",
            {
                "x-goog-api-key": self._api_key,
                "Content-Type": "application/json",
            },
            {
                "contents": [{"role": "user", "parts": [{"text": text}]}],
                "generationConfig": {"responseModalities": ["AUDIO"]},
            },
        )

    async def synthesize(self, text: str, voice_profile_id: str) -> bytes:
        """Synthesize Japanese speech via HTTPS Cloud TTS provider."""
        clean_text = text.strip() if isinstance(text, str) else ""
        if not clean_text:
            raise TTSProviderError("invalid_config", "Nội dung cần đọc TTS không được rỗng.")

        url, headers, body = self._build_request(clean_text, voice_profile_id)
        try:
            async with httpx.AsyncClient(
                timeout=httpx.Timeout(self._timeout_seconds),
                follow_redirects=False,
                transport=self._transport,
            ) as client:
                response = await client.post(url, headers=headers, json=body)
        except httpx.TimeoutException as exc:
            raise TTSProviderError(
                "network_error",
                "Kết nối tới Cloud TTS API bị quá thời gian chờ (timeout).",
            ) from exc
        except httpx.RequestError as exc:
            raise TTSProviderError(
                "network_error",
                "Không thể kết nối mạng tới Cloud TTS API.",
            ) from exc

        if response.status_code in (400, 401, 403):
            raise TTSProviderError(
                "invalid_api_key",
                "Cloud TTS API key không hợp lệ hoặc bị từ chối quyền truy cập.",
            )
        if response.status_code == 429:
            raise TTSProviderError(
                "quota_exceeded",
                "Cloud TTS API key đã vượt hạn mức (quota/rate limit).",
            )
        if response.status_code != 200:
            raise TTSProviderError(
                "network_error",
                f"Cloud TTS API trả về mã lỗi HTTP {response.status_code}.",
            )

        if self.provider_id == "gemini_tts":
            try:
                payload = response.json()
                parts = payload["candidates"][0]["content"]["parts"]
                inline = next(
                    (p["inlineData"] for p in parts if isinstance(p, dict) and "inlineData" in p),
                    None,
                )
                if not inline or not isinstance(inline.get("data"), str):
                    raise ValueError("Missing inlineData")
                if isinstance(inline.get("mimeType"), str) and inline["mimeType"]:
                    self.mime_type = inline["mimeType"]
                return base64.b64decode(inline["data"])
            except Exception as exc:
                raise TTSProviderError(
                    "invalid_audio_output",
                    "Không thể giải mã dữ liệu âm thanh từ Gemini TTS.",
                ) from exc

        if not response.content:
            raise TTSProviderError(
                "invalid_audio_output",
                "Cloud TTS trả về dữ liệu âm thanh rỗng.",
            )
        return response.content


async def probe_cloud_tts_connection(
    *,
    provider_id: str,
    api_key: str,
    model_id: str | None = None,
    base_url: str | None = None,
    timeout_seconds: float = 10.0,
    transport: httpx.AsyncBaseTransport | None = None,
    resolve_dns: bool = True,
) -> ProbeResult:
    """Verify Cloud TTS BYOK credentials using a lightweight HTTPS request."""
    checked_at = datetime.now(UTC).isoformat()
    try:
        provider = CloudTTSProvider(
            provider_id=provider_id,
            api_key=api_key,
            model_id=model_id,
            base_url=base_url,
            timeout_seconds=timeout_seconds,
            transport=transport,
            resolve_dns=resolve_dns,
        )
        await provider.synthesize("こんにちは。", "alloy")
        return ProbeResult(
            ok=True,
            status="configured",
            error_code=None,
            message=f"Đã kết nối thành công tới Cloud TTS ({provider_id}).",
            checked_at=checked_at,
        )
    except TTSProviderError as exc:
        if exc.error_code == "invalid_api_key":
            return ProbeResult(
                ok=False,
                status="needs_reauth",
                error_code="invalid_api_key",
                message=exc.message,
                checked_at=checked_at,
            )
        if exc.error_code == "quota_exceeded":
            return ProbeResult(
                ok=False,
                status="connection_failed",
                error_code="quota_exceeded",
                message=exc.message,
                checked_at=checked_at,
            )
        return ProbeResult(
            ok=False,
            status="connection_failed",
            error_code="network_error",
            message=exc.message,
            checked_at=checked_at,
        )
