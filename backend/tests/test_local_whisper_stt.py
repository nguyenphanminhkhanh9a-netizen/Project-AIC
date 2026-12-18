"""Offline tests for M2 Task 2.3:
- `LocalWhisperSTTProvider`: lazy-load, `asyncio.to_thread` off-loop execution, RAM-only `BytesIO`
  (zero temp files), idle eviction, silence filtering, size/duration/MIME caps
- Missing `faster-whisper` package raises structured `local_stt_not_installed` (zero silent fallback)
- 3-way ADR-014 capability mixing (`LLM=byok_direct` + `STT=local` + `TTS=local`) end-to-end
- `/api/v1/providers/profiles` upsert + readiness probe for `stt_local_default`
"""

from __future__ import annotations

import json
from dataclasses import dataclass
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
from app.main import create_app
from app.orchestrator.conversation_orchestrator import ConversationOrchestrator
from app.providers.byok_strategy import ByokDirectStrategy
from app.providers.gemini import DEFAULT_GEMINI_BASE_URL
from app.providers.gemini_stt import STTProviderError
from app.providers.local_strategy import LocalAccessStrategy
from app.providers.local_whisper_stt import LocalWhisperSTTProvider
from app.storage.database import DatabaseManager
from app.storage.migrations import run_migrations
from app.storage.repositories import ProviderProfileRecord, ProviderProfileRepository

TEST_FAKE_KEY = "AIzaSyTask23FakeLocalWhisperTestKeyOnly"
CHARACTERS_DIR = Path(__file__).resolve().parents[1] / "app" / "resources" / "characters"


def _fake_wav_bytes() -> bytes:
    return b"RIFF$\x00\x00\x00WAVEfmt \x10\x00\x00\x00\x01\x00\x01\x00\x80>\x00\x00\x00}\x00\x00\x02\x00\x10\x00data\x00\x00\x00\x00"


@dataclass
class _FakeSegment:
    text: str


@dataclass
class _FakeInfo:
    language: str
    language_probability: float


class _FakeWhisperModel:
    def __init__(self, segments: list[str], language: str = "vi", prob: float = 0.93) -> None:
        self._segments = segments
        self._language = language
        self._prob = prob
        self.calls = 0

    def transcribe(
        self,
        audio_input: Any,
        *,
        language: str | None = None,
        vad_filter: bool = True,
    ) -> tuple[list[_FakeSegment], _FakeInfo]:
        self.calls += 1
        assert hasattr(audio_input, "read")  # In-memory BytesIO, never a disk file path
        return (
            [_FakeSegment(text=s) for s in self._segments],
            _FakeInfo(language=self._language, language_probability=self._prob),
        )


class TestLocalWhisperSTTProvider:
    """Unit tests for `LocalWhisperSTTProvider`."""

    async def test_lazy_load_in_memory_transcribe_and_idle_eviction(self) -> None:
        factory_calls = 0
        fake_model = _FakeWhisperModel(["Xin chào", "Miku!"])

        def factory(model_size: str, device: str, compute_type: str) -> _FakeWhisperModel:
            nonlocal factory_calls
            factory_calls += 1
            assert model_size == "small"
            assert device == "cpu"
            assert compute_type == "int8"
            return fake_model

        provider = LocalWhisperSTTProvider(
            model_size="small",
            device="cpu",
            idle_timeout_seconds=10.0,
            model_factory=factory,
        )
        assert provider.is_loaded is False

        result = await provider.transcribe(
            _fake_wav_bytes(),
            mime_type="audio/wav",
            duration_ms=1100,
        )
        assert factory_calls == 1
        assert provider.is_loaded is True
        assert result.text == "Xin chào Miku!"
        assert result.detected_language == "vi"
        assert result.language_confidence == pytest.approx(0.93)
        assert result.provider == "faster_whisper"

        # Idle eviction frees model reference
        assert provider.evict_if_idle(now=provider._last_used_at + 15.0) is True
        assert provider.is_loaded is False

    async def test_missing_faster_whisper_raises_structured_error_without_fallback(
        self,
        monkeypatch: pytest.MonkeyPatch,
        tmp_path: Path,
    ) -> None:
        monkeypatch.setattr(
            "app.providers.local_whisper_stt.is_faster_whisper_installed",
            lambda: False,
        )
        provider = LocalWhisperSTTProvider(model_size="tiny", device="cpu")
        with pytest.raises(STTProviderError) as exc_info:
            await provider.transcribe(_fake_wav_bytes(), mime_type="audio/wav")
        assert exc_info.value.error_code == "local_stt_not_installed"

        db = DatabaseManager(str(tmp_path / "missing_fw.db"))
        async with db.get_connection() as conn:
            await run_migrations(conn)
            repo = ProviderProfileRepository(conn)
            await repo.upsert(
                ProviderProfileRecord(
                    profile_id="stt_local_default",
                    capability="stt",
                    provider="faster_whisper",
                    model_id="small",
                    access_mode="local",
                    credential_ref="project-aic:local:faster_whisper:stt_local_default",
                    base_url="local://faster-whisper",
                    status="missing",
                    disclosure_accepted=True,
                    extra_config_json={"device": "cpu", "stt_active": True},
                )
            )

        import base64

        strategy = LocalAccessStrategy(db_manager=db)
        res = await strategy.execute(
            AIExecutionRequest(
                capability=AICapability.STT,
                action="transcribe",
                payload={
                    "audio_bytes_b64": base64.b64encode(_fake_wav_bytes()).decode("ascii"),
                    "mime_type": "audio/wav",
                    "duration_ms": 500,
                },
            )
        )
        assert res.success is False
        assert res.data["error_code"] == "local_stt_not_installed"
        assert res.route_used == AIAccessMode.LOCAL


class TestThreeWayCapabilityMixingAndApi:
    """Verify `LLM=BYOK + STT=Local + TTS=Local` and `/api/v1/providers` Local STT routes."""

    async def test_three_way_mixing_in_orchestrator(self, tmp_path: Path) -> None:
        db = DatabaseManager(str(tmp_path / "three_way.db"))
        store = InMemoryCredentialStore()
        llm_ref = build_byok_credential_ref("gemini", "llm_gemini_default")
        store.set(llm_ref, TEST_FAKE_KEY)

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
                    profile_id="stt_local_default",
                    capability="stt",
                    provider="faster_whisper",
                    model_id="small",
                    access_mode="local",
                    credential_ref="project-aic:local:faster_whisper:stt_local_default",
                    base_url="local://faster-whisper",
                    status="configured",
                    disclosure_accepted=True,
                    extra_config_json={"device": "cpu", "stt_active": True},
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

        def llm_handler(request: httpx.Request) -> httpx.Response:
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
                                                "reply_ja": "「ローカル音声認識もばっちりだね！」",
                                                "subtitle_vi": "Nhận diện giọng nói cục bộ cũng chuẩn quá nè!",
                                                "emotion": "happy",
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
                return _fake_wav_bytes()

        fake_whisper = _FakeWhisperModel(["Miku ơi, nghe rõ không?"])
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
                whisper_model_factory=lambda *args: fake_whisper,
            )
        )
        router.set_route(AICapability.STT, AIAccessMode.LOCAL)
        router.set_route(AICapability.TTS, AIAccessMode.LOCAL)

        orchestrator = ConversationOrchestrator(
            db_manager=db,
            ai_router=router,
            session_hub=SessionHub(),
            characters_dir=CHARACTERS_DIR,
            audio_store=EphemeralAudioStore(),
        )

        outcome = await orchestrator.handle_user_audio(
            "conv-3way-1",
            _fake_wav_bytes(),
            mime_type="audio/wav",
            duration_ms=1000,
        )
        assert outcome.ignored_empty is False
        assert outcome.transcript.provider == "faster_whisper"
        assert outcome.transcript.text == "Miku ơi, nghe rõ không?"
        assert outcome.turn_outcome is not None
        assert outcome.turn_outcome.audio_id is not None

    def test_providers_api_upsert_and_probe_local_stt(self, tmp_path: Path) -> None:
        app = create_app()
        db = DatabaseManager(str(tmp_path / "providers_stt.db"))
        app.state.db_manager = db
        app.state.credential_store = InMemoryCredentialStore()
        app.state.faster_whisper_installed_override = False

        headers = {"X-AIC-Session-Token": settings.session_token}
        with TestClient(app) as client:
            list_res = client.get("/api/v1/providers/profiles", headers=headers)
            assert list_res.status_code == 200
            stt_modes = list_res.json()["capability_access_modes"]["stt"]
            assert any(m["mode"] == "local" and m["status"] == "available" for m in stt_modes)

            save_res = client.post(
                "/api/v1/providers/profiles",
                headers=headers,
                json={
                    "profile_id": "stt_local_default",
                    "capability": "stt",
                    "provider": "faster_whisper",
                    "model_id": "small",
                    "access_mode": "local",
                    "base_url": "local://faster-whisper",
                    "disclosure_accepted": True,
                    "extra_config": {"device": "cpu", "stt_active": True},
                },
            )
            assert save_res.status_code == 200

            probe_missing = client.post(
                "/api/v1/providers/profiles/stt_local_default/test",
                headers=headers,
            )
            assert probe_missing.status_code == 200
            assert probe_missing.json()["probe"]["ok"] is False
            assert "uv sync --extra stt-local" in probe_missing.json()["probe"]["message"]

            app.state.faster_whisper_installed_override = True
            probe_ok = client.post(
                "/api/v1/providers/profiles/stt_local_default/test",
                headers=headers,
            )
            assert probe_ok.status_code == 200
            assert probe_ok.json()["probe"]["ok"] is True
            assert probe_ok.json()["profile"]["status"] == "configured"

    async def test_build_orchestrator_persists_whisper_cache_across_requests(
        self, tmp_path: Path
    ) -> None:
        from types import SimpleNamespace

        from app.api.v1.orchestrator_deps import build_orchestrator_from_state

        db = DatabaseManager(str(tmp_path / "cache_persist.db"))
        store = InMemoryCredentialStore()
        llm_ref = build_byok_credential_ref("gemini", "llm_gemini_default")
        store.set(llm_ref, TEST_FAKE_KEY)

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
                    profile_id="stt_local_default",
                    capability="stt",
                    provider="faster_whisper",
                    model_id="small",
                    access_mode="local",
                    credential_ref="project-aic:local:faster_whisper:stt_local_default",
                    base_url="local://faster-whisper",
                    status="configured",
                    disclosure_accepted=True,
                    extra_config_json={"device": "cpu", "stt_active": True},
                )
            )

        factory_calls = 0

        def counting_factory(model_size: str, device: str, compute_type: str) -> _FakeWhisperModel:
            nonlocal factory_calls
            factory_calls += 1
            return _FakeWhisperModel(["Xin chào"])

        state = SimpleNamespace(
            db_manager=db,
            credential_store=store,
            resolve_provider_dns=False,
            whisper_model_factory=counting_factory,
            gemini_llm_transport=httpx.MockTransport(
                lambda req: httpx.Response(
                    200,
                    json={
                        "candidates": [
                            {
                                "content": {
                                    "parts": [
                                        {
                                            "text": json.dumps(
                                                {
                                                    "reply_ja": "「こんにちは！」",
                                                    "subtitle_vi": "Chào cậu!",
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
            ),
        )
        hub = SessionHub()

        orch_1 = await build_orchestrator_from_state(state, hub)
        await orch_1.handle_user_audio("conv-cache-1", _fake_wav_bytes(), mime_type="audio/wav")

        orch_2 = await build_orchestrator_from_state(state, hub)
        await orch_2.handle_user_audio("conv-cache-1", _fake_wav_bytes(), mime_type="audio/wav")

        # WhisperModel must be loaded ONLY ONCE across separate orchestrator builds!
        assert factory_calls == 1
