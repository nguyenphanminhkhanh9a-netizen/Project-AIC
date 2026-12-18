"""Offline unit and integration tests for ONNX sole TTS engine & M1 closeout:
- Loopback-only SSRF guard (`validate_local_loopback_url` in `ssrf_guard.py`)
- `ByokDirectStrategy` rejects `AICapability.TTS` with `unsupported_capability`
- `LocalAccessStrategy` + `ByokDirectStrategy` + `AIAccessRouter` (mixed LLM=BYOK + TTS=Local ONNX, zero silent fallback)
- `EphemeralAudioStore` + `GET /api/v1/audio/{audio_id}` (auth, `Cache-Control: no-store`, TTL & LRU eviction)
- `ConversationOrchestrator` TTS integration (ADR-003 ja-JP only, NFR-05 non-fatal TTS error, NFR-03 latency)
- `/api/v1/providers/*` ONNX-only TTS CRUD (rejects legacy `gpt_sovits` & `openai_tts` with HTTP 400)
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
from app.pipeline.security.ssrf_guard import SSRFSecurityError, validate_local_loopback_url
from app.providers.byok_strategy import ByokDirectStrategy
from app.providers.gemini import DEFAULT_GEMINI_BASE_URL
from app.providers.local_strategy import LocalAccessStrategy
from app.providers.tts_errors import TTSProviderError
from app.storage.database import DatabaseManager
from app.storage.migrations import run_migrations
from app.storage.repositories import ProviderProfileRecord, ProviderProfileRepository

FAKE_WAV_BYTES = b"RIFF\x24\x00\x00\x00WAVEfmt \x10\x00\x00\x00\x01\x00\x01\x00"
FAKE_GEMINI_KEY = "AIzaSyTask13FakeGeminiKey1234567890"
CHARACTERS_DIR = Path(__file__).resolve().parents[1] / "app" / "resources" / "characters"


class TestLoopbackGuardAndByokTtsRejection:
    """Verify loopback lock in ssrf_guard and BYOK TTS rejection (ONNX sole engine)."""

    @pytest.mark.parametrize(
        "bad_url",
        [
            "http://192.168.1.50:11434/v1",
            "https://example.com:11434/v1",
            "http://10.0.0.5:11434",
            "ftp://127.0.0.1:11434",
            "http://user:pass@127.0.0.1:11434",
        ],
    )
    def test_local_loopback_guard_rejects_non_loopback(self, bad_url: str) -> None:
        with pytest.raises(SSRFSecurityError):
            validate_local_loopback_url(bad_url)

    def test_local_loopback_guard_allows_ollama_loopback(self) -> None:
        assert validate_local_loopback_url("http://127.0.0.1:11434/v1/") == "http://127.0.0.1:11434/v1"
        assert validate_local_loopback_url("http://localhost:11434/v1") == "http://localhost:11434/v1"

    async def test_byok_strategy_rejects_tts_capability(self, tmp_path: Path) -> None:
        db = DatabaseManager(db_path=str(tmp_path / "byok_tts_reject.db"))
        async with db.get_connection() as conn:
            await run_migrations(conn)
        strategy = ByokDirectStrategy(
            db_manager=db,
            credential_store=InMemoryCredentialStore(),
            resolve_dns=False,
        )
        res = await strategy.execute(
            AIExecutionRequest(
                capability=AICapability.TTS,
                action="synthesize",
                payload={"text": "こんにちは。"},
            )
        )
        assert res.success is False
        assert res.data["error_code"] == "unsupported_capability"
        assert res.route_used == AIAccessMode.BYOK_DIRECT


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
    """Verify mixed LLM=BYOK + TTS=Local ONNX, ADR-003 ja-JP only, and NFR-05 resilience."""

    async def _seed_llm_and_tts(
        self,
        db: DatabaseManager,
        store: InMemoryCredentialStore,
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
            await repo.upsert(
                ProviderProfileRecord(
                    profile_id="tts_onnx_default",
                    capability="tts",
                    provider="onnx_sbv2",
                    model_id="style-bert-vits2-onnx",
                    access_mode="local",
                    credential_ref="byok:onnx_sbv2:tts_onnx_default",
                    base_url="local://onnx-sbv2",
                    status="configured",
                    disclosure_accepted=True,
                    extra_config_json={
                        "tts_enabled": True,
                        "character_id": "miku_nakano",
                    },
                )
            )

    async def test_mixed_llm_byok_and_tts_local_sends_only_japanese_to_tts(
        self, tmp_path: Path
    ) -> None:
        db = DatabaseManager(db_path=str(tmp_path / "mixed_local.db"))
        store = InMemoryCredentialStore()
        await self._seed_llm_and_tts(db, store)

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

        class _FakeOnnxProvider:
            voice_pack_dir = None
            mime_type = "audio/wav"

            async def synthesize(
                self,
                text: str,
                voice_profile_id: str = "default_ja_voice",
                *,
                emotion: str = "neutral",
                intensity: float = 0.5,
                **kwargs: Any,
            ) -> bytes:
                tts_texts.append(text)
                return FAKE_WAV_BYTES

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
                characters_dir=CHARACTERS_DIR,
                onnx_tts_cache={"miku_nakano": _FakeOnnxProvider()},  # type: ignore[dict-item]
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
        await self._seed_llm_and_tts(db, store)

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

        class _FailingOnnxProvider:
            voice_pack_dir = None
            mime_type = "audio/wav"

            async def synthesize(
                self,
                text: str,
                voice_profile_id: str = "default_ja_voice",
                *,
                emotion: str = "neutral",
                intensity: float = 0.5,
                **kwargs: Any,
            ) -> bytes:
                raise TTSProviderError("voice_pack_missing", "ONNX voice pack unavailable")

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
                characters_dir=CHARACTERS_DIR,
                onnx_tts_cache={"miku_nakano": _FailingOnnxProvider()},  # type: ignore[dict-item]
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

        err_frames = [f for f in ws.frames if f["type"] == EventType.ERROR.value]
        assert len(err_frames) == 1
        assert err_frames[0]["payload"]["code"] == "tts_unavailable"
        assert err_frames[0]["payload"]["non_fatal"] is True
        assert ws.frames[-1]["type"] == EventType.TURN_COMPLETED.value

        # Verify LocalAccessStrategy standalone fails closed without fallback
        direct_res = await router.execute(
            AIExecutionRequest(
                capability=AICapability.TTS,
                action="synthesize",
                payload={"text": "テスト", "character_id": "miku_nakano"},
            )
        )
        assert direct_res.success is False
        assert direct_res.route_used == AIAccessMode.LOCAL


class TestProvidersTtsRestAPI:
    """Verify /api/v1/providers/* allows only Local ONNX TTS and rejects legacy TTS providers."""

    def test_providers_tts_onnx_only_and_rejects_legacy_providers(self, tmp_path: Path) -> None:
        test_app = create_app()
        db = DatabaseManager(db_path=str(tmp_path / "providers_tts.db"))
        store = InMemoryCredentialStore()

        test_app.state.db_manager = db
        test_app.state.credential_store = store
        test_app.state.resolve_provider_dns = False
        test_app.state.auto_warmup_onnx_on_boot = False

        headers = {"X-AIC-Session-Token": settings.session_token}
        with TestClient(test_app) as client:
            list_res = client.get("/api/v1/providers/profiles", headers=headers)
            assert list_res.status_code == 200
            tts_modes = {
                m["mode"]: m["status"]
                for m in list_res.json()["capability_access_modes"]["tts"]
            }
            assert tts_modes == {"local": "available"}

            # Legacy Local GPT-SoVITS rejected with HTTP 400
            bad_gpt = client.post(
                "/api/v1/providers/profiles",
                headers=headers,
                json={
                    "profile_id": "tts_local_default",
                    "capability": "tts",
                    "provider": "gpt_sovits",
                    "model_id": "gpt-sovits-v2",
                    "access_mode": "local",
                    "base_url": "http://127.0.0.1:9880",
                    "disclosure_accepted": True,
                },
            )
            assert bad_gpt.status_code == 400

            # Legacy Cloud TTS (openai_tts) rejected with HTTP 400
            bad_cloud = client.post(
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
                },
            )
            assert bad_cloud.status_code == 400

            # Valid ONNX SBV2 save succeeds
            ok_onnx = client.post(
                "/api/v1/providers/profiles",
                headers=headers,
                json={
                    "profile_id": "tts_onnx_default",
                    "capability": "tts",
                    "provider": "onnx_sbv2",
                    "model_id": "style-bert-vits2-onnx",
                    "access_mode": "local",
                    "base_url": "local://onnx-sbv2",
                    "disclosure_accepted": True,
                    "extra_config": {
                        "tts_enabled": True,
                        "character_id": "miku_nakano",
                    },
                },
            )
            assert ok_onnx.status_code == 200
            saved_body = ok_onnx.json()
            assert saved_body["profile_id"] == "tts_onnx_default"
            assert saved_body["provider"] == "onnx_sbv2"
            assert saved_body["access_mode"] == "local"
            assert saved_body["extra_config"]["tts_enabled"] is True
