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
import sys
import wave
import zipfile
from pathlib import Path
from types import SimpleNamespace
from typing import Any

import httpx
import numpy as np
import pytest
from fastapi.testclient import TestClient

from app.api.v1.orchestrator_deps import build_orchestrator_from_state
from app.core import config as app_config
from app.core.config import settings
from app.core.credential_store import InMemoryCredentialStore, build_byok_credential_ref
from app.core.session_hub import SessionHub
from app.domain.contracts import AIAccessMode, AICapability, AIExecutionRequest
from app.main import create_app
from app.providers.gemini import DEFAULT_GEMINI_BASE_URL
from app.providers.gpt_sovits_tts import TTSProviderError
from app.providers.local_strategy import LocalAccessStrategy
from app.providers.onnx_jp_bert import (
    DEBERTA_ONNX_MODEL_URL,
    DEBERTA_ONNX_VOCAB_URL,
    CharVocabTokenizer,
    OnnxDebertaDownloader,
    OnnxJapaneseDebertaEngine,
)
from app.providers.onnx_jp_g2p import g2p_jp_sbv2, normalize_jp_text
from app.providers.onnx_sbv2_tts import (
    DEFAULT_SBV2_SYMBOLS,
    ONNX_EMOTION_ACTING_RECIPES,
    SBV2_JP_LANGUAGE_ID,
    SBV2_JP_TONE_START,
    OnnxStyleBertVits2TTSProvider,
    OpenJTalkPhonemizer,
    PhonemeFeatures,
    resolve_mapped_emotions,
    resolve_onnx_acting_weights,
    resolve_onnx_emotion_prosody,
    select_onnx_providers,
)
from app.providers.onnx_voice_installer import (
    OnnxCatalogEntry,
    OnnxVoiceCatalogDownloader,
    OnnxVoiceInstallerError,
    extract_and_validate_onnx_voice_pack,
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

        # Style vector extrapolated from Neutral [0,0,0,0] -> Happy [1,0,0,0] at intensity 0.8:
        # 0.35 + (1.80 - 0.35) * 0.8 = 1.51
        assert fake_session.recorded_style_vecs[0][0, 0] == pytest.approx(1.51)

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

        # Session loaded once across 2 turns, and Shy extrapolated weight at 0.9:
        # 0.35 + (1.85 - 0.35) * 0.9 = 1.7
        assert session_loads == 1
        assert fake_session.recorded_style_vecs[0][0, 1] == pytest.approx(1.7)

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


def _build_onnx_zip_bytes(
    *,
    prefix: str = "",
    onnx_bytes: bytes = b"synthetic-onnx-bytes-for-test",
    style_names: list[str] | None = None,
    manifest_sha: str | None = None,
    extra_files: dict[str, bytes] | None = None,
    symlink_name: str | None = None,
) -> bytes:
    styles = style_names or ["Neutral", "Happy", "Sad", "Angry", "Surprise", "Gentle", "Shy"]
    style2id = {name: idx for idx, name in enumerate(styles)}
    cfg = {
        "sampling_rate": 44100,
        "symbols": ["_", "^", "$", "pau", "k", "o", "n", "i", "ch", "w", "a"],
        "style2id": style2id,
    }
    sv = np.zeros((len(styles), 4), dtype=np.float32)
    for i in range(len(styles)):
        sv[i, 0] = float(i + 1)
    sv_buf = io.BytesIO()
    np.save(sv_buf, sv, allow_pickle=False)

    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w", compression=zipfile.ZIP_DEFLATED) as zf:
        zf.writestr(f"{prefix}voice.onnx", onnx_bytes)
        zf.writestr(f"{prefix}config.json", json.dumps(cfg))
        zf.writestr(f"{prefix}style_vectors.npy", sv_buf.getvalue())
        if manifest_sha is not None:
            zf.writestr(
                f"{prefix}voice_manifest.json",
                json.dumps({"schema_version": "1.0", "sha256": manifest_sha}),
            )
        if extra_files:
            for name, content in extra_files.items():
                zf.writestr(name, content)
        if symlink_name is not None:
            zi = zipfile.ZipInfo(symlink_name)
            zi.create_system = 3
            zi.external_attr = (0o120777 << 16)
            zf.writestr(zi, "/etc/passwd")
    return buf.getvalue()


class TestOnnxTier1ExpressiveEngineAndManager:
    def test_resolve_onnx_emotion_prosody_nine_emotions_and_bounds(self) -> None:
        assert resolve_onnx_emotion_prosody("neutral", 0.9) == (1.0, 0.423, 0.6, 0.82)
        assert resolve_onnx_emotion_prosody("happy", 1.0, enabled=False) == (1.0, 0.45, 0.6, 0.82)

        for emo in (
            "neutral",
            "happy",
            "shy",
            "pout",
            "comforting",
            "sad",
            "surprised",
            "thinking",
            "angry",
        ):
            ls_0, sdp_0, ns_0, nsw_0 = resolve_onnx_emotion_prosody(emo, 0.0)
            assert (ls_0, sdp_0, ns_0, nsw_0) == (1.0, 0.45, 0.6, 0.82)
            ls_1, sdp_1, ns_1, nsw_1 = resolve_onnx_emotion_prosody(emo, 1.0)
            assert 0.75 <= ls_1 <= 1.35
            assert 0.0 <= sdp_1 <= 0.8
            assert 0.3 <= ns_1 <= 0.9
            assert 0.4 <= nsw_1 <= 1.1

        # Clamping bounds
        assert resolve_onnx_emotion_prosody("surprised", 1.0, base_length_scale=0.75, base_sdp_ratio=0.78) == (
            0.75,
            0.8,
            0.6,
            0.82,
        )

    def test_auto_maps_nine_emotions_to_style2id_without_emotion_to_style(self) -> None:
        style2id = {
            "Neutral": 0,
            "Happy": 1,
            "Shy": 2,
            "Gentle": 3,
            "Angry": 4,
            "Sad": 5,
            "Surprise": 6,
            "Thinking": 7,
        }
        mapped = resolve_mapped_emotions(style2id, {})
        assert mapped["neutral"] == "Neutral"
        assert mapped["happy"] == "Happy"
        assert mapped["shy"] == "Shy"
        assert mapped["comforting"] == "Gentle"
        assert mapped["pout"] == "Angry"
        assert mapped["sad"] == "Sad"
        assert mapped["surprised"] == "Surprise"
        assert mapped["thinking"] == "Thinking"
        assert mapped["angry"] == "Angry"

    def test_openjtalk_phonemizer_extracts_hts_pitch_accent_and_pau(
        self, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        fake_pyopenjtalk = SimpleNamespace(
            extract_fullcontext=lambda _text: [
                "xx^xx-sil+k=o/A:xx+xx+xx/B:xx",
                "xx^sil-k+o=n/A:-2+1+3/B:xx",
                "sil^k-o+n=n/A:-1+2+3/B:xx",
                "k^o-n+pau=a/A:0+3+3/B:xx",
                "o^n-pau+a=i/A:xx+xx+xx/B:xx",
                "n^pau-a+sil=xx/A:1+4+3/B:xx",
                "pau^a-sil+xx=xx/A:xx+xx+xx/B:xx",
            ]
        )
        monkeypatch.setitem(sys.modules, "pyopenjtalk", fake_pyopenjtalk)
        symbol_to_id = {"_": 0, "^": 1, "$": 2, "pau": 3, "k": 4, "o": 5, "n": 6, "a": 7}
        features = OpenJTalkPhonemizer().phonemize("こん、あ", symbol_to_id)
        assert features.tones.shape == features.phones.shape
        assert features.tones.dtype == np.int64
        tones_list = features.tones[0].tolist()
        # Contains both 0 and 1 pitch tones, and preserves mid-utterance pau token (id=3)
        assert 1 in tones_list
        assert 0 in tones_list
        assert 3 in features.phones[0].tolist()

    def test_archive_importer_validates_nested_zip_and_blocks_attacks(
        self, tmp_path: Path
    ) -> None:
        dest = tmp_path / "custom" / "miku_nakano" / "onnx_voice"

        # 1. Valid nested archive auto-generates voice_manifest.json SHA-256
        valid_zip = tmp_path / "valid.aicvoice"
        valid_zip.write_bytes(_build_onnx_zip_bytes(prefix="miku_pack/"))
        out = extract_and_validate_onnx_voice_pack(valid_zip, dest)
        assert (out / "voice.onnx").is_file()
        assert (out / "voice_manifest.json").is_file()

        # 2. Zip-Slip blocked
        slip_zip = tmp_path / "slip.zip"
        slip_zip.write_bytes(_build_onnx_zip_bytes(extra_files={"../../evil.onnx": b"bad"}))
        with pytest.raises(OnnxVoiceInstallerError) as slip_exc:
            extract_and_validate_onnx_voice_pack(slip_zip, dest)
        assert slip_exc.value.error_code == "zip_slip_blocked"

        # 3. Symlink blocked
        sym_zip = tmp_path / "symlink.zip"
        sym_zip.write_bytes(_build_onnx_zip_bytes(symlink_name="bad_link.txt"))
        with pytest.raises(OnnxVoiceInstallerError) as sym_exc:
            extract_and_validate_onnx_voice_pack(sym_zip, dest)
        assert sym_exc.value.error_code == "symlink_blocked"

        # 4. Disallowed extension blocked
        exe_zip = tmp_path / "exe.zip"
        exe_zip.write_bytes(_build_onnx_zip_bytes(extra_files={"payload.py": b"print(1)"}))
        with pytest.raises(OnnxVoiceInstallerError) as exe_exc:
            extract_and_validate_onnx_voice_pack(exe_zip, dest)
        assert exe_exc.value.error_code == "disallowed_file_type"

        # 5. Zip bomb blocked
        bomb_zip = tmp_path / "bomb.zip"
        bomb_zip.write_bytes(_build_onnx_zip_bytes(onnx_bytes=b"A" * 4096))
        with pytest.raises(OnnxVoiceInstallerError) as bomb_exc:
            extract_and_validate_onnx_voice_pack(bomb_zip, dest, max_uncompressed_bytes=1024)
        assert bomb_exc.value.error_code == "zip_bomb_blocked"

        # 6. Bad manifest SHA-256 blocked
        bad_sha_zip = tmp_path / "bad_sha.zip"
        bad_sha_zip.write_bytes(_build_onnx_zip_bytes(manifest_sha="0" * 64))
        with pytest.raises(OnnxVoiceInstallerError) as sha_exc:
            extract_and_validate_onnx_voice_pack(bad_sha_zip, dest)
        assert sha_exc.value.error_code == "voice_pack_integrity_error"

        # 7. Corrupt / pickled style_vectors.npy blocked
        corrupt_npy_zip = tmp_path / "bad_npy.zip"
        buf = io.BytesIO()
        with zipfile.ZipFile(buf, "w") as zf:
            zf.writestr("voice.onnx", b"onnx")
            zf.writestr("config.json", json.dumps({"sampling_rate": 44100}))
            zf.writestr("style_vectors.npy", b"not-a-valid-npy")
        corrupt_npy_zip.write_bytes(buf.getvalue())
        with pytest.raises(OnnxVoiceInstallerError) as npy_exc:
            extract_and_validate_onnx_voice_pack(corrupt_npy_zip, dest)
        assert npy_exc.value.error_code == "invalid_style_vectors"

    @pytest.mark.asyncio
    async def test_catalog_downloader_ssrf_range_resume_sha_cancel_and_lock(
        self, tmp_path: Path
    ) -> None:
        archive_bytes = _build_onnx_zip_bytes()
        archive_sha = hashlib.sha256(archive_bytes).hexdigest()

        # 1. SSRF domain blocked
        bad_entry = OnnxCatalogEntry(
            character_id="miku_nakano",
            label="Miku",
            version="1.0",
            size_mb=1.0,
            license="CC-BY-4.0",
            url="https://evil.example.com/voice.zip",
            sha256=archive_sha,
        )
        dl_ssrf = OnnxVoiceCatalogDownloader(
            install_root=tmp_path / "ssrf_root",
            catalog=(bad_entry,),
            min_free_disk_bytes=1,
        )
        with pytest.raises(OnnxVoiceInstallerError) as ssrf_exc:
            await dl_ssrf.start_install("miku_nakano")
        assert ssrf_exc.value.error_code == "ssrf_blocked"

        # 2. HTTP Range resume + SHA verification + atomic install
        range_headers: list[str | None] = []

        def range_handler(request: httpx.Request) -> httpx.Response:
            range_hdr = request.headers.get("Range")
            range_headers.append(range_hdr)
            if range_hdr == "bytes=10-":
                return httpx.Response(
                    206,
                    content=archive_bytes[10:],
                    headers={"Content-Length": str(len(archive_bytes) - 10)},
                )
            return httpx.Response(
                200,
                content=archive_bytes,
                headers={"Content-Length": str(len(archive_bytes))},
            )

        good_entry = OnnxCatalogEntry(
            character_id="miku_nakano",
            label="Miku Open",
            version="1.0",
            size_mb=0.1,
            license="MIT",
            url="https://huggingface.co/open/miku/resolve/main/voice.zip",
            sha256=archive_sha,
        )
        install_root = tmp_path / "dl_root"
        part_path = install_root / "miku_nakano" / ".miku_nakano_onnx_voice.zip.part"
        part_path.parent.mkdir(parents=True, exist_ok=True)
        part_path.write_bytes(archive_bytes[:10])

        dl_ok = OnnxVoiceCatalogDownloader(
            install_root=install_root,
            catalog=(good_entry,),
            transport=httpx.MockTransport(range_handler),
            min_free_disk_bytes=1,
        )
        await dl_ok.start_install("miku_nakano")
        task = dl_ok._tasks["miku_nakano"]
        await task
        assert range_headers == ["bytes=10-"]
        assert dl_ok.get_status("miku_nakano").state == "completed"
        assert (install_root / "miku_nakano" / "onnx_voice" / "voice.onnx").is_file()
        assert not part_path.exists()

        # 3. Bad SHA-256 cleans up .part and sets error
        bad_sha_entry = good_entry.model_copy(update={"sha256": "f" * 64})
        dl_bad_sha = OnnxVoiceCatalogDownloader(
            install_root=tmp_path / "bad_sha_root",
            catalog=(bad_sha_entry,),
            transport=httpx.MockTransport(range_handler),
            min_free_disk_bytes=1,
        )
        await dl_bad_sha.start_install("miku_nakano")
        await dl_bad_sha._tasks["miku_nakano"]
        assert dl_bad_sha.get_status("miku_nakano").state == "error"
        assert not (tmp_path / "bad_sha_root" / "miku_nakano" / ".miku_nakano_onnx_voice.zip.part").exists()

        # 4. Cancel cleans up .part
        dl_cancel = OnnxVoiceCatalogDownloader(
            install_root=tmp_path / "cancel_root",
            catalog=(good_entry,),
            transport=httpx.MockTransport(range_handler),
            min_free_disk_bytes=1,
        )
        cancel_part = tmp_path / "cancel_root" / "miku_nakano" / ".miku_nakano_onnx_voice.zip.part"
        cancel_part.parent.mkdir(parents=True, exist_ok=True)
        cancel_part.write_bytes(b"partial")
        cancelled = await dl_cancel.cancel_install("miku_nakano")
        assert cancelled.state == "cancelled"
        assert not cancel_part.exists()

    def test_providers_onnx_inspect_import_and_preview_endpoints(
        self, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        chars_dir = tmp_path / "characters"
        chars_dir.mkdir(parents=True, exist_ok=True)
        custom_dir = tmp_path / "custom_chars"
        monkeypatch.setattr(app_config.settings, "custom_characters_dir", str(custom_dir))

        external_pack = tmp_path / "external_miku_onnx"
        _create_synthetic_voice_pack(external_pack.parent, external_pack.name)
        # Move out of nested voice/ so external_pack directly holds voice.onnx
        voice_sub = external_pack / "voice"
        for f in voice_sub.iterdir():
            f.replace(external_pack / f.name)
        voice_sub.rmdir()

        app = create_app()
        app.state.db_manager = DatabaseManager(db_path=str(tmp_path / "onnx_api.db"))
        app.state.credential_store = InMemoryCredentialStore()
        app.state.characters_dir = chars_dir
        app.state.onnx_phonemizer_installed_override = True
        app.state.onnx_session_factory = lambda _p: _FakeOrtSession()
        app.state.onnx_phonemizer = _FakePhonemizer()
        monkeypatch.setattr(settings, "session_token", "onnx-test-token")
        headers = {"X-AIC-Session-Token": "onnx-test-token"}

        with TestClient(app) as client:
            # 1. Inspect external directory
            insp = client.get(
                "/api/v1/providers/tts/onnx/inspect",
                params={"character_id": "miku_nakano", "voice_pack_dir": str(external_pack)},
                headers=headers,
            )
            assert insp.status_code == 200
            assert insp.json()["source_kind"] == "external"
            assert insp.json()["pack_folder_name"] == "external_miku_onnx"

            # 2. Import invalid Zip-Slip archive -> 400 without leaking host paths
            slip_bytes = _build_onnx_zip_bytes(extra_files={"../../escape.onnx": b"bad"})
            bad_import = client.post(
                "/api/v1/providers/tts/onnx/import",
                headers=headers,
                data={"character_id": "miku_nakano"},
                files={"file": ("evil.zip", slip_bytes, "application/zip")},
            )
            assert bad_import.status_code == 400
            assert str(custom_dir.resolve()) not in bad_import.text
            assert ".onnx_voice_staging_" not in bad_import.text

            # 3. Import valid .aicvoice archive
            good_bytes = _build_onnx_zip_bytes()
            good_import = client.post(
                "/api/v1/providers/tts/onnx/import",
                headers=headers,
                data={"character_id": "miku_nakano"},
                files={"file": ("miku_voice.aicvoice", good_bytes, "application/zip")},
            )
            assert good_import.status_code == 200
            assert good_import.json()["source_kind"] == "imported"

            # 3b. Verify GET /profiles does NOT leak internal host path & profile /test works
            profiles_res = client.get("/api/v1/providers/profiles", headers=headers)
            assert profiles_res.status_code == 200
            onnx_prof = next(
                p
                for p in profiles_res.json()["profiles"]
                if p["profile_id"] == "tts_onnx_default"
            )
            assert onnx_prof["extra_config"]["voice_pack_dir"] == ""

            test_prof = client.post(
                "/api/v1/providers/profiles/tts_onnx_default/test",
                headers=headers,
            )
            assert test_prof.status_code == 200
            assert test_prof.json()["probe"]["ok"] is True

            # 4. Preview endpoint returns audio/wav with Cache-Control: no-store
            preview = client.post(
                "/api/v1/providers/tts/onnx/preview",
                headers=headers,
                json={
                    "character_id": "miku_nakano",
                    "text": "こんにちは！",
                    "emotion": "happy",
                    "intensity": 0.85,
                    "length_scale": 0.95,
                    "sdp_ratio": 0.3,
                    "emotion_prosody_enabled": True,
                },
            )
            assert preview.status_code == 200
            assert preview.headers.get("content-type") == "audio/wav"
            assert preview.headers.get("cache-control") == "no-store"
            assert preview.content[:4] == b"RIFF"

    @pytest.mark.asyncio
    async def test_local_strategy_uses_external_voice_pack_dir_and_evicts_on_change(
        self, tmp_path: Path
    ) -> None:
        chars_dir = tmp_path / "characters"
        chars_dir.mkdir(parents=True, exist_ok=True)
        pack_a = tmp_path / "ext_pack_a"
        pack_b = tmp_path / "ext_pack_b"
        _create_synthetic_voice_pack(pack_a.parent, pack_a.name)
        for f in (pack_a / "voice").iterdir():
            f.replace(pack_a / f.name)
        (pack_a / "voice").rmdir()
        _create_synthetic_voice_pack(pack_b.parent, pack_b.name)
        for f in (pack_b / "voice").iterdir():
            f.replace(pack_b / f.name)
        (pack_b / "voice").rmdir()

        db = DatabaseManager(db_path=str(tmp_path / "strat_onnx.db"))
        async with db.get_connection() as conn:
            await run_migrations(conn)
            await ProviderProfileRepository(conn).upsert(
                ProviderProfileRecord(
                    profile_id="tts_onnx_default",
                    capability=AICapability.TTS.value,
                    provider="onnx_sbv2",
                    model_id="style-bert-vits2-onnx",
                    access_mode=AIAccessMode.LOCAL.value,
                    credential_ref="byok:onnx_sbv2:tts_onnx_default",
                    base_url="local://onnx-sbv2",
                    status="configured",
                    disclosure_accepted=True,
                    extra_config_json={
                        "tts_enabled": True,
                        "character_id": "miku_nakano",
                        "voice_pack_dir": str(pack_a),
                    },
                )
            )

        loaded_paths: list[Path] = []

        def session_factory(onnx_path: Path) -> _FakeOrtSession:
            loaded_paths.append(onnx_path)
            return _FakeOrtSession()

        cache: dict[str, OnnxStyleBertVits2TTSProvider] = {}
        strategy = LocalAccessStrategy(
            db_manager=db,
            characters_dir=chars_dir,
            onnx_tts_cache=cache,
            onnx_session_factory=session_factory,
            onnx_phonemizer=_FakePhonemizer(),
        )
        res1 = await strategy.execute(
            AIExecutionRequest(
                capability=AICapability.TTS,
                action="synthesize",
                payload={"text": "おはよう", "emotion": "happy", "intensity": 0.8},
            )
        )
        assert res1.success is True
        assert loaded_paths[-1] == pack_a.resolve() / "voice.onnx"

        # Change voice_pack_dir to pack_b -> cache automatically reloads
        async with db.get_connection() as conn:
            await ProviderProfileRepository(conn).upsert(
                ProviderProfileRecord(
                    profile_id="tts_onnx_default",
                    capability=AICapability.TTS.value,
                    provider="onnx_sbv2",
                    model_id="style-bert-vits2-onnx",
                    access_mode=AIAccessMode.LOCAL.value,
                    credential_ref="byok:onnx_sbv2:tts_onnx_default",
                    base_url="local://onnx-sbv2",
                    status="configured",
                    disclosure_accepted=True,
                    extra_config_json={
                        "tts_enabled": True,
                        "character_id": "miku_nakano",
                        "voice_pack_dir": str(pack_b),
                    },
                )
            )

        res2 = await strategy.execute(
            AIExecutionRequest(
                capability=AICapability.TTS,
                action="synthesize",
                payload={"text": "こんにちは", "emotion": "shy", "intensity": 0.6},
            )
        )
        assert res2.success is True
        assert loaded_paths[-1] == pack_b.resolve() / "voice.onnx"

    @pytest.mark.asyncio
    async def test_catalog_downloader_isolates_target_dir_and_rejects_null_byte(
        self, tmp_path: Path
    ) -> None:
        zip_bytes = _build_onnx_zip_bytes()
        sha = hashlib.sha256(zip_bytes).hexdigest()

        def handler(_request: httpx.Request) -> httpx.Response:
            return httpx.Response(
                200,
                content=zip_bytes,
                headers={"content-length": str(len(zip_bytes))},
            )

        entry = OnnxCatalogEntry(
            character_id="miku_nakano",
            label="Miku ONNX Test",
            version="1.0.0",
            size_mb=1,
            license="MIT",
            url="https://huggingface.co/open/miku/resolve/main/voice.zip",
            sha256=sha,
        )
        parent_dir = tmp_path / "custom_voice_parent"
        existing_file = parent_dir / "existing_pack" / "keep.txt"
        existing_file.parent.mkdir(parents=True, exist_ok=True)
        existing_file.write_text("do-not-delete", encoding="utf-8")

        downloader = OnnxVoiceCatalogDownloader(
            install_root=tmp_path / "default_install_root",
            catalog=(entry,),
            transport=httpx.MockTransport(handler),
            min_free_disk_bytes=1024,
        )

        with pytest.raises(OnnxVoiceInstallerError) as exc_info:
            downloader._dest_dir_for("miku_nakano", "D:\\Voices\\bad\x00path")
        assert exc_info.value.error_code == "invalid_target_dir"

        await downloader.start_install("miku_nakano", target_dir=str(parent_dir))
        task = downloader._tasks.get("miku_nakano")
        assert task is not None
        await task

        assert (parent_dir / "miku_nakano" / "onnx_voice" / "voice.onnx").is_file()
        assert existing_file.is_file()
        assert existing_file.read_text(encoding="utf-8") == "do-not-delete"


class TestAuthenticSbv2JpExtraG2p:
    def test_openjtalk_phonemizer_sbv2_jp_extra_encoding(
        self, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        assert len(DEFAULT_SBV2_SYMBOLS) == 112
        symbol_to_id = {sym: idx for idx, sym in enumerate(DEFAULT_SBV2_SYMBOLS)}

        fake_labels = [
            "sil^sil-sil+k=o/A:xx+xx+xx/B:xx",
            "sil^sil-k+o=N/A:-2+1+3/B:xx",
            "sil^k-I+cl=N/A:-1+2+3/B:xx",
            "k^I-cl+U=o/A:0+2+2/B:xx",
            "I^cl-U+pau=n/A:xx+xx+xx/B:xx",
            "cl^U-pau+n=a/A:xx+xx+xx/B:xx",
            "U^pau-n+a=sil/A:0+1+1/B:xx",
            "pau^n-sil+sil=sil/A:xx+xx+xx/B:xx",
        ]
        monkeypatch.setitem(
            sys.modules,
            "pyopenjtalk",
            SimpleNamespace(extract_fullcontext=lambda _text: fake_labels),
        )

        features = OpenJTalkPhonemizer().phonemize("今日はどうしたのかな？", symbol_to_id)

        assert features.phones.dtype == np.int64
        assert features.tones.dtype == np.int64
        assert features.language_ids.dtype == np.int64
        assert features.word2ph.dtype == np.int64
        assert (
            features.phones.shape
            == features.tones.shape
            == features.language_ids.shape
            == features.word2ph.shape
        )

        # add_blank=True -> all even indices are 0
        assert np.all(features.phones[0, ::2] == 0)
        assert np.all(features.tones[0, ::2] == 0)
        assert np.all(features.language_ids[0, ::2] == 0)

        odd_phones = features.phones[0, 1::2].tolist()
        odd_tones = features.tones[0, 1::2].tolist()
        odd_langs = features.language_ids[0, 1::2].tolist()

        # Leading and trailing pad '_' receive SBV2_JP_LANGUAGE_ID and SBV2_JP_TONE_START
        assert odd_phones[0] == symbol_to_id["_"]
        assert odd_phones[-1] == symbol_to_id["_"]
        assert odd_langs[0] == SBV2_JP_LANGUAGE_ID
        assert odd_langs[-1] == SBV2_JP_LANGUAGE_ID
        assert odd_tones[0] == SBV2_JP_TONE_START
        assert odd_tones[-1] == SBV2_JP_TONE_START

        # Trailing '?' appears right before final pad '_'
        assert odd_phones[-2] == symbol_to_id["?"]
        assert odd_langs[-2] == SBV2_JP_LANGUAGE_ID
        assert odd_tones[-2] == SBV2_JP_TONE_START

        # cl -> q, I -> i, U -> u
        assert symbol_to_id["q"] in odd_phones
        assert symbol_to_id["i"] in odd_phones
        assert symbol_to_id["u"] in odd_phones
        # Mid-utterance pau -> ','
        assert symbol_to_id[","] in odd_phones

        # Japanese phonemes have language_ids == 1 and tones in {6, 7} (both present)
        phoneme_tones = [
            t
            for p, t in zip(odd_phones, odd_tones, strict=True)
            if p not in (symbol_to_id["_"], symbol_to_id[","], symbol_to_id["?"])
        ]
        assert set(phoneme_tones) == {SBV2_JP_TONE_START, SBV2_JP_TONE_START + 1}
        assert all(lang == SBV2_JP_LANGUAGE_ID for lang in odd_langs)

    @pytest.mark.asyncio
    async def test_onnx_provider_falls_back_to_default_sbv2_symbols_and_supports_tones_input_alias(
        self, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        chars_dir = tmp_path / "characters"
        voice_dir = chars_dir / "miku_nakano" / "voice"
        voice_dir.mkdir(parents=True, exist_ok=True)
        (voice_dir / "voice.onnx").write_bytes(b"fake-onnx")
        # Omit "symbols" intentionally, matching Hugging Face SBV2 config.json
        (voice_dir / "config.json").write_text(
            json.dumps(
                {
                    "data": {
                        "add_blank": True,
                        "sampling_rate": 44100,
                        "style2id": {"Neutral": 0, "Happy": 1},
                    }
                }
            ),
            encoding="utf-8",
        )
        np.save(
            voice_dir / "style_vectors.npy",
            np.array([[0.1, 0.2], [0.3, 0.4]], dtype=np.float32),
        )

        fake_labels = [
            "sil^sil-sil+k=o/A:xx+xx+xx",
            "sil^sil-k+o=N/A:-2+1+3",
            "k^o-N+sil=sil/A:0+1+1",
            "o^N-sil+sil=sil/A:xx+xx+xx",
        ]
        monkeypatch.setitem(
            sys.modules,
            "pyopenjtalk",
            SimpleNamespace(extract_fullcontext=lambda _text: fake_labels),
        )

        captured_feeds: list[dict[str, Any]] = []

        class _TonesAliasSession:
            def get_inputs(self) -> list[Any]:
                return [
                    SimpleNamespace(name="x_tst"),
                    SimpleNamespace(name="x_tst_lengths"),
                    SimpleNamespace(name="sid"),
                    SimpleNamespace(name="tones"),
                    SimpleNamespace(name="language"),
                    SimpleNamespace(name="ja_bert"),
                    SimpleNamespace(name="style_vec"),
                    SimpleNamespace(name="sdp_ratio"),
                    SimpleNamespace(name="noise_scale"),
                    SimpleNamespace(name="noise_scale_w"),
                    SimpleNamespace(name="length_scale"),
                ]

            def run(self, _output_names: Any, feeds: dict[str, Any]) -> list[np.ndarray]:
                captured_feeds.append(feeds)
                return [np.linspace(-0.2, 0.2, 2205, dtype=np.float32)]

        provider = OnnxStyleBertVits2TTSProvider(
            characters_dir=chars_dir,
            character_id="miku_nakano",
            session_factory=lambda _p: _TonesAliasSession(),
        )
        wav_bytes = await provider.synthesize("こんにちは", emotion="happy", intensity=0.8)

        assert wav_bytes[:4] == b"RIFF"
        assert len(provider._symbol_to_id) == 112
        assert provider._add_blank is True
        assert len(captured_feeds) == 1
        assert "tones" in captured_feeds[0]
        assert "tone" not in captured_feeds[0]
        assert np.all(captured_feeds[0]["tones"][0, ::2] == 0)


class TestOnnxBootWarmupAndLegacyDecommission:
    def test_boot_warmup_populates_cache_and_unloads_on_shutdown(
        self, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        import asyncio

        from app.storage.database import DatabaseManager
        from app.storage.migrations import run_migrations
        from app.storage.repositories import ProviderProfileRecord, ProviderProfileRepository

        chars_dir = _create_synthetic_voice_pack(tmp_path / "characters", "miku_nakano").parent.parent
        db = DatabaseManager(db_path=str(tmp_path / "warmup.db"))

        async def _seed() -> None:
            async with db.get_connection() as conn:
                await run_migrations(conn)
                await ProviderProfileRepository(conn).upsert(
                    ProviderProfileRecord(
                        profile_id="tts_onnx_default",
                        capability=AICapability.TTS.value,
                        provider="onnx_sbv2",
                        model_id="style-bert-vits2-onnx",
                        access_mode=AIAccessMode.LOCAL.value,
                        credential_ref="byok:onnx_sbv2:tts_onnx_default",
                        base_url="local://onnx-sbv2",
                        status="configured",
                        disclosure_accepted=True,
                        extra_config_json={
                            "tts_enabled": True,
                            "character_id": "miku_nakano",
                            "voice_pack_dir": "",
                        },
                    )
                )

        asyncio.run(_seed())
        monkeypatch.setattr(app_config.settings, "custom_characters_dir", str(tmp_path / "custom"))
        monkeypatch.setattr(settings, "session_token", "warmup-token")
        import importlib.util as _importlib_util

        _orig_find_spec = _importlib_util.find_spec
        monkeypatch.setattr(
            _importlib_util,
            "find_spec",
            lambda name, *a, **kw: object() if name == "onnxruntime" else _orig_find_spec(name, *a, **kw),
        )
        monkeypatch.setitem(
            sys.modules,
            "onnxruntime",
            SimpleNamespace(get_available_providers=lambda: ["CPUExecutionProvider"]),
        )

        synth_calls: list[str] = []

        class _WarmupSession(_FakeOrtSession):
            def run(self, output_names: Any, feeds: dict[str, Any]) -> list[np.ndarray]:
                synth_calls.append("run")
                return super().run(output_names, feeds)

        test_app = create_app()
        test_app.state.db_manager = db
        test_app.state.characters_dir = chars_dir
        test_app.state.onnx_phonemizer_installed_override = True
        test_app.state.onnx_session_factory = lambda _p: _WarmupSession()
        test_app.state.onnx_phonemizer = _FakePhonemizer()

        cached_provider: OnnxStyleBertVits2TTSProvider | None = None
        with TestClient(test_app):
            task = test_app.state.onnx_warmup_task
            assert task is not None
            # Wait briefly for background warmup task inside running TestClient loop
            import time as _time

            for _ in range(50):
                if task.done():
                    break
                _time.sleep(0.02)
            assert "miku_nakano" in test_app.state.onnx_tts_cache
            cached_provider = test_app.state.onnx_tts_cache["miku_nakano"]
            assert cached_provider.is_loaded is True
            assert len(synth_calls) >= 1

        # After shutdown: cache cleared and provider unloaded
        assert test_app.state.onnx_tts_cache == {}
        assert cached_provider is not None
        assert cached_provider.is_loaded is False

    def test_boot_warmup_is_noop_when_pack_missing_and_legacy_routes_removed(
        self, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        from app.storage.database import DatabaseManager

        monkeypatch.setattr(app_config.settings, "custom_characters_dir", str(tmp_path / "custom"))
        monkeypatch.setattr(settings, "session_token", "noop-token")
        db = DatabaseManager(db_path=str(tmp_path / "noop.db"))

        test_app = create_app()
        test_app.state.db_manager = db
        headers = {"X-AIC-Session-Token": "noop-token"}

        with TestClient(test_app) as client:
            assert test_app.state.onnx_warmup_task is None
            assert test_app.state.onnx_tts_cache == {}

            for method, path in (
                ("POST", "/api/v1/characters/miku_nakano/assets/auto-discover"),
                ("POST", "/api/v1/characters/miku_nakano/assets/auto-bootstrap"),
                ("POST", "/api/v1/characters/miku_nakano/assets/rotate-variants"),
                ("PATCH", "/api/v1/characters/miku_nakano/assets/rotation-settings"),
            ):
                resp = client.request(method, path, headers=headers, json={})
                assert resp.status_code in (404, 405), f"{method} {path} returned {resp.status_code}"

            sora_resp = client.get(
                "/api/v1/characters/sora_kurosaki/assets/sora_core_idle_neutral",
                headers=headers,
            )
            assert sora_resp.status_code == 200


def _write_synthetic_vocab(vocab_path: Path, chars: str) -> None:
    lines = ["[PAD]", "[UNK]", "[CLS]", "[SEP]", "[MASK]"]
    for ch in chars:
        if ch not in lines:
            lines.append(ch)
    vocab_path.write_text("\n".join(lines) + "\n", encoding="utf-8")


class TestOnnxSoulEngineG2pDebertaAndActing:
    def test_g2p_jp_sbv2_preserves_punctuation_digits_long_vowels_and_strips_emoji(self) -> None:
        # 1. Normalization keeps digits, maps ~ -> ー, … -> ..., strips emojis
        norm = normalize_jp_text("100円～…すごい😊♪！")
        assert norm == "100円ー...すごい!"

        # 2. Works with both legacy pyopenjtalk (pron="、") and pyopenjtalk-plus (pron="！"/"？", string="，"/"．")
        for comma_str, bang_pron in (("、", "、"), ("，", "！")):
            fake_parsed = [
                {"string": "今日", "pron": "キョー"},
                {"string": comma_str, "pron": "、"},
                {"string": "100", "pron": "ヒャク"},
                {"string": "…", "pron": "、"},
                {"string": "すごい", "pron": "スゴイ"},
                {"string": "！", "pron": bang_pron},
            ]
            fake_labels = [
                "sil^sil-sil+ky=o/A:xx+xx+xx/F:xx_xx",
                "sil^sil-ky+o=o/A:-1+1+3/F:3_1",
                "sil^ky-o+o=hy/A:0+2+3/F:3_1",
                "ky^o-o+hy=a/A:1+3+3/F:3_1",
                "o^o-hy+a=k/A:-1+1+3/F:3_1",
                "o^hy-a+k=u/A:0+2+3/F:3_1",
                "hy^a-k+u=s/A:1+3+3/F:3_1",
                "a^k-u+pau=s/A:2+4+3/F:3_1",
                "k^u-pau+s=u/A:xx+xx+xx/F:xx_xx",
                "u^pau-s+u=g/A:-1+1+3/F:3_1",
                "pau^s-u+g=o/A:0+2+3/F:3_1",
                "s^u-g+o=i/A:1+3+3/F:3_1",
                "u^g-o+i=sil/A:2+4+3/F:3_1",
                "g^o-i+sil=xx/A:xx+xx+xx/F:xx_xx",
            ]
            fake_mod = SimpleNamespace(
                run_frontend=lambda _t, fp=fake_parsed: fp,
                make_label=lambda _p, fl=fake_labels: fl,
            )
            clean_text, phones, tones, word2ph = g2p_jp_sbv2(
                "今日、100…すごい！😊", fake_mod
            )
            assert clean_text == "今日,100...すごい!"
            assert "," in phones
            assert "." in phones
            assert "!" in phones
            assert "ky" in phones
            assert len(phones) == len(tones) == sum(word2ph)
            assert len(word2ph) == len(clean_text) + 2

    def test_char_vocab_tokenizer_zero_unk_and_deberta_engine_extract_and_fallback(
        self, tmp_path: Path
    ) -> None:
        bert_dir = tmp_path / "deberta-jp-onnx"
        bert_dir.mkdir()
        vocab_path = bert_dir / "vocab.txt"
        model_path = bert_dir / "model_fp16.onnx"
        _write_synthetic_vocab(
            vocab_path,
            "わーい！すっごく嬉しいよふふっ楽しいねえっとそのちょっと恥ずかしいかも"
            "今日はよい天気ですね,.!",
        )
        model_path.write_bytes(b"fake-deberta-fp16")

        tok = CharVocabTokenizer(vocab_path)
        encoded = tok.encode("今日はよい天気,!")
        assert len(encoded) == len("今日はよい天気,!") + 2
        assert tok.count_unks(encoded) == 0

        provider_calls: list[list[str]] = []
        run_calls = 0

        class _FakeDebertaSession:
            def __init__(self, providers: list[str], *, fail_first_run: bool = False) -> None:
                self._providers = providers
                self._fail_first_run = fail_first_run

            def get_providers(self) -> list[str]:
                return list(self._providers)

            def get_inputs(self) -> list[Any]:
                return [SimpleNamespace(name="input_ids"), SimpleNamespace(name="attention_mask")]

            def run(self, _out: Any, feeds: dict[str, Any]) -> list[np.ndarray]:
                nonlocal run_calls
                run_calls += 1
                if self._fail_first_run and "DmlExecutionProvider" in self._providers:
                    raise RuntimeError("DirectML FP16 failed")
                n_tok = int(feeds["input_ids"].shape[1])
                base = np.arange(1, n_tok + 1, dtype=np.float32)[:, None]
                hidden = np.repeat(base, 1024, axis=1)
                if n_tok > 12:
                    hidden = hidden * 2.0
                return [hidden[None, :, :]]

        def _fallback_factory(path: Path, providers: list[str]) -> _FakeDebertaSession:
            provider_calls.append(list(providers))
            if providers == ["DmlExecutionProvider", "CPUExecutionProvider"]:
                return _FakeDebertaSession(providers, fail_first_run=True)
            return _FakeDebertaSession(["CPUExecutionProvider"], fail_first_run=False)

        # Missing dir returns None cleanly
        missing_engine = OnnxJapaneseDebertaEngine(
            external_dir=str(tmp_path / "missing-dir"),
            managed_dir=tmp_path / "missing-managed",
        )
        assert missing_engine.extract_ja_bert("今日は", [1, 2, 2, 1]) is None

        engine = OnnxJapaneseDebertaEngine(
            external_dir=str(bert_dir),
            managed_dir=tmp_path / "unused-managed",
            session_factory=_fallback_factory,
        )
        # word2ph len == len("今日は") + 2 == 5
        ja_blank = engine.extract_ja_bert(
            "今日は", [1, 2, 2, 2, 1], emotion="happy", assist_weight=0.0, add_blank=True
        )
        assert ja_blank is not None
        assert ja_blank.shape == (1, 1024, 17)
        assert ja_blank.dtype == np.float32
        assert engine.active_providers == ["CPUExecutionProvider"]

        ja_no_blank = engine.extract_ja_bert(
            "今日は", [1, 2, 2, 2, 1], emotion="happy", assist_weight=0.0, add_blank=False
        )
        assert ja_no_blank is not None
        assert ja_no_blank.shape == (1, 1024, 8)

        ja_assisted = engine.extract_ja_bert(
            "今日は", [1, 2, 2, 2, 1], emotion="happy", assist_weight=0.35, add_blank=True
        )
        assert ja_assisted is not None
        assert not np.allclose(ja_blank, ja_assisted)

        # Shared engine is NOT unloaded when provider.unload() runs with owns_bert_engine=False
        pack_dir = tmp_path / "chars"
        _create_synthetic_voice_pack(pack_dir, "miku_nakano")
        tts = OnnxStyleBertVits2TTSProvider(
            characters_dir=pack_dir,
            character_id="miku_nakano",
            session_factory=lambda _p: _FakeOrtSession(),
            phonemizer=_FakePhonemizer(),
            bert_engine=engine,
            soul_engine_enabled=True,
            owns_bert_engine=False,
        )
        tts.unload()
        assert engine.is_loaded is True
        engine.unload()
        assert engine.is_loaded is False

    def test_acting_recipes_nine_emotions_intensity_scaling_and_disabled(self) -> None:
        assert len(ONNX_EMOTION_ACTING_RECIPES) == 9
        assert resolve_onnx_acting_weights("happy", 0.0, enabled=True) == (0.0, 0.0)
        sw_mid, aw_mid = resolve_onnx_acting_weights("happy", 0.5, enabled=True)
        sw_full, aw_full = resolve_onnx_acting_weights("happy", 1.0, enabled=True)
        assert 0.35 < sw_mid < sw_full <= 2.0
        assert 0.0 < aw_mid < aw_full
        assert resolve_onnx_acting_weights("angry", 1.0, enabled=True)[0] <= 2.0
        assert resolve_onnx_acting_weights("happy", 0.7, enabled=False) == (0.7, 0.0)

    @pytest.mark.asyncio
    async def test_deberta_downloader_mock_transport_redirects_ssrf_sha_and_cancel(
        self, tmp_path: Path
    ) -> None:
        vocab_bytes = b"[PAD]\n[UNK]\n[CLS]\n[SEP]\n"
        model_bytes = b"synthetic-deberta-onnx-weights"
        vocab_sha = hashlib.sha256(vocab_bytes).hexdigest()
        model_sha = hashlib.sha256(model_bytes).hexdigest()

        # 1. Successful 2-file download with allowlisted 302 redirect
        def ok_handler(request: httpx.Request) -> httpx.Response:
            url = str(request.url)
            if url == DEBERTA_ONNX_VOCAB_URL:
                return httpx.Response(200, content=vocab_bytes, headers={"Content-Length": str(len(vocab_bytes))})
            if url == DEBERTA_ONNX_MODEL_URL:
                return httpx.Response(
                    302,
                    headers={"Location": "https://cas-bridge.xethub.hf.co/deberta/model_fp16.onnx"},
                )
            if url == "https://cas-bridge.xethub.hf.co/deberta/model_fp16.onnx":
                return httpx.Response(200, content=model_bytes, headers={"Content-Length": str(len(model_bytes))})
            return httpx.Response(404)

        from app.providers import onnx_jp_bert as bert_mod

        orig_vocab_sha = bert_mod.DEBERTA_ONNX_VOCAB_SHA256
        orig_model_sha = bert_mod.DEBERTA_ONNX_MODEL_SHA256
        try:
            bert_mod.DEBERTA_ONNX_VOCAB_SHA256 = vocab_sha
            bert_mod.DEBERTA_ONNX_MODEL_SHA256 = model_sha

            dl_dir = tmp_path / "dl_ok"
            dl = OnnxDebertaDownloader(
                managed_dir=dl_dir,
                transport=httpx.MockTransport(ok_handler),
                min_free_bytes=1,
            )
            await dl.start_download()
            assert dl._task is not None
            await dl._task
            status_ok = dl.get_status()
            assert status_ok.ready is True
            assert status_ok.state == "completed"
            assert (dl_dir / "vocab.txt").is_file()
            assert (dl_dir / "model_fp16.onnx").is_file()

            # 2. SSRF redirect to disallowed domain is blocked & cleans .part
            def ssrf_handler(_req: httpx.Request) -> httpx.Response:
                return httpx.Response(302, headers={"Location": "http://127.0.0.1:9999/evil"})

            ssrf_dir = tmp_path / "dl_ssrf"
            dl_ssrf = OnnxDebertaDownloader(
                managed_dir=ssrf_dir,
                transport=httpx.MockTransport(ssrf_handler),
                min_free_bytes=1,
            )
            await dl_ssrf.start_download()
            assert dl_ssrf._task is not None
            await dl_ssrf._task
            st_ssrf = dl_ssrf.get_status()
            assert st_ssrf.state == "failed"
            assert st_ssrf.ready is False
            assert str(ssrf_dir) not in (st_ssrf.error or "")
            assert not (ssrf_dir / "vocab.txt.part").exists()

            # 3. Bad SHA-256 cleans .part
            bert_mod.DEBERTA_ONNX_VOCAB_SHA256 = "0" * 64
            bad_sha_dir = tmp_path / "dl_bad_sha"
            dl_sha = OnnxDebertaDownloader(
                managed_dir=bad_sha_dir,
                transport=httpx.MockTransport(ok_handler),
                min_free_bytes=1,
            )
            await dl_sha.start_download()
            assert dl_sha._task is not None
            await dl_sha._task
            assert dl_sha.get_status().state == "failed"
            assert not (bad_sha_dir / "vocab.txt.part").exists()

            # 4. Cancel cleans .part
            cancel_dir = tmp_path / "dl_cancel"
            cancel_dir.mkdir()
            part_file = cancel_dir / "model_fp16.onnx.part"
            part_file.write_bytes(b"partial")
            dl_cancel = OnnxDebertaDownloader(managed_dir=cancel_dir, min_free_bytes=1)
            dl_cancel._part_paths.append(part_file)
            st_cancel = await dl_cancel.cancel_download()
            assert st_cancel.state == "cancelled"
            assert not part_file.exists()
        finally:
            bert_mod.DEBERTA_ONNX_VOCAB_SHA256 = orig_vocab_sha
            bert_mod.DEBERTA_ONNX_MODEL_SHA256 = orig_model_sha

    def test_bert_endpoints_auth_and_preview_passes_real_ja_bert(
        self, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        monkeypatch.setattr(app_config.settings, "custom_characters_dir", str(tmp_path / "custom"))
        monkeypatch.setattr(settings, "session_token", "soul-token")
        chars_dir = tmp_path / "chars"
        voice_dir = _create_synthetic_voice_pack(chars_dir, "miku_nakano")
        cfg = json.loads((voice_dir / "config.json").read_text(encoding="utf-8"))
        cfg["add_blank"] = True
        (voice_dir / "config.json").write_text(json.dumps(cfg), encoding="utf-8")
        db = DatabaseManager(db_path=str(tmp_path / "soul_api.db"))

        recorded_ja_bert: list[np.ndarray] = []

        class _RecordingOrtSession(_FakeOrtSession):
            def get_inputs(self) -> list[Any]:
                return [*super().get_inputs(), SimpleNamespace(name="ja_bert")]

            def run(self, output_names: Any, feeds: dict[str, Any]) -> list[np.ndarray]:
                if "ja_bert" in feeds:
                    recorded_ja_bert.append(np.array(feeds["ja_bert"], copy=True))
                return super().run(output_names, feeds)

        class _PhonemizerWithCleanText(OpenJTalkPhonemizer):
            def phonemize(
                self, text: str, symbol_to_id: dict[str, int], *, add_blank: bool | None = None
            ) -> PhonemeFeatures:
                return PhonemeFeatures(
                    phones=np.array([[0, 0, 0, 8, 0, 0, 0]], dtype=np.int64),
                    tones=np.array([[0, 6, 0, 6, 0, 6, 0]], dtype=np.int64),
                    word2ph=np.ones((1, 7), dtype=np.int64),
                    language_ids=np.array([[0, 1, 0, 1, 0, 1, 0]], dtype=np.int64),
                    clean_text="あ",
                    char_word2ph=(1, 1, 1),
                )

        bert_dir = tmp_path / "ext_bert"
        bert_dir.mkdir()
        _write_synthetic_vocab(bert_dir / "vocab.txt", "あ")
        (bert_dir / "model_fp16.onnx").write_bytes(b"fake")

        test_app = create_app()
        test_app.state.db_manager = db
        test_app.state.characters_dir = chars_dir
        test_app.state.onnx_phonemizer_installed_override = True
        test_app.state.onnx_session_factory = lambda _p: _RecordingOrtSession()
        test_app.state.onnx_phonemizer = _PhonemizerWithCleanText()
        test_app.state.onnx_bert_engine = OnnxJapaneseDebertaEngine(
            external_dir=str(bert_dir),
            session_factory=lambda _p, _prov: SimpleNamespace(
                get_providers=lambda: ["CPUExecutionProvider"],
                get_inputs=lambda: [SimpleNamespace(name="input_ids")],
                run=lambda _o, feeds: [
                    np.ones((1, int(feeds["input_ids"].shape[1]), 1024), dtype=np.float32) * 3.5
                ],
            ),
        )

        headers = {"X-AIC-Session-Token": "soul-token"}
        with TestClient(test_app) as client:
            # 1. Auth enforced
            assert client.get("/api/v1/providers/tts/onnx/bert/status").status_code == 401
            assert client.post("/api/v1/providers/tts/onnx/bert/download", json={}).status_code == 401
            assert client.post("/api/v1/providers/tts/onnx/bert/download/cancel").status_code == 401

            # 2. Status returns ready=True without leaking host path
            st_resp = client.get(
                "/api/v1/providers/tts/onnx/bert/status",
                params={"bert_model_dir": str(bert_dir)},
                headers=headers,
            )
            assert st_resp.status_code == 200
            st_json = st_resp.json()
            assert st_json["ready"] is True
            assert st_json["source_kind"] == "external"
            assert str(bert_dir) not in json.dumps(st_json)

            # 3. Preview passes non-zero ja_bert from DeBERTa engine
            prev_resp = client.post(
                "/api/v1/providers/tts/onnx/preview",
                headers=headers,
                json={
                    "character_id": "miku_nakano",
                    "bert_model_dir": str(bert_dir),
                    "soul_engine_enabled": True,
                    "text": "あ",
                    "emotion": "happy",
                },
            )
            assert prev_resp.status_code == 200
            assert prev_resp.headers["content-type"].startswith("audio/wav")
            assert len(recorded_ja_bert) == 1
            assert float(np.linalg.norm(recorded_ja_bert[0])) > 0.0


class TestOnnxThreeTierProsodyAndSoulSetup:
    """PR #63: 3-tier prosody, cache invalidation, bundled DeBERTa, degraded notice & setup-state."""

    def test_parse_manifest_recommended_prosody_guards_and_clamps(self, tmp_path: Path) -> None:
        from app.providers.onnx_sbv2_tts import (
            DEFAULT_ONNX_SDP_RATIO,
            parse_manifest_recommended_prosody,
            resolve_effective_onnx_base_prosody,
        )

        # Missing manifest -> None -> App Default
        assert parse_manifest_recommended_prosody(tmp_path) is None
        assert resolve_effective_onnx_base_prosody(None, mode="auto")[1] == pytest.approx(
            DEFAULT_ONNX_SDP_RATIO
        )

        # Reject bool/NaN/Inf-like strings when all invalid -> None
        (tmp_path / "voice_manifest.json").write_text(
            json.dumps({"recommended_prosody": {"sdp_ratio": True, "length_scale": "bad"}}),
            encoding="utf-8",
        )
        assert parse_manifest_recommended_prosody(tmp_path) is None

        # Valid + out-of-range clamped + bool ignored when mixed with valid
        (tmp_path / "voice_manifest.json").write_text(
            json.dumps(
                {
                    "recommended_prosody": {
                        "length_scale": 2.5,
                        "sdp_ratio": 0.62,
                        "noise_scale": 0.01,
                        "noise_scale_w": 0.91,
                        "soul_engine_enabled": True,
                    }
                }
            ),
            encoding="utf-8",
        )
        rec = parse_manifest_recommended_prosody(tmp_path)
        assert rec is not None
        assert rec.length_scale == pytest.approx(1.35)
        assert rec.sdp_ratio == pytest.approx(0.62)
        assert rec.noise_scale == pytest.approx(0.1)
        assert rec.noise_scale_w == pytest.approx(0.91)
        assert rec.soul_engine_enabled is True

        # 3-tier precedence: auto ignores override, custom applies override
        auto_res = resolve_effective_onnx_base_prosody(
            rec, mode="auto", length_scale=0.85, sdp_ratio=0.15
        )
        assert auto_res == pytest.approx((1.35, 0.62, 0.1, 0.91))

        custom_res = resolve_effective_onnx_base_prosody(
            rec, mode="custom", length_scale=0.85, sdp_ratio=0.15
        )
        assert custom_res == pytest.approx((0.85, 0.15, 0.1, 0.91))

    @pytest.mark.asyncio
    async def test_three_tier_precedence_provider_local_strategy_and_preview_api(
        self, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        from fastapi.testclient import TestClient

        from app.domain.contracts import AICapability, AIExecutionRequest
        from app.providers.local_strategy import LocalAccessStrategy
        from app.providers.onnx_sbv2_tts import (
            OnnxStyleBertVits2TTSProvider,
            PhonemeFeatures,
            inspect_onnx_voice_pack,
        )
        from app.storage.repositories import ProviderProfileRecord

        chars_dir = tmp_path / "characters"
        voice_dir = chars_dir / "miku_nakano" / "voice"
        voice_dir.mkdir(parents=True, exist_ok=True)
        (voice_dir / "voice.onnx").write_bytes(b"fake-onnx")
        (voice_dir / "config.json").write_text(
            json.dumps({"sampling_rate": 44100, "style2id": {"Neutral": 0}}),
            encoding="utf-8",
        )
        np.save(voice_dir / "style_vectors.npy", np.zeros((1, 256), dtype=np.float32))
        (voice_dir / "voice_manifest.json").write_text(
            json.dumps({"recommended_prosody": {"length_scale": 1.12, "sdp_ratio": 0.62}}),
            encoding="utf-8",
        )

        inspection = inspect_onnx_voice_pack(
            chars_dir,
            "miku_nakano",
            phonemizer_installed_override=True,
        )
        assert inspection.prosody_source == "pack_manifest"
        assert inspection.recommended_prosody is not None
        assert inspection.effective_default_prosody.sdp_ratio == pytest.approx(0.62)

        recorded_sdp: list[float] = []

        class _FakePhonemizer:
            def phonemize(self, text: str, symbol_to_id: dict[str, int]) -> PhonemeFeatures:
                return PhonemeFeatures(
                    phones=np.zeros((1, 3), dtype=np.int64),
                    tones=np.zeros((1, 3), dtype=np.int64),
                    language_ids=np.zeros((1, 3), dtype=np.int64),
                    word2ph=np.array([3], dtype=np.int64),
                )

        class _FakeSession:
            def get_inputs(self) -> list[Any]:
                return [
                    SimpleNamespace(name="x_tst"),
                    SimpleNamespace(name="sdp_ratio"),
                    SimpleNamespace(name="length_scale"),
                ]

            def run(self, _out: Any, feeds: dict[str, Any]) -> list[np.ndarray]:
                recorded_sdp.append(float(feeds["sdp_ratio"][0]))
                return [np.ones((1, 16), dtype=np.float32) * 0.1]

        # 1. Direct provider: auto -> pack_manifest (0.62), custom -> override (0.25)
        provider = OnnxStyleBertVits2TTSProvider(
            characters_dir=chars_dir,
            character_id="miku_nakano",
            session_factory=lambda _p: _FakeSession(),
            phonemizer=_FakePhonemizer(),
        )
        await provider.synthesize(
            "テスト", "v1", emotion="neutral", intensity=0.5, prosody_mode="auto", emotion_prosody_enabled=False
        )
        await provider.synthesize(
            "テスト",
            "v1",
            emotion="neutral",
            intensity=0.5,
            prosody_mode="custom",
            sdp_ratio=0.25,
            emotion_prosody_enabled=False,
        )
        assert recorded_sdp == [pytest.approx(0.62), pytest.approx(0.25)]

        # 2. LocalAccessStrategy: legacy profile without prosody_mode and sdp_ratio=0.2 -> auto -> 0.62
        from app.core.config import settings
        from app.storage.database import DatabaseManager
        from app.storage.migrations import run_migrations
        from app.storage.repositories import ProviderProfileRepository

        strat_db = DatabaseManager(db_path=str(tmp_path / "strat.db"))
        async with strat_db.get_connection() as conn:
            await run_migrations(conn)
            await ProviderProfileRepository(conn).upsert(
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
                        "sdp_ratio": 0.2,
                        "emotion_prosody_enabled": False,
                    },
                )
            )

        recorded_sdp.clear()
        strategy = LocalAccessStrategy(
            db_manager=strat_db,
            characters_dir=chars_dir,
            onnx_session_factory=lambda _p: _FakeSession(),
            onnx_phonemizer=_FakePhonemizer(),
        )
        await strategy.execute(
            AIExecutionRequest(
                capability=AICapability.TTS,
                action="synthesize",
                locale="ja-JP",
                payload={"text": "テスト", "character_id": "miku_nakano"},
            )
        )
        assert recorded_sdp == [pytest.approx(0.62)]

        # 3. Preview API: prosody_mode='auto' uses pack_manifest (0.62)
        test_app = create_app()
        test_app.state.db_manager = DatabaseManager(db_path=str(tmp_path / "preview_app.db"))
        test_app.state.auto_warmup_onnx_on_boot = False
        test_app.state.auto_start_gpt_sovits_on_boot = False
        test_app.state.characters_dir = chars_dir
        test_app.state.onnx_phonemizer_installed_override = True
        test_app.state.onnx_session_factory = lambda _p: _FakeSession()
        test_app.state.onnx_phonemizer = _FakePhonemizer()
        monkeypatch.setattr(settings, "session_token", "prosody-token")
        monkeypatch.setattr(settings, "database_path", str(tmp_path / "preview_app.db"))
        monkeypatch.setattr(settings, "custom_characters_dir", str(tmp_path / "custom_chars"))
        recorded_sdp.clear()
        with TestClient(test_app) as client:
            resp = client.post(
                "/api/v1/providers/tts/onnx/preview",
                headers={"X-AIC-Session-Token": "prosody-token"},
                json={
                    "character_id": "miku_nakano",
                    "text": "テスト",
                    "emotion": "neutral",
                    "prosody_mode": "auto",
                    "emotion_prosody_enabled": False,
                },
            )
            assert resp.status_code == 200
            assert recorded_sdp == [pytest.approx(0.62)]

    def test_import_endpoint_invalidates_onnx_tts_cache(
        self, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        import io
        import zipfile

        from app.core.config import settings
        from app.storage.database import DatabaseManager

        test_app = create_app()
        test_app.state.db_manager = DatabaseManager(db_path=str(tmp_path / "import_app.db"))
        test_app.state.auto_warmup_onnx_on_boot = False
        test_app.state.auto_start_gpt_sovits_on_boot = False
        test_app.state.characters_dir = tmp_path / "characters"
        (tmp_path / "characters").mkdir(parents=True, exist_ok=True)
        monkeypatch.setattr(settings, "session_token", "cache-token")
        monkeypatch.setattr(settings, "database_path", str(tmp_path / "import_app.db"))
        monkeypatch.setattr(settings, "custom_characters_dir", str(tmp_path / "custom_chars"))

        unload_calls = 0

        class _FakeCachedProvider:
            def unload(self) -> None:
                nonlocal unload_calls
                unload_calls += 1

        test_app.state.onnx_tts_cache = {"miku_nakano": _FakeCachedProvider()}

        buf = io.BytesIO()
        with zipfile.ZipFile(buf, "w") as zf:
            zf.writestr("voice.onnx", b"fake-onnx")
            zf.writestr("config.json", json.dumps({"sampling_rate": 44100, "style2id": {"Neutral": 0}}))
            npy_buf = io.BytesIO()
            np.save(npy_buf, np.zeros((1, 256), dtype=np.float32))
            zf.writestr("style_vectors.npy", npy_buf.getvalue())

        with TestClient(test_app) as client:
            resp = client.post(
                "/api/v1/providers/tts/onnx/import",
                headers={"X-AIC-Session-Token": "cache-token"},
                data={"character_id": "miku_nakano"},
                files={"file": ("miku.zip", buf.getvalue(), "application/zip")},
            )
            assert resp.status_code == 200
        assert unload_calls == 1
        assert "miku_nakano" not in test_app.state.onnx_tts_cache

    def test_resolve_deberta_model_dir_external_managed_bundled_missing(self, tmp_path: Path) -> None:
        from app.providers.onnx_jp_bert import (
            DEBERTA_ONNX_MODEL_FILENAME,
            DEBERTA_ONNX_VOCAB_FILENAME,
            resolve_deberta_model_dir,
        )

        ext = tmp_path / "ext"
        mgd = tmp_path / "mgd"
        bnd = tmp_path / "bnd"
        for d in (ext, mgd, bnd):
            d.mkdir(parents=True, exist_ok=True)
            (d / DEBERTA_ONNX_MODEL_FILENAME).write_bytes(b"m")
            (d / DEBERTA_ONNX_VOCAB_FILENAME).write_text("[CLS]\n", encoding="utf-8")

        assert resolve_deberta_model_dir(ext, managed_dir=mgd, bundled_dir=bnd) == (ext.resolve(), "external")
        assert resolve_deberta_model_dir(None, managed_dir=mgd, bundled_dir=bnd) == (mgd, "managed")
        assert resolve_deberta_model_dir(None, managed_dir=tmp_path / "none1", bundled_dir=bnd) == (
            bnd,
            "bundled",
        )
        assert resolve_deberta_model_dir(
            None, managed_dir=tmp_path / "none1", bundled_dir=tmp_path / "none2"
        ) == (None, "missing")

    @pytest.mark.asyncio
    async def test_degraded_tracking_and_ws_chunk_propagation(self, tmp_path: Path) -> None:
        from app.providers.onnx_jp_bert import OnnxJapaneseDebertaEngine
        from app.providers.onnx_sbv2_tts import OnnxStyleBertVits2TTSProvider, PhonemeFeatures

        chars_dir = tmp_path / "characters"
        voice_dir = chars_dir / "miku_nakano" / "voice"
        voice_dir.mkdir(parents=True, exist_ok=True)
        (voice_dir / "voice.onnx").write_bytes(b"fake-onnx")
        (voice_dir / "config.json").write_text(
            json.dumps({"sampling_rate": 44100, "style2id": {"Neutral": 0}}),
            encoding="utf-8",
        )
        np.save(voice_dir / "style_vectors.npy", np.zeros((1, 256), dtype=np.float32))

        class _PhonemizerWithCleanText:
            def phonemize(self, text: str, symbol_to_id: dict[str, int]) -> PhonemeFeatures:
                return PhonemeFeatures(
                    phones=np.zeros((1, 7), dtype=np.int64),
                    tones=np.zeros((1, 7), dtype=np.int64),
                    language_ids=np.zeros((1, 7), dtype=np.int64),
                    word2ph=np.array([1, 1, 1], dtype=np.int64),
                    clean_text="あ",
                    char_word2ph=(1, 1, 1),
                )

        class _SessionWithJaBert:
            def get_inputs(self) -> list[Any]:
                return [SimpleNamespace(name="x_tst"), SimpleNamespace(name="ja_bert")]

            def run(self, _o: Any, _f: dict[str, Any]) -> list[np.ndarray]:
                return [np.ones((1, 16), dtype=np.float32) * 0.1]

        missing_engine = OnnxJapaneseDebertaEngine(
            external_dir=None,
            managed_dir=tmp_path / "no_mgd",
            bundled_dir=tmp_path / "no_bnd",
        )
        # 1. soul_engine_enabled=True with missing DeBERTa -> degraded=True, reason='missing_model'
        p_enabled = OnnxStyleBertVits2TTSProvider(
            characters_dir=chars_dir,
            character_id="miku_nakano",
            session_factory=lambda _p: _SessionWithJaBert(),
            phonemizer=_PhonemizerWithCleanText(),
            bert_engine=missing_engine,
            soul_engine_enabled=True,
        )
        await p_enabled.synthesize("あ", "v1")
        assert p_enabled.last_soul_engine_degraded is True
        assert p_enabled.last_soul_engine_degraded_reason == "missing_model"

        # 2. soul_engine_enabled=False -> degraded=False (no false warning)
        p_disabled = OnnxStyleBertVits2TTSProvider(
            characters_dir=chars_dir,
            character_id="miku_nakano",
            session_factory=lambda _p: _SessionWithJaBert(),
            phonemizer=_PhonemizerWithCleanText(),
            bert_engine=missing_engine,
            soul_engine_enabled=False,
        )
        await p_disabled.synthesize("あ", "v1")
        assert p_disabled.last_soul_engine_degraded is False
        assert p_disabled.last_soul_engine_degraded_reason is None

        # 3. Healthy DeBERTa engine -> degraded=False, reason=None
        from app.providers.onnx_jp_bert import (
            DEBERTA_ONNX_MODEL_FILENAME,
            DEBERTA_ONNX_VOCAB_FILENAME,
        )

        healthy_dir = tmp_path / "healthy_bert"
        healthy_dir.mkdir(parents=True, exist_ok=True)
        (healthy_dir / DEBERTA_ONNX_MODEL_FILENAME).write_bytes(b"m")
        (healthy_dir / DEBERTA_ONNX_VOCAB_FILENAME).write_text("[CLS]\nあ\n[SEP]\n", encoding="utf-8")
        healthy_engine = OnnxJapaneseDebertaEngine(
            external_dir=str(healthy_dir),
            session_factory=lambda _p, _prov: SimpleNamespace(
                get_providers=lambda: ["CPUExecutionProvider"],
                get_inputs=lambda: [SimpleNamespace(name="input_ids")],
                run=lambda _o, feeds: [
                    np.ones((1, int(feeds["input_ids"].shape[1]), 1024), dtype=np.float32)
                ],
            ),
        )
        p_healthy = OnnxStyleBertVits2TTSProvider(
            characters_dir=chars_dir,
            character_id="miku_nakano",
            session_factory=lambda _p: _SessionWithJaBert(),
            phonemizer=_PhonemizerWithCleanText(),
            bert_engine=healthy_engine,
            soul_engine_enabled=True,
        )
        await p_healthy.synthesize("あ", "v1")
        assert p_healthy.last_soul_engine_degraded is False
        assert p_healthy.last_soul_engine_degraded_reason is None

    def test_onnx_soul_setup_state_endpoint_auth_and_persistence(
        self, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        from app.core.config import settings
        from app.storage.database import DatabaseManager

        test_app = create_app()
        test_app.state.db_manager = DatabaseManager(db_path=str(tmp_path / "setup_app.db"))
        test_app.state.auto_warmup_onnx_on_boot = False
        test_app.state.auto_start_gpt_sovits_on_boot = False
        monkeypatch.setattr(settings, "session_token", "setup-token")
        monkeypatch.setattr(settings, "database_path", str(tmp_path / "setup_app.db"))
        monkeypatch.setattr(settings, "custom_characters_dir", str(tmp_path / "custom_chars"))
        headers = {"X-AIC-Session-Token": "setup-token"}

        with TestClient(test_app) as client:
            assert client.get("/api/v1/providers/tts/onnx/setup-state").status_code == 401
            assert (
                client.put("/api/v1/providers/tts/onnx/setup-state", json={"dismissed": True}).status_code
                == 401
            )

            r0 = client.get("/api/v1/providers/tts/onnx/setup-state", headers=headers)
            assert r0.status_code == 200
            assert r0.json() == {"dismissed": False}

            r1 = client.put(
                "/api/v1/providers/tts/onnx/setup-state",
                headers=headers,
                json={"dismissed": True},
            )
            assert r1.status_code == 200
            assert r1.json() == {"dismissed": True}

            r2 = client.get("/api/v1/providers/tts/onnx/setup-state", headers=headers)
            assert r2.status_code == 200
            assert r2.json() == {"dismissed": True}

    @pytest.mark.asyncio
    async def test_deberta_downloader_preserves_custom_target_dir_in_status_polling(
        self, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        import hashlib

        import httpx

        import app.providers.onnx_jp_bert as bert_mod
        from app.providers.onnx_jp_bert import (
            DEBERTA_ONNX_MODEL_URL,
            DEBERTA_ONNX_VOCAB_URL,
        )

        model_bytes = b"custom-deberta-onnx"
        vocab_bytes = b"[CLS]\n[SEP]\n"

        def _handler(req: httpx.Request) -> httpx.Response:
            url = str(req.url)
            if url == DEBERTA_ONNX_MODEL_URL:
                return httpx.Response(
                    200,
                    content=model_bytes,
                    headers={"Content-Length": str(len(model_bytes))},
                )
            if url == DEBERTA_ONNX_VOCAB_URL:
                return httpx.Response(
                    200,
                    content=vocab_bytes,
                    headers={"Content-Length": str(len(vocab_bytes))},
                )
            return httpx.Response(404)

        monkeypatch.setattr(
            bert_mod,
            "DEBERTA_ONNX_MODEL_SHA256",
            hashlib.sha256(model_bytes).hexdigest(),
        )
        monkeypatch.setattr(
            bert_mod,
            "DEBERTA_ONNX_VOCAB_SHA256",
            hashlib.sha256(vocab_bytes).hexdigest(),
        )
        managed_dir = tmp_path / "managed_c"
        custom_dir = tmp_path / "custom_d"
        downloader = OnnxDebertaDownloader(
            managed_dir=managed_dir,
            transport=httpx.MockTransport(_handler),
            min_free_bytes=1,
        )
        await downloader.start_download(target_dir=str(custom_dir))
        if downloader._task is not None:
            await downloader._task
        status = downloader.get_status()
        assert status.ready is True
        assert status.state == "completed"
        assert status.source_kind == "external"
