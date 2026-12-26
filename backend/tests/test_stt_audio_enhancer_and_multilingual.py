"""PR #93 tests: pure-NumPy STT audio enhancer, dynamic user locale, multilingual STT & anti-prompt-echo."""

from __future__ import annotations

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
from app.main import create_app
from app.orchestrator.conversation_orchestrator import ConversationOrchestrator
from app.providers.groq_stt import GroqWhisperSTTProvider
from app.providers.local_whisper_stt import LocalWhisperSTTProvider
from app.providers.stt_audio_enhancer import enhance_wav_for_stt
from app.providers.stt_noise_filter import (
    build_stt_context_prompt,
    filter_whisper_transcript,
    resolve_stt_language,
)
from app.storage.database import DatabaseManager
from app.storage.migrations import run_migrations
from app.storage.repositories import MessageRepository

CHARACTERS_DIR = Path(__file__).resolve().parents[1] / "app" / "resources" / "characters"


def _encode_pcm16_wav(samples: np.ndarray, sample_rate: int = 16000) -> bytes:
    pcm = np.clip(np.round(samples * 32767.0), -32768.0, 32767.0).astype("<i2")
    buf = io.BytesIO()
    with wave.open(buf, "wb") as wf:
        wf.setnchannels(1)
        wf.setsampwidth(2)
        wf.setframerate(sample_rate)
        wf.writeframes(pcm.tobytes())
    return buf.getvalue()


def _decode_pcm16_wav(wav_bytes: bytes) -> tuple[np.ndarray, int, int]:
    with wave.open(io.BytesIO(wav_bytes), "rb") as wf:
        sr = wf.getframerate()
        n_frames = wf.getnframes()
        raw = wf.readframes(n_frames)
    samples = np.frombuffer(raw, dtype="<i2").astype(np.float64) / 32768.0
    return samples, sr, n_frames


def _rms(samples: np.ndarray) -> float:
    return float(np.sqrt(np.mean(samples * samples, dtype=np.float64)))


def _band_energy_ratio(samples: np.ndarray, sr: int, lo_hz: float, hi_hz: float) -> float:
    spec = np.abs(np.fft.rfft(samples)) ** 2
    freqs = np.fft.rfftfreq(samples.size, d=1.0 / sr)
    total = float(np.sum(spec))
    if total <= 1e-12:
        return 0.0
    mask = (freqs >= lo_hz) & (freqs <= hi_hz)
    return float(np.sum(spec[mask]) / total)


# ---------------------------------------------------------------------------
# 1. Pure-NumPy STT Audio Enhancer
# ---------------------------------------------------------------------------


def test_enhance_wav_removes_dc_and_low_rumble_and_preserves_length() -> None:
    sr = 16000
    t = np.arange(sr, dtype=np.float64) / sr  # 1s = 16000 frames
    dc = 0.25
    rumble = 0.15 * np.sin(2.0 * np.pi * 35.0 * t)
    voice = 0.08 * np.sin(2.0 * np.pi * 500.0 * t)
    wav_in = _encode_pcm16_wav(dc + rumble + voice, sr)

    wav_out = enhance_wav_for_stt(wav_in, "audio/wav")
    out_samples, out_sr, out_frames = _decode_pcm16_wav(wav_out)

    assert out_sr == sr
    assert out_frames == 16000
    assert abs(float(np.mean(out_samples))) < 0.01
    low_ratio_in = _band_energy_ratio(rumble + voice, sr, 0.0, 60.0)
    low_ratio = _band_energy_ratio(out_samples, sr, 0.0, 60.0)
    voice_ratio = _band_energy_ratio(out_samples, sr, 300.0, 1500.0)
    assert low_ratio < low_ratio_in * 0.25
    assert low_ratio < 0.12
    assert voice_ratio > 0.85


def test_enhance_wav_boosts_quiet_speech_and_applies_conditional_clarity() -> None:
    sr = 16000
    t = np.arange(sr, dtype=np.float64) / sr
    # Quiet dull signal (~ -32 dBFS, dominant 450 Hz + weak 2600 Hz consonant)
    amp_quiet = 10.0 ** (-32.0 / 20.0) * np.sqrt(2.0)
    dull = amp_quiet * np.sin(2.0 * np.pi * 450.0 * t) + (amp_quiet * 0.15) * np.sin(
        2.0 * np.pi * 2600.0 * t
    )
    dull_out, _, _ = _decode_pcm16_wav(enhance_wav_for_stt(_encode_pcm16_wav(dull, sr)))
    dull_rms = _rms(dull_out)
    assert 0.08 <= dull_rms <= 0.18
    assert float(np.max(np.abs(dull_out))) <= 0.892

    dull_hi_in = _band_energy_ratio(dull, sr, 2000.0, 3500.0)
    dull_hi_out = _band_energy_ratio(dull_out, sr, 2000.0, 3500.0)
    assert dull_hi_out > dull_hi_in * 1.15

    # Already bright signal (centroid > 1800 Hz): clarity boost must NOT run
    bright = 0.06 * np.sin(2.0 * np.pi * 2600.0 * t) + 0.06 * np.sin(2.0 * np.pi * 1200.0 * t)
    bright_out, _, _ = _decode_pcm16_wav(enhance_wav_for_stt(_encode_pcm16_wav(bright, sr)))
    bright_hi_in = _band_energy_ratio(bright, sr, 2000.0, 3500.0)
    bright_hi_out = _band_energy_ratio(bright_out, sr, 2000.0, 3500.0)
    assert abs(bright_hi_out - bright_hi_in) < 0.03


def test_enhance_wav_silence_guard_and_safe_bypass() -> None:
    sr = 16000
    zeros_wav = _encode_pcm16_wav(np.zeros(sr, dtype=np.float64), sr)
    zeros_out, _, frames = _decode_pcm16_wav(enhance_wav_for_stt(zeros_wav))
    assert frames == sr
    assert _rms(zeros_out) == 0.0

    # Non-WAV, corrupt, and short WAV (< 512 frames) bypass untouched
    raw_webm = b"\x1a\x45\xdf\xa3fake-webm-bytes"
    assert enhance_wav_for_stt(raw_webm, "audio/webm") == raw_webm
    corrupt = b"RIFFnot-a-valid-wav"
    assert enhance_wav_for_stt(corrupt, "audio/wav") == corrupt
    short_wav = _encode_pcm16_wav(np.ones(256, dtype=np.float64) * 0.05, sr)
    assert enhance_wav_for_stt(short_wav, "audio/wav") == short_wav


# ---------------------------------------------------------------------------
# 2. Orchestrator integration: enhancer + dynamic user_locale
# ---------------------------------------------------------------------------


class _FakeSttLlmStrategy:
    mode: AIAccessMode = AIAccessMode.BYOK_DIRECT

    def __init__(self, detected_language: str) -> None:
        self.detected_language = detected_language
        self.captured_audio: list[bytes] = []

    async def execute(self, request: AIExecutionRequest) -> AIExecutionResult:
        if request.capability == AICapability.STT:
            import base64

            self.captured_audio.append(base64.b64decode(request.payload["audio_bytes_b64"]))
            return AIExecutionResult(
                success=True,
                route_used=AIAccessMode.BYOK_DIRECT,
                capability=AICapability.STT,
                data={
                    "transcript": {
                        "text": "안녕하세요",
                        "detected_language": self.detected_language,
                        "language_confidence": 0.95,
                        "provider": "groq",
                        "duration_ms": 1000,
                    }
                },
            )
        return AIExecutionResult(
            success=True,
            route_used=AIAccessMode.BYOK_DIRECT,
            capability=AICapability.LLM,
            data={
                "assistant_turn": {
                    "turn_id": "t-1",
                    "text": "こんにちは！",
                    "output_language": "ja-JP",
                    "subtitle_translations": {"vi-VN": "Xin chào!"},
                    "emotion": {"label": "happy", "intensity": 0.7},
                }
            },
        )


@pytest.mark.asyncio
async def test_orchestrator_enhances_wav_and_persists_detected_user_locale(
    tmp_path: Path,
) -> None:
    db = DatabaseManager(str(tmp_path / "orch_enhance.db"))
    strategy = _FakeSttLlmStrategy(detected_language="ko-KR")
    router = AIAccessRouter()
    router.register_strategy(strategy)
    router.set_route(AICapability.STT, AIAccessMode.BYOK_DIRECT)
    router.set_route(AICapability.LLM, AIAccessMode.BYOK_DIRECT)

    orch = ConversationOrchestrator(
        db_manager=db,
        ai_router=router,
        session_hub=SessionHub(),
        audio_store=EphemeralAudioStore(),
        characters_dir=CHARACTERS_DIR,
        audio_enhancer=enhance_wav_for_stt,
    )

    t = np.arange(16000, dtype=np.float64) / 16000.0
    raw_wav = _encode_pcm16_wav(0.2 + 0.02 * np.sin(2.0 * np.pi * 440.0 * t))
    outcome = await orch.handle_user_audio("conv-ko", raw_wav, mime_type="audio/wav", duration_ms=1000)

    assert not outcome.ignored_empty
    assert len(strategy.captured_audio) == 1
    enhanced_samples, _, _ = _decode_pcm16_wav(strategy.captured_audio[0])
    assert abs(float(np.mean(enhanced_samples))) < 0.01

    async with db.get_connection() as conn:
        await run_migrations(conn)
        msgs = await MessageRepository(conn).list_by_conversation("conv-ko")
    user_msg = next(m for m in msgs if m.role == "user")
    assert user_msg.locale == "ko-KR"

    # Composition root wires enhance_wav_for_stt by default
    state = SimpleNamespace(
        db_manager=db,
        credential_store=InMemoryCredentialStore(),
        ai_router=router,
        audio_store=EphemeralAudioStore(),
        characters_dir=CHARACTERS_DIR,
    )
    di_orch = await build_orchestrator_from_state(state, SessionHub())
    assert di_orch._audio_enhancer is enhance_wav_for_stt

    # Fallback to vi-VN when detected_language == "und"
    strategy.detected_language = "und"
    await orch.handle_user_audio("conv-und", raw_wav, mime_type="audio/wav", duration_ms=1000)
    async with db.get_connection() as conn:
        msgs_und = await MessageRepository(conn).list_by_conversation("conv-und")
    user_msg_und = next(m for m in msgs_und if m.role == "user")
    assert user_msg_und.locale == "vi-VN"


# ---------------------------------------------------------------------------
# 3. Multilingual STT prompts, anti-prompt-echo, Groq/Local Whisper, merge
# ---------------------------------------------------------------------------


def test_multilingual_prompts_hallucinations_and_anti_prompt_echo() -> None:
    assert resolve_stt_language(None, None) == "vi"
    assert resolve_stt_language(None, {"stt_language": "auto"}) is None

    assert "Nakano Miku" in build_stt_context_prompt("vi")
    assert "나카노 미쿠" in build_stt_context_prompt("ko")
    assert build_stt_context_prompt(None) == "Nakano Miku."

    # Prompt echo dropped completely
    vi_prompt = build_stt_context_prompt("vi")
    assert filter_whisper_transcript(vi_prompt, prompt_hint=vi_prompt) == ""

    # Clear user speech saying "Nakano Miku" stays intact
    assert (
        filter_whisper_transcript(
            "Nakano Miku",
            segments=[{"text": "Nakano Miku", "no_speech_prob": 0.05, "avg_logprob": -0.2}],
            prompt_hint="Nakano Miku.",
        )
        == "Nakano Miku"
    )
    # Noisy auto-prompt echo is dropped
    assert (
        filter_whisper_transcript(
            "Nakano Miku",
            segments=[{"text": "Nakano Miku", "no_speech_prob": 0.65, "avg_logprob": -0.9}],
            prompt_hint="Nakano Miku.",
        )
        == ""
    )

    # Real Vietnamese commands preserved
    assert filter_whisper_transcript("Tắt nhạc đi", prompt_hint=vi_prompt) == "Tắt nhạc đi"
    assert (
        filter_whisper_transcript("Thời tiết hôm nay thế nào", prompt_hint=vi_prompt)
        == "Thời tiết hôm nay thế nào"
    )

    # Multilingual caption hallucinations removed
    for junk in (
        "시청해 주셔서 감사합니다",
        "感谢收看",
        "Merci d'avoir regardé",
        "Vielen Dank fürs Zuschauen",
        "Gracias por ver",
        "ขอบคุณที่รับชม",
    ):
        assert filter_whisper_transcript(junk) == "", junk


@pytest.mark.asyncio
async def test_groq_stt_multilingual_map_prompt_and_auto_omits_language() -> None:
    captured_bodies: list[bytes] = []
    lang_queue = ["korean", "chinese", "french", "thai"]

    def handler(request: httpx.Request) -> httpx.Response:
        captured_bodies.append(request.content)
        lang_name = lang_queue.pop(0)
        return httpx.Response(200, json={"text": "hello", "language": lang_name, "segments": []})

    provider = GroqWhisperSTTProvider(
        api_key="gsk_fake_multilingual",
        transport=httpx.MockTransport(handler),
    )
    wav = _encode_pcm16_wav(np.zeros(1024, dtype=np.float64))

    r_ko = await provider.transcribe(wav, language="ko", mime_type="audio/wav", duration_ms=1000)
    assert r_ko.detected_language == "ko-KR"
    body_ko = captured_bodies[-1].decode("utf-8", errors="ignore")
    assert 'name="prompt"' in body_ko
    assert 'name="language"' in body_ko

    r_zh = await provider.transcribe(wav, language="zh", mime_type="audio/wav", duration_ms=1000)
    assert r_zh.detected_language == "zh-CN"

    r_fr = await provider.transcribe(wav, language="fr", mime_type="audio/wav", duration_ms=1000)
    assert r_fr.detected_language == "fr-FR"

    r_auto = await provider.transcribe(wav, language=None, mime_type="audio/wav", duration_ms=1000)
    assert r_auto.detected_language == "th-TH"
    body_auto = captured_bodies[-1].decode("utf-8", errors="ignore")
    assert 'name="language"' not in body_auto
    assert "Nakano Miku." in body_auto


@pytest.mark.asyncio
async def test_local_whisper_passes_initial_prompt_and_supports_legacy_mock() -> None:
    seen_kwargs: dict[str, Any] = {}

    class _ModernModel:
        def transcribe(
            self,
            _audio: Any,
            language: str | None = None,
            vad_filter: bool = True,
            condition_on_previous_text: bool = True,
            initial_prompt: str | None = None,
        ) -> tuple[list[Any], Any]:
            seen_kwargs["language"] = language
            seen_kwargs["initial_prompt"] = initial_prompt
            return (
                [SimpleNamespace(text="Xin chào", no_speech_prob=0.05, avg_logprob=-0.2)],
                SimpleNamespace(language="vi", language_probability=0.98),
            )

    class _LegacyModel:
        def transcribe(self, _audio: Any, language: str | None = None, vad_filter: bool = True) -> tuple[list[Any], Any]:
            return (
                [SimpleNamespace(text="Legacy ok")],
                SimpleNamespace(language="en", language_probability=0.9),
            )

    wav = _encode_pcm16_wav(np.zeros(1024, dtype=np.float64))
    modern = LocalWhisperSTTProvider(model_factory=lambda _m, _d, _c: _ModernModel())
    res_modern = await modern.transcribe(wav, language="vi", mime_type="audio/wav", duration_ms=1000)
    assert res_modern.text == "Xin chào"
    assert seen_kwargs["initial_prompt"] == build_stt_context_prompt("vi")

    legacy = LocalWhisperSTTProvider(model_factory=lambda _m, _d, _c: _LegacyModel())
    res_legacy = await legacy.transcribe(wav, language="en", mime_type="audio/wav", duration_ms=1000)
    assert res_legacy.text == "Legacy ok"


def test_upsert_stt_profile_merges_existing_extra_config(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    test_app = create_app()
    test_app.state.db_manager = DatabaseManager(str(tmp_path / "stt_merge.db"))
    test_app.state.credential_store = InMemoryCredentialStore()
    test_app.state.auto_warmup_onnx_on_boot = False
    monkeypatch.setattr(settings, "session_token", "stt-merge-tok")
    headers = {"X-AIC-Session-Token": "stt-merge-tok"}

    with TestClient(test_app) as client:
        r1 = client.post(
            "/api/v1/providers/profiles",
            headers=headers,
            json={
                "profile_id": "stt_local_default",
                "capability": "stt",
                "provider": "faster_whisper",
                "model_id": "small",
                "access_mode": "local",
                "disclosure_accepted": True,
                "extra_config": {"stt_active": True, "device": "cuda", "custom_flag": "keep_me"},
            },
        )
        assert r1.status_code == 200

        r2 = client.post(
            "/api/v1/providers/profiles",
            headers=headers,
            json={
                "profile_id": "stt_local_default",
                "capability": "stt",
                "provider": "faster_whisper",
                "model_id": "small",
                "access_mode": "local",
                "disclosure_accepted": True,
                "extra_config": {"stt_language": "ko"},
            },
        )
        assert r2.status_code == 200
        merged = json.loads(r2.text)["extra_config"]
        assert merged["stt_language"] == "ko"
        assert merged["device"] == "cuda"
        assert merged["custom_flag"] == "keep_me"


# ---------------------------------------------------------------------------
# 4. Round 1 review fixes: truncated WAV, fail-safe enhancer, repeated prompt echo
# ---------------------------------------------------------------------------


def test_enhance_wav_bypasses_truncated_odd_bytes_and_excess_channels() -> None:
    sr = 16000
    # 16-bit WAV truncated by 1 byte
    wav16 = _encode_pcm16_wav(np.ones(1024, dtype=np.float64) * 0.05, sr)
    wav16_trunc = wav16[:-1]
    assert enhance_wav_for_stt(wav16_trunc, "audio/wav") == wav16_trunc

    # 24-bit WAV truncated by 1 byte
    buf24 = io.BytesIO()
    with wave.open(buf24, "wb") as wf:
        wf.setnchannels(1)
        wf.setsampwidth(3)
        wf.setframerate(sr)
        wf.writeframes(b"\x01\x02\x03" * 1024)
    wav24_trunc = buf24.getvalue()[:-1]
    assert enhance_wav_for_stt(wav24_trunc, "audio/wav") == wav24_trunc

    # 32-bit WAV truncated by 2 bytes
    buf32 = io.BytesIO()
    with wave.open(buf32, "wb") as wf:
        wf.setnchannels(1)
        wf.setsampwidth(4)
        wf.setframerate(sr)
        wf.writeframes(np.zeros(1024, dtype="<i4").tobytes())
    wav32_trunc = buf32.getvalue()[:-2]
    assert enhance_wav_for_stt(wav32_trunc, "audio/wav") == wav32_trunc

    # > 8 channels WAV bypasses safely
    buf9ch = io.BytesIO()
    with wave.open(buf9ch, "wb") as wf:
        wf.setnchannels(9)
        wf.setsampwidth(2)
        wf.setframerate(sr)
        wf.writeframes(np.zeros(1024 * 9, dtype="<i2").tobytes())
    wav9ch = buf9ch.getvalue()
    assert enhance_wav_for_stt(wav9ch, "audio/wav") == wav9ch


@pytest.mark.asyncio
async def test_orchestrator_enhancer_failure_falls_back_to_original_audio(
    tmp_path: Path,
) -> None:
    db = DatabaseManager(str(tmp_path / "orch_failsafe.db"))
    strategy = _FakeSttLlmStrategy(detected_language="vi-VN")
    router = AIAccessRouter()
    router.register_strategy(strategy)
    router.set_route(AICapability.STT, AIAccessMode.BYOK_DIRECT)
    router.set_route(AICapability.LLM, AIAccessMode.BYOK_DIRECT)

    def _boom(_audio: bytes, _mime: str) -> bytes:
        raise RuntimeError("boom")

    orch = ConversationOrchestrator(
        db_manager=db,
        ai_router=router,
        session_hub=SessionHub(),
        audio_store=EphemeralAudioStore(),
        characters_dir=CHARACTERS_DIR,
        audio_enhancer=_boom,
    )

    raw_wav = _encode_pcm16_wav(np.ones(1024, dtype=np.float64) * 0.05)
    outcome = await orch.handle_user_audio("conv-failsafe", raw_wav, mime_type="audio/wav", duration_ms=500)

    assert not outcome.ignored_empty
    assert strategy.captured_audio == [raw_wav]


def test_filter_whisper_transcript_strips_repeated_and_prefix_prompt_echo() -> None:
    vi_prompt = build_stt_context_prompt("vi")
    assert filter_whisper_transcript(f"{vi_prompt} {vi_prompt}", prompt_hint=vi_prompt) == ""
    assert (
        filter_whisper_transcript(
            f"{vi_prompt} Thời tiết hôm nay thế nào",
            prompt_hint=vi_prompt,
        )
        == "Thời tiết hôm nay thế nào"
    )
    assert (
        filter_whisper_transcript(
            "",
            segments=[{"text": f"{vi_prompt} Thời tiết hôm nay thế nào"}],
            prompt_hint=vi_prompt,
        )
        == "Thời tiết hôm nay thế nào"
    )
    # Auto-mode prompt ("Nakano Miku.") must NEVER strip the character's name prefix
    assert (
        filter_whisper_transcript(
            "Nakano Miku ơi, bật nhạc đi",
            prompt_hint="Nakano Miku.",
        )
        == "Nakano Miku ơi, bật nhạc đi"
    )
