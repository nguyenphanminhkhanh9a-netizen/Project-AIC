"""Lightweight fast-lane JSON LLM caller for background memory & contextual proactive tasks.

Design invariants:
- Fail-silent: returns `None` on missing config, missing secret, consent not accepted,
  network/HTTP errors, timeouts, or malformed JSON (never raises to caller; propagates
  only `asyncio.CancelledError`).
- Zero retry on HTTP 429 or timeouts to protect user API quota.
- Single HTTP 400 fallback dropping optional JSON/thinking hints.
- Strict SSRF/loopback validation reusing existing security guards.
- Secrets are read from `CredentialStore`, never logged, and wiped in `finally:`.
"""

from __future__ import annotations

import asyncio
import json
import logging
import re
from collections.abc import Awaitable, Callable
from typing import Any

import httpx

from app.core.credential_store import CredentialStore, CredentialVaultUnavailableError
from app.domain.contracts import AIAccessMode, AICapability
from app.pipeline.security.ssrf_guard import SSRFSecurityError, validate_local_loopback_url
from app.providers.gemini import DEFAULT_GEMINI_BASE_URL, validate_provider_base_url
from app.providers.llm_routing import resolve_llm_execution_plan
from app.providers.openai_compatible_llm import (
    GROQ_DEFAULT_BASE_URL,
    OLLAMA_DEFAULT_BASE_URL,
    OPENROUTER_DEFAULT_BASE_URL,
)
from app.storage.database import DatabaseManager, ensure_db_migrated
from app.storage.repositories import ProviderProfileRecord, ProviderProfileRepository

logger = logging.getLogger("project_aic.providers.lightweight_llm")

FastJsonLlmCaller = Callable[[str, str], Awaitable[dict[str, Any] | None]]

_THINK_BLOCK_RE = re.compile(r"<think>.*?</think>", re.DOTALL | re.IGNORECASE)
_UNCLOSED_THINK_RE = re.compile(r"<think>.*$", re.DOTALL | re.IGNORECASE)
_CODE_FENCE_RE = re.compile(r"^```(?:json)?\s*|\s*```$", re.IGNORECASE)

_PROVIDER_DEFAULT_BASE_URLS: dict[str, str] = {
    "gemini": DEFAULT_GEMINI_BASE_URL,
    "groq": GROQ_DEFAULT_BASE_URL,
    "openrouter": OPENROUTER_DEFAULT_BASE_URL,
    "ollama": OLLAMA_DEFAULT_BASE_URL,
}


def _extract_json_dict(raw_text: str) -> dict[str, Any] | None:
    """Extract a JSON object dict from raw LLM output, stripping thinking tags and fences."""
    if not raw_text:
        return None
    cleaned = _THINK_BLOCK_RE.sub("", raw_text)
    cleaned = _UNCLOSED_THINK_RE.sub("", cleaned).strip()
    if not cleaned:
        return None

    fenced_stripped = _CODE_FENCE_RE.sub("", cleaned).strip()
    for candidate in (fenced_stripped, cleaned):
        if not candidate:
            continue
        try:
            parsed = json.loads(candidate)
            if isinstance(parsed, dict):
                return parsed
        except (json.JSONDecodeError, ValueError):
            pass

    start = fenced_stripped.find("{")
    end = fenced_stripped.rfind("}")
    if start != -1 and end > start:
        try:
            parsed = json.loads(fenced_stripped[start : end + 1])
            if isinstance(parsed, dict):
                return parsed
        except (json.JSONDecodeError, ValueError):
            return None
    return None


def _extract_gemini_text(body: dict[str, Any]) -> str:
    candidates = body.get("candidates")
    if not isinstance(candidates, list) or not candidates:
        return ""
    first = candidates[0]
    if not isinstance(first, dict):
        return ""
    content = first.get("content")
    if not isinstance(content, dict):
        return ""
    parts = content.get("parts")
    if not isinstance(parts, list):
        return ""
    texts: list[str] = []
    for part in parts:
        if isinstance(part, dict) and isinstance(part.get("text"), str):
            texts.append(part["text"])
    return "".join(texts)


def _extract_openai_text(body: dict[str, Any]) -> str:
    choices = body.get("choices")
    if not isinstance(choices, list) or not choices:
        return ""
    first = choices[0]
    if not isinstance(first, dict):
        return ""
    message = first.get("message")
    if not isinstance(message, dict):
        return ""
    content = message.get("content")
    if isinstance(content, str):
        return content
    return ""


async def _load_active_llm_profile(
    db_manager: DatabaseManager,
) -> ProviderProfileRecord | None:
    async with db_manager.get_connection() as conn:
        await ensure_db_migrated(db_manager, conn)
        profiles = await ProviderProfileRepository(conn).list_by_capability(AICapability.LLM.value)
    if not profiles:
        return None
    for profile in profiles:
        extra = profile.extra_config_json or {}
        if extra.get("llm_active") is True:
            return profile
    candidates = [
        p for p in profiles if (p.extra_config_json or {}).get("llm_active") is not False
    ]
    if not candidates:
        return None
    byok_candidates = [
        p for p in candidates if p.access_mode == AIAccessMode.BYOK_DIRECT.value
    ]
    ordered = sorted(
        byok_candidates or candidates,
        key=lambda p: (p.updated_at, 1 if p.profile_id == "llm_gemini_default" else 0),
        reverse=True,
    )
    return ordered[0]


async def _post_json_with_400_fallback(
    client: httpx.AsyncClient,
    url: str,
    headers: dict[str, str],
    primary_payload: dict[str, Any],
    fallback_payload: dict[str, Any] | None,
    *,
    timeout_seconds: float,
) -> dict[str, Any] | None:
    resp = await client.post(
        url,
        headers=headers,
        json=primary_payload,
        timeout=timeout_seconds,
    )
    if resp.status_code == 400 and fallback_payload is not None:
        resp = await client.post(
            url,
            headers=headers,
            json=fallback_payload,
            timeout=timeout_seconds,
        )
    if resp.status_code != 200:
        logger.debug("Lightweight JSON LLM call returned HTTP %s", resp.status_code)
        return None
    data = resp.json()
    return data if isinstance(data, dict) else None


async def invoke_fast_json_llm(
    db_manager: DatabaseManager,
    credential_store: CredentialStore,
    system_prompt: str,
    user_prompt: str,
    *,
    http_client: httpx.AsyncClient | None = None,
    transport: httpx.AsyncBaseTransport | None = None,
    resolve_dns: bool = True,
    max_tokens: int = 320,
    timeout_seconds: float = 8.0,
) -> dict[str, Any] | None:
    """Invoke the active LLM fast lane expecting a single JSON object response."""
    secret = ""
    raw_secret: str | None = None
    try:
        profile = await _load_active_llm_profile(db_manager)
        if profile is None:
            return None

        provider = (profile.provider or "").strip().lower()
        if provider not in _PROVIDER_DEFAULT_BASE_URLS:
            return None

        extra = profile.extra_config_json or {}
        if profile.access_mode == AIAccessMode.BYOK_DIRECT.value and (
            not profile.disclosure_accepted or extra.get("disclosure_accepted") is False
        ):
            return None

        plan = resolve_llm_execution_plan(
            provider=provider,
            model_id=profile.model_id,
            extra_config={**extra, "response_mode": "fast"},
            prompt=user_prompt,
            context=None,
        )
        model_id = plan.effective_model_id.strip()
        if not model_id:
            return None

        raw_base_url = (profile.base_url or _PROVIDER_DEFAULT_BASE_URLS[provider]).strip()
        if provider == "ollama":
            safe_base_url = validate_local_loopback_url(raw_base_url)
        else:
            safe_base_url = validate_provider_base_url(
                raw_base_url,
                AIAccessMode.BYOK_DIRECT,
                resolve_dns=resolve_dns,
            )
            if not profile.credential_ref:
                return None
            raw_secret = credential_store.get(profile.credential_ref)
            if not raw_secret or not raw_secret.strip():
                return None
            secret = raw_secret.strip()

        base = safe_base_url.rstrip("/")
        if provider == "gemini":
            if base.endswith(("/v1beta", "/v1")):
                url = f"{base}/models/{model_id}:generateContent"
            else:
                url = f"{base}/v1beta/models/{model_id}:generateContent"
            headers = {
                "x-goog-api-key": secret,
                "Content-Type": "application/json",
            }
            gen_config: dict[str, Any] = {
                "temperature": 0.2,
                "maxOutputTokens": max_tokens,
                "responseMimeType": "application/json",
            }
            if "gemini-2.5" in model_id.lower():
                gen_config["thinkingConfig"] = {"thinkingBudget": 0}
            primary_payload: dict[str, Any] = {
                "systemInstruction": {"parts": [{"text": system_prompt}]},
                "contents": [{"role": "user", "parts": [{"text": user_prompt}]}],
                "generationConfig": gen_config,
            }
            fallback_payload: dict[str, Any] = {
                "systemInstruction": {"parts": [{"text": system_prompt}]},
                "contents": [{"role": "user", "parts": [{"text": user_prompt}]}],
                "generationConfig": {
                    "temperature": 0.2,
                    "maxOutputTokens": max_tokens,
                },
            }
        else:
            url = f"{base}/chat/completions"
            headers = {"Content-Type": "application/json"}
            if provider != "ollama":
                headers["Authorization"] = f"Bearer {secret}"
            messages = [
                {"role": "system", "content": system_prompt},
                {"role": "user", "content": user_prompt},
            ]
            primary_payload = {
                "model": model_id,
                "messages": messages,
                "temperature": 0.2,
                "max_tokens": max_tokens,
                "response_format": {"type": "json_object"},
            }
            if plan.reasoning_effort_override:
                primary_payload["reasoning_effort"] = plan.reasoning_effort_override
            fallback_payload = {
                "model": model_id,
                "messages": messages,
                "temperature": 0.2,
                "max_tokens": max_tokens,
            }

        use_shared = http_client is not None and transport is None and not http_client.is_closed
        if use_shared and http_client is not None:
            response_json = await _post_json_with_400_fallback(
                http_client,
                url,
                headers,
                primary_payload,
                fallback_payload,
                timeout_seconds=timeout_seconds,
            )
        else:
            async with httpx.AsyncClient(
                follow_redirects=False,
                transport=transport,
                timeout=timeout_seconds,
            ) as temp_client:
                response_json = await _post_json_with_400_fallback(
                    temp_client,
                    url,
                    headers,
                    primary_payload,
                    fallback_payload,
                    timeout_seconds=timeout_seconds,
                )

        if response_json is None:
            return None
        raw_text = (
            _extract_gemini_text(response_json)
            if provider == "gemini"
            else _extract_openai_text(response_json)
        )
        return _extract_json_dict(raw_text)
    except asyncio.CancelledError:
        raise
    except (SSRFSecurityError, CredentialVaultUnavailableError, httpx.HTTPError, OSError, ValueError):
        return None
    except Exception:
        logger.debug("Unexpected error in invoke_fast_json_llm", exc_info=True)
        return None
    finally:
        raw_secret = ""
        secret = ""
