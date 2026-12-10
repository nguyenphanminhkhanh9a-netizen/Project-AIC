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
from datetime import UTC, datetime
from typing import Any

import httpx

from app.domain.contracts import (
    DEFAULT_OUTPUT_LANGUAGE,
    AssistantTurn,
    EmotionState,
    TTSConfig,
)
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
    "qwen/qwen3-32b",
    "llama-3.1-8b-instant",
)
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
_TRANSIENT_HTTP_STATUSES = frozenset({500, 502, 503, 504})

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

    return {
        "reply_ja": reply_ja,
        "subtitle_vi": subtitle_vi,
        "emotion": emotion,
        "intensity": intensity,
    }


def _build_openai_messages(
    prompt: str,
    context: list[dict[str, Any]] | None,
    system_instruction: str | None,
) -> list[dict[str, str]]:
    messages: list[dict[str, str]] = []
    json_contract = (
        "Output ONLY a valid JSON object with keys: "
        '"reply_ja" (Japanese speech), '
        '"subtitle_vi" (natural Vietnamese subtitle), '
        f'"emotion" (one of {sorted(ALLOWED_EMOTIONS)}), '
        '"intensity" (float 0.0 to 1.0). '
        "Do not output any extra text outside JSON."
    )
    if system_instruction and system_instruction.strip():
        messages.append(
            {
                "role": "system",
                "content": f"{system_instruction.strip()}\n\n{json_contract}",
            }
        )
    else:
        messages.append({"role": "system", "content": json_contract})

    if context:
        for item in context:
            role_raw = str(item.get("role", "user")).strip().lower()
            oai_role = "assistant" if role_raw in ("assistant", "model") else "user"
            text_val = item.get("text")
            if isinstance(text_val, str) and text_val.strip():
                messages.append({"role": oai_role, "content": text_val})

    messages.append({"role": "user", "content": prompt})
    return messages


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

    normalized = parse_openai_compatible_json(raw_content)
    return AssistantTurn(
        text=normalized["reply_ja"],
        output_language=DEFAULT_OUTPUT_LANGUAGE,
        subtitle_translations={"vi-VN": normalized["subtitle_vi"]},
        emotion=EmotionState(label=normalized["emotion"], intensity=normalized["intensity"]),
        scene="default",
        animation="speaking",
        effects=[],
        tts=TTSConfig(enabled=False),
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
        messages: list[dict[str, str]],
        *,
        include_optional_flags: bool,
    ) -> dict[str, Any]:
        body: dict[str, Any] = {
            "model": self._model_id,
            "messages": messages,
            "max_tokens": self._max_tokens,
            "temperature": self._temperature,
        }
        if include_optional_flags:
            body["response_format"] = {"type": "json_object"}
            if "qwen3" in self._model_id.lower():
                body["reasoning_effort"] = "none"
        if self.provider_id == "ollama":
            body["keep_alive"] = self._ollama_keep_alive
        return body

    async def _send_with_client(
        self,
        client: httpx.AsyncClient,
        target_url: str,
        headers: dict[str, str],
        messages: list[dict[str, str]],
    ) -> httpx.Response:
        include_optional = True
        response: httpx.Response | None = None
        last_error: LLMProviderError | None = None
        label = _PROVIDER_LABELS.get(self.provider_id, self.provider_id)

        for attempt in range(self._max_retries + 1):
            body = self._build_request_body(messages, include_optional_flags=include_optional)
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

    async def generate_turn(
        self,
        prompt: str,
        context: list[dict[str, Any]] | None = None,
        system_instruction: str | None = None,
    ) -> AssistantTurn:
        """Call `{base_url}/chat/completions` and return a normalized `AssistantTurn`."""
        if not prompt or not prompt.strip():
            raise ValueError("Prompt must not be empty.")

        target_url = f"{self._base_url}/chat/completions"
        headers = self._build_headers()
        messages = _build_openai_messages(prompt.strip(), context, system_instruction)

        if self._client is not None:
            response = await self._send_with_client(self._client, target_url, headers, messages)
        else:
            async with httpx.AsyncClient(
                timeout=httpx.Timeout(self._timeout_seconds),
                follow_redirects=False,
                transport=self._transport,
            ) as temp_client:
                response = await self._send_with_client(temp_client, target_url, headers, messages)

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
            response_json = response.json()
        except ValueError as exc:
            raise LLMProviderError(
                "invalid_model_output",
                f"Phản hồi HTTP từ {label} không phải JSON hợp lệ.",
            ) from exc

        return _parse_chat_completion_payload(response_json)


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
                        if clean_id and clean_id not in seen:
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
