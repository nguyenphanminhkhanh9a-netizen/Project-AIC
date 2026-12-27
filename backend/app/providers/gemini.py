"""Google Gemini BYOK connection probe and SSRF base_url guard (M1 Task 1.1).

Strictly passes API keys via HTTP header `x-goog-api-key` (never in URL query string),
validates `base_url` against SSRF / private IP / non-HTTPS attacks, and normalizes
probe errors without ever exposing raw secrets in logs or exception messages.
"""

from __future__ import annotations

import ipaddress
from datetime import UTC, datetime
from typing import Literal
from urllib.parse import urlparse

import httpx
from pydantic import BaseModel, Field

from app.domain.contracts import AIAccessMode
from app.pipeline.security.ssrf_guard import SSRFGuard, SSRFSecurityError
from app.providers.model_health import is_gemini_chat_model

DEFAULT_GEMINI_BASE_URL = "https://generativelanguage.googleapis.com"
SUPPORTED_GEMINI_MODELS: tuple[str, ...] = ("gemini-2.5-flash", "gemini-2.5-pro")

_FORBIDDEN_HOST_SUFFIXES = (".local", ".internal", ".localhost")


class ProbeResult(BaseModel):
    """Normalized result of a lightweight provider connection check."""

    ok: bool
    status: Literal["configured", "connection_failed", "needs_reauth"]
    error_code: Literal["invalid_api_key", "quota_exceeded", "network_error"] | None = None
    message: str
    checked_at: str = Field(default_factory=lambda: datetime.now(UTC).isoformat())
    available_models: list[str] = Field(default_factory=list)
    latency_ms: float | None = None


def validate_provider_base_url(
    base_url: str,
    access_mode: AIAccessMode,
    *,
    ssrf_guard: SSRFGuard | None = None,
    resolve_dns: bool = True,
) -> str:
    """Validate and normalize a provider `base_url` according to `access_mode`."""
    if access_mode != AIAccessMode.BYOK_DIRECT:
        raise SSRFSecurityError(
            f"Base URL validation only permits cloud BYOK_DIRECT mode; got '{access_mode.value}'."
        )

    if not base_url or not isinstance(base_url, str):
        raise SSRFSecurityError("Provider base_url must not be empty.")

    normalized = base_url.strip().rstrip("/")
    parsed = urlparse(normalized)

    if parsed.scheme.lower() != "https":
        raise SSRFSecurityError(
            "Cloud BYOK provider base_url must use HTTPS (plain HTTP is prohibited)."
        )
    if parsed.username or parsed.password:
        raise SSRFSecurityError("Provider base_url must not contain embedded credentials.")
    if parsed.query or parsed.fragment:
        raise SSRFSecurityError("Provider base_url must not contain query parameters or fragments.")

    hostname = parsed.hostname
    if not hostname:
        raise SSRFSecurityError("Provider base_url does not contain a valid hostname.")

    lowered_host = hostname.lower()
    if lowered_host == "localhost" or lowered_host.endswith(_FORBIDDEN_HOST_SUFFIXES):
        raise SSRFSecurityError(
            f"Provider base_url host '{hostname}' is a prohibited local/internal hostname."
        )

    guard = ssrf_guard if ssrf_guard is not None else SSRFGuard(allowed_schemes=("https",))

    clean_host = hostname.strip("[]")
    try:
        ipaddress.ip_address(clean_host)
        is_ip_literal = True
    except ValueError:
        is_ip_literal = False

    if is_ip_literal and not guard.is_safe_ip(clean_host):
        raise SSRFSecurityError(
            f"Provider base_url IP '{clean_host}' is blocked by SSRF policy."
        )

    if resolve_dns:
        guard.validate_url(normalized)

    return normalized


async def probe_gemini_connection(
    api_key: str,
    base_url: str = DEFAULT_GEMINI_BASE_URL,
    *,
    timeout_seconds: float = 10.0,
    transport: httpx.AsyncBaseTransport | None = None,
) -> ProbeResult:
    """Verify a Google Gemini API key via GET /v1beta/models using `x-goog-api-key` header."""
    checked_at = datetime.now(UTC).isoformat()
    if not api_key or not api_key.strip():
        return ProbeResult(
            ok=False,
            status="needs_reauth",
            error_code="invalid_api_key",
            message="API key bị thiếu hoặc không hợp lệ.",
            checked_at=checked_at,
        )

    clean_base = base_url.strip().rstrip("/")
    target_url = f"{clean_base}/v1beta/models"

    try:
        async with httpx.AsyncClient(
            timeout=httpx.Timeout(timeout_seconds),
            follow_redirects=False,
            transport=transport,
        ) as client:
            response = await client.get(
                target_url,
                headers={
                    "x-goog-api-key": api_key,
                    "Accept": "application/json",
                },
            )
    except httpx.TimeoutException:
        return ProbeResult(
            ok=False,
            status="connection_failed",
            error_code="network_error",
            message="Kết nối tới Google Gemini API bị quá thời gian chờ (timeout).",
            checked_at=checked_at,
        )
    except httpx.RequestError:
        return ProbeResult(
            ok=False,
            status="connection_failed",
            error_code="network_error",
            message="Không thể kết nối mạng tới Google Gemini API.",
            checked_at=checked_at,
        )

    if response.status_code == 200:
        models: list[str] = []
        seen_models: set[str] = set()
        try:
            payload = response.json()
            raw_models = payload.get("models") if isinstance(payload, dict) else None
            if isinstance(raw_models, list):
                for item in raw_models:
                    if not isinstance(item, dict):
                        continue
                    raw_name = item.get("name")
                    if not isinstance(raw_name, str) or not raw_name.strip():
                        continue
                    methods = item.get("supportedGenerationMethods")
                    if isinstance(methods, list) and "generateContent" not in methods:
                        continue
                    clean_id = raw_name.strip().removeprefix("models/")
                    if clean_id and clean_id not in seen_models and is_gemini_chat_model(clean_id):
                        seen_models.add(clean_id)
                        models.append(clean_id)
                        if len(models) >= 50:
                            break
        except ValueError:
            models = []

        return ProbeResult(
            ok=True,
            status="configured",
            error_code=None,
            message="Đã kết nối thành công tới Google Gemini API.",
            checked_at=checked_at,
            available_models=models,
        )

    if response.status_code in (400, 401, 403):
        return ProbeResult(
            ok=False,
            status="needs_reauth",
            error_code="invalid_api_key",
            message="Google Gemini API key không hợp lệ hoặc đã bị thu hồi.",
            checked_at=checked_at,
        )

    if response.status_code == 429:
        return ProbeResult(
            ok=False,
            status="connection_failed",
            error_code="quota_exceeded",
            message="Google Gemini API key đã vượt hạn mức (quota/rate limit).",
            checked_at=checked_at,
        )

    return ProbeResult(
        ok=False,
        status="connection_failed",
        error_code="network_error",
        message=f"Google Gemini API trả về mã lỗi HTTP {response.status_code}.",
        checked_at=checked_at,
    )
