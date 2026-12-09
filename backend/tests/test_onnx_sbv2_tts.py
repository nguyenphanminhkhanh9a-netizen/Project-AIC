"""Offline tests for Character Pack ONNX TTS (`OnnxStyleBertVits2TTSProvider`):
- Synthetic voice pack (`voice.onnx`, `config.json`, `style_vectors.npy`, `voice_manifest.json`) in `tmp_path`
- Mock `ort.InferenceSession` + mock `JapanesePhonemizer`
- Emotion -> `style_vectors.npy` mapping + intensity blending
- Valid 16-bit PCM WAV output in RAM (zero disk writes)
- Lazy-load, `app.state.onnx_tts_cache` reuse across turns, idle eviction
- SHA-256 integrity rejection (`voice_pack_integrity_error`), path traversal rejection,
  missing voice pack (`voice_pack_missing`), missing G2P (`local_tts_dependency_missing`)
- `/api/v1/providers/profiles` upsert + readiness probe for `tts_onnx_default`
- `ConversationOrchestrator` passing `emotion` & `intensity` into `onnx_sbv2`
"""

from __future__ import annotations

import hashlib
import io
import json
import wave
from pathlib import Path
from types import SimpleNamespace
from typing import Any

import httpx
import numpy as np
import pytest
from fastapi.testclient import TestClient

from app.api.v1.orchestrator_deps import build_orchestrator_from_state
from app.core.config import settings
from app.core.credential_store import InMemoryCredentialStore, build_byok_credential_ref
from app.core.session_hub import SessionHub
from app.main import create_app
from app.providers.gemini import DEFAULT_GEMINI_BASE_URL
from app.providers.gpt_sovits_tts import TTSProviderError
from app.providers.onnx_sbv2_tts import (
    OnnxStyleBertVits2TTSProvider,
    PhonemeFeatures,
    select_onnx_providers,
)
from app.storage.database import DatabaseManager
from app.storage.migrations import run_migrations
from app.storage.repositories import ProviderProfileRecord, ProviderProfileRepository

TEST_FAKE_KEY = "AIzaSyOnnxTtsOfflineTestKeyOnly123456"
REAL_CHARACTERS_DIR = Path(__file__).resolve().parents[1] / "app" / "resources" / "characters"


def _create_synthetic_voice_pack(
    characters_dir: Path,
    character_id: str = "miku_nakano",
    *,
    with_manifest: bool = True,
    override_sha256: str | None = None,
) -> Path:
    voice_dir = characters_dir / character_id / "voice"
    voice_dir.mkdir(parents=True, exist_ok=True)

    onnx_bytes = b"synthetic-onnx-model-bytes-for-offline-tests"
    (voice_dir / "voice.onnx").write_bytes(onnx_bytes)

    config = {
        "sampling_rate": 24000,
        "symbols": ["_", "^", "$", "a", "i", "u", "e", "o"],
        "style2id": {
            "Neutral": 0,
            "Happy": 1,
            "Shy": 2,
        },
        "emotion_to_style": {
            "neutral": "Neutral",
            "happy": "Happy",
            "shy": "Shy",
        },
    }
    (voice_dir / "config.json").write_text(json.dumps(config), encoding="utf-8")

    style_vectors = np.array(
        [
            [0.0, 0.0, 0.0, 0.0],  # Neutral
            [1.0, 0.0, 0.0, 0.0],  # Happy
            [0.0, 1.0, 0.0, 0.0],  # Shy
        ],
        dtype=np.float32,
    )
    np.save(voice_dir / "style_vectors.npy", style_vectors)

    if with_manifest:
        sha = override_sha256 or hashlib.sha256(onnx_bytes).hexdigest()
        (voice_dir / "voice_manifest.json").write_text(
            json.dumps({"schema_version": "1.0", "sha256": sha}),
            encoding="utf-8",
        )
    return voice_dir


class _FakeInput:
    def __init__(self, name: str) -> None:
        self.name = name


class _FakeOrtSession:
    def __init__(self) -> None:
        self.recorded_style_vecs: list[np.ndarray] = []

    def get_inputs(self) -> list[_FakeInput]:
        return [
            _FakeInput("x_tst"),
            _FakeInput("x_tst_lengths"),
            _FakeInput("tone"),
            _FakeInput("language"),
            _FakeInput("style_vec"),
        ]

    def run(self, output_names: Any, feeds: dict[str, Any]) -> list[np.ndarray]:
        self.recorded_style_vecs.append(np.array(feeds["style_vec"], dtype=np.float32))
        t = np.linspace(0.0, 0.1, 2400, dtype=np.float32)
        wave_out = 0.25 * np.sin(2 * np.pi * 440.0 * t)
        return [wave_out.astype(np.float32)]


class _FakePhonemizer:
    def phonemize(self, text: str, symbol_to_id: dict[str, int]) -> PhonemeFeatures:
        length = max(3, min(8, len(text)))
        return PhonemeFeatures(
            phones=np.ones((1, length), dtype=np.int64),
            tones=np.zeros((1, length), dtype=np.int64),
            word2ph=np.ones((1, length), dtype=np.int64),
            language_ids=np.zeros((1, length), dtype=np.int64),
        )


class TestOnnxStyleBertVits2TTSProvider:
    """Unit tests for `OnnxStyleBertVits2TTSProvider`."""

    def test_select_onnx_providers_prefers_directml_with_cpu_fallback(self) -> None:
        assert select_onnx_providers(["DmlExecutionProvider", "CPUExecutionProvider"]) == [
            "DmlExecutionProvider",
            "CPUExecutionProvider",
        ]
        assert select_onnx_providers(["CPUExecutionProvider"]) == ["CPUExecutionProvider"]

    def test_default_session_factory_falls_back_to_cpu_when_dml_fails(
        self, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        from app.providers.onnx_sbv2_tts import _default_onnx_session_factory

        calls: list[list[str]] = []

        class _FakeOrtModule:
            @staticmethod
            def get_available_providers() -> list[str]:
                return ["DmlExecutionProvider", "CPUExecutionProvider"]

            @staticmethod
            def InferenceSession(model_path: str, providers: list[str]) -> str:
                calls.append(list(providers))
                if "DmlExecutionProvider" in providers:
                    raise RuntimeError("DirectML device failed to initialize")
                return "cpu-session-ok"

        monkeypatch.setattr(
            "app.providers.onnx_sbv2_tts.importlib.import_module",
            lambda name: _FakeOrtModule if name == "onnxruntime" else __import__(name),
        )
        result = _default_onnx_session_factory(tmp_path / "voice.onnx")
        assert result == "cpu-session-ok"
        assert calls == [
            ["DmlExecutionProvider", "CPUExecutionProvider"],
            ["CPUExecutionProvider"],
        ]

    async def test_synthesizes_valid_wav_maps_emotion_and_evicts_idle(self, tmp_path: Path) -> None:
        _create_synthetic_voice_pack(tmp_path, "miku_nakano")
        fake_session = _FakeOrtSession()
        factory_calls = 0

        def session_factory(model_path: Path) -> _FakeOrtSession:
            nonlocal factory_calls
            factory_calls += 1
            assert model_path.name == "voice.onnx"
            return fake_session

        provider = OnnxStyleBertVits2TTSProvider(
            characters_dir=tmp_path,
            character_id="miku_nakano",
            idle_timeout_seconds=10.0,
            session_factory=session_factory,
            phonemizer=_FakePhonemizer(),
        )
        assert provider.is_loaded is False

        wav_bytes = await provider.synthesize(
            "おかえりなさい！",
            emotion="happy",
            intensity=0.8,
        )
        assert factory_calls == 1
        assert provider.is_loaded is True
        assert wav_bytes[:4] == b"RIFF"

        with wave.open(io.BytesIO(wav_bytes), "rb") as wf:
            assert wf.getnchannels() == 1
            assert wf.getsampwidth() == 2
            assert wf.getframerate() == 24000
            assert wf.getnframes() == 2400

        # Style vector blended between Neutral [0,0,0,0] and Happy [1,0,0,0] at intensity 0.8
        assert fake_session.recorded_style_vecs[0][0, 0] == pytest.approx(0.8)

        # Idle eviction frees memory
        assert provider.evict_if_idle(now=provider._last_used_at + 15.0) is True
        assert provider.is_loaded is False

    async def test_rejects_bad_sha256_path_traversal_missing_pack_and_missing_g2p(
        self, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        # 1) Path traversal blocked
        bad_provider = OnnxStyleBertVits2TTSProvider(
            characters_dir=tmp_path,
            character_id="../../etc",
            phonemizer=_FakePhonemizer(),
        )
        with pytest.raises(TTSProviderError) as exc_path:
            await bad_provider.synthesize("こんにちは")
        assert exc_path.value.error_code == "invalid_config"

        # 2) Missing voice pack
        missing_provider = OnnxStyleBertVits2TTSProvider(
            characters_dir=tmp_path,
            character_id="miku_nakano",
            phonemizer=_FakePhonemizer(),
        )
        with pytest.raises(TTSProviderError) as exc_missing:
            await missing_provider.synthesize("こんにちは")
        assert exc_missing.value.error_code == "voice_pack_missing"

        # 3) Bad SHA-256 rejected
        _create_synthetic_voice_pack(
            tmp_path,
            "miku_nakano",
            with_manifest=True,
            override_sha256="0" * 64,
        )
        tampered_provider = OnnxStyleBertVits2TTSProvider(
            characters_dir=tmp_path,
            character_id="miku_nakano",
            session_factory=lambda _: _FakeOrtSession(),
            phonemizer=_FakePhonemizer(),
        )
        with pytest.raises(TTSProviderError) as exc_sha:
            await tampered_provider.synthesize("こんにちは")
        assert exc_sha.value.error_code == "voice_pack_integrity_error"

        # 4) Missing pyopenjtalk G2P fails closed without Cloud fallback
        _create_synthetic_voice_pack(tmp_path, "miku_nakano", with_manifest=True)
        monkeypatch.setattr(
            "app.providers.onnx_sbv2_tts.importlib.import_module",
            lambda name: (_ for _ in ()).throw(ImportError(f"No module named {name}"))
            if name == "pyopenjtalk"
            else __import__(name),
        )
        no_g2p_provider = OnnxStyleBertVits2TTSProvider(
            characters_dir=tmp_path,
            character_id="miku_nakano",
            session_factory=lambda _: _FakeOrtSession(),
        )
        with pytest.raises(TTSProviderError) as exc_g2p:
            await no_g2p_provider.synthesize("こんにちは")
        assert exc_g2p.value.error_code == "local_tts_dependency_missing"


class TestOnnxStrategyOrchestratorAndApi:
    """Integration tests for `LocalAccessStrategy`, `ConversationOrchestrator`, and `/providers`."""

    async def test_orchestrator_passes_emotion_to_onnx_and_reuses_cache(self, tmp_path: Path) -> None:
        chars_dir = tmp_path / "chars"
        miku_dir = chars_dir / "miku_nakano"
        miku_dir.mkdir(parents=True)
        # Copy real manifest & persona/assets reference or create minimal manifest
        real_miku = REAL_CHARACTERS_DIR / "miku_nakano"
        (miku_dir / "manifest.json").write_text(
            (real_miku / "manifest.json").read_text(encoding="utf-8"),
            encoding="utf-8",
        )
        (miku_dir / "config").mkdir()
        (miku_dir / "config" / "persona.yaml").write_text(
            (real_miku / "config" / "persona.yaml").read_text(encoding="utf-8"),
            encoding="utf-8",
        )
        # Copy core assets so verify_files=True succeeds
        assets_dst = miku_dir / "assets" / "core"
        assets_dst.mkdir(parents=True)
        for asset_file in (real_miku / "assets" / "core").glob("*"):
            (assets_dst / asset_file.name).write_bytes(asset_file.read_bytes())

        _create_synthetic_voice_pack(chars_dir, "miku_nakano")

        db = DatabaseManager(str(tmp_path / "onnx_orch.db"))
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
                    profile_id="tts_onnx_default",
                    capability="tts",
                    provider="onnx_sbv2",
                    model_id="style-bert-vits2-onnx",
                    access_mode="local",
                    credential_ref="project-aic:local:onnx_sbv2:tts_onnx_default",
                    base_url="local://onnx-sbv2",
                    status="configured",
                    disclosure_accepted=True,
                    extra_config_json={"tts_enabled": True, "character_id": "miku_nakano"},
                )
            )

        fake_session = _FakeOrtSession()
        session_loads = 0

        def session_factory(path: Path) -> _FakeOrtSession:
            nonlocal session_loads
            session_loads += 1
            return fake_session

        state = SimpleNamespace(
            db_manager=db,
            credential_store=store,
            characters_dir=chars_dir,
            resolve_provider_dns=False,
            onnx_session_factory=session_factory,
            onnx_phonemizer=_FakePhonemizer(),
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
                                                    "reply_ja": "「えへへ、うれしいな！」",
                                                    "subtitle_vi": "Hehe, vui quá đi!",
                                                    "emotion": "shy",
                                                    "intensity": 0.9,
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
        out_1 = await orch_1.handle_user_text("conv-onnx-1", "Chào Miku")
        assert out_1.audio_id is not None

        orch_2 = await build_orchestrator_from_state(state, hub)
        out_2 = await orch_2.handle_user_text("conv-onnx-1", "Kể tiếp đi")
        assert out_2.audio_id is not None

        # Session loaded once across 2 turns, and Shy vector [0, 1, 0, 0] * 0.9 used!
        assert session_loads == 1
        assert fake_session.recorded_style_vecs[0][0, 1] == pytest.approx(0.9)

    def test_providers_api_upsert_and_probe_onnx_voice_pack(self, tmp_path: Path) -> None:
        chars_dir = tmp_path / "chars_api"
        chars_dir.mkdir()
        app = create_app()
        app.state.db_manager = DatabaseManager(str(tmp_path / "providers_onnx.db"))
        app.state.credential_store = InMemoryCredentialStore()
        app.state.characters_dir = chars_dir
        app.state.onnx_phonemizer_installed_override = True

        headers = {"X-AIC-Session-Token": settings.session_token}
        with TestClient(app) as client:
            save_res = client.post(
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
                    "extra_config": {"tts_enabled": True, "character_id": "miku_nakano"},
                },
            )
            assert save_res.status_code == 200

            # Probe before voice pack files exist -> connection_failed with clear message
            probe_missing = client.post(
                "/api/v1/providers/profiles/tts_onnx_default/test",
                headers=headers,
            )
            assert probe_missing.status_code == 200
            assert probe_missing.json()["probe"]["ok"] is False
            assert "voice.onnx" in probe_missing.json()["probe"]["message"]

            # Add synthetic voice pack -> probe succeeds!
            _create_synthetic_voice_pack(chars_dir, "miku_nakano")
            probe_ok = client.post(
                "/api/v1/providers/profiles/tts_onnx_default/test",
                headers=headers,
            )
            assert probe_ok.status_code == 200
            assert probe_ok.json()["probe"]["ok"] is True
            assert probe_ok.json()["profile"]["status"] == "configured"
