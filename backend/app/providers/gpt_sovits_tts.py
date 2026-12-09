"""Local GPT-SoVITS TTS provider adapter & loopback guard (M1 Task 1.3).

Connects strictly to local loopback addresses (`127.0.0.1`, `localhost`, `::1`)
and synthesizes Japanese (`ja`) speech via `POST {base_url}/tts`.
Never connects to LAN or external network hosts in `local` mode.
"""

from __future__ import annotations

from datetime import UTC, datetime
from typing import Any, Literal
from urllib.parse import urlparse

import httpx

from app.pipeline.security.ssrf_guard import SSRFSecurityError
from app.providers.gemini import ProbeResult

DEFAULT_GPT_SOVITS_BASE_URL = "http://127.0.0.1:9880"
_ALLOWED_LOCAL_HOSTS = frozenset({"127.0.0.1", "localhost", "::1"})

TTSErrorCode = Literal[
    "invalid_api_key",
    "quota_exceeded",
    "network_error",
    "invalid_audio_output",
    "invalid_config",
    "local_tts_dependency_missing",
    "voice_pack_missing",
    "voice_pack_integrity_error",
]


class TTSProviderError(RuntimeError):
    """Structured error raised by TTS provider adapters (never contains secrets)."""

    def __init__(self, error_code: TTSErrorCode, message: str) -> None:
        self.error_code = error_code
        self.message = message
        super().__init__(message)


def validate_local_loopback_url(base_url: str) -> str:
    """Strictly validate that a Local TTS URL targets loopback (`127.0.0.1`, `localhost`, `::1`)."""
    if not base_url or not isinstance(base_url, str):
        raise SSRFSecurityError("Local TTS base_url must not be empty.")

    normalized = base_url.strip().rstrip("/")
    parsed = urlparse(normalized)
    scheme = parsed.scheme.lower()
    if scheme not in ("http", "https"):
        raise SSRFSecurityError(
            "Local TTS base_url must use http:// or https:// on loopback."
        )
    if parsed.username or parsed.password:
        raise SSRFSecurityError("Local TTS base_url must not contain embedded credentials.")
    if parsed.query or parsed.fragment:
        raise SSRFSecurityError("Local TTS base_url must not contain query or fragment.")

    hostname = (parsed.hostname or "").strip("[]").lower()
    if hostname not in _ALLOWED_LOCAL_HOSTS:
        raise SSRFSecurityError(
            f"Local TTS host '{hostname}' is prohibited; only loopback "
            "(127.0.0.1, localhost, ::1) is permitted."
        )
    return normalized


class LocalGPTSoVitsTTSProvider:
    """Local GPU GPT-SoVITS HTTP adapter conforming to `TTSProvider` Protocol."""

    provider_id: str = "gpt_sovits"
    mime_type: str = "audio/wav"

    def __init__(
        self,
        *,
        base_url: str = DEFAULT_GPT_SOVITS_BASE_URL,
        ref_audio_path: str = "",
        prompt_text: str = "",
        prompt_lang: str = "ja",
        text_lang: str = "ja",
        media_type: str = "wav",
        timeout_seconds: float = 30.0,
        transport: httpx.AsyncBaseTransport | None = None,
    ) -> None:
        self._base_url = validate_local_loopback_url(base_url)
        self._ref_audio_path = ref_audio_path.strip()
        self._prompt_text = prompt_text.strip()
        self._prompt_lang = prompt_lang.strip() or "ja"
        self._text_lang = text_lang.strip() or "ja"
        self._media_type = media_type.strip() or "wav"
        self._timeout_seconds = timeout_seconds
        self._transport = transport

    async def synthesize(self, text: str, voice_profile_id: str) -> bytes:
        """Synthesize Japanese text via local GPT-SoVITS `POST /tts`."""
        clean_text = text.strip() if isinstance(text, str) else ""
        if not clean_text:
            raise TTSProviderError("invalid_config", "Nội dung cần đọc TTS không được rỗng.")

        payload: dict[str, Any] = {
            "text": clean_text,
            "text_lang": self._text_lang,
            "prompt_lang": self._prompt_lang,
            "media_type": self._media_type,
        }
        if self._ref_audio_path:
            payload["ref_audio_path"] = self._ref_audio_path
        if self._prompt_text:
            payload["prompt_text"] = self._prompt_text
        if voice_profile_id and voice_profile_id.strip():
            payload["voice_profile_id"] = voice_profile_id.strip()

        target_url = f"{self._base_url}/tts"
        try:
            async with httpx.AsyncClient(
                timeout=httpx.Timeout(self._timeout_seconds),
                follow_redirects=False,
                transport=self._transport,
            ) as client:
                response = await client.post(
                    target_url,
                    headers={"Content-Type": "application/json"},
                    json=payload,
                )
        except httpx.TimeoutException as exc:
            raise TTSProviderError(
                "network_error",
                "Local GPT-SoVITS phản hồi quá thời gian chờ (timeout).",
            ) from exc
        except httpx.RequestError as exc:
            raise TTSProviderError(
                "network_error",
                "Không thể kết nối tới Local GPT-SoVITS trên loopback. Hãy kiểm tra server đã bật chưa.",
            ) from exc

        if response.status_code != 200:
            raise TTSProviderError(
                "network_error",
                f"Local GPT-SoVITS trả về mã lỗi HTTP {response.status_code}.",
            )

        audio_bytes = response.content
        if not audio_bytes:
            raise TTSProviderError(
                "invalid_audio_output",
                "Local GPT-SoVITS trả về dữ liệu âm thanh rỗng.",
            )
        return audio_bytes


async def probe_gpt_sovits_connection(
    base_url: str = DEFAULT_GPT_SOVITS_BASE_URL,
    *,
    timeout_seconds: float = 5.0,
    transport: httpx.AsyncBaseTransport | None = None,
) -> ProbeResult:
    """Verify local GPT-SoVITS loopback server reachability."""
    checked_at = datetime.now(UTC).isoformat()
    clean_base = validate_local_loopback_url(base_url)

    try:
        async with httpx.AsyncClient(
            timeout=httpx.Timeout(timeout_seconds),
            follow_redirects=False,
            transport=transport,
        ) as client:
            response = await client.get(clean_base)
    except httpx.TimeoutException:
        return ProbeResult(
            ok=False,
            status="connection_failed",
            error_code="network_error",
            message="Kết nối Local GPT-SoVITS bị timeout.",
            checked_at=checked_at,
        )
    except httpx.RequestError:
        return ProbeResult(
            ok=False,
            status="connection_failed",
            error_code="network_error",
            message="Không thể kết nối tới Local GPT-SoVITS (chưa bật server trên loopback).",
            checked_at=checked_at,
        )

    # Local HTTP server responding with 2xx/404/405 proves loopback service is alive
    if response.status_code < 500:
        return ProbeResult(
            ok=True,
            status="configured",
            error_code=None,
            message=f"Đã kết nối thành công tới Local GPT-SoVITS ({clean_base}).",
            checked_at=checked_at,
        )

    return ProbeResult(
        ok=False,
        status="connection_failed",
        error_code="network_error",
        message=f"Local GPT-SoVITS trả về lỗi HTTP {response.status_code}.",
        checked_at=checked_at,
    )
