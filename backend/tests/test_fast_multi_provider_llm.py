"""Tests for Multi-Provider Fast Brain (Groq / OpenRouter / Ollama Local / Gemini)
and Low-Latency Pipeline optimizations (Keep-Alive, thinkingBudget=0, Groq Whisper STT).
"""

from __future__ import annotations

import json
from pathlib import Path
from typing import Any

import httpx
import pytest
from fastapi.testclient import TestClient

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
from app.providers.groq_stt import GroqWhisperSTTProvider
from app.providers.local_strategy import LocalAccessStrategy
from app.providers.openai_compatible_llm import (
    OpenAICompatibleLLMProvider,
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
    assert captured_bodies[0]["max_tokens"] == 320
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
    assert captured_bodies[0]["generationConfig"]["maxOutputTokens"] == 320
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
