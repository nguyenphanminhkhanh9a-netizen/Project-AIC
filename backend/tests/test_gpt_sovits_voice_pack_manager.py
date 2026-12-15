"""Tests for Managed Local GPT-SoVITS Voice Pack Manager, audio quality params, and text-audio sync."""

from __future__ import annotations

import asyncio
import json
from pathlib import Path
from typing import Any

import httpx
import pytest
import yaml
from fastapi.testclient import TestClient

from app.core.audio_store import EphemeralAudioStore
from app.core.config import settings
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
from app.pipeline.security.ssrf_guard import SSRFSecurityError
from app.providers.gpt_sovits_manager import (
    GPTSoVitsServerManager,
    VoicePackError,
    inspect_voice_pack,
)
from app.providers.gpt_sovits_tts import (
    DEFAULT_GPT_SOVITS_BASE_URL,
    LocalGPTSoVitsTTSProvider,
    TTSProviderError,
    resolve_emotion_prosody,
)
from app.providers.local_strategy import LocalAccessStrategy
from app.storage.database import DatabaseManager
from app.storage.migrations import run_migrations
from app.storage.repositories import ProviderProfileRecord, ProviderProfileRepository

FAKE_WAV_BYTES = b"RIFF\x24\x00\x00\x00WAVEfmt \x10\x00\x00\x00\x01\x00\x01\x00"
CHARACTERS_DIR = Path(__file__).resolve().parents[1] / "app" / "resources" / "characters"


def _create_mock_voice_pack(root: Path, *, with_python: bool = True) -> Path:
    (root / "runtime_source").mkdir(parents=True, exist_ok=True)
    (root / "runtime_source" / "api_v2.py").write_text("# mock api_v2", encoding="utf-8")
    (root / "weights").mkdir(parents=True, exist_ok=True)
    (root / "references").mkdir(parents=True, exist_ok=True)

    (root / "weights" / "mikuA-e15.ckpt").write_bytes(b"gptA")
    (root / "weights" / "mikuA_e8_s1840.pth").write_bytes(b"sovitsA")
    (root / "weights" / "mikuG2-e15.ckpt").write_bytes(b"gptG2")
    (root / "weights" / "mikuG2_e8.pth").write_bytes(b"sovitsG2")

    (root / "references" / "reference1.wav").write_bytes(FAKE_WAV_BYTES)
    (root / "references" / "reference3.wav").write_bytes(FAKE_WAV_BYTES)

    if with_python:
        win_py = root / ".venv" / "Scripts"
        posix_py = root / ".venv" / "bin"
        win_py.mkdir(parents=True, exist_ok=True)
        posix_py.mkdir(parents=True, exist_ok=True)
        (win_py / "python.exe").write_bytes(b"")
        (posix_py / "python").write_bytes(b"")

    manifest = {
        "character": "Nakano Miku",
        "architecture": "gpt-sovits-v2",
        "default_variant": "G2",
        "variants": {
            "A": {
                "gpt_path": "weights/mikuA-e15.ckpt",
                "sovits_path": "weights/mikuA_e8_s1840.pth",
            },
            "G2": {
                "gpt_path": "weights/mikuG2-e15.ckpt",
                "sovits_path": "weights/mikuG2_e8.pth",
            },
        },
        "references": {
            "reference1": {
                "audio_path": "references/reference1.wav",
                "prompt_text": "こんにちは。",
                "seconds": 3.2,
            },
            "reference3": {
                "audio_path": "references/reference3.wav",
                "prompt_text": "風太郎、今日も頑張ろうね。",
                "seconds": 4.8,
            },
        },
    }
    (root / "manifest.json").write_text(json.dumps(manifest), encoding="utf-8")
    return root


class _FakeSubprocess:
    def __init__(self, pid: int = 43210, returncode: int | None = None) -> None:
        self.pid = pid
        self.returncode = returncode
        self.terminated = False
        self.killed = False
        self.stderr = None

    async def wait(self) -> int:
        if self.returncode is None:
            self.returncode = 0
        return self.returncode

    def terminate(self) -> None:
        self.terminated = True
        self.returncode = 0

    def kill(self) -> None:
        self.killed = True
        self.returncode = -9


class TestGptSovitsProviderQualityAndEmotionRefs:
    """Acceptance Criteria 1 & 2: inference params, RIFF guard, SSRF, and emotion_refs."""

    async def test_provider_sends_clean_inference_params_and_validates_riff(self) -> None:
        captured: list[dict[str, Any]] = []

        def handler(request: httpx.Request) -> httpx.Response:
            captured.append(json.loads(request.content.decode("utf-8")))
            return httpx.Response(200, content=FAKE_WAV_BYTES)

        provider = LocalGPTSoVitsTTSProvider(
            base_url=DEFAULT_GPT_SOVITS_BASE_URL,
            ref_audio_path=r"D:\Voices\reference3.wav",
            prompt_text="テストです。",
            transport=httpx.MockTransport(handler),
        )
        audio = await provider.synthesize("こんにちは。", "miku_ja_default")
        assert audio == FAKE_WAV_BYTES
        assert len(captured) == 1
        body = captured[0]
        assert body == {
            "text": "こんにちは。",
            "text_lang": "ja",
            "prompt_lang": "ja",
            "media_type": "wav",
            "top_k": 20,
            "top_p": 0.85,
            "temperature": 0.75,
            "repetition_penalty": 1.35,
            "speed_factor": 1.0,
            "text_split_method": "cut0",
            "ref_audio_path": r"D:\Voices\reference3.wav",
            "prompt_text": "テストです。",
        }
        assert "voice_profile_id" not in body

    async def test_provider_rejects_non_riff_audio_and_invalid_params_and_ssrf(self) -> None:
        with pytest.raises(SSRFSecurityError):
            LocalGPTSoVitsTTSProvider(base_url="http://192.168.1.10:9880")

        with pytest.raises(TTSProviderError) as exc_info:
            LocalGPTSoVitsTTSProvider(top_k=500)
        assert exc_info.value.error_code == "invalid_config"

        def bad_wav_handler(_request: httpx.Request) -> httpx.Response:
            return httpx.Response(200, content=b"NOT_A_WAV_FILE")

        provider = LocalGPTSoVitsTTSProvider(transport=httpx.MockTransport(bad_wav_handler))
        with pytest.raises(TTSProviderError) as audio_err:
            await provider.synthesize("こんにちは。", "miku")
        assert audio_err.value.error_code == "invalid_audio_output"

    async def test_local_strategy_selects_emotion_refs_and_falls_back(self, tmp_path: Path) -> None:
        db = DatabaseManager(db_path=str(tmp_path / "emotion_refs.db"))
        async with db.get_connection() as conn:
            await run_migrations(conn)
            repo = ProviderProfileRepository(conn)
            await repo.upsert(
                ProviderProfileRecord(
                    profile_id="tts_local_default",
                    capability=AICapability.TTS.value,
                    provider="gpt_sovits",
                    model_id="gpt-sovits-v2",
                    access_mode=AIAccessMode.LOCAL.value,
                    credential_ref="",
                    base_url=DEFAULT_GPT_SOVITS_BASE_URL,
                    status="configured",
                    disclosure_accepted=True,
                    extra_config_json={
                        "tts_enabled": True,
                        "ref_audio_path": r"D:\Voices\default.wav",
                        "prompt_text": "デフォルト。",
                        "emotion_refs": {
                            "shy": {
                                "ref_audio_path": r"D:\Voices\shy.wav",
                                "prompt_text": "えっと…恥ずかしい。",
                            }
                        },
                    },
                )
            )

        captured: list[dict[str, Any]] = []

        def handler(request: httpx.Request) -> httpx.Response:
            captured.append(json.loads(request.content.decode("utf-8")))
            return httpx.Response(200, content=FAKE_WAV_BYTES)

        strategy = LocalAccessStrategy(
            db_manager=db,
            transport=httpx.MockTransport(handler),
        )
        shy_res = await strategy.execute(
            AIExecutionRequest(
                capability=AICapability.TTS,
                action="synthesize",
                payload={"text": "あの…", "emotion": "shy"},
            )
        )
        assert shy_res.success is True
        assert captured[0]["ref_audio_path"] == r"D:\Voices\shy.wav"
        assert captured[0]["prompt_text"] == "えっと…恥ずかしい。"

        pout_res = await strategy.execute(
            AIExecutionRequest(
                capability=AICapability.TTS,
                action="synthesize",
                payload={"text": "ふん！", "emotion": "pout"},
            )
        )
        assert pout_res.success is True
        assert captured[1]["ref_audio_path"] == r"D:\Voices\default.wav"
        assert captured[1]["prompt_text"] == "デフォルト。"


class TestVoicePackManagerAndLifecycle:
    """Acceptance Criteria 3: inspect_voice_pack, path traversal, lock, FP32 yaml, env, stop."""

    def test_inspect_voice_pack_recommends_variant_a_reference3_fp32(self, tmp_path: Path) -> None:
        pack_dir = _create_mock_voice_pack(tmp_path / "miku_pack")
        result = inspect_voice_pack(str(pack_dir))
        assert result.character == "Nakano Miku"
        assert result.recommended_variant == "A"
        assert result.recommended_reference == "reference3"
        assert result.recommended_precision == "fp32"
        assert len(result.variants) == 2
        assert len(result.references) == 2

    def test_inspect_voice_pack_blocks_path_traversal(self, tmp_path: Path) -> None:
        pack_dir = _create_mock_voice_pack(tmp_path / "bad_pack")
        manifest = json.loads((pack_dir / "manifest.json").read_text(encoding="utf-8"))
        manifest["variants"]["A"]["gpt_path"] = "../../../../etc/passwd"
        (pack_dir / "manifest.json").write_text(json.dumps(manifest), encoding="utf-8")

        with pytest.raises(VoicePackError) as exc_info:
            inspect_voice_pack(str(pack_dir))
        assert exc_info.value.error_code == "path_traversal_blocked"

    async def test_manager_start_writes_fp32_yaml_isolated_env_and_prevents_double_spawn(
        self, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        pack_dir = _create_mock_voice_pack(tmp_path / "miku_pack")
        (pack_dir / "shared" / "chinese-roberta-wwm-ext-large").mkdir(parents=True, exist_ok=True)
        (pack_dir / "shared" / "chinese-hubert-base").mkdir(parents=True, exist_ok=True)
        (pack_dir / "nltk_data").mkdir(parents=True, exist_ok=True)
        (pack_dir / "nltk_data" / "punkt.zip").write_bytes(b"nltk")
        monkeypatch.setenv("NLTK_DATA", r"C:\host_nltk_should_be_overridden")

        spawn_calls: list[dict[str, Any]] = []
        server_alive = False
        exit_called = False

        def handler(request: httpx.Request) -> httpx.Response:
            nonlocal server_alive, exit_called
            if request.url.path == "/control" and request.url.params.get("command") == "exit":
                exit_called = True
                server_alive = False
                return httpx.Response(200, text="exiting")
            if server_alive:
                return httpx.Response(200, text="ok")
            raise httpx.ConnectError("not running")

        async def fake_spawn(*args: Any, **kwargs: Any) -> _FakeSubprocess:
            nonlocal server_alive
            spawn_calls.append({"args": args, "kwargs": kwargs})
            server_alive = True
            return _FakeSubprocess(pid=9988)

        monkeypatch.setattr(asyncio, "create_subprocess_exec", fake_spawn)

        manager = GPTSoVitsServerManager(
            startup_timeout_seconds=5.0,
            poll_interval_seconds=0.05,
            transport=httpx.MockTransport(handler),
        )

        res1, res2 = await asyncio.gather(
            manager.start_server(pack_dir=str(pack_dir), variant="A", precision="fp32", port=9880),
            manager.start_server(pack_dir=str(pack_dir), variant="A", precision="fp32", port=9880),
        )
        assert len(spawn_calls) == 1
        assert res1.state == "running"
        assert res2.state == "running"
        assert res1.managed is True
        assert res1.pid == 9988

        cfg = yaml.safe_load((pack_dir / "active_inference_managed.yaml").read_text(encoding="utf-8"))
        assert cfg["version"] == "v2"
        assert cfg["custom"]["is_half"] is False
        assert cfg["custom"]["device"] == "cuda"
        assert Path(cfg["custom"]["bert_base_path"]).resolve() == (
            pack_dir / "shared" / "chinese-roberta-wwm-ext-large"
        ).resolve()
        assert Path(cfg["custom"]["cnhuhbert_base_path"]).resolve() == (
            pack_dir / "shared" / "chinese-hubert-base"
        ).resolve()

        env = spawn_calls[0]["kwargs"]["env"]
        assert Path(env["TEMP"]).resolve().is_relative_to(pack_dir.resolve())
        assert Path(env["HF_HOME"]).resolve().is_relative_to(pack_dir.resolve())
        assert Path(env["TORCH_HOME"]).resolve().is_relative_to(pack_dir.resolve())
        assert Path(env["NLTK_DATA"]).resolve() == (pack_dir / "nltk_data").resolve()

        stopped = await manager.stop_server(port=9880)
        assert exit_called is True
        assert stopped.state == "stopped"
        assert stopped.managed is False

        await manager.shutdown()

    async def test_get_status_returns_starting_without_blocking_while_start_server_waits(
        self, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        pack_dir = _create_mock_voice_pack(tmp_path / "miku_pack")
        probe_count = 0

        def handler(request: httpx.Request) -> httpx.Response:
            nonlocal probe_count
            if request.url.path == "/control":
                return httpx.Response(200, text="exiting")
            probe_count += 1
            if probe_count >= 5:
                return httpx.Response(200, text="ok")
            raise httpx.ConnectError("still booting")

        async def fake_spawn(*_args: Any, **_kwargs: Any) -> _FakeSubprocess:
            return _FakeSubprocess(pid=7766)

        monkeypatch.setattr(asyncio, "create_subprocess_exec", fake_spawn)
        manager = GPTSoVitsServerManager(
            startup_timeout_seconds=5.0,
            poll_interval_seconds=0.05,
            transport=httpx.MockTransport(handler),
        )

        start_task = asyncio.create_task(
            manager.start_server(pack_dir=str(pack_dir), variant="A", precision="fp32", port=9880)
        )
        await asyncio.sleep(0.06)
        mid_status = await asyncio.wait_for(manager.get_status(), timeout=0.25)
        assert mid_status.state == "starting"
        assert mid_status.managed is True

        final_status = await start_task
        assert final_status.state == "running"
        await manager.shutdown()


class TestOrchestratorAudioSyncedFirstChunk:
    """Acceptance Criteria 4: synced first chunk, fail-safe timeout, and cancel safety."""

    async def test_synced_first_chunk_emits_response_then_chunk0_and_chunk1(
        self, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        db = DatabaseManager(db_path=str(tmp_path / "sync_orch.db"))
        async with db.get_connection() as conn:
            await run_migrations(conn)
            repo = ProviderProfileRepository(conn)
            await repo.upsert(
                ProviderProfileRecord(
                    profile_id="tts_local_default",
                    capability=AICapability.TTS.value,
                    provider="gpt_sovits",
                    model_id="gpt-sovits-v2",
                    access_mode=AIAccessMode.LOCAL.value,
                    credential_ref="",
                    base_url=DEFAULT_GPT_SOVITS_BASE_URL,
                    status="configured",
                    disclosure_accepted=True,
                    extra_config_json={
                        "tts_enabled": True,
                        "sync_first_audio_with_text": True,
                    },
                )
            )

        events: list[str] = []

        class _FakeStrategy:
            mode = AIAccessMode.BYOK_DIRECT

            async def execute(self, request: AIExecutionRequest) -> AIExecutionResult:
                if request.capability == AICapability.LLM:
                    return AIExecutionResult(
                        capability=AICapability.LLM,
                        success=True,
                        data={
                            "assistant_turn": {
                                "turn_id": "t1",
                                "text": "うん、わかった。今日も一緒に頑張ろうね！",
                                "output_language": "ja-JP",
                                "subtitle_translations": {"vi-VN": "Ừ, tớ hiểu rồi. Cùng cố gắng nhé!"},
                                "emotion": {"label": "happy", "intensity": 0.8},
                                "tts": {"voice_profile_id": "miku", "speed": 1.0, "pitch_shift": 0.0},
                                "scene": "sakura_night",
                                "animation": "speaking",
                            }
                        },
                        route_used=AIAccessMode.BYOK_DIRECT,
                    )
                return AIExecutionResult(
                    capability=AICapability.TTS,
                    success=True,
                    data={
                        "audio_bytes_b64": "UklGRg==",
                        "mime_type": "audio/wav",
                    },
                    route_used=AIAccessMode.LOCAL,
                )

        class _FakeLocalTtsStrategy(_FakeStrategy):
            mode = AIAccessMode.LOCAL

        router = AIAccessRouter()
        router.register_strategy(_FakeStrategy())
        router.register_strategy(_FakeLocalTtsStrategy())
        router.set_route(AICapability.LLM, AIAccessMode.BYOK_DIRECT)
        router.set_route(AICapability.TTS, AIAccessMode.LOCAL)

        hub = SessionHub()
        orig_broadcast = hub.broadcast

        async def capture_broadcast(conv_id: str, envelope: Any) -> int:
            events.append(envelope.type.value)
            return await orig_broadcast(conv_id, envelope)

        monkeypatch.setattr(hub, "broadcast", capture_broadcast)

        orchestrator = ConversationOrchestrator(
            db_manager=db,
            ai_router=router,
            session_hub=hub,
            characters_dir=CHARACTERS_DIR,
            audio_store=EphemeralAudioStore(),
        )
        outcome = await orchestrator.handle_user_text("conv-sync-1", "Chào Miku!")
        assert outcome.audio_id is not None
        assert events.index(EventType.ASSISTANT_RESPONSE.value) < events.index(
            EventType.TTS_AUDIO_CHUNK.value
        )
        assert events.count(EventType.TTS_AUDIO_CHUNK.value) == 2
        assert EventType.TTS_AUDIO_COMPLETED.value in events

    async def test_synced_first_chunk_timeout_is_failsafe_and_delivers_text(
        self, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        db = DatabaseManager(db_path=str(tmp_path / "sync_timeout.db"))
        async with db.get_connection() as conn:
            await run_migrations(conn)
            repo = ProviderProfileRepository(conn)
            await repo.upsert(
                ProviderProfileRecord(
                    profile_id="tts_local_default",
                    capability=AICapability.TTS.value,
                    provider="gpt_sovits",
                    model_id="gpt-sovits-v2",
                    access_mode=AIAccessMode.LOCAL.value,
                    credential_ref="",
                    base_url=DEFAULT_GPT_SOVITS_BASE_URL,
                    status="configured",
                    disclosure_accepted=True,
                    extra_config_json={
                        "tts_enabled": True,
                        "sync_first_audio_with_text": True,
                        "first_chunk_sync_timeout_s": 0.1,
                    },
                )
            )

        events: list[str] = []
        tts_texts: list[str] = []

        class _SlowTtsStrategy:
            mode = AIAccessMode.LOCAL

            async def execute(self, request: AIExecutionRequest) -> AIExecutionResult:
                tts_texts.append(str(request.payload.get("text", "")))
                await asyncio.sleep(0.25)
                return AIExecutionResult(
                    capability=AICapability.TTS,
                    success=True,
                    data={"audio_bytes_b64": "UklGRg==", "mime_type": "audio/wav"},
                    route_used=AIAccessMode.LOCAL,
                )

        class _FastLlmStrategy:
            mode = AIAccessMode.BYOK_DIRECT

            async def execute(self, _request: AIExecutionRequest) -> AIExecutionResult:
                return AIExecutionResult(
                    capability=AICapability.LLM,
                    success=True,
                    data={
                        "assistant_turn": {
                            "turn_id": "t2",
                            "text": "おはようございます。今日もよろしくね！",
                            "output_language": "ja-JP",
                            "subtitle_translations": {"vi-VN": "Chào buổi sáng. Hôm nay cùng cố gắng nhé!"},
                            "emotion": {"label": "happy", "intensity": 0.7},
                            "tts": {"voice_profile_id": "miku", "speed": 1.0, "pitch_shift": 0.0},
                            "scene": "sakura_night",
                            "animation": "speaking",
                        }
                    },
                    route_used=AIAccessMode.BYOK_DIRECT,
                )

        router = AIAccessRouter()
        router.register_strategy(_FastLlmStrategy())
        router.register_strategy(_SlowTtsStrategy())
        router.set_route(AICapability.LLM, AIAccessMode.BYOK_DIRECT)
        router.set_route(AICapability.TTS, AIAccessMode.LOCAL)

        hub = SessionHub()
        orig_broadcast = hub.broadcast

        async def capture_broadcast(conv_id: str, envelope: Any) -> int:
            events.append(envelope.type.value)
            return await orig_broadcast(conv_id, envelope)

        monkeypatch.setattr(hub, "broadcast", capture_broadcast)

        orchestrator = ConversationOrchestrator(
            db_manager=db,
            ai_router=router,
            session_hub=hub,
            characters_dir=CHARACTERS_DIR,
            audio_store=EphemeralAudioStore(),
        )
        outcome = await orchestrator.handle_user_text("conv-sync-timeout", "Chào buổi sáng")
        assert outcome.assistant_turn.text == "おはようございます。今日もよろしくね！"
        assert EventType.ASSISTANT_RESPONSE.value in events
        assert events.index(EventType.ASSISTANT_RESPONSE.value) < events.index(
            EventType.TTS_AUDIO_CHUNK.value
        )
        assert events.count(EventType.TTS_AUDIO_CHUNK.value) == 2
        assert len(tts_texts) == 2
        assert tts_texts[0].startswith("おはようございます")
        assert EventType.TURN_COMPLETED.value in events


class TestGptSovitsRestEndpoints:
    """Acceptance Criteria 5: 5 new REST endpoints auth, validation, and preview."""

    def test_endpoints_require_auth_and_handle_inspect_status_and_preview(
        self, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        pack_dir = _create_mock_voice_pack(tmp_path / "miku_pack")
        app = create_app()
        app.state.db_manager = DatabaseManager(db_path=str(tmp_path / "api_test.db"))
        app.state.credential_store = InMemoryCredentialStore()

        def preview_handler(_request: httpx.Request) -> httpx.Response:
            return httpx.Response(200, content=FAKE_WAV_BYTES)

        app.state.tts_transport = httpx.MockTransport(preview_handler)
        app.state.gpt_sovits_manager = GPTSoVitsServerManager(
            transport=httpx.MockTransport(lambda _r: httpx.Response(200, text="ok"))
        )

        monkeypatch.setattr(settings, "session_token", "test-secret-token")
        headers = {"X-AIC-Session-Token": "test-secret-token"}

        with TestClient(app) as client:
            # Unauthorized rejected
            assert (
                client.post(
                    "/api/v1/providers/tts/gpt-sovits/inspect-pack",
                    json={"pack_dir": str(pack_dir)},
                ).status_code
                == 401
            )

            # Inspect pack 404
            not_found = client.post(
                "/api/v1/providers/tts/gpt-sovits/inspect-pack",
                headers=headers,
                json={"pack_dir": str(tmp_path / "does_not_exist")},
            )
            assert not_found.status_code == 404

            # Inspect pack 200
            inspected = client.post(
                "/api/v1/providers/tts/gpt-sovits/inspect-pack",
                headers=headers,
                json={"pack_dir": str(pack_dir)},
            )
            assert inspected.status_code == 200
            assert inspected.json()["recommended_variant"] == "A"
            assert inspected.json()["recommended_reference"] == "reference3"

            # Server status 200
            status_resp = client.get(
                "/api/v1/providers/tts/gpt-sovits/server/status",
                headers=headers,
            )
            assert status_resp.status_code == 200
            assert status_resp.json()["state"] == "external_running"

            # Preview 200 audio/wav
            preview_resp = client.post(
                "/api/v1/providers/tts/gpt-sovits/preview",
                headers=headers,
                json={"base_url": DEFAULT_GPT_SOVITS_BASE_URL},
            )
            assert preview_resp.status_code == 200
            assert preview_resp.headers["content-type"].startswith("audio/wav")
            assert preview_resp.content == FAKE_WAV_BYTES


class TestBootAutoStartWarmupAndFriendlyStarting:
    """Tests for lifespan auto_start_server, warm-up, failure isolation & friendly starting msg."""

    async def test_lifespan_autostart_runs_start_and_warmup_and_cancels_on_shutdown(
        self, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        pack_dir = _create_mock_voice_pack(tmp_path / "miku_pack")
        ref_wav = pack_dir / "references" / "reference3.wav"
        db = DatabaseManager(db_path=str(tmp_path / "autostart.db"))
        async with db.get_connection() as conn:
            await run_migrations(conn)
            await ProviderProfileRepository(conn).upsert(
                ProviderProfileRecord(
                    profile_id="tts_local_default",
                    capability=AICapability.TTS.value,
                    provider="gpt_sovits",
                    model_id="gpt-sovits-v2",
                    access_mode=AIAccessMode.LOCAL.value,
                    credential_ref="",
                    base_url="http://127.0.0.1:9885",
                    status="configured",
                    disclosure_accepted=True,
                    extra_config_json={
                        "tts_enabled": True,
                        "auto_start_server": True,
                        "pack_dir": str(pack_dir),
                        "variant": "A",
                        "precision": "fp32",
                        "ref_audio_path": str(ref_wav),
                        "prompt_text": "風太郎、今日も頑張ろうね。",
                    },
                )
            )

        warmup_texts: list[str] = []

        def tts_handler(request: httpx.Request) -> httpx.Response:
            body = json.loads(request.content.decode("utf-8"))
            warmup_texts.append(body["text"])
            return httpx.Response(200, content=FAKE_WAV_BYTES)

        app = create_app()
        app.state.db_manager = db
        app.state.tts_transport = httpx.MockTransport(tts_handler)

        start_calls: list[dict[str, Any]] = []
        shutdown_called = False

        async def fake_start_server(**kwargs: Any) -> Any:
            start_calls.append(kwargs)
            return type("Status", (), {"state": "running"})()

        async def fake_shutdown() -> None:
            nonlocal shutdown_called
            shutdown_called = True

        monkeypatch.setattr(app.state.gpt_sovits_manager, "start_server", fake_start_server)
        monkeypatch.setattr(app.state.gpt_sovits_manager, "shutdown", fake_shutdown)

        with TestClient(app):
            task = app.state.gpt_sovits_autostart_task
            assert task is not None
            await asyncio.wait_for(asyncio.wrap_future(asyncio.run_coroutine_threadsafe(asyncio.sleep(0), asyncio.get_running_loop())) if False else asyncio.sleep(0.05), timeout=1.0)

        assert len(start_calls) == 1
        assert start_calls[0]["pack_dir"] == str(pack_dir)
        assert start_calls[0]["port"] == 9885
        assert warmup_texts == ["はい。"]
        assert shutdown_called is True

    @pytest.mark.parametrize(
        ("extra_override"),
        [
            {"auto_start_server": False, "tts_enabled": True},
            {"auto_start_server": True, "tts_enabled": False},
            {"auto_start_server": True, "tts_enabled": True, "pack_dir": ""},
        ],
    )
    async def test_lifespan_skips_autostart_when_disabled_or_missing_pack(
        self,
        tmp_path: Path,
        monkeypatch: pytest.MonkeyPatch,
        extra_override: dict[str, Any],
    ) -> None:
        pack_dir = _create_mock_voice_pack(tmp_path / "miku_pack")
        db = DatabaseManager(db_path=str(tmp_path / "skip_autostart.db"))
        extra = {
            "tts_enabled": True,
            "auto_start_server": True,
            "pack_dir": str(pack_dir),
            **extra_override,
        }
        async with db.get_connection() as conn:
            await run_migrations(conn)
            await ProviderProfileRepository(conn).upsert(
                ProviderProfileRecord(
                    profile_id="tts_local_default",
                    capability=AICapability.TTS.value,
                    provider="gpt_sovits",
                    model_id="gpt-sovits-v2",
                    access_mode=AIAccessMode.LOCAL.value,
                    credential_ref="",
                    base_url=DEFAULT_GPT_SOVITS_BASE_URL,
                    status="configured",
                    disclosure_accepted=True,
                    extra_config_json=extra,
                )
            )

        app = create_app()
        app.state.db_manager = db
        called = False

        async def fake_start_server(**_kwargs: Any) -> Any:
            nonlocal called
            called = True
            return type("Status", (), {"state": "running"})()

        monkeypatch.setattr(app.state.gpt_sovits_manager, "start_server", fake_start_server)
        with TestClient(app):
            assert app.state.gpt_sovits_autostart_task is None
        assert called is False

    def test_lifespan_boot_survives_autostart_failure_and_records_error(
        self, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        pack_dir = _create_mock_voice_pack(tmp_path / "miku_pack")
        db = DatabaseManager(db_path=str(tmp_path / "fail_autostart.db"))

        async def _seed() -> None:
            async with db.get_connection() as conn:
                await run_migrations(conn)
                await ProviderProfileRepository(conn).upsert(
                    ProviderProfileRecord(
                        profile_id="tts_local_default",
                        capability=AICapability.TTS.value,
                        provider="gpt_sovits",
                        model_id="gpt-sovits-v2",
                        access_mode=AIAccessMode.LOCAL.value,
                        credential_ref="",
                        base_url=DEFAULT_GPT_SOVITS_BASE_URL,
                        status="configured",
                        disclosure_accepted=True,
                        extra_config_json={
                            "tts_enabled": True,
                            "auto_start_server": True,
                            "pack_dir": str(pack_dir),
                        },
                    )
                )

        asyncio.run(_seed())
        app = create_app()
        app.state.db_manager = db

        async def failing_start(**_kwargs: Any) -> Any:
            raise VoicePackError("server_crashed_on_startup", "Mock boot crash", status_code=500)

        monkeypatch.setattr(app.state.gpt_sovits_manager, "start_server", failing_start)

        with TestClient(app) as client:
            health = client.get("/api/v1/health")
            assert health.status_code == 200

        assert app.state.gpt_sovits_manager._last_error == "Mock boot crash"

    async def test_local_strategy_returns_friendly_message_while_server_starting(
        self, tmp_path: Path
    ) -> None:
        db = DatabaseManager(db_path=str(tmp_path / "friendly_starting.db"))
        async with db.get_connection() as conn:
            await run_migrations(conn)
            await ProviderProfileRepository(conn).upsert(
                ProviderProfileRecord(
                    profile_id="tts_local_default",
                    capability=AICapability.TTS.value,
                    provider="gpt_sovits",
                    model_id="gpt-sovits-v2",
                    access_mode=AIAccessMode.LOCAL.value,
                    credential_ref="",
                    base_url=DEFAULT_GPT_SOVITS_BASE_URL,
                    status="configured",
                    disclosure_accepted=True,
                    extra_config_json={"tts_enabled": True},
                )
            )

        def fail_connect(_request: httpx.Request) -> httpx.Response:
            raise httpx.ConnectError("still starting")

        manager = GPTSoVitsServerManager()
        manager._state = "starting"

        strategy = LocalAccessStrategy(
            db_manager=db,
            transport=httpx.MockTransport(fail_connect),
            gpt_sovits_manager=manager,
        )
        res = await strategy.execute(
            AIExecutionRequest(
                capability=AICapability.TTS,
                action="synthesize",
                payload={"text": "こんにちは。"},
            )
        )
        assert res.success is False
        assert res.data.get("error_code") == "tts_server_starting"
        assert "Máy chủ giọng nói đang khởi động" in (res.error_message or "")


class TestEmotionProsodyAndExtraReferences:
    """Tests for resolve_emotion_prosody, strategy integration, extra .wav discovery & preview."""

    def test_resolve_emotion_prosody_scales_clamps_and_respects_disabled(self) -> None:
        # neutral returns unchanged
        assert resolve_emotion_prosody("neutral", 0.9) == (1.0, 0.75, 0.85)
        assert resolve_emotion_prosody("", 0.9) == (1.0, 0.75, 0.85)

        # enabled=False returns unchanged
        assert resolve_emotion_prosody("happy", 1.0, 1.0, 0.75, 0.85, enabled=False) == (
            1.0,
            0.75,
            0.85,
        )

        # happy keeps speed=1.0 (clean split_bucket) while modulating temp/top_p
        h_speed, h_temp, h_top_p = resolve_emotion_prosody("happy", 1.0)
        assert (h_speed, h_temp, h_top_p) == (1.0, 0.83, 0.89)

        # shy decreases temp/top_p while keeping speed=1.0
        s_speed, s_temp, s_top_p = resolve_emotion_prosody("shy", 0.5)
        assert (s_speed, s_temp, s_top_p) == (1.0, 0.725, 0.835)

        # comforting decreases temp/top_p more while keeping speed=1.0
        c_speed, c_temp, c_top_p = resolve_emotion_prosody("comforting", 1.0)
        assert (c_speed, c_temp, c_top_p) == (1.0, 0.68, 0.81)

        # pout increases temp/top_p slightly while keeping speed=1.0
        p_speed, p_temp, p_top_p = resolve_emotion_prosody("pout", 1.0)
        assert (p_speed, p_temp, p_top_p) == (1.0, 0.81, 0.87)

        # manual base_speed_factor is respected and clamped in [0.80, 1.25]
        assert resolve_emotion_prosody("happy", 2.0, 1.24, 1.03, 0.94) == (1.24, 1.05, 0.95)
        assert resolve_emotion_prosody("comforting", 2.0, 0.82, 0.56, 0.71) == (0.82, 0.55, 0.70)
        assert resolve_emotion_prosody("happy", 1.0, 1.50, 0.75, 0.85) == (1.25, 0.83, 0.89)
        assert resolve_emotion_prosody("comforting", 1.0, 0.50, 0.75, 0.85) == (0.80, 0.68, 0.81)

    async def test_local_strategy_applies_emotion_prosody_and_can_disable(
        self, tmp_path: Path
    ) -> None:
        db = DatabaseManager(db_path=str(tmp_path / "prosody_strategy.db"))
        async with db.get_connection() as conn:
            await run_migrations(conn)
            repo = ProviderProfileRepository(conn)
            await repo.upsert(
                ProviderProfileRecord(
                    profile_id="tts_local_default",
                    capability=AICapability.TTS.value,
                    provider="gpt_sovits",
                    model_id="gpt-sovits-v2",
                    access_mode=AIAccessMode.LOCAL.value,
                    credential_ref="",
                    base_url=DEFAULT_GPT_SOVITS_BASE_URL,
                    status="configured",
                    disclosure_accepted=True,
                    extra_config_json={
                        "tts_enabled": True,
                        "emotion_prosody_enabled": True,
                    },
                )
            )

        captured: list[dict[str, Any]] = []

        def handler(request: httpx.Request) -> httpx.Response:
            captured.append(json.loads(request.content.decode("utf-8")))
            return httpx.Response(200, content=FAKE_WAV_BYTES)

        strategy = LocalAccessStrategy(
            db_manager=db,
            transport=httpx.MockTransport(handler),
        )
        res = await strategy.execute(
            AIExecutionRequest(
                capability=AICapability.TTS,
                action="synthesize",
                payload={"text": "大丈夫だよ。", "emotion": "comforting", "intensity": 0.9},
            )
        )
        assert res.success is True
        assert captured[0]["speed_factor"] == 1.0
        assert captured[0]["temperature"] < 0.75

        # Disable emotion_prosody_enabled
        async with db.get_connection() as conn:
            await ProviderProfileRepository(conn).upsert(
                ProviderProfileRecord(
                    profile_id="tts_local_default",
                    capability=AICapability.TTS.value,
                    provider="gpt_sovits",
                    model_id="gpt-sovits-v2",
                    access_mode=AIAccessMode.LOCAL.value,
                    credential_ref="",
                    base_url=DEFAULT_GPT_SOVITS_BASE_URL,
                    status="configured",
                    disclosure_accepted=True,
                    extra_config_json={
                        "tts_enabled": True,
                        "emotion_prosody_enabled": False,
                    },
                )
            )

        res2 = await strategy.execute(
            AIExecutionRequest(
                capability=AICapability.TTS,
                action="synthesize",
                payload={"text": "大丈夫だよ。", "emotion": "comforting", "intensity": 0.9},
            )
        )
        assert res2.success is True
        assert captured[1]["speed_factor"] == 1.0
        assert captured[1]["temperature"] == 0.75

    def test_inspect_voice_pack_discovers_extra_wav_and_txt_without_duplicates(
        self, tmp_path: Path
    ) -> None:
        pack_dir = _create_mock_voice_pack(tmp_path / "miku_pack")
        extra_wav = pack_dir / "references" / "g1_mi_00004.wav"
        extra_wav.write_bytes(FAKE_WAV_BYTES)
        (pack_dir / "references" / "g1_mi_00004.txt").write_text(
            "えっと…その、ありがとう。",
            encoding="utf-8",
        )

        result = inspect_voice_pack(str(pack_dir))
        names = [r.name for r in result.references]
        assert names == ["reference1", "reference3", "g1_mi_00004"]
        assert result.references[2].prompt_text == "えっと…その、ありがとう。"
        assert result.references[2].exists is True

    def test_preview_endpoint_modulates_prosody_by_emotion(
        self, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        app = create_app()
        app.state.db_manager = DatabaseManager(db_path=str(tmp_path / "preview_prosody.db"))
        app.state.credential_store = InMemoryCredentialStore()
        captured: list[dict[str, Any]] = []

        def preview_handler(request: httpx.Request) -> httpx.Response:
            captured.append(json.loads(request.content.decode("utf-8")))
            return httpx.Response(200, content=FAKE_WAV_BYTES)

        app.state.tts_transport = httpx.MockTransport(preview_handler)
        monkeypatch.setattr(settings, "session_token", "test-secret-token")

        with TestClient(app) as client:
            resp = client.post(
                "/api/v1/providers/tts/gpt-sovits/preview",
                headers={"X-AIC-Session-Token": "test-secret-token"},
                json={
                    "base_url": DEFAULT_GPT_SOVITS_BASE_URL,
                    "emotion": "happy",
                    "intensity": 0.85,
                    "emotion_prosody_enabled": True,
                },
            )
            assert resp.status_code == 200
            assert captured[0]["speed_factor"] == 1.0
            assert captured[0]["temperature"] > 0.75

    async def test_manager_startup_timeout_and_windows_tree_kill_on_stop(
        self, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        manager = GPTSoVitsServerManager()
        assert manager._startup_timeout_seconds == 90.0

        tree_killed_pids: list[int] = []

        async def fake_tree_kill(pid: int) -> None:
            tree_killed_pids.append(pid)

        class _HangingProc:
            pid = 43210
            returncode: int | None = None
            terminated = False
            killed = False

            async def wait(self) -> int:
                if self.killed or self.terminated:
                    self.returncode = 0
                    return 0
                await asyncio.sleep(10)
                return 0

            def terminate(self) -> None:
                self.terminated = True

            def kill(self) -> None:
                self.killed = True

        fake_proc = _HangingProc()
        manager._process = fake_proc  # type: ignore[assignment]
        manager._state = "running"

        monkeypatch.setattr("app.providers.gpt_sovits_manager.os.name", "nt")
        monkeypatch.setattr(manager, "_terminate_process_tree_windows", fake_tree_kill)

        await manager._stop_server_unlocked(9880)
        assert tree_killed_pids == [43210]
        assert fake_proc.terminated is True
        assert manager._state == "stopped"
