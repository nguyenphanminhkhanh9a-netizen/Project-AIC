"""Offline unit and integration tests for M1 Task 1.3:
- LocalGPTSoVitsTTSProvider (loopback-only guard, mock WAV synthesis, probe)
- CloudTTSProvider (HTTPS SSRF guard, header auth, mock synthesis, no key leak)
- LocalAccessStrategy + ByokDirectStrategy + AIAccessRouter (mixed LLM=BYOK + TTS=Local/BYOK, zero silent fallback)
- EphemeralAudioStore + GET /api/v1/audio/{audio_id} (auth, Cache-Control: no-store, TTL & LRU eviction)
- ConversationOrchestrator TTS integration (ADR-003 ja-JP only, NFR-05 non-fatal TTS error, NFR-03 latency)
- /api/v1/providers/* TTS CRUD & probe without secret leakage
"""

from __future__ import annotations

import json
import time
from pathlib import Path
from typing import Any

import httpx
import pytest
from fastapi.testclient import TestClient

from app.core.audio_store import EphemeralAudioStore
from app.core.config import settings
from app.core.credential_store import InMemoryCredentialStore, build_byok_credential_ref
from app.core.session_hub import SessionHub
from app.domain.contracts import AIAccessMode, AIAccessRouter, AICapability, AIExecutionRequest
from app.domain.events import EventType
from app.main import create_app
from app.orchestrator.conversation_orchestrator import ConversationOrchestrator
from app.pipeline.security.ssrf_guard import SSRFSecurityError
from app.providers.byok_strategy import ByokDirectStrategy
from app.providers.cloud_tts import CloudTTSProvider
from app.providers.gemini import DEFAULT_GEMINI_BASE_URL
from app.providers.gpt_sovits_tts import (
    DEFAULT_GPT_SOVITS_BASE_URL,
    LocalGPTSoVitsTTSProvider,
    probe_gpt_sovits_connection,
    validate_local_loopback_url,
)
from app.providers.local_strategy import LocalAccessStrategy
from app.storage.database import DatabaseManager
from app.storage.migrations import run_migrations
from app.storage.repositories import ProviderProfileRecord, ProviderProfileRepository

FAKE_WAV_BYTES = b"RIFF\x24\x00\x00\x00WAVEfmt \x10\x00\x00\x00\x01\x00\x01\x00"
FAKE_MP3_BYTES = b"ID3\x03\x00\x00\x00\x00\x00\x00"
FAKE_GEMINI_KEY = "AIzaSyTask13FakeGeminiKey1234567890"
FAKE_TTS_KEY = "sk-proj-Task13FakeTtsKey1234567890abcdef"
CHARACTERS_DIR = Path(__file__).resolve().parents[1] / "app" / "resources" / "characters"


class TestLocalGPTSoVitsAndCloudTTS:
    """Verify loopback lock on Local TTS and SSRF/header auth on Cloud TTS."""

    @pytest.mark.parametrize(
        "bad_url",
        [
            "http://192.168.1.50:9880",
            "https://example.com:9880",
            "http://10.0.0.5:9880",
            "ftp://127.0.0.1:9880",
            "http://user:pass@127.0.0.1:9880",
        ],
    )
    def test_local_loopback_guard_rejects_non_loopback(self, bad_url: str) -> None:
        with pytest.raises(SSRFSecurityError):
            validate_local_loopback_url(bad_url)

    async def test_local_gpt_sovits_synthesizes_japanese_wav_and_probes(self) -> None:
        captured: list[dict[str, Any]] = []

        def handler(request: httpx.Request) -> httpx.Response:
            if request.method == "GET":
                return httpx.Response(200, text="ok")
            captured.append(json.loads(request.content.decode("utf-8")))
            return httpx.Response(200, content=FAKE_WAV_BYTES)

        transport = httpx.MockTransport(handler)
        probe = await probe_gpt_sovits_connection(
            DEFAULT_GPT_SOVITS_BASE_URL,
            transport=transport,
        )
        assert probe.ok is True
        assert probe.status == "configured"

        provider = LocalGPTSoVitsTTSProvider(
            base_url=DEFAULT_GPT_SOVITS_BASE_URL,
            ref_audio_path=r"D:\voices\miku_ref.wav",
            prompt_text="こんにちは。",
            transport=transport,
        )
        audio = await provider.synthesize("今日はいい天気ですね。", "miku_ja_default")
        assert audio == FAKE_WAV_BYTES
        assert captured[0]["text_lang"] == "ja"
        assert captured[0]["prompt_lang"] == "ja"
        assert captured[0]["ref_audio_path"] == r"D:\voices\miku_ref.wav"

    async def test_cloud_tts_uses_headers_not_query_params_and_blocks_ssrf(self) -> None:
        with pytest.raises(SSRFSecurityError):
            CloudTTSProvider(
                provider_id="openai_tts",
                api_key=FAKE_TTS_KEY,
                base_url="http://127.0.0.1:9999",
                resolve_dns=False,
            )

        captured_headers: dict[str, str] = {}
        captured_urls: list[str] = []

        def handler(request: httpx.Request) -> httpx.Response:
            captured_urls.append(str(request.url))
            captured_headers.update(dict(request.headers))
            return httpx.Response(200, content=FAKE_MP3_BYTES)

        provider = CloudTTSProvider(
            provider_id="openai_tts",
            api_key=FAKE_TTS_KEY,
            transport=httpx.MockTransport(handler),
            resolve_dns=False,
        )
        audio = await provider.synthesize("こんにちは。", "alloy")
        assert audio == FAKE_MP3_BYTES
        assert captured_headers.get("authorization") == f"Bearer {FAKE_TTS_KEY}"
        assert FAKE_TTS_KEY not in captured_urls[0]


class TestEphemeralAudioStoreAndEndpoint:
    """Verify TTL/LRU bounds and authenticated GET /api/v1/audio/{audio_id}."""

    def test_ephemeral_store_lru_and_ttl_eviction(self) -> None:
        store = EphemeralAudioStore(max_items=2, ttl_seconds=60.0)
        id1 = store.put(b"clip1", "audio/wav")
        id2 = store.put(b"clip2", "audio/wav")
        id3 = store.put(b"clip3", "audio/wav")
        assert store.get(id1) is None
        assert store.get(id2) is not None
        assert store.get(id3) is not None

        short_store = EphemeralAudioStore(max_items=5, ttl_seconds=1.0)
        clip_id = short_store.put(b"short", "audio/wav")
        clip = short_store._clips[clip_id]
        short_store._clips[clip_id] = type(clip)(
            audio_id=clip.audio_id,
            data=clip.data,
            mime_type=clip.mime_type,
            created_monotonic=clip.created_monotonic - 10.0,
            expires_at_monotonic=time.monotonic() - 1.0,
        )
        assert short_store.get(clip_id) is None

    def test_audio_endpoint_requires_token_and_returns_no_store(self) -> None:
        test_app = create_app()
        audio_id = test_app.state.audio_store.put(FAKE_WAV_BYTES, mime_type="audio/wav")
        with TestClient(test_app) as client:
            assert client.get(f"/api/v1/audio/{audio_id}").status_code == 401
            res = client.get(
                f"/api/v1/audio/{audio_id}",
                headers={"X-AIC-Session-Token": settings.session_token},
            )
            assert res.status_code == 200
            assert res.content == FAKE_WAV_BYTES
            assert res.headers.get("cache-control") == "no-store"
            assert res.headers.get("content-type") == "audio/wav"


class TestMixedCapabilityRoutingAndOrchestratorTTS:
    """Verify mixed LLM=BYOK + TTS=Local/BYOK, ADR-003 ja-JP only, and NFR-05 resilience."""

    async def _seed_llm_and_tts(
        self,
        db: DatabaseManager,
        store: InMemoryCredentialStore,
        *,
        tts_mode: str,
    ) -> None:
        llm_ref = build_byok_credential_ref("gemini", "llm_gemini_default")
        store.set(llm_ref, FAKE_GEMINI_KEY)

        async with db.get_connection() as conn:
            await run_migrations(conn)
            repo = ProviderProfileRepository(conn)
            await repo.upsert(
                ProviderProfileRecord(
                    profile_id="llm_gemini_default",
                    capability="llm",
                    provider="gemini",
                    model_id="gemini-2.5-flash",
                    access_mode="byok_direct",
                    credential_ref=llm_ref,
                    base_url=DEFAULT_GEMINI_BASE_URL,
                    status="configured",
                    disclosure_accepted=True,
                )
            )
            if tts_mode == "local":
                await repo.upsert(
                    ProviderProfileRecord(
                        profile_id="tts_local_default",
                        capability="tts",
                        provider="gpt_sovits",
                        model_id="gpt-sovits-v2",
                        access_mode="local",
                        credential_ref=build_byok_credential_ref("gpt_sovits", "tts_local_default"),
                        base_url=DEFAULT_GPT_SOVITS_BASE_URL,
                        status="configured",
                        disclosure_accepted=True,
                        extra_config_json={
                            "tts_enabled": True,
                            "ref_audio_path": r"D:\voices\miku.wav",
                            "prompt_text": "こんにちは。",
                        },
                    )
                )
            elif tts_mode == "byok_direct":
                tts_ref = build_byok_credential_ref("openai_tts", "tts_byok_default")
                store.set(tts_ref, FAKE_TTS_KEY)
                await repo.upsert(
                    ProviderProfileRecord(
                        profile_id="tts_byok_default",
                        capability="tts",
                        provider="openai_tts",
                        model_id="gpt-4o-mini-tts",
                        access_mode="byok_direct",
                        credential_ref=tts_ref,
                        base_url="https://api.openai.com",
                        status="configured",
                        disclosure_accepted=True,
                        extra_config_json={"tts_enabled": True},
                    )
                )

    async def test_mixed_llm_byok_and_tts_local_sends_only_japanese_to_tts(
        self, tmp_path: Path
    ) -> None:
        db = DatabaseManager(db_path=str(tmp_path / "mixed_local.db"))
        store = InMemoryCredentialStore()
        await self._seed_llm_and_tts(db, store, tts_mode="local")

        tts_texts: list[str] = []

        def llm_handler(_request: httpx.Request) -> httpx.Response:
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
                                                "reply_ja": "「こんにちは、今日もよろしくね。」",
                                                "subtitle_vi": "“Xin chào, hôm nay cùng cố gắng nhé.”",
                                                "emotion": "happy",
                                                "intensity": 0.7,
                                            }
                                        )
                                    }
                                ]
                            }
                        }
                    ]
                },
            )

        def tts_handler(request: httpx.Request) -> httpx.Response:
            body = json.loads(request.content.decode("utf-8"))
            tts_texts.append(body["text"])
            return httpx.Response(200, content=FAKE_WAV_BYTES)

        router = AIAccessRouter()
        router.register_strategy(
            ByokDirectStrategy(
                db_manager=db,
                credential_store=store,
                transport=httpx.MockTransport(llm_handler),
                resolve_dns=False,
            )
        )
        router.register_strategy(
            LocalAccessStrategy(
                db_manager=db,
                transport=httpx.MockTransport(tts_handler),
            )
        )
        router.set_route(AICapability.TTS, AIAccessMode.LOCAL)

        class _FakeWs:
            def __init__(self) -> None:
                self.frames: list[dict[str, Any]] = []

            async def send_json(self, data: dict[str, Any]) -> None:
                self.frames.append(data)

        hub = SessionHub()
        ws_main = _FakeWs()
        await hub.connect("conv-tts-1", ws_main)  # type: ignore[arg-type]
        audio_store = EphemeralAudioStore()

        orchestrator = ConversationOrchestrator(
            db_manager=db,
            ai_router=router,
            session_hub=hub,
            characters_dir=CHARACTERS_DIR,
            audio_store=audio_store,
        )
        outcome = await orchestrator.handle_user_text("conv-tts-1", "Chào Miku!")
        assert outcome.audio_id is not None
        assert outcome.tts_latency_ms is not None
        assert tts_texts == ["「こんにちは、今日もよろしくね。」"]
        assert "Xin chào" not in tts_texts[0]

        event_types = [f["type"] for f in ws_main.frames]
        assert EventType.TTS_AUDIO_CHUNK.value in event_types
        assert EventType.TTS_AUDIO_COMPLETED.value in event_types
        assert event_types[-1] == EventType.TURN_COMPLETED.value
        assert audio_store.get(outcome.audio_id) is not None

    async def test_tts_failure_does_not_fail_text_turn_and_no_silent_fallback(
        self, tmp_path: Path
    ) -> None:
        db = DatabaseManager(db_path=str(tmp_path / "tts_fail.db"))
        store = InMemoryCredentialStore()
        await self._seed_llm_and_tts(db, store, tts_mode="local")
        # Also seed a Cloud TTS key to verify Local failure NEVER falls back to Cloud!
        cloud_calls = 0

        def llm_handler(_request: httpx.Request) -> httpx.Response:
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
                                                "reply_ja": "「大丈夫だよ。」",
                                                "subtitle_vi": "“Không sao đâu.”",
                                                "emotion": "comforting",
                                                "intensity": 0.6,
                                            }
                                        )
                                    }
                                ]
                            }
                        }
                    ]
                },
            )

        def failing_local_tts(request: httpx.Request) -> httpx.Response:
            raise httpx.ConnectError("connection refused", request=request)

        def cloud_tts(_request: httpx.Request) -> httpx.Response:
            nonlocal cloud_calls
            cloud_calls += 1
            return httpx.Response(200, content=FAKE_MP3_BYTES)

        router = AIAccessRouter()
        router.register_strategy(
            ByokDirectStrategy(
                db_manager=db,
                credential_store=store,
                transport=httpx.MockTransport(llm_handler),
                tts_transport=httpx.MockTransport(cloud_tts),
                resolve_dns=False,
            )
        )
        router.register_strategy(
            LocalAccessStrategy(
                db_manager=db,
                transport=httpx.MockTransport(failing_local_tts),
            )
        )
        router.set_route(AICapability.TTS, AIAccessMode.LOCAL)

        class _FakeWs:
            def __init__(self) -> None:
                self.frames: list[dict[str, Any]] = []

            async def send_json(self, data: dict[str, Any]) -> None:
                self.frames.append(data)

        hub = SessionHub()
        ws = _FakeWs()
        await hub.connect("conv-tts-fail", ws)  # type: ignore[arg-type]

        orchestrator = ConversationOrchestrator(
            db_manager=db,
            ai_router=router,
            session_hub=hub,
            characters_dir=CHARACTERS_DIR,
            audio_store=EphemeralAudioStore(),
        )
        outcome = await orchestrator.handle_user_text("conv-tts-fail", "Miku ơi")
        assert outcome.assistant_turn.text == "「大丈夫だよ。」"
        assert outcome.audio_id is None
        assert cloud_calls == 0

        err_frames = [f for f in ws.frames if f["type"] == EventType.ERROR.value]
        assert len(err_frames) == 1
        assert err_frames[0]["payload"]["code"] == "tts_unavailable"
        assert err_frames[0]["payload"]["non_fatal"] is True
        assert ws.frames[-1]["type"] == EventType.TURN_COMPLETED.value

        # Verify LocalAccessStrategy standalone also fails closed without fallback
        direct_res = await router.execute(
            AIExecutionRequest(
                capability=AICapability.TTS,
                action="synthesize",
                payload={"text": "テスト"},
            )
        )
        assert direct_res.success is False
        assert direct_res.route_used == AIAccessMode.LOCAL
        assert cloud_calls == 0


class TestProvidersTtsRestAPI:
    """Verify /api/v1/providers/* supports TTS local & cloud BYOK without secret leakage."""

    def test_providers_tts_local_and_cloud_crud_and_probe(self, tmp_path: Path) -> None:
        test_app = create_app()
        db = DatabaseManager(db_path=str(tmp_path / "providers_tts.db"))
        store = InMemoryCredentialStore()

        def tts_handler(request: httpx.Request) -> httpx.Response:
            if request.method == "GET":
                return httpx.Response(200, text="gpt-sovits ready")
            return httpx.Response(200, content=FAKE_MP3_BYTES)

        test_app.state.db_manager = db
        test_app.state.credential_store = store
        test_app.state.tts_transport = httpx.MockTransport(tts_handler)
        test_app.state.resolve_provider_dns = False

        headers = {"X-AIC-Session-Token": settings.session_token}
        with TestClient(test_app) as client:
            list_res = client.get("/api/v1/providers/profiles", headers=headers)
            assert list_res.status_code == 200
            tts_modes = {
                m["mode"]: m["status"]
                for m in list_res.json()["capability_access_modes"]["tts"]
            }
            assert tts_modes == {
                "local": "available",
                "byok_direct": "available",
                "managed_gateway": "disabled",
            }

            # Local GPT-SoVITS rejects LAN IP
            bad_local = client.post(
                "/api/v1/providers/profiles",
                headers=headers,
                json={
                    "profile_id": "tts_local_default",
                    "capability": "tts",
                    "provider": "gpt_sovits",
                    "model_id": "gpt-sovits-v2",
                    "access_mode": "local",
                    "base_url": "http://192.168.1.99:9880",
                    "disclosure_accepted": True,
                },
            )
            assert bad_local.status_code == 400

            # Valid Local GPT-SoVITS save + probe
            ok_local = client.post(
                "/api/v1/providers/profiles",
                headers=headers,
                json={
                    "profile_id": "tts_local_default",
                    "capability": "tts",
                    "provider": "gpt_sovits",
                    "model_id": "gpt-sovits-v2",
                    "access_mode": "local",
                    "base_url": DEFAULT_GPT_SOVITS_BASE_URL,
                    "disclosure_accepted": True,
                    "extra_config": {
                        "tts_enabled": True,
                        "ref_audio_path": r"D:\voices\miku.wav",
                        "prompt_text": "こんにちは。",
                    },
                },
            )
            assert ok_local.status_code == 200
            probe_local = client.post(
                "/api/v1/providers/profiles/tts_local_default/test",
                headers=headers,
            )
            assert probe_local.status_code == 200
            assert probe_local.json()["probe"]["ok"] is True
            assert probe_local.json()["profile"]["status"] == "configured"

            # Cloud TTS BYOK save + probe + zero secret leak
            ok_cloud = client.post(
                "/api/v1/providers/profiles",
                headers=headers,
                json={
                    "profile_id": "tts_byok_default",
                    "capability": "tts",
                    "provider": "openai_tts",
                    "model_id": "gpt-4o-mini-tts",
                    "access_mode": "byok_direct",
                    "base_url": "https://api.openai.com",
                    "disclosure_accepted": True,
                    "api_key": FAKE_TTS_KEY,
                    "extra_config": {"tts_enabled": True},
                },
            )
            assert ok_cloud.status_code == 200
            assert FAKE_TTS_KEY not in ok_cloud.text
            probe_cloud = client.post(
                "/api/v1/providers/profiles/tts_byok_default/test",
                headers=headers,
            )
            assert probe_cloud.status_code == 200
            assert probe_cloud.json()["probe"]["ok"] is True
            assert FAKE_TTS_KEY not in probe_cloud.text

            # Verify switching back to Local TTS (tts_enabled=True) disables tts_enabled on Cloud TTS (M-1)
            switch_local = client.post(
                "/api/v1/providers/profiles",
                headers=headers,
                json={
                    "profile_id": "tts_local_default",
                    "capability": "tts",
                    "provider": "gpt_sovits",
                    "model_id": "gpt-sovits-v2",
                    "access_mode": "local",
                    "base_url": DEFAULT_GPT_SOVITS_BASE_URL,
                    "disclosure_accepted": True,
                    "extra_config": {"tts_enabled": True},
                },
            )
            assert switch_local.status_code == 200
            after_switch = client.get("/api/v1/providers/profiles", headers=headers).json()["profiles"]
            by_id = {p["profile_id"]: p for p in after_switch}
            assert by_id["tts_local_default"]["extra_config"]["tts_enabled"] is True
            assert by_id["tts_byok_default"]["extra_config"]["tts_enabled"] is False
