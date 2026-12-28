"""Tests for PR #103: live model discovery, tier ranking, cooldown registry & dynamic failover."""

from __future__ import annotations

import json
from pathlib import Path
from typing import Any

import httpx
import pytest
from fastapi.testclient import TestClient

from app.core.credential_store import InMemoryCredentialStore
from app.core.session_hub import SessionHub
from app.domain.contracts import (
    AIAccessMode,
    AIAccessRouter,
    AICapability,
    AIExecutionRequest,
    AIExecutionResult,
)
from app.domain.events import EventType
from app.main import create_app
from app.orchestrator.conversation_orchestrator import ConversationOrchestrator
from app.providers.byok_strategy import ByokDirectStrategy
from app.providers.gemini import probe_gemini_connection
from app.providers.gemini_llm import GeminiLLMProvider, LLMProviderError
from app.providers.model_health import (
    ModelHealthRegistry,
    classify_chat_model_tier,
    pick_auto_paired_models,
    rank_chat_models,
)
from app.storage.database import DatabaseManager
from app.storage.migrations import run_migrations
from app.storage.repositories import (
    CharacterRecord,
    CharacterRepository,
    ConversationRecord,
    ConversationRepository,
    ProviderProfileRecord,
    ProviderProfileRepository,
)


def _repo_characters_dir() -> Path:
    return Path(__file__).resolve().parents[1] / "app" / "resources" / "characters"


def _groq_ok_response(reply_ja: str = "こんにちは。", subtitle_vi: str = "Chào anh.") -> httpx.Response:
    return httpx.Response(
        200,
        json={
            "choices": [
                {
                    "finish_reason": "stop",
                    "message": {
                        "content": json.dumps(
                            {
                                "emotion": "happy",
                                "intensity": 0.6,
                                "reply_ja": reply_ja,
                                "subtitle_vi": subtitle_vi,
                            },
                            ensure_ascii=False,
                        )
                    },
                }
            ]
        },
    )


def _gemini_ok_response(reply_ja: str = "こんにちは。", subtitle_vi: str = "Chào anh.") -> httpx.Response:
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
                                        "emotion": "happy",
                                        "intensity": 0.6,
                                        "reply_ja": reply_ja,
                                        "subtitle_vi": subtitle_vi,
                                    },
                                    ensure_ascii=False,
                                )
                            }
                        ]
                    }
                }
            ]
        },
    )


@pytest.mark.asyncio
async def test_probe_gemini_filters_non_chat_models_and_keeps_order() -> None:
    raw_models = [
        {"name": "models/gemini-nano-banana-pro", "supportedGenerationMethods": ["generateContent"]},
        {"name": "models/gemini-2.5-flash-image", "supportedGenerationMethods": ["generateContent"]},
        {"name": "models/gemini-3-pro-image", "supportedGenerationMethods": ["generateContent"]},
        {"name": "models/gemini-3.1-flash-lite-image", "supportedGenerationMethods": ["generateContent"]},
        {"name": "models/gemini-3.1-pro-preview-customtools", "supportedGenerationMethods": ["generateContent"]},
        {"name": "models/antigravity-preview-05-2026", "supportedGenerationMethods": ["generateContent"]},
        {"name": "models/gemini-3.5-transcribe", "supportedGenerationMethods": ["generateContent"]},
        {"name": "models/gemini-omni-2.0", "supportedGenerationMethods": ["generateContent"]},
        {"name": "models/imagen-3.0", "supportedGenerationMethods": ["generateContent"]},
        {"name": "models/veo-2.0", "supportedGenerationMethods": ["generateContent"]},
        {"name": "models/text-embedding-004", "supportedGenerationMethods": ["embedContent"]},
        {"name": "models/gemma-3-27b-it", "supportedGenerationMethods": ["generateContent"]},
        {"name": "models/gemini-3.5-flash-lite", "supportedGenerationMethods": ["generateContent"]},
        {"name": "models/gemini-3.5-flash", "supportedGenerationMethods": ["generateContent"]},
        {"name": "models/gemini-2.5-flash", "supportedGenerationMethods": ["generateContent"]},
    ]
    for i in range(52):
        raw_models.append(
            {
                "name": f"models/gemini-2.5-extra-{i:02d}",
                "supportedGenerationMethods": ["generateContent"],
            }
        )

    def handler(_request: httpx.Request) -> httpx.Response:
        return httpx.Response(200, json={"models": raw_models})

    probe = await probe_gemini_connection(
        "AIzaFakeKey",
        transport=httpx.MockTransport(handler),
    )
    assert probe.ok is True
    assert probe.available_models[:3] == [
        "gemini-3.5-flash-lite",
        "gemini-3.5-flash",
        "gemini-2.5-flash",
    ]
    assert len(probe.available_models) == 50
    for forbidden in (
        "gemini-nano-banana-pro",
        "gemini-2.5-flash-image",
        "gemini-3-pro-image",
        "gemini-3.1-flash-lite-image",
        "gemini-3.1-pro-preview-customtools",
        "antigravity-preview-05-2026",
        "gemini-3.5-transcribe",
        "gemini-omni-2.0",
        "imagen-3.0",
        "veo-2.0",
        "text-embedding-004",
        "gemma-3-27b-it",
    ):
        assert forbidden not in probe.available_models


def test_model_health_registry_cooldowns_clock_and_invalidate() -> None:
    now = [1000.0]
    reg = ModelHealthRegistry(clock=lambda: now[0], discovery_ttl_seconds=600.0)

    # 429 with Retry-After
    d_retry = reg.mark_unhealthy(
        "groq",
        "m-retry",
        reason="quota_exceeded",
        retry_after_seconds=45.0,
    )
    assert d_retry == 45.0
    assert reg.is_in_cooldown("groq", "m-retry") is True
    now[0] += 44.0
    assert reg.is_in_cooldown("groq", "m-retry") is True
    now[0] += 2.0
    assert reg.is_in_cooldown("groq", "m-retry") is False

    # 429 daily exhausted -> 30 min
    d_daily = reg.mark_unhealthy(
        "groq",
        "m-daily",
        reason="quota_exceeded",
        is_daily_exhausted=True,
    )
    assert d_daily == 1800.0
    assert reg.get_cooldown_reason("groq", "m-daily") == "quota_exceeded"

    # 404 -> 1 hour
    d_404 = reg.mark_unhealthy("gemini", "gemini-old", reason="model_not_found")
    assert d_404 == 3600.0

    # 503/timeout -> 2 min
    d_net = reg.mark_unhealthy("gemini", "gemini-3.5-flash", reason="network_error")
    assert d_net == 120.0

    # Discovered models cache clears model_not_found for listed models
    reg.set_discovered_models("gemini", "https://generativelanguage.googleapis.com/", ["gemini-old", "gemini-3.5-flash-lite"])
    assert reg.is_in_cooldown("gemini", "gemini-old") is False
    assert reg.is_in_cooldown("gemini", "gemini-3.5-flash") is True
    assert reg.get_discovered_models("gemini", "https://generativelanguage.googleapis.com") == [
        "gemini-old",
        "gemini-3.5-flash-lite",
    ]

    # invalidate_provider clears both cooldowns and discovered cache for that provider only
    reg.invalidate_provider("gemini")
    assert reg.is_in_cooldown("gemini", "gemini-3.5-flash") is False
    assert reg.get_discovered_models("gemini", "https://generativelanguage.googleapis.com") is None
    assert reg.is_in_cooldown("groq", "m-daily") is True


def test_tier_classification_and_cross_lane_ranking() -> None:
    assert classify_chat_model_tier("gemini", "gemini-3.5-flash-lite") == "fast"
    assert classify_chat_model_tier("gemini", "gemini-2.5-pro") == "deep"
    assert classify_chat_model_tier("groq", "qwen/qwen3.8-27b") == "deep"
    assert classify_chat_model_tier("groq", "openai/gpt-oss-120b") == "deep"
    assert classify_chat_model_tier("groq", "allam-2-7b") == "balanced"

    groq_live = ["allam-2-7b", "openai/gpt-oss-20b", "openai/gpt-oss-120b", "qwen/qwen3.8-27b"]
    fast_m, deep_m = pick_auto_paired_models("groq", groq_live)
    assert fast_m == "qwen/qwen3.8-27b"
    assert deep_m == "openai/gpt-oss-120b"
    assert rank_chat_models("groq", groq_live, lane="fast")[-1] == "allam-2-7b"

    gemini_versions = [
        "gemini-2.5-flash",
        "gemini-3.5-flash",
        "gemini-3.8-flash",
        "gemini-2.5-flash-lite",
        "gemini-3.1-flash-lite",
        "gemini-3.5-flash-lite",
    ]
    assert rank_chat_models("gemini", gemini_versions, lane="fast") == [
        "gemini-3.5-flash-lite",
        "gemini-3.1-flash-lite",
        "gemini-2.5-flash-lite",
        "gemini-3.8-flash",
        "gemini-3.5-flash",
        "gemini-2.5-flash",
    ]
    g_fast, _g_deep = pick_auto_paired_models("gemini", gemini_versions)
    assert g_fast == "gemini-3.5-flash-lite"


@pytest.mark.asyncio
async def test_same_provider_groq_429_failover_skip_turn2_and_cross_lane_effort(
    tmp_path: Path,
) -> None:
    db = DatabaseManager(str(tmp_path / "groq_failover.db"))
    async with db.get_connection() as conn:
        await run_migrations(conn)
        await ProviderProfileRepository(conn).upsert(
            ProviderProfileRecord(
                profile_id="llm_groq_default",
                capability="llm",
                provider="groq",
                model_id="openai/gpt-oss-20b",
                access_mode="byok_direct",
                credential_ref="byok:groq:llm_groq_default",
                base_url="https://api.groq.com/openai/v1",
                status="configured",
                disclosure_accepted=True,
                extra_config_json={
                    "llm_active": True,
                    "response_mode": "fast",
                    "fast_model_id": "openai/gpt-oss-20b",
                },
            )
        )
    store = InMemoryCredentialStore()
    store.set("byok:groq:llm_groq_default", "gsk_test_key")
    registry = ModelHealthRegistry()

    seen_calls: list[tuple[str, str | None]] = []

    def handler(request: httpx.Request) -> httpx.Response:
        if request.method == "GET" and request.url.path.endswith("/models"):
            return httpx.Response(
                200,
                json={
                    "data": [
                        {"id": "openai/gpt-oss-20b"},
                        {"id": "qwen/qwen3.8-27b"},
                        {"id": "openai/gpt-oss-120b"},
                    ]
                },
            )
        body = json.loads(request.content.decode("utf-8"))
        seen_calls.append((body["model"], body.get("reasoning_effort")))
        if body["model"] == "openai/gpt-oss-20b":
            return httpx.Response(
                429,
                headers={"x-ratelimit-remaining-requests": "0"},
                json={"error": {"message": "Rate limit reached"}},
            )
        return _groq_ok_response()

    strategy = ByokDirectStrategy(
        db_manager=db,
        credential_store=store,
        transport=httpx.MockTransport(handler),
        resolve_dns=False,
        health_registry=registry,
    )

    # Turn 1: primary returns 429 (daily exhausted) -> discovers live -> borrows qwen3 with effort="none"
    res1 = await strategy.execute(
        AIExecutionRequest(
            capability=AICapability.LLM,
            action="generate_turn",
            payload={"prompt": "chào miku"},
        )
    )
    assert res1.success is True
    assert res1.data["model_id"] == "qwen/qwen3.8-27b"
    assert res1.data["failover"] == {
        "from_provider": "groq",
        "from_model": "openai/gpt-oss-20b",
        "to_provider": "groq",
        "to_model": "qwen/qwen3.8-27b",
        "reason_code": "quota_exceeded",
    }
    assert seen_calls[0][0] == "openai/gpt-oss-20b"
    assert seen_calls[1] == ("qwen/qwen3.8-27b", "none")

    # Turn 2: 0ms skip of cooled-down openai/gpt-oss-20b
    seen_calls.clear()
    res2 = await strategy.execute(
        AIExecutionRequest(
            capability=AICapability.LLM,
            action="generate_turn",
            payload={"prompt": "chào miku"},
        )
    )
    assert res2.success is True
    assert all(model != "openai/gpt-oss-20b" for model, _ in seen_calls)
    assert res2.data["failover"]["reason_code"] == "quota_exceeded"


@pytest.mark.asyncio
async def test_same_provider_gemini_503_and_deep_borrowing_fast_model(tmp_path: Path) -> None:
    db = DatabaseManager(str(tmp_path / "gemini_failover.db"))
    async with db.get_connection() as conn:
        await run_migrations(conn)
        await ProviderProfileRepository(conn).upsert(
            ProviderProfileRecord(
                profile_id="llm_gemini_default",
                capability="llm",
                provider="gemini",
                model_id="gemini-3.5-flash",
                access_mode="byok_direct",
                credential_ref="byok:gemini:llm_gemini_default",
                base_url="https://generativelanguage.googleapis.com",
                status="configured",
                disclosure_accepted=True,
                extra_config_json={
                    "llm_active": True,
                    "response_mode": "deep",
                },
            )
        )
    store = InMemoryCredentialStore()
    store.set("byok:gemini:llm_gemini_default", "AIzaFakeKey")

    called_models: list[str] = []

    def handler(request: httpx.Request) -> httpx.Response:
        if request.method == "GET" and request.url.path.endswith("/v1beta/models"):
            return httpx.Response(
                200,
                json={
                    "models": [
                        {"name": "models/gemini-3.5-flash", "supportedGenerationMethods": ["generateContent"]},
                        {"name": "models/gemini-3.5-flash-lite", "supportedGenerationMethods": ["generateContent"]},
                    ]
                },
            )
        model_seg = request.url.path.split("/models/")[1].split(":")[0]
        called_models.append(model_seg)
        if model_seg == "gemini-3.5-flash":
            return httpx.Response(503, json={"error": {"message": "overloaded"}})
        return _gemini_ok_response()

    strategy = ByokDirectStrategy(
        db_manager=db,
        credential_store=store,
        transport=httpx.MockTransport(handler),
        resolve_dns=False,
    )
    res = await strategy.execute(
        AIExecutionRequest(
            capability=AICapability.LLM,
            action="generate_turn",
            payload={"prompt": "phân tích thuật toán quicksort"},
        )
    )
    assert res.success is True
    assert res.data["model_id"] == "gemini-3.5-flash-lite"
    assert res.data["failover"]["reason_code"] == "network_error"
    assert "gemini-3.5-flash" in called_models
    assert "gemini-3.5-flash-lite" in called_models


@pytest.mark.asyncio
async def test_cross_provider_byok_failover_and_fr41_guards(tmp_path: Path) -> None:
    db = DatabaseManager(str(tmp_path / "cross_failover.db"))
    async with db.get_connection() as conn:
        await run_migrations(conn)
        repo = ProviderProfileRepository(conn)
        await repo.upsert(
            ProviderProfileRecord(
                profile_id="llm_gemini_default",
                capability="llm",
                provider="gemini",
                model_id="gemini-3.5-flash-lite",
                access_mode="byok_direct",
                credential_ref="byok:gemini:llm_gemini_default",
                base_url="https://generativelanguage.googleapis.com",
                status="configured",
                disclosure_accepted=True,
                extra_config_json={"llm_active": True, "response_mode": "auto"},
            )
        )
        await repo.upsert(
            ProviderProfileRecord(
                profile_id="llm_groq_default",
                capability="llm",
                provider="groq",
                model_id="qwen/qwen3.8-27b",
                access_mode="byok_direct",
                credential_ref="byok:groq:llm_groq_default",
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
                credential_ref="local:ollama:llm_ollama_default",
                base_url="http://127.0.0.1:11434/v1",
                status="configured",
                disclosure_accepted=True,
                extra_config_json={"llm_active": False},
            )
        )

    store = InMemoryCredentialStore()
    store.set("byok:gemini:llm_gemini_default", "AIzaFake")
    store.set("byok:groq:llm_groq_default", "gsk_fake")

    hosts_called: list[str] = []

    def handler_cross(request: httpx.Request) -> httpx.Response:
        hosts_called.append(request.url.host)
        if request.url.host == "generativelanguage.googleapis.com":
            if request.method == "GET":
                return httpx.Response(200, json={"models": []})
            return httpx.Response(429, json={"error": {"message": "quota exceeded"}})
        return _groq_ok_response()

    strategy = ByokDirectStrategy(
        db_manager=db,
        credential_store=store,
        transport=httpx.MockTransport(handler_cross),
        resolve_dns=False,
    )
    res = await strategy.execute(
        AIExecutionRequest(
            capability=AICapability.LLM,
            action="generate_turn",
            payload={"prompt": "chào em"},
        )
    )
    assert res.success is True
    assert res.data["failover"] == {
        "from_provider": "gemini",
        "from_model": "gemini-3.5-flash-lite",
        "to_provider": "groq",
        "to_model": "qwen/qwen3.8-27b",
        "reason_code": "quota_exceeded",
    }
    assert "127.0.0.1" not in hosts_called

    # disclosure_accepted=False must block failover to Groq (and never touch Ollama)
    async with db.get_connection() as conn:
        repo = ProviderProfileRepository(conn)
        groq_rec = await repo.get("llm_groq_default")
        assert groq_rec is not None
        groq_rec.disclosure_accepted = False
        await repo.upsert(groq_rec)

    hosts_called.clear()
    strategy_no_disc = ByokDirectStrategy(
        db_manager=db,
        credential_store=store,
        transport=httpx.MockTransport(handler_cross),
        resolve_dns=False,
    )
    res_fail = await strategy_no_disc.execute(
        AIExecutionRequest(
            capability=AICapability.LLM,
            action="generate_turn",
            payload={"prompt": "chào em"},
        )
    )
    assert res_fail.success is False
    assert res_fail.data["error_code"] == "quota_exceeded"
    assert "api.groq.com" not in hosts_called
    assert "127.0.0.1" not in hosts_called

    # invalid_api_key (401) must fail closed immediately with NO failover
    async with db.get_connection() as conn:
        repo = ProviderProfileRepository(conn)
        groq_rec = await repo.get("llm_groq_default")
        assert groq_rec is not None
        groq_rec.disclosure_accepted = True
        await repo.upsert(groq_rec)

    hosts_called.clear()

    def handler_401(request: httpx.Request) -> httpx.Response:
        hosts_called.append(request.url.host)
        return httpx.Response(401, json={"error": {"message": "bad key"}})

    strategy_401 = ByokDirectStrategy(
        db_manager=db,
        credential_store=store,
        transport=httpx.MockTransport(handler_401),
        resolve_dns=False,
    )
    res_401 = await strategy_401.execute(
        AIExecutionRequest(
            capability=AICapability.LLM,
            action="generate_turn",
            payload={"prompt": "chào em"},
        )
    )
    assert res_401.success is False
    assert res_401.data["error_code"] == "invalid_api_key"
    assert hosts_called == ["generativelanguage.googleapis.com"]


@pytest.mark.asyncio
async def test_orchestrator_emits_llm_failover_event_only_on_failover(tmp_path: Path) -> None:
    db = DatabaseManager(str(tmp_path / "orch_failover.db"))
    conv_id = "conv-pr103"
    async with db.get_connection() as conn:
        await run_migrations(conn)
        await CharacterRepository(conn).create(
            CharacterRecord(
                id="miku_nakano",
                display_name="Nakano Miku",
                pack_version="1.0",
                config_path="miku_nakano",
            )
        )
        await ConversationRepository(conn).create(
            ConversationRecord(id=conv_id, character_id="miku_nakano", title="PR103")
        )

    emit_failover = [True]

    class _StubStrategy:
        mode = AIAccessMode.BYOK_DIRECT

        async def is_available(self, _cap: AICapability) -> bool:
            return True

        async def execute(self, request: AIExecutionRequest) -> AIExecutionResult:
            data: dict[str, Any] = {
                "assistant_turn": {
                    "text": "こんにちは。",
                    "output_language": "ja-JP",
                    "subtitle_translations": {"vi-VN": "Chào anh."},
                    "emotion": {"label": "happy", "intensity": 0.5},
                    "scene": "default",
                    "animation": "speaking",
                    "effects": [],
                    "tts": {"enabled": False},
                },
                "provider": "groq",
                "model_id": "qwen/qwen3.8-27b",
                "llm_lane": "fast",
            }
            if emit_failover[0]:
                data["failover"] = {
                    "from_provider": "gemini",
                    "from_model": "gemini-3.5-flash",
                    "to_provider": "groq",
                    "to_model": "qwen/qwen3.8-27b",
                    "reason_code": "quota_exceeded",
                }
            return AIExecutionResult(
                capability=request.capability,
                success=True,
                route_used=AIAccessMode.BYOK_DIRECT,
                data=data,
            )

    hub = SessionHub()
    emitted: list[tuple[EventType, dict[str, Any]]] = []

    class _CaptureWS:
        async def send_json(self, payload: dict[str, Any]) -> None:
            emitted.append((EventType(payload["type"]), payload["payload"]))

    await hub.connect(conv_id, _CaptureWS())  # type: ignore[arg-type]
    router = AIAccessRouter()
    router.register_strategy(_StubStrategy())  # type: ignore[arg-type]
    orch = ConversationOrchestrator(
        db_manager=db,
        session_hub=hub,
        ai_router=router,
        characters_dir=_repo_characters_dir(),
    )

    await orch.handle_user_text(conversation_id=conv_id, text="Chào", character_id="miku_nakano")
    failover_events = [p for t, p in emitted if t == EventType.APP_ACTION]
    assert failover_events == [
        {
            "action": "llm.failover",
            "from_provider": "gemini",
            "from_model": "gemini-3.5-flash",
            "to_provider": "groq",
            "to_model": "qwen/qwen3.8-27b",
            "reason_code": "quota_exceeded",
        }
    ]

    emitted.clear()
    emit_failover[0] = False
    await orch.handle_user_text(conversation_id=conv_id, text="Chào lần 2", character_id="miku_nakano")
    assert [p for t, p in emitted if t == EventType.APP_ACTION] == []


def test_providers_api_updates_and_invalidates_model_health_registry(tmp_path: Path) -> None:
    app = create_app()
    app.state.db_manager = DatabaseManager(str(tmp_path / "api_health.db"))
    app.state.credential_store = InMemoryCredentialStore()
    app.state.resolve_provider_dns = False
    app.state.auto_warmup_onnx_on_boot = False

    def probe_handler(request: httpx.Request) -> httpx.Response:
        if request.url.path.endswith("/v1beta/models"):
            return httpx.Response(
                200,
                json={
                    "models": [
                        {
                            "name": "models/gemini-3.5-flash-lite",
                            "supportedGenerationMethods": ["generateContent"],
                        }
                    ]
                },
            )
        return httpx.Response(404)

    app.state.gemini_probe_transport = httpx.MockTransport(probe_handler)

    from app.core.config import settings

    headers = {"X-AIC-Session-Token": settings.session_token}
    with TestClient(app) as client:
        reg: ModelHealthRegistry = app.state.model_health_registry
        reg.mark_unhealthy("gemini", "gemini-2.5-flash", reason="model_not_found")

        # Upsert invalidates old cooldowns/caches
        resp = client.post(
            "/api/v1/providers/profiles",
            headers=headers,
            json={
                "profile_id": "llm_gemini_default",
                "capability": "llm",
                "provider": "gemini",
                "model_id": "gemini-3.5-flash-lite",
                "access_mode": "byok_direct",
                "base_url": "https://generativelanguage.googleapis.com",
                "api_key": "AIzaApiTestKey123",
                "disclosure_accepted": True,
            },
        )
        assert resp.status_code == 200
        assert reg.is_in_cooldown("gemini", "gemini-2.5-flash") is False

        # Test populates discovered cache
        test_resp = client.post(
            "/api/v1/providers/profiles/llm_gemini_default/test",
            headers=headers,
        )
        assert test_resp.status_code == 200
        assert reg.get_discovered_models("gemini", "https://generativelanguage.googleapis.com") == [
            "gemini-3.5-flash-lite"
        ]

        # Delete credential clears cache
        del_resp = client.delete(
            "/api/v1/providers/profiles/llm_gemini_default/credential",
            headers=headers,
        )
        assert del_resp.status_code == 200
        assert reg.get_discovered_models("gemini", "https://generativelanguage.googleapis.com") is None


@pytest.mark.asyncio
async def test_gemini_3x_max_output_tokens_and_sse_error_frame() -> None:
    captured_bodies: list[dict[str, Any]] = []

    def handler_3x(request: httpx.Request) -> httpx.Response:
        captured_bodies.append(json.loads(request.content.decode("utf-8")))
        return _gemini_ok_response()

    prov3 = GeminiLLMProvider(
        api_key="AIzaFake",
        model_id="gemini-3-flash-preview",
        transport=httpx.MockTransport(handler_3x),
    )
    await prov3.generate_turn("Chào")
    assert captured_bodies[0]["generationConfig"]["maxOutputTokens"] >= 2048

    prov25 = GeminiLLMProvider(
        api_key="AIzaFake",
        model_id="gemini-2.5-flash",
        transport=httpx.MockTransport(handler_3x),
    )
    await prov25.generate_turn("Chào")
    assert captured_bodies[1]["generationConfig"]["maxOutputTokens"] == 1536

    def handler_sse_err(_request: httpx.Request) -> httpx.Response:
        sse = (
            'data: {"error": {"code": 429, "status": "RESOURCE_EXHAUSTED", "message": "Quota exceeded"}}\n\n'
            "data: [DONE]\n\n"
        )
        return httpx.Response(
            200,
            headers={"content-type": "text/event-stream"},
            content=sse.encode("utf-8"),
        )

    prov_sse = GeminiLLMProvider(
        api_key="AIzaFake",
        model_id="gemini-3.5-flash-lite",
        max_retries=0,
        transport=httpx.MockTransport(handler_sse_err),
    )
    with pytest.raises(LLMProviderError) as exc_info:
        await prov_sse.generate_turn("Chào", on_first_clause=lambda _c, _e, _i: None)
    assert exc_info.value.error_code == "quota_exceeded"


@pytest.mark.asyncio
async def test_cross_provider_failover_skips_dead_fb_profile_model_id(tmp_path: Path) -> None:
    db = DatabaseManager(str(tmp_path / "cross_skip_dead.db"))
    async with db.get_connection() as conn:
        await run_migrations(conn)
        repo = ProviderProfileRepository(conn)
        await repo.upsert(
            ProviderProfileRecord(
                profile_id="llm_gemini_default",
                capability="llm",
                provider="gemini",
                model_id="gemini-3.5-flash-lite",
                access_mode="byok_direct",
                credential_ref="byok:gemini:llm_gemini_default",
                base_url="https://generativelanguage.googleapis.com",
                status="configured",
                disclosure_accepted=True,
                extra_config_json={"llm_active": True, "response_mode": "fast"},
            )
        )
        await repo.upsert(
            ProviderProfileRecord(
                profile_id="llm_groq_default",
                capability="llm",
                provider="groq",
                model_id="llama-3.3-70b-versatile",  # dead model absent from fb_live
                access_mode="byok_direct",
                credential_ref="byok:groq:llm_groq_default",
                base_url="https://api.groq.com/openai/v1",
                status="configured",
                disclosure_accepted=True,
                extra_config_json={"llm_active": False},
            )
        )

    store = InMemoryCredentialStore()
    store.set("byok:gemini:llm_gemini_default", "AIzaFake")
    store.set("byok:groq:llm_groq_default", "gsk_fake")

    groq_chat_models: list[str] = []

    def handler(request: httpx.Request) -> httpx.Response:
        if request.url.host == "generativelanguage.googleapis.com":
            if request.method == "GET":
                return httpx.Response(200, json={"models": []})
            return httpx.Response(429, json={"error": {"message": "quota exceeded"}})
        if request.method == "GET" and request.url.path.endswith("/models"):
            return httpx.Response(200, json={"data": [{"id": "qwen/qwen3.8-27b"}]})
        body = json.loads(request.content.decode("utf-8"))
        groq_chat_models.append(body["model"])
        return _groq_ok_response()

    strategy = ByokDirectStrategy(
        db_manager=db,
        credential_store=store,
        transport=httpx.MockTransport(handler),
        resolve_dns=False,
    )
    res = await strategy.execute(
        AIExecutionRequest(
            capability=AICapability.LLM,
            action="generate_turn",
            payload={"prompt": "chào em"},
        )
    )
    assert res.success is True
    assert groq_chat_models == ["qwen/qwen3.8-27b"]
    assert res.data["failover"]["to_model"] == "qwen/qwen3.8-27b"


def test_set_discovered_models_can_preserve_not_found_cooldown() -> None:
    reg = ModelHealthRegistry()
    reg.mark_unhealthy("gemini", "gemini-2.5-flash", reason="model_not_found")
    reg.set_discovered_models(
        "gemini",
        "https://generativelanguage.googleapis.com",
        ["gemini-2.5-flash", "gemini-3.5-flash-lite"],
        clear_not_found_cooldowns=False,
    )
    assert reg.is_in_cooldown("gemini", "gemini-2.5-flash") is True
    reg.set_discovered_models(
        "gemini",
        "https://generativelanguage.googleapis.com",
        ["gemini-2.5-flash", "gemini-3.5-flash-lite"],
        clear_not_found_cooldowns=True,
    )
    assert reg.is_in_cooldown("gemini", "gemini-2.5-flash") is False


@pytest.mark.asyncio
async def test_same_provider_404_persists_recovered_model_but_429_and_503_do_not(
    tmp_path: Path,
) -> None:
    db = DatabaseManager(str(tmp_path / "persist_404.db"))
    async with db.get_connection() as conn:
        await run_migrations(conn)
        await ProviderProfileRepository(conn).upsert(
            ProviderProfileRecord(
                profile_id="llm_gemini_default",
                capability="llm",
                provider="gemini",
                model_id="gemini-2.5-flash",
                access_mode="byok_direct",
                credential_ref="byok:gemini:llm_gemini_default",
                base_url="https://generativelanguage.googleapis.com",
                status="configured",
                disclosure_accepted=True,
                extra_config_json={
                    "llm_active": True,
                    "response_mode": "auto",
                    "fast_model_id": "gemini-2.5-flash",
                    "deep_model_id": "gemini-2.5-pro",
                },
            )
        )
    store = InMemoryCredentialStore()
    store.set("byok:gemini:llm_gemini_default", "AIzaFake")

    fail_status = [404]

    def handler(request: httpx.Request) -> httpx.Response:
        if request.method == "GET" and request.url.path.endswith("/v1beta/models"):
            return httpx.Response(
                200,
                json={
                    "models": [
                        {"name": "models/gemini-2.5-flash", "supportedGenerationMethods": ["generateContent"]},
                        {"name": "models/gemini-2.5-pro", "supportedGenerationMethods": ["generateContent"]},
                        {"name": "models/gemini-3.5-flash-lite", "supportedGenerationMethods": ["generateContent"]},
                        {"name": "models/gemini-3.5-pro", "supportedGenerationMethods": ["generateContent"]},
                    ]
                },
            )
        model_seg = request.url.path.split("/models/")[1].split(":")[0]
        if model_seg in ("gemini-2.5-flash", "gemini-2.5-pro"):
            return httpx.Response(fail_status[0], json={"error": {"message": "fail"}})
        return _gemini_ok_response()

    strategy = ByokDirectStrategy(
        db_manager=db,
        credential_store=store,
        transport=httpx.MockTransport(handler),
        resolve_dns=False,
    )

    # 1. Fast lane 404 -> persists model_id & fast_model_id
    res_fast = await strategy.execute(
        AIExecutionRequest(
            capability=AICapability.LLM,
            action="generate_turn",
            payload={"prompt": "chào em"},
        )
    )
    assert res_fast.success is True
    assert res_fast.data["model_id"] == "gemini-3.5-flash-lite"
    async with db.get_connection() as conn:
        saved = await ProviderProfileRepository(conn).get("llm_gemini_default")
    assert saved is not None
    assert saved.model_id == "gemini-3.5-flash-lite"
    assert saved.extra_config_json["fast_model_id"] == "gemini-3.5-flash-lite"
    assert saved.extra_config_json["deep_model_id"] == "gemini-2.5-pro"

    # 2. Deep lane 404 -> falls back & persists deep_model_id (keeps model_id since response_mode=auto)
    res_deep = await strategy.execute(
        AIExecutionRequest(
            capability=AICapability.LLM,
            action="generate_turn",
            payload={"prompt": "phân tích thuật toán quicksort"},
        )
    )
    assert res_deep.success is True
    assert res_deep.data["failover"]["reason_code"] == "model_not_found"
    recovered_deep_model = res_deep.data["model_id"]
    async with db.get_connection() as conn:
        saved_deep = await ProviderProfileRepository(conn).get("llm_gemini_default")
    assert saved_deep is not None
    assert saved_deep.extra_config_json["deep_model_id"] == recovered_deep_model
    assert saved_deep.model_id == "gemini-3.5-flash-lite"

    # 3. 429 and 503 must NOT overwrite persisted model_id in SQLite
    for status_code in (429, 503):
        db2 = DatabaseManager(str(tmp_path / f"no_persist_{status_code}.db"))
        async with db2.get_connection() as conn:
            await run_migrations(conn)
            await ProviderProfileRepository(conn).upsert(
                ProviderProfileRecord(
                    profile_id="llm_gemini_default",
                    capability="llm",
                    provider="gemini",
                    model_id="gemini-2.5-flash",
                    access_mode="byok_direct",
                    credential_ref="byok:gemini:llm_gemini_default",
                    base_url="https://generativelanguage.googleapis.com",
                    status="configured",
                    disclosure_accepted=True,
                    extra_config_json={"llm_active": True, "response_mode": "fast"},
                )
            )
        fail_status[0] = status_code
        strat2 = ByokDirectStrategy(
            db_manager=db2,
            credential_store=store,
            transport=httpx.MockTransport(handler),
            resolve_dns=False,
        )
        res_other = await strat2.execute(
            AIExecutionRequest(
                capability=AICapability.LLM,
                action="generate_turn",
                payload={"prompt": "chào em"},
            )
        )
        assert res_other.success is True
        async with db2.get_connection() as conn:
            after = await ProviderProfileRepository(conn).get("llm_gemini_default")
        assert after is not None
        assert after.model_id == "gemini-2.5-flash"
