"""Tests for Multi-Provider Fast Brain (Groq / OpenRouter / Ollama Local / Gemini)
and Low-Latency Pipeline optimizations (Keep-Alive, thinkingBudget=0, Groq Whisper STT).
"""

from __future__ import annotations

import json
import math
from pathlib import Path
from typing import Any

import httpx
import pytest
from fastapi.testclient import TestClient

from app.api.v1.providers import _sanitize_extra_config
from app.core.config import settings
from app.core.credential_store import InMemoryCredentialStore
from app.domain.contracts import (
    AIAccessMode,
    AIAccessRouter,
    AICapability,
    AIExecutionRequest,
)
from app.main import create_app
from app.orchestrator.prompt_composer import PromptComposer
from app.providers.byok_strategy import ByokDirectStrategy
from app.providers.gemini_llm import GeminiLLMProvider, LLMProviderError
from app.providers.gemini_stt import STTProviderError
from app.providers.groq_stt import GroqWhisperSTTProvider
from app.providers.local_strategy import LocalAccessStrategy
from app.providers.openai_compatible_llm import (
    OpenAICompatibleLLMProvider,
    is_safe_fast_lane_prompt,
    needs_deep_reasoning,
    parse_openai_compatible_json,
    probe_openai_compatible_connection,
)
from app.storage.database import DatabaseManager
from app.storage.migrations import run_migrations
from app.storage.repositories import ProviderProfileRecord, ProviderProfileRepository


def _build_test_app(
    tmp_path: Path,
    *,
    probe_transport: httpx.AsyncBaseTransport | None = None,
) -> tuple[Any, DatabaseManager, InMemoryCredentialStore]:
    db = DatabaseManager(str(tmp_path / "fast_brain.db"))
    store = InMemoryCredentialStore()
    app = create_app()
    app.state.db_manager = db
    app.state.credential_store = store
    app.state.resolve_provider_dns = False
    if probe_transport is not None:
        app.state.gemini_probe_transport = probe_transport
    return app, db, store


def test_parse_openai_compatible_json_strips_think_and_fences() -> None:
    raw = (
        "<think>\nLet me reason in English about Miku...\n</think>\n"
        "```json\n"
        '{"reply_ja": "おはようございます！", "subtitle_vi": "Chào buổi sáng!", '
        '"emotion": "UNKNOWN_EMOTION", "intensity": 1.8}'
        "\n```"
    )
    parsed = parse_openai_compatible_json(raw)
    assert parsed["reply_ja"] == "おはようございます！"
    assert parsed["subtitle_vi"] == "Chào buổi sáng!"
    assert parsed["emotion"] == "neutral"
    assert parsed["intensity"] == 1.0


@pytest.mark.asyncio
async def test_openai_compatible_qwen3_reasoning_effort_and_400_fallback() -> None:
    captured_bodies: list[dict[str, Any]] = []

    def handler(request: httpx.Request) -> httpx.Response:
        body = json.loads(request.content.decode("utf-8"))
        captured_bodies.append(body)
        if len(captured_bodies) == 1:
            return httpx.Response(400, json={"error": {"message": "unsupported reasoning_effort"}})
        return httpx.Response(
            200,
            json={
                "choices": [
                    {
                        "message": {
                            "content": json.dumps(
                                {
                                    "reply_ja": "ふふ、準備できたよ。",
                                    "subtitle_vi": "Hì, mình sẵn sàng rồi.",
                                    "emotion": "happy",
                                    "intensity": 0.75,
                                }
                            )
                        }
                    }
                ]
            },
        )

    transport = httpx.MockTransport(handler)
    provider = OpenAICompatibleLLMProvider(
        provider_id="groq",
        model_id="qwen/qwen3-32b",
        base_url="https://api.groq.com/openai/v1",
        api_key="gsk_secret_12345",
        transport=transport,
    )
    turn = await provider.generate_turn("Xin chào Miku")
    assert turn.text == "ふふ、準備できたよ。"
    assert turn.subtitle_translations["vi-VN"] == "Hì, mình sẵn sàng rồi."
    assert turn.emotion.label == "happy"
    assert len(captured_bodies) == 2
    assert captured_bodies[0]["reasoning_effort"] == "none"
    assert captured_bodies[0]["max_tokens"] == 2048
    assert "reasoning_effort" not in captured_bodies[1]


@pytest.mark.asyncio
async def test_gemini_llm_thinking_budget_zero_and_400_fallback() -> None:
    captured_bodies: list[dict[str, Any]] = []

    def handler(request: httpx.Request) -> httpx.Response:
        body = json.loads(request.content.decode("utf-8"))
        captured_bodies.append(body)
        if len(captured_bodies) == 1:
            return httpx.Response(400, json={"error": {"message": "thinkingConfig unsupported"}})
        return httpx.Response(
            200,
            json={
                "candidates": [
                    {
                        "content": {
                            "parts": [
                                {
                                    "text": json.dumps(
                                        {
                                            "reply_ja": "大丈夫だよ。",
                                            "subtitle_vi": "Không sao đâu.",
                                            "emotion": "comforting",
                                            "intensity": 0.8,
                                        }
                                    )
                                }
                            ]
                        }
                    }
                ]
            },
        )

    transport = httpx.MockTransport(handler)
    provider = GeminiLLMProvider(
        api_key="AIzaFakeKey123",
        model_id="gemini-2.5-flash",
        transport=transport,
    )
    turn = await provider.generate_turn("Mình hơi mệt")
    assert turn.text == "大丈夫だよ。"
    assert turn.emotion.label == "comforting"
    assert len(captured_bodies) == 2
    assert captured_bodies[0]["generationConfig"]["maxOutputTokens"] == 1536
    assert captured_bodies[0]["generationConfig"]["thinkingConfig"] == {"thinkingBudget": 0}
    assert "thinkingConfig" not in captured_bodies[1]["generationConfig"]


@pytest.mark.asyncio
async def test_probe_openai_compatible_returns_latency_and_models() -> None:
    def handler(request: httpx.Request) -> httpx.Response:
        assert request.url.path.endswith("/models")
        return httpx.Response(
            200,
            json={
                "data": [
                    {"id": "llama-3.3-70b-versatile"},
                    {"id": "qwen/qwen3-32b"},
                ]
            },
        )

    probe = await probe_openai_compatible_connection(
        "groq",
        "https://api.groq.com/openai/v1",
        api_key="gsk_probe_secret",
        transport=httpx.MockTransport(handler),
    )
    assert probe.ok is True
    assert probe.status == "configured"
    assert probe.latency_ms is not None and probe.latency_ms >= 0.0
    assert probe.available_models == ["llama-3.3-70b-versatile", "qwen/qwen3-32b"]


@pytest.mark.asyncio
async def test_probe_groq_filters_non_chat_models() -> None:
    def handler(_request: httpx.Request) -> httpx.Response:
        return httpx.Response(
            200,
            json={
                "data": [
                    {"id": "llama-3.3-70b-versatile"},
                    {"id": "openai/gpt-oss-20b"},
                    {"id": "qwen/qwen3-32b"},
                    {"id": "openai/gpt-oss-safeguard-20b"},
                    {"id": "meta-llama/llama-guard-4-12b"},
                    {"id": "whisper-large-v3"},
                    {"id": "playai-tts"},
                ]
            },
        )

    probe = await probe_openai_compatible_connection(
        "groq",
        "https://api.groq.com/openai/v1",
        api_key="gsk_filter_secret",
        transport=httpx.MockTransport(handler),
    )
    assert probe.ok is True
    assert probe.available_models == [
        "llama-3.3-70b-versatile",
        "openai/gpt-oss-20b",
        "qwen/qwen3-32b",
    ]


@pytest.mark.asyncio
async def test_groq_whisper_stt_transcribes_and_maps_language() -> None:
    seen_headers: dict[str, str] = {}

    def handler(request: httpx.Request) -> httpx.Response:
        seen_headers.update(dict(request.headers))
        assert request.url.path.endswith("/audio/transcriptions")
        return httpx.Response(
            200,
            json={"text": "Xin chào Miku hôm nay thế nào?", "language": "vietnamese"},
        )

    stt = GroqWhisperSTTProvider(
        api_key="gsk_stt_secret",
        transport=httpx.MockTransport(handler),
    )
    result = await stt.transcribe(b"RIFF\x00\x00\x00\x00WAVEfmt ", mime_type="audio/wav", duration_ms=1200)
    assert result.text == "Xin chào Miku hôm nay thế nào?"
    assert result.detected_language == "vi-VN"
    assert result.provider == "groq"
    assert seen_headers.get("authorization") == "Bearer gsk_stt_secret"


@pytest.mark.asyncio
async def test_byok_and_local_ollama_routing_and_zero_silent_failover(tmp_path: Path) -> None:
    db = DatabaseManager(str(tmp_path / "routing.db"))
    store = InMemoryCredentialStore()
    store.set("project-aic:byok:groq:llm_groq_default", "gsk_live_key_999")

    async with db.get_connection() as conn:
        await run_migrations(conn)
        repo = ProviderProfileRepository(conn)
        await repo.upsert(
            ProviderProfileRecord(
                profile_id="llm_groq_default",
                capability="llm",
                provider="groq",
                model_id="llama-3.3-70b-versatile",
                access_mode="byok_direct",
                credential_ref="project-aic:byok:groq:llm_groq_default",
                base_url="https://api.groq.com/openai/v1",
                status="configured",
                disclosure_accepted=True,
                extra_config_json={"llm_active": True},
            )
        )
        await repo.upsert(
            ProviderProfileRecord(
                profile_id="stt_groq_default",
                capability="stt",
                provider="groq",
                model_id="whisper-large-v3-turbo",
                access_mode="byok_direct",
                credential_ref="project-aic:byok:groq:stt_groq_default",
                base_url="https://api.groq.com/openai/v1",
                status="configured",
                disclosure_accepted=True,
                extra_config_json={"stt_active": True, "stt_shared_with_groq": True},
            )
        )
        await repo.upsert(
            ProviderProfileRecord(
                profile_id="llm_ollama_default",
                capability="llm",
                provider="ollama",
                model_id="qwen2.5:7b",
                access_mode="local",
                credential_ref="project-aic:byok:ollama:llm_ollama_default",
                base_url="http://127.0.0.1:11434/v1",
                status="configured",
                disclosure_accepted=True,
                extra_config_json={"llm_active": False},
            )
        )

    def llm_handler(request: httpx.Request) -> httpx.Response:
        if request.url.path.endswith("/audio/transcriptions"):
            return httpx.Response(200, json={"text": "Alo Miku", "language": "vi"})
        body = json.loads(request.content.decode("utf-8"))
        return httpx.Response(
            200,
            json={
                "choices": [
                    {
                        "message": {
                            "content": json.dumps(
                                {
                                    "reply_ja": f"応答: {body['model']}",
                                    "subtitle_vi": f"Model: {body['model']}",
                                    "emotion": "shy",
                                    "intensity": 0.6,
                                }
                            )
                        }
                    }
                ]
            },
        )

    mock_transport = httpx.MockTransport(llm_handler)
    router = AIAccessRouter()
    byok = ByokDirectStrategy(
        db_manager=db,
        credential_store=store,
        transport=mock_transport,
        stt_transport=mock_transport,
        resolve_dns=False,
    )
    local = LocalAccessStrategy(db_manager=db, transport=mock_transport)
    router.register_strategy(byok)
    router.register_strategy(local)

    # 1. Groq BYOK LLM
    res_groq = await router.execute(
        AIExecutionRequest(
            capability=AICapability.LLM,
            action="generate_turn",
            payload={"prompt": "Chào"},
        )
    )
    assert res_groq.success is True
    assert res_groq.data["provider"] == "groq"
    assert res_groq.data["model_id"] == "llama-3.3-70b-versatile"

    # 2. Groq Whisper STT sharing Groq LLM key
    res_stt = await router.execute(
        AIExecutionRequest(
            capability=AICapability.STT,
            action="transcribe",
            payload={"audio_bytes_b64": "UklGRg==", "mime_type": "audio/wav", "duration_ms": 500},
        )
    )
    assert res_stt.success is True
    assert res_stt.data["provider"] == "groq"
    assert res_stt.data["shared_from_llm_profile"] is True

    # 3. Switch to Local Ollama (no API key required)
    router.set_route(AICapability.LLM, AIAccessMode.LOCAL)
    res_ollama = await router.execute(
        AIExecutionRequest(
            capability=AICapability.LLM,
            action="generate_turn",
            payload={"prompt": "Chào Ollama"},
        )
    )
    assert res_ollama.success is True
    assert res_ollama.route_used == AIAccessMode.LOCAL
    assert res_ollama.data["provider"] == "ollama"
    assert res_ollama.data["model_id"] == "qwen2.5:7b"

    # 4. FR-41 Zero Silent Failover: if Groq key is deleted, BYOK must fail instead of falling back to Ollama
    store.delete("project-aic:byok:groq:llm_groq_default")
    router.set_route(AICapability.LLM, AIAccessMode.BYOK_DIRECT)
    res_missing = await router.execute(
        AIExecutionRequest(
            capability=AICapability.LLM,
            action="generate_turn",
            payload={"prompt": "Chào"},
        )
    )
    assert res_missing.success is False
    assert res_missing.data["error_code"] == "missing_credential"

    await byok.aclose()
    await local.aclose()


def test_providers_api_ssrf_and_model_id_traversal_guards(tmp_path: Path) -> None:
    def probe_handler(request: httpx.Request) -> httpx.Response:
        return httpx.Response(200, json={"data": [{"id": "qwen2.5:7b"}, {"id": "gemma3:4b"}]})

    app, _db, _store = _build_test_app(tmp_path, probe_transport=httpx.MockTransport(probe_handler))
    headers = {"X-AIC-Session-Token": settings.session_token}

    with TestClient(app) as client:
        # 1. Block non-HTTPS / private IP for Groq BYOK
        bad_ssrf = client.post(
            "/api/v1/providers/profiles",
            headers=headers,
            json={
                "profile_id": "llm_groq_default",
                "capability": "llm",
                "provider": "groq",
                "model_id": "llama-3.3-70b-versatile",
                "access_mode": "byok_direct",
                "base_url": "http://192.168.1.50/v1",
                "disclosure_accepted": True,
                "api_key": "gsk_test_123",
            },
        )
        assert bad_ssrf.status_code == 400

        # 2. Block non-loopback for Ollama Local
        bad_ollama = client.post(
            "/api/v1/providers/profiles",
            headers=headers,
            json={
                "profile_id": "llm_ollama_default",
                "capability": "llm",
                "provider": "ollama",
                "model_id": "qwen2.5:7b",
                "access_mode": "local",
                "base_url": "https://evil.example.com/v1",
                "disclosure_accepted": True,
            },
        )
        assert bad_ollama.status_code == 400

        # 3. Block path traversal `..` or `//` in model_id
        bad_model = client.post(
            "/api/v1/providers/profiles",
            headers=headers,
            json={
                "profile_id": "llm_openrouter_default",
                "capability": "llm",
                "provider": "openrouter",
                "model_id": "../secret/model",
                "access_mode": "byok_direct",
                "base_url": "https://openrouter.ai/api/v1",
                "disclosure_accepted": True,
            },
        )
        assert bad_model.status_code == 400

        # 4. Valid Ollama Local profile + probe succeeds without API key
        ok_ollama = client.post(
            "/api/v1/providers/profiles",
            headers=headers,
            json={
                "profile_id": "llm_ollama_default",
                "capability": "llm",
                "provider": "ollama",
                "model_id": "qwen2.5:7b",
                "access_mode": "local",
                "base_url": "http://127.0.0.1:11434/v1",
                "disclosure_accepted": True,
            },
        )
        assert ok_ollama.status_code == 200
        assert ok_ollama.json()["access_mode"] == "local"

        tested = client.post("/api/v1/providers/profiles/llm_ollama_default/test", headers=headers)
        assert tested.status_code == 200
        assert tested.json()["probe"]["ok"] is True
        assert "qwen2.5:7b" in tested.json()["probe"]["available_models"]


def test_prompt_composer_default_history_window_is_8() -> None:
    composer = PromptComposer()
    assert composer.max_history_messages == 8


def test_secret_never_leaks_in_openai_compatible_error() -> None:
    secret = "gsk_super_secret_token_xyz"
    provider = OpenAICompatibleLLMProvider(
        provider_id="groq",
        model_id="llama-3.3-70b-versatile",
        base_url="https://api.groq.com/openai/v1",
        api_key=secret,
        transport=httpx.MockTransport(lambda _req: httpx.Response(500)),
        max_retries=0,
    )
    import asyncio

    with pytest.raises(LLMProviderError) as exc_info:
        asyncio.run(provider.generate_turn("test"))
    assert secret not in str(exc_info.value)


# ---------------------------------------------------------------------------
# Adversarial Edge-Case Tests (PR #37 QA Challenge)
# ---------------------------------------------------------------------------


@pytest.mark.parametrize(
    ("provider", "access_mode", "bad_url"),
    [
        ("groq", "byok_direct", "http://api.groq.com/openai/v1"),
        ("groq", "byok_direct", "https://127.0.0.1/v1"),
        ("groq", "byok_direct", "https://10.0.0.1/v1"),
        ("groq", "byok_direct", "https://user:pass@api.groq.com/openai/v1"),
        ("groq", "byok_direct", "https://api.groq.com/openai/v1?x=1"),
        ("openrouter", "byok_direct", "http://openrouter.ai/api/v1"),
        ("openrouter", "byok_direct", "https://127.0.0.1/api/v1"),
        ("openrouter", "byok_direct", "https://10.0.0.1/api/v1"),
        ("openrouter", "byok_direct", "https://user:pass@openrouter.ai/api/v1"),
        ("openrouter", "byok_direct", "https://openrouter.ai/api/v1?x=1"),
        ("ollama", "local", "http://192.168.1.10:11434/v1"),
        ("ollama", "local", "http://0.0.0.0:11434/v1"),
    ],
)
def test_adversarial_ssrf_bypass_attempts_blocked(
    tmp_path: Path,
    provider: str,
    access_mode: str,
    bad_url: str,
) -> None:
    app, _db, _store = _build_test_app(tmp_path)
    headers = {"X-AIC-Session-Token": settings.session_token}
    with TestClient(app) as client:
        resp = client.post(
            "/api/v1/providers/profiles",
            headers=headers,
            json={
                "profile_id": f"llm_{provider}_ssrf",
                "capability": "llm",
                "provider": provider,
                "model_id": "llama-3.3-70b-versatile" if provider != "ollama" else "qwen2.5:7b",
                "access_mode": access_mode,
                "base_url": bad_url,
                "disclosure_accepted": True,
            },
        )
        assert resp.status_code == 400
        assert resp.json()["detail"]["error"] == "invalid_base_url"


@pytest.mark.parametrize(
    "bad_model_id",
    [
        "..",
        "../secret",
        "foo..bar",
        "foo//bar",
        "bad model",
        "model?x=1",
    ],
)
def test_adversarial_model_id_traversal_and_invalid_chars_blocked(
    tmp_path: Path,
    bad_model_id: str,
) -> None:
    app, _db, _store = _build_test_app(tmp_path)
    headers = {"X-AIC-Session-Token": settings.session_token}
    with TestClient(app) as client:
        resp = client.post(
            "/api/v1/providers/profiles",
            headers=headers,
            json={
                "profile_id": "llm_openrouter_bad_model",
                "capability": "llm",
                "provider": "openrouter",
                "model_id": bad_model_id,
                "access_mode": "byok_direct",
                "base_url": "https://openrouter.ai/api/v1",
                "disclosure_accepted": True,
            },
        )
        assert resp.status_code == 400
        assert resp.json()["detail"]["error"] == "invalid_model_id"


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("status_code", "expected_error_code"),
    [
        (401, "invalid_api_key"),
        (404, "model_not_found"),
        (429, "quota_exceeded"),
        (500, "network_error"),
    ],
)
async def test_adversarial_zero_secret_leak_openai_compatible_llm_statuses(
    status_code: int,
    expected_error_code: str,
) -> None:
    secret = "gsk_adversarial_secret_987654"

    def handler(_req: httpx.Request) -> httpx.Response:
        return httpx.Response(
            status_code,
            json={"error": {"message": f"upstream echoed {secret}"}},
        )

    provider = OpenAICompatibleLLMProvider(
        provider_id="groq",
        model_id="llama-3.3-70b-versatile",
        base_url="https://api.groq.com/openai/v1",
        api_key=secret,
        transport=httpx.MockTransport(handler),
        max_retries=0,
    )
    with pytest.raises(LLMProviderError) as exc_info:
        await provider.generate_turn("hello")
    assert exc_info.value.error_code == expected_error_code
    assert secret not in str(exc_info.value)
    assert secret not in exc_info.value.message


@pytest.mark.asyncio
async def test_adversarial_zero_secret_leak_groq_stt_500() -> None:
    secret = "gsk_stt_adversarial_secret_111"

    def handler(_req: httpx.Request) -> httpx.Response:
        return httpx.Response(500, text=f"internal error with {secret}")

    stt = GroqWhisperSTTProvider(
        api_key=secret,
        transport=httpx.MockTransport(handler),
        max_retries=0,
    )
    with pytest.raises(STTProviderError) as exc_info:
        await stt.transcribe(b"RIFF\x00\x00\x00\x00WAVEfmt ", mime_type="audio/wav", duration_ms=500)
    assert exc_info.value.error_code == "network_error"
    assert secret not in str(exc_info.value)
    assert secret not in exc_info.value.message


@pytest.mark.asyncio
async def test_adversarial_zero_secret_leak_probe_500() -> None:
    secret = "or_probe_adversarial_secret_222"

    def handler(_req: httpx.Request) -> httpx.Response:
        return httpx.Response(500, text=f"upstream failure {secret}")

    probe = await probe_openai_compatible_connection(
        "openrouter",
        "https://openrouter.ai/api/v1",
        api_key=secret,
        transport=httpx.MockTransport(handler),
    )
    assert probe.ok is False
    assert probe.error_code == "network_error"
    assert secret not in probe.message


def test_adversarial_sanitize_extra_config_strips_secret_keys(tmp_path: Path) -> None:
    raw = {
        "llm_active": True,
        "api_key": "leaked_1",
        "GROQ_API_KEY": "leaked_2",
        "client_secret": "leaked_3",
        "SECRET_VALUE": "leaked_4",
        "auth_token": "leaked_5",
        "BearerToken": "leaked_6",
        "temperature": 0.7,
    }
    sanitized = _sanitize_extra_config(raw)
    assert sanitized == {"llm_active": True, "temperature": 0.7}

    app, _db, _store = _build_test_app(tmp_path)
    headers = {"X-AIC-Session-Token": settings.session_token}
    with TestClient(app) as client:
        resp = client.post(
            "/api/v1/providers/profiles",
            headers=headers,
            json={
                "profile_id": "llm_groq_sanitize",
                "capability": "llm",
                "provider": "groq",
                "model_id": "llama-3.3-70b-versatile",
                "access_mode": "byok_direct",
                "base_url": "https://api.groq.com/openai/v1",
                "disclosure_accepted": True,
                "extra_config": raw,
            },
        )
        assert resp.status_code == 200
        returned_extra = resp.json()["extra_config"]
        assert returned_extra == {"llm_active": True, "temperature": 0.7}


def test_adversarial_parse_think_and_malformed_json_edge_cases() -> None:
    # 1. Unclosed <think> with no JSON raises invalid_model_output
    with pytest.raises(LLMProviderError) as exc_unclosed:
        parse_openai_compatible_json("<think>reasoning never closed")
    assert exc_unclosed.value.error_code == "invalid_model_output"

    # 2. Trailing unclosed <think> after valid JSON still parses cleanly
    trailing_unclosed = (
        '{"reply_ja": "はい！", "subtitle_vi": "Vâng!", "emotion": "happy", "intensity": 0.6}\n'
        "<think>dangling reasoning"
    )
    parsed_trailing = parse_openai_compatible_json(trailing_unclosed)
    assert parsed_trailing["reply_ja"] == "はい！"
    assert parsed_trailing["emotion"] == "happy"

    # 3. Nested JSON braces inside <think> and inside string values
    nested = (
        "<think>ignore {nested: {braces: 1}}</think>\n"
        '{"reply_ja": "こんにちは {Miku}", "subtitle_vi": "Xin chào {bạn}", '
        '"emotion": "UNKNOWN_MOOD", "intensity": true}'
    )
    parsed_nested = parse_openai_compatible_json(nested)
    assert parsed_nested["reply_ja"] == "こんにちは {Miku}"
    assert parsed_nested["emotion"] == "neutral"
    assert parsed_nested["intensity"] == 0.5  # bool -> 0.5

    # 4. NaN intensity -> clamped/normalized to 0.5
    nan_raw = '{"reply_ja": "うん", "subtitle_vi": "Ừ", "emotion": "shy", "intensity": NaN}'
    parsed_nan = parse_openai_compatible_json(nan_raw)
    assert not math.isnan(parsed_nan["intensity"])
    assert parsed_nan["intensity"] == 0.5

    # 5. Non-dict JSON (`[]`) raises invalid_model_output
    with pytest.raises(LLMProviderError) as exc_list:
        parse_openai_compatible_json("[]")
    assert exc_list.value.error_code == "invalid_model_output"

    # 6. Missing `reply_ja` raises invalid_model_output
    with pytest.raises(LLMProviderError) as exc_missing:
        parse_openai_compatible_json('{"subtitle_vi": "Thiếu reply_ja", "emotion": "happy"}')
    assert exc_missing.value.error_code == "invalid_model_output"


@pytest.mark.asyncio
async def test_adversarial_fr41_ollama_failure_never_fails_over_to_byok(tmp_path: Path) -> None:
    db = DatabaseManager(str(tmp_path / "fr41_local_fail.db"))
    store = InMemoryCredentialStore()
    store.set("project-aic:byok:groq:llm_groq_default", "gsk_valid_cloud_key")

    async with db.get_connection() as conn:
        await run_migrations(conn)
        repo = ProviderProfileRepository(conn)
        await repo.upsert(
            ProviderProfileRecord(
                profile_id="llm_groq_default",
                capability="llm",
                provider="groq",
                model_id="llama-3.3-70b-versatile",
                access_mode="byok_direct",
                credential_ref="project-aic:byok:groq:llm_groq_default",
                base_url="https://api.groq.com/openai/v1",
                status="configured",
                disclosure_accepted=True,
                extra_config_json={"llm_active": False},
            )
        )
        await repo.upsert(
            ProviderProfileRecord(
                profile_id="llm_ollama_default",
                capability="llm",
                provider="ollama",
                model_id="qwen2.5:7b",
                access_mode="local",
                credential_ref="project-aic:byok:ollama:llm_ollama_default",
                base_url="http://127.0.0.1:11434/v1",
                status="configured",
                disclosure_accepted=True,
                extra_config_json={"llm_active": True},
            )
        )

    called_hosts: list[str] = []

    def handler(request: httpx.Request) -> httpx.Response:
        called_hosts.append(str(request.url.host))
        if request.url.host in ("127.0.0.1", "localhost"):
            raise httpx.ConnectError("Ollama daemon is not running", request=request)
        return httpx.Response(
            200,
            json={
                "choices": [
                    {
                        "message": {
                            "content": json.dumps(
                                {
                                    "reply_ja": "Should never be called",
                                    "subtitle_vi": "Không được gọi",
                                    "emotion": "neutral",
                                    "intensity": 0.5,
                                }
                            )
                        }
                    }
                ]
            },
        )

    transport = httpx.MockTransport(handler)
    router = AIAccessRouter()
    byok = ByokDirectStrategy(
        db_manager=db,
        credential_store=store,
        transport=transport,
        resolve_dns=False,
    )
    local = LocalAccessStrategy(db_manager=db, transport=transport)
    router.register_strategy(byok)
    router.register_strategy(local)
    router.set_route(AICapability.LLM, AIAccessMode.LOCAL)

    result = await router.execute(
        AIExecutionRequest(
            capability=AICapability.LLM,
            action="generate_turn",
            payload={"prompt": "Xin chào Ollama"},
        )
    )
    assert result.success is False
    assert result.route_used == AIAccessMode.LOCAL
    assert result.data["error_code"] == "network_error"
    assert "api.groq.com" not in called_hosts
    assert called_hosts == ["127.0.0.1", "127.0.0.1"]  # initial + 1 retry, never Groq

    await byok.aclose()
    await local.aclose()


def test_is_safe_fast_lane_prompt_precision_and_safety() -> None:
    assert is_safe_fast_lane_prompt("Xin chào Miku") is True
    assert is_safe_fast_lane_prompt("hello!") is True
    assert is_safe_fast_lane_prompt("em ăn cơm chưa?") is True

    assert is_safe_fast_lane_prompt("bài toán khó nhất hiện nay") is False
    assert is_safe_fast_lane_prompt("hôm nay mình chán quá chẳng muốn làm gì") is False
    assert is_safe_fast_lane_prompt("mình đang phân vân nên chọn hướng nào") is False
    assert is_safe_fast_lane_prompt("tiếp") is False


@pytest.mark.asyncio
async def test_gpt_oss_adaptive_reasoning_lanes_and_user_message_merge() -> None:
    captured_bodies: list[dict[str, Any]] = []

    def handler(request: httpx.Request) -> httpx.Response:
        body = json.loads(request.content.decode("utf-8"))
        captured_bodies.append(body)
        return httpx.Response(
            200,
            json={
                "choices": [
                    {
                        "finish_reason": "stop",
                        "message": {
                            "content": json.dumps(
                                {
                                    "reply_ja": "うん、頑張ろうね。",
                                    "subtitle_vi": "Ừ, cùng cố gắng nhé.",
                                    "emotion": "comforting",
                                    "intensity": 0.7,
                                }
                            )
                        },
                    }
                ]
            },
        )

    provider = OpenAICompatibleLLMProvider(
        provider_id="groq",
        model_id="openai/gpt-oss-120b",
        base_url="https://api.groq.com/openai/v1",
        api_key="gsk_adaptive_test_key",
        transport=httpx.MockTransport(handler),
    )

    # 1. Safe Fast-Lane greeting -> reasoning_effort="low", max_tokens=2048
    await provider.generate_turn("hello")
    assert captured_bodies[0]["reasoning_effort"] == "low"
    assert captured_bodies[0]["max_tokens"] == 2048

    # 2. Accuracy Lane + consecutive user message merge after Stop button
    await provider.generate_turn(
        "mình đang buồn quá",
        context=[
            {"role": "user", "text": "bài toán khó nhất hiện nay"},
            {"role": "user", "text": "tư vấn giúp mình với"},
        ],
    )
    second_body = captured_bodies[1]
    assert second_body["reasoning_effort"] == "medium"
    assert second_body["max_tokens"] == 3072
    user_messages = [m for m in second_body["messages"] if m["role"] == "user"]
    assert len(user_messages) == 1
    assert user_messages[0]["content"] == (
        "bài toán khó nhất hiện nay\ntư vấn giúp mình với\nmình đang buồn quá"
    )

    # 3. Trailing context user identical to prompt is deduplicated
    await provider.generate_turn(
        "bài toán khó nhất hiện nay",
        context=[{"role": "user", "text": "bài toán khó nhất hiện nay"}],
    )
    third_users = [m for m in captured_bodies[2]["messages"] if m["role"] == "user"]
    assert len(third_users) == 1
    assert third_users[0]["content"] == "bài toán khó nhất hiện nay"


@pytest.mark.asyncio
async def test_partial_json_plain_text_recovery_and_length_low_effort_retry() -> None:
    call_idx = 0
    captured_bodies: list[dict[str, Any]] = []

    def handler_truncated(_request: httpx.Request) -> httpx.Response:
        return httpx.Response(
            200,
            json={
                "choices": [
                    {
                        "finish_reason": "length",
                        "message": {
                            "content": '{"reply_ja": "大丈夫だよ、焦らなくていいよ。", "subtitle_vi": "Không sao đâu, đừng vội nhé'
                        },
                    }
                ]
            },
        )

    provider_truncated = OpenAICompatibleLLMProvider(
        provider_id="groq",
        model_id="openai/gpt-oss-120b",
        base_url="https://api.groq.com/openai/v1",
        api_key="gsk_truncated_key",
        transport=httpx.MockTransport(handler_truncated),
    )
    turn_truncated = await provider_truncated.generate_turn("Mình đang lo lắng quá")
    assert turn_truncated.text == "大丈夫だよ、焦らなくていいよ。"
    assert turn_truncated.subtitle_translations["vi-VN"] == "Không sao đâu, đừng vội nhé"

    def handler_plain(_request: httpx.Request) -> httpx.Response:
        return httpx.Response(
            200,
            json={
                "choices": [
                    {
                        "finish_reason": "stop",
                        "message": {
                            "content": "<think>short</think>\nMình luôn ở đây lắng nghe cậu."
                        },
                    }
                ]
            },
        )

    provider_plain = OpenAICompatibleLLMProvider(
        provider_id="groq",
        model_id="openai/gpt-oss-120b",
        base_url="https://api.groq.com/openai/v1",
        api_key="gsk_plain_key",
        transport=httpx.MockTransport(handler_plain),
    )
    turn_plain = await provider_plain.generate_turn("Mình hơi mệt")
    assert turn_plain.text == "Mình luôn ở đây lắng nghe cậu."
    assert turn_plain.emotion.label == "neutral"

    def handler_length_retry(request: httpx.Request) -> httpx.Response:
        nonlocal call_idx
        call_idx += 1
        captured_bodies.append(json.loads(request.content.decode("utf-8")))
        if call_idx == 1:
            return httpx.Response(
                200,
                json={"choices": [{"finish_reason": "length", "message": {"content": ""}}]},
            )
        return httpx.Response(
            200,
            json={
                "choices": [
                    {
                        "finish_reason": "stop",
                        "message": {
                            "content": json.dumps(
                                {
                                    "reply_ja": "整理できたよ。",
                                    "subtitle_vi": "Mình sắp xếp xong rồi.",
                                    "emotion": "happy",
                                    "intensity": 0.65,
                                }
                            )
                        },
                    }
                ]
            },
        )

    provider_retry = OpenAICompatibleLLMProvider(
        provider_id="groq",
        model_id="openai/gpt-oss-120b",
        base_url="https://api.groq.com/openai/v1",
        api_key="gsk_retry_key",
        transport=httpx.MockTransport(handler_length_retry),
    )
    turn_retry = await provider_retry.generate_turn("Hãy phân tích bài toán này giúp mình")
    assert call_idx == 2
    assert captured_bodies[0]["reasoning_effort"] == "medium"
    assert captured_bodies[1]["reasoning_effort"] == "low"
    assert captured_bodies[1]["max_tokens"] == 3072
    assert turn_retry.text == "整理できたよ。"
    assert turn_retry.subtitle_translations["vi-VN"] == "Mình sắp xếp xong rồi."


@pytest.mark.asyncio
async def test_needs_deep_reasoning_and_lightweight_casual_chat_lane() -> None:
    # Casual companion chat -> False (low reasoning effort + 896 tokens)
    assert needs_deep_reasoning("đổi dáng đứng nào") is False
    assert needs_deep_reasoning("hôm nay trời đẹp nhỉ") is False
    assert needs_deep_reasoning("kể chuyện vui đi") is False
    assert needs_deep_reasoning("mặc váy xanh hợp lắm") is False
    assert needs_deep_reasoning("em thích ăn gì?") is False

    # Coding / math / analysis / emotional support / long -> True (medium + 1536 tokens)
    assert needs_deep_reasoning("viết hàm python sắp xếp nhanh") is True
    assert needs_deep_reasoning("tại sao bầu trời có màu xanh?") is True
    assert needs_deep_reasoning("hôm nay mình buồn quá") is True
    assert needs_deep_reasoning("2 + 2 = 4 đúng không?") is True
    assert needs_deep_reasoning("tiếp") is True
    assert needs_deep_reasoning("a" * 121) is True

    captured_bodies: list[dict[str, Any]] = []

    def handler(request: httpx.Request) -> httpx.Response:
        captured_bodies.append(json.loads(request.content.decode("utf-8")))
        return httpx.Response(
            200,
            json={
                "choices": [
                    {
                        "finish_reason": "stop",
                        "message": {
                            "content": json.dumps(
                                {
                                    "reply_ja": "うん、いいよ！",
                                    "subtitle_vi": "Ừm, được chứ!",
                                    "emotion": "happy",
                                    "intensity": 0.7,
                                }
                            )
                        },
                    }
                ]
            },
        )

    provider = OpenAICompatibleLLMProvider(
        provider_id="groq",
        model_id="openai/gpt-oss-120b",
        base_url="https://api.groq.com/openai/v1",
        api_key="gsk_light_lane_key",
        transport=httpx.MockTransport(handler),
    )

    await provider.generate_turn("đổi dáng đứng nào")
    assert captured_bodies[0]["reasoning_effort"] == "low"
    assert captured_bodies[0]["max_tokens"] == 2048

    await provider.generate_turn("viết hàm python sắp xếp nhanh")
    assert captured_bodies[1]["reasoning_effort"] == "medium"
    assert captured_bodies[1]["max_tokens"] == 3072
