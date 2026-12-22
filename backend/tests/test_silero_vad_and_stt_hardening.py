"""Tests for Silero VAD v5 ONNX speech gate, Whisper anti-hallucination v2, and orchestrator gating."""

from __future__ import annotations

import asyncio
import base64
import io
import wave
from dataclasses import dataclass
from pathlib import Path
from types import SimpleNamespace
from typing import Any

import httpx
import numpy as np
import pytest

from app.api.v1.orchestrator_deps import build_orchestrator_from_state
from app.core.audio_store import EphemeralAudioStore
from app.core.credential_store import InMemoryCredentialStore
from app.core.session_hub import SessionHub
from app.domain.contracts import (
    AIAccessMode,
    AIAccessRouter,
    AICapability,
    AIExecutionRequest,
    AIExecutionResult,
)
from app.orchestrator.conversation_orchestrator import ConversationOrchestrator
from app.providers.groq_stt import GroqWhisperSTTProvider
from app.providers.local_whisper_stt import LocalWhisperSTTProvider
from app.providers.silero_vad import (
    SILERO_SAMPLE_RATE,
    SILERO_VAD_EXPECTED_SHA256,
    SILERO_VAD_MODEL_PATH,
    SileroVadDecision,
    SileroVadSpeechGate,
)
from app.providers.stt_noise_filter import filter_whisper_transcript
from app.storage.database import DatabaseManager
from app.storage.migrations import run_migrations
from app.storage.repositories import ConversationRepository, MessageRepository

CHARACTERS_DIR = Path(__file__).resolve().parents[1] / "app" / "resources" / "characters"


def _make_wav_bytes(
    samples: np.ndarray,
    *,
    sample_rate: int = SILERO_SAMPLE_RATE,
    channels: int = 1,
) -> bytes:
    clipped = np.clip(samples, -1.0, 1.0)
    pcm16 = np.round(clipped * 32767.0).astype("<i2")
    buf = io.BytesIO()
    with wave.open(buf, "wb") as wf:
        wf.setnchannels(channels)
        wf.setsampwidth(2)
        wf.setframerate(sample_rate)
        wf.writeframes(pcm16.tobytes())
    return buf.getvalue()


def _header_only_wav_stub() -> bytes:
    return (
        b"RIFF$\x00\x00\x00WAVEfmt \x10\x00\x00\x00\x01\x00\x01\x00"
        b"\x80>\x00\x00\x00}\x00\x00\x02\x00\x10\x00data\x00\x00\x00\x00"
    )


class _DeterministicMockSileroSession:
    """Mock ONNX Runtime session verifying v5 tensor contracts and returning preset probabilities."""

    def __init__(self, window_probs: list[float]) -> None:
        self._window_probs = window_probs
        self.calls: list[dict[str, Any]] = []
        self._cursor = 0

    def reset_cursor(self) -> None:
        self._cursor = 0

    def run(self, output_names: Any, feed: dict[str, Any]) -> list[np.ndarray]:
        inp = feed["input"]
        state = feed["state"]
        sr = feed["sr"]
        assert inp.shape == (1, 576)
        assert inp.dtype == np.float32
        assert state.shape == (2, 1, 128)
        assert state.dtype == np.float32
        assert int(sr) == 16000

        prob = (
            self._window_probs[self._cursor]
            if self._cursor < len(self._window_probs)
            else 0.01
        )
        self.calls.append({"cursor": self._cursor, "state_sum": float(np.abs(state).sum())})
        self._cursor += 1
        next_state = np.full((2, 1, 128), 0.25, dtype=np.float32)
        return [np.array([[prob]], dtype=np.float32), next_state]


class _CountingSttStrategy:
    """Test AI strategy that tracks every STT/LLM invocation."""

    mode: AIAccessMode = AIAccessMode.BYOK_DIRECT

    def __init__(self) -> None:
        self.stt_calls: list[AIExecutionRequest] = []
        self.llm_calls: list[AIExecutionRequest] = []
        self.captured_audio_bytes: list[bytes] = []

    async def execute(self, request: AIExecutionRequest) -> AIExecutionResult:
        if request.capability == AICapability.STT:
            self.stt_calls.append(request)
            b64 = request.payload.get("audio_bytes_b64")
            if isinstance(b64, str) and b64:
                self.captured_audio_bytes.append(base64.b64decode(b64))
            return AIExecutionResult(
                capability=AICapability.STT,
                route_used=AIAccessMode.BYOK_DIRECT,
                success=True,
                data={
                    "transcript": {
                        "text": "",
                        "detected_language": "und",
                        "language_confidence": 0.0,
                        "provider": "mock_stt",
                        "duration_ms": int(request.payload.get("duration_ms", 0)),
                    }
                },
            )
        self.llm_calls.append(request)
        return AIExecutionResult(
            capability=request.capability,
            route_used=AIAccessMode.BYOK_DIRECT,
            success=False,
            error_message="LLM should not run",
        )


@dataclass
class _FakeSeg:
    text: str
    no_speech_prob: float | None = None
    avg_logprob: float | None = None
    compression_ratio: float | None = None


@dataclass
class _FakeInfo:
    language: str
    language_probability: float


class TestSileroVadSpeechGate:
    """Unit tests for real Silero VAD v5 ONNX model, SHA-256 checks, bypasses, and trimming."""

    def test_bundled_model_exists_and_rejects_silence_white_noise_and_clicks(self) -> None:
        assert SILERO_VAD_MODEL_PATH.is_file()
        gate = SileroVadSpeechGate()

        # Pure silence (1.0s 16 kHz)
        silence_wav = _make_wav_bytes(np.zeros(16000, dtype=np.float32))
        dec_silence = gate.evaluate_wav_speech(silence_wav, "audio/wav")
        assert dec_silence.bypassed is False
        assert dec_silence.has_speech is False
        assert dec_silence.trimmed_wav_bytes is None

        # Continuous white noise (fan / ambient hiss)
        rng = np.random.default_rng(12345)
        white_wav = _make_wav_bytes(rng.normal(0.0, 0.05, 16000).astype(np.float32))
        dec_white = gate.evaluate_wav_speech(white_wav, "audio/wav")
        assert dec_white.bypassed is False
        assert dec_white.has_speech is False
        assert dec_white.trimmed_wav_bytes is None

        # Short keyboard / mouse clicks
        clicks = np.zeros(16000, dtype=np.float32)
        for pos in (1800, 5600, 9800, 13400):
            clicks[pos : pos + 140] = rng.normal(0.0, 0.35, 140).astype(np.float32)
        dec_clicks = gate.evaluate_wav_speech(
            _make_wav_bytes(clicks),
            "audio/x-wav",
        )
        assert dec_clicks.bypassed is False
        assert dec_clicks.has_speech is False
        assert dec_clicks.trimmed_wav_bytes is None

        # Stereo 48 kHz silence resampled in pure numpy (no ffmpeg)
        stereo_48k = np.zeros((48000, 2), dtype=np.float32)
        dec_stereo = gate.evaluate_wav_speech(
            _make_wav_bytes(stereo_48k, sample_rate=48000, channels=2),
            "audio/wav",
        )
        assert dec_stereo.bypassed is False
        assert dec_stereo.has_speech is False

    def test_bypasses_safely_for_non_wav_stub_missing_or_sha_mismatch(self, tmp_path: Path) -> None:
        gate = SileroVadSpeechGate()

        # Non-WAV MIME (audio/webm)
        dec_webm = gate.evaluate_wav_speech(b"\x1a\x45\xdf\xa3" * 200, "audio/webm")
        assert dec_webm == SileroVadDecision(
            bypassed=True, has_speech=True, speech_ms=0, max_prob=0.0, trimmed_wav_bytes=None
        )

        # 44-byte header-only WAV stub (< 512 PCM samples)
        dec_stub = gate.evaluate_wav_speech(_header_only_wav_stub(), "audio/wav")
        assert dec_stub.bypassed is True
        assert dec_stub.has_speech is True
        assert dec_stub.trimmed_wav_bytes is None

        # Missing model path -> bypass
        sample_wav = _make_wav_bytes(np.zeros(16000, dtype=np.float32))
        missing_gate = SileroVadSpeechGate(model_path=tmp_path / "does_not_exist.onnx")
        dec_missing = missing_gate.evaluate_wav_speech(sample_wav, "audio/wav")
        assert dec_missing.bypassed is True
        assert dec_missing.has_speech is True

        # Wrong SHA-256 -> bypass (never loads untrusted/corrupted file)
        bad_sha_gate = SileroVadSpeechGate(
            model_path=SILERO_VAD_MODEL_PATH,
            expected_sha256="0" * 64,
        )
        dec_bad_sha = bad_sha_gate.evaluate_wav_speech(sample_wav, "audio/wav")
        assert dec_bad_sha.bypassed is True
        assert dec_bad_sha.has_speech is True

        # Pathological malformed sample_rate=1 WAV -> bounded safe bypass (zero MemoryError)
        pathological_wav = _make_wav_bytes(np.zeros(4000, dtype=np.float32), sample_rate=1)
        dec_bad_sr = gate.evaluate_wav_speech(pathological_wav, "audio/wav")
        assert dec_bad_sr.bypassed is True
        assert dec_bad_sr.has_speech is True

    def test_trims_valid_speech_with_exact_200ms_pre_and_250ms_post_padding(self) -> None:
        # 2.0s audio = 32000 samples (~63 windows of 512 samples)
        # Speech active on windows 16..25 inclusive (10 windows = 5120 samples = 320ms >= 180ms)
        probs = [0.02] * 63
        for idx in range(16, 26):
            probs[idx] = 0.91
        mock_sess = _DeterministicMockSileroSession(probs)

        gate = SileroVadSpeechGate(
            model_path=SILERO_VAD_MODEL_PATH,
            expected_sha256=SILERO_VAD_EXPECTED_SHA256,
            session_factory=lambda _p: mock_sess,
        )

        audio = np.linspace(-0.5, 0.5, 32000, dtype=np.float32)
        raw_wav = _make_wav_bytes(audio)
        decision = gate.evaluate_wav_speech(raw_wav, "audio/wav")

        assert decision.bypassed is False
        assert decision.has_speech is True
        assert decision.speech_ms == 320
        assert decision.max_prob == pytest.approx(0.91, abs=1e-5)
        assert decision.trimmed_wav_bytes is not None

        with wave.open(io.BytesIO(decision.trimmed_wav_bytes), "rb") as wf:
            assert wf.getnchannels() == 1
            assert wf.getsampwidth() == 2
            assert wf.getframerate() == 16000
            # Expected sample window: [16*512 - 3200, 26*512 + 4000] = [4992, 17312] -> 12320 samples
            assert wf.getnframes() == 12320

        # Second call starts from fresh zeroed state (zero cross-turn leakage)
        assert mock_sess.calls[0]["state_sum"] == 0.0
        mock_sess.reset_cursor()
        mock_sess.calls.clear()
        gate.evaluate_wav_speech(raw_wav, "audio/wav")
        assert mock_sess.calls[0]["state_sum"] == 0.0

    def test_hangover_bridges_short_two_syllable_dip_into_single_valid_segment(self) -> None:
        # Simulate short Vietnamese 2-syllable command ("Dừng lại"):
        # Syllable 1: windows 10..12 (96ms), inter-syllable dip: windows 13..14 (64ms < 120ms hangover),
        # Syllable 2: windows 15..17 (96ms) -> bridged into 1 valid segment (256ms >= 150ms)
        probs = [0.02] * 40
        for idx in (10, 11, 12, 15, 16, 17):
            probs[idx] = 0.85
        mock_sess = _DeterministicMockSileroSession(probs)

        gate = SileroVadSpeechGate(
            model_path=SILERO_VAD_MODEL_PATH,
            expected_sha256=SILERO_VAD_EXPECTED_SHA256,
            session_factory=lambda _p: mock_sess,
        )
        raw_wav = _make_wav_bytes(np.zeros(40 * 512, dtype=np.float32))
        decision = gate.evaluate_wav_speech(raw_wav, "audio/wav")

        assert decision.bypassed is False
        assert decision.has_speech is True
        assert decision.speech_ms == 256
        assert decision.trimmed_wav_bytes is not None


class TestOrchestratorSileroGateIntegration:
    """Verify ConversationOrchestrator short-circuits non-speech WAV before STT/LLM/SQLite."""

    async def test_orchestrator_drops_noise_wav_with_zero_stt_llm_and_sqlite_writes(
        self, tmp_path: Path
    ) -> None:
        db = DatabaseManager(str(tmp_path / "silero_gate_skip.db"))
        strategy = _CountingSttStrategy()
        router = AIAccessRouter()
        router.register_strategy(strategy)
        router.set_route(AICapability.STT, AIAccessMode.BYOK_DIRECT)
        router.set_route(AICapability.LLM, AIAccessMode.BYOK_DIRECT)

        orchestrator = ConversationOrchestrator(
            db_manager=db,
            ai_router=router,
            session_hub=SessionHub(),
            audio_store=EphemeralAudioStore(),
            characters_dir=CHARACTERS_DIR,
            speech_gate=SileroVadSpeechGate(),
        )

        rng = np.random.default_rng(77)
        noise_wav = _make_wav_bytes(rng.normal(0.0, 0.04, 16000).astype(np.float32))
        outcome = await orchestrator.handle_user_audio(
            conversation_id="conv-silero-drop",
            audio_bytes=noise_wav,
            mime_type="audio/wav",
            duration_ms=1000,
        )

        assert outcome.ignored_empty is True
        assert outcome.turn_outcome is None
        assert outcome.stt_latency_ms == 0
        assert outcome.transcript.text == ""
        assert outcome.transcript.provider == "silero_vad_gate"
        assert len(strategy.stt_calls) == 0
        assert len(strategy.llm_calls) == 0

        async with db.get_connection() as conn:
            await run_migrations(conn)
            assert await ConversationRepository(conn).get("conv-silero-drop") is None
            assert await MessageRepository(conn).list_by_conversation("conv-silero-drop") == []

    async def test_orchestrator_forwards_trimmed_wav_when_speech_detected(
        self, tmp_path: Path
    ) -> None:
        db = DatabaseManager(str(tmp_path / "silero_gate_trim.db"))
        strategy = _CountingSttStrategy()
        router = AIAccessRouter()
        router.register_strategy(strategy)
        router.set_route(AICapability.STT, AIAccessMode.BYOK_DIRECT)

        probs = [0.01] * 63
        for idx in range(16, 26):
            probs[idx] = 0.9
        gate = SileroVadSpeechGate(
            model_path=SILERO_VAD_MODEL_PATH,
            expected_sha256=SILERO_VAD_EXPECTED_SHA256,
            session_factory=lambda _p: _DeterministicMockSileroSession(probs),
        )

        orchestrator = ConversationOrchestrator(
            db_manager=db,
            ai_router=router,
            session_hub=SessionHub(),
            audio_store=EphemeralAudioStore(),
            characters_dir=CHARACTERS_DIR,
            speech_gate=gate,
        )

        full_wav = _make_wav_bytes(np.zeros(32000, dtype=np.float32))
        await orchestrator.handle_user_audio(
            conversation_id="conv-silero-trim",
            audio_bytes=full_wav,
            mime_type="audio/wav",
            duration_ms=2000,
        )

        assert len(strategy.captured_audio_bytes) == 1
        assert len(strategy.captured_audio_bytes[0]) < len(full_wav)
        with wave.open(io.BytesIO(strategy.captured_audio_bytes[0]), "rb") as wf:
            assert wf.getnframes() == 12320

    async def test_composition_root_wires_shared_silero_speech_gate_by_default(
        self, tmp_path: Path
    ) -> None:
        db = DatabaseManager(str(tmp_path / "silero_di.db"))
        strategy = _CountingSttStrategy()
        router = AIAccessRouter()
        router.register_strategy(strategy)
        router.set_route(AICapability.STT, AIAccessMode.BYOK_DIRECT)

        state = SimpleNamespace(
            db_manager=db,
            credential_store=InMemoryCredentialStore(),
            ai_router=router,
            characters_dir=CHARACTERS_DIR,
            resolve_provider_dns=False,
        )
        orchestrator = await build_orchestrator_from_state(state, SessionHub())
        assert isinstance(orchestrator._speech_gate, SileroVadSpeechGate)

        silence_wav = _make_wav_bytes(np.zeros(16000, dtype=np.float32))
        outcome = await orchestrator.handle_user_audio(
            conversation_id="conv-di-silence",
            audio_bytes=silence_wav,
            mime_type="audio/wav",
            duration_ms=1000,
        )
        assert outcome.ignored_empty is True
        assert outcome.transcript.provider == "silero_vad_gate"
        assert len(strategy.stt_calls) == 0

    async def test_noise_does_not_cancel_previous_turn_but_real_transcript_cancels_old_turn_only(
        self, tmp_path: Path
    ) -> None:
        db = DatabaseManager(str(tmp_path / "cancel_protect.db"))
        hub = SessionHub()
        conv_id = "conv-noise-protect"

        old_cancelled = asyncio.Event()

        async def _old_turn_worker() -> None:
            try:
                await asyncio.sleep(30)
            except asyncio.CancelledError:
                old_cancelled.set()
                raise

        old_task = asyncio.create_task(_old_turn_worker())
        hub.register_turn_task(conv_id, old_task, turn_id="turn-old")

        class _TranscriptThenLlmStrategy:
            mode: AIAccessMode = AIAccessMode.BYOK_DIRECT

            def __init__(self) -> None:
                self.next_transcript = ""

            async def execute(self, request: AIExecutionRequest) -> AIExecutionResult:
                if request.capability == AICapability.STT:
                    return AIExecutionResult(
                        capability=AICapability.STT,
                        route_used=AIAccessMode.BYOK_DIRECT,
                        success=True,
                        data={
                            "transcript": {
                                "text": self.next_transcript,
                                "detected_language": "vi-VN" if self.next_transcript else "und",
                                "language_confidence": 0.9 if self.next_transcript else 0.0,
                                "provider": "mock_stt",
                                "duration_ms": 900,
                            }
                        },
                    )
                if request.capability == AICapability.LLM:
                    return AIExecutionResult(
                        capability=AICapability.LLM,
                        route_used=AIAccessMode.BYOK_DIRECT,
                        success=True,
                        data={
                            "assistant_turn": {
                                "text": "わかったよ。",
                                "output_language": "ja-JP",
                                "subtitle_translations": {"vi-VN": "Mình hiểu rồi."},
                                "emotion": {"label": "neutral", "intensity": 0.5},
                            }
                        },
                    )
                return AIExecutionResult(
                    capability=request.capability,
                    route_used=AIAccessMode.BYOK_DIRECT,
                    success=False,
                    error_message="TTS disabled in test",
                )

        strategy = _TranscriptThenLlmStrategy()
        router = AIAccessRouter()
        router.register_strategy(strategy)
        router.set_route(AICapability.STT, AIAccessMode.BYOK_DIRECT)
        router.set_route(AICapability.LLM, AIAccessMode.BYOK_DIRECT)
        router.set_route(AICapability.TTS, AIAccessMode.BYOK_DIRECT)

        orchestrator = ConversationOrchestrator(
            db_manager=db,
            ai_router=router,
            session_hub=hub,
            audio_store=EphemeralAudioStore(),
            characters_dir=CHARACTERS_DIR,
            speech_gate=SileroVadSpeechGate(),
        )

        # 1) Noise audio clip rejected by Silero VAD -> must NOT cancel old_task
        rng = np.random.default_rng(19)
        noise_wav = _make_wav_bytes(rng.normal(0.0, 0.04, 16000).astype(np.float32))
        noise_outcome = await orchestrator.handle_user_audio(
            conversation_id=conv_id,
            audio_bytes=noise_wav,
            mime_type="audio/wav",
            duration_ms=1000,
            turn_id="turn-noise",
        )
        assert noise_outcome.ignored_empty is True
        await asyncio.sleep(0)
        assert not old_task.cancelled()
        assert not hub.is_turn_cancelled(conv_id, "turn-old")

        # 2) Empty STT transcript -> must NOT cancel old_task
        strategy.next_transcript = ""
        empty_outcome = await orchestrator.handle_user_audio(
            conversation_id=conv_id,
            audio_bytes=_header_only_wav_stub(),
            mime_type="audio/wav",
            duration_ms=900,
            turn_id="turn-empty",
        )
        assert empty_outcome.ignored_empty is True
        await asyncio.sleep(0)
        assert not old_task.cancelled()
        assert not hub.is_turn_cancelled(conv_id, "turn-old")

        # 3) Real non-empty transcript -> cancels old_task WITHOUT self-cancelling turn-new
        strategy.next_transcript = "Dừng lại"

        async def _run_new_turn() -> Any:
            return await orchestrator.handle_user_audio(
                conversation_id=conv_id,
                audio_bytes=_header_only_wav_stub(),
                mime_type="audio/wav",
                duration_ms=900,
                turn_id="turn-new",
            )

        new_task = asyncio.create_task(_run_new_turn())
        hub.register_turn_task(conv_id, new_task, turn_id="turn-new")
        real_outcome = await new_task

        await asyncio.wait_for(old_cancelled.wait(), timeout=2.0)
        assert old_task.cancelled()
        assert hub.is_turn_cancelled(conv_id, "turn-old")
        assert not hub.is_turn_cancelled(conv_id, "turn-new")
        assert real_outcome.ignored_empty is False
        assert real_outcome.turn_outcome is not None


class TestWhisperAntiHallucinationV2AndProviders:
    """Verify Ghiền Mì Gõ filter, segment stripping, Groq temperature=0, and Local Whisper compat."""

    def test_blocks_ghien_mi_go_and_strips_hallucinated_segment_only(self) -> None:
        outro = "Hãy subscribe cho kênh Ghiền Mì Gõ Để không bỏ lỡ những video hấp dẫn"
        assert filter_whisper_transcript(outro, duration_ms=3200) == ""

        # Mixed segments: preserve real user command, strip only the hallucinated outro segment
        mixed = filter_whisper_transcript(
            f"Miku bật nhạc đi. {outro}",
            segments=[
                {
                    "text": "Miku bật nhạc đi",
                    "no_speech_prob": 0.05,
                    "avg_logprob": -0.18,
                    "compression_ratio": 1.1,
                },
                {
                    "text": outro,
                    "no_speech_prob": 0.12,
                    "avg_logprob": -0.25,
                    "compression_ratio": 1.3,
                },
            ],
            duration_ms=4200,
        )
        assert mixed == "Miku bật nhạc đi"

        # Meaningless short word repetitions with low confidence -> blocked
        assert (
            filter_whisper_transcript(
                "ừ ừ ừ ừ",
                segments=[{"text": "ừ ừ ừ ừ", "no_speech_prob": 0.42, "avg_logprob": -0.5}],
                duration_ms=2800,
            )
            == ""
        )
        assert filter_whisper_transcript("à à à", duration_ms=1500) == ""

        # Genuine user sentences mentioning "video hấp dẫn" or short "Ok" MUST NOT be dropped
        assert (
            filter_whisper_transcript(
                "Hôm nay mình vừa xem một video hấp dẫn lắm",
                segments=[
                    {
                        "text": "Hôm nay mình vừa xem một video hấp dẫn lắm",
                        "no_speech_prob": 0.04,
                        "avg_logprob": -0.16,
                        "compression_ratio": 1.12,
                    }
                ],
                duration_ms=2600,
            )
            == "Hôm nay mình vừa xem một video hấp dẫn lắm"
        )
        assert (
            filter_whisper_transcript(
                "Ok",
                segments=[{"text": "Ok", "no_speech_prob": 0.05, "avg_logprob": -0.15}],
                duration_ms=900,
            )
            == "Ok"
        )
        assert (
            filter_whisper_transcript(
                "ha ha ha",
                segments=[{"text": "ha ha ha", "no_speech_prob": 0.04, "avg_logprob": -0.12}],
                duration_ms=1100,
            )
            == "ha ha ha"
        )
        # Real short Vietnamese commands under loud music (elevated no_speech_prob ~0.68) MUST be preserved
        assert (
            filter_whisper_transcript(
                "Dừng lại",
                segments=[{"text": "Dừng lại", "no_speech_prob": 0.68, "avg_logprob": -0.75}],
                duration_ms=850,
            )
            == "Dừng lại"
        )
        assert (
            filter_whisper_transcript(
                "Tắt nhạc đi",
                segments=[{"text": "Tắt nhạc đi", "no_speech_prob": 0.68, "avg_logprob": -0.75}],
                duration_ms=1100,
            )
            == "Tắt nhạc đi"
        )
        # Low-confidence fillers & Ghiền Mì Gõ remain 100% blocked
        assert (
            filter_whisper_transcript(
                "Okay.",
                segments=[{"text": "Okay.", "no_speech_prob": 0.68, "avg_logprob": -0.4}],
                duration_ms=1800,
            )
            == ""
        )
        assert (
            filter_whisper_transcript(
                "hmm...",
                segments=[{"text": "hmm...", "no_speech_prob": 0.48, "avg_logprob": -1.1}],
                duration_ms=1600,
            )
            == ""
        )

    async def test_groq_stt_sends_temperature_zero_in_multipart_form(self) -> None:
        captured: list[bytes] = []

        def handler(request: httpx.Request) -> httpx.Response:
            captured.append(request.content)
            return httpx.Response(
                200,
                json={
                    "text": "Xin chào Miku",
                    "language": "vietnamese",
                    "segments": [
                        {
                            "text": "Xin chào Miku",
                            "no_speech_prob": 0.03,
                            "avg_logprob": -0.15,
                            "compression_ratio": 1.1,
                        }
                    ],
                },
            )

        provider = GroqWhisperSTTProvider(
            api_key="gsk_test_temp_zero",
            transport=httpx.MockTransport(handler),
        )
        result = await provider.transcribe(
            _header_only_wav_stub(),
            language="vi",
            mime_type="audio/wav",
            duration_ms=1000,
        )
        assert result.text == "Xin chào Miku"
        body_text = captured[0].decode("utf-8", errors="ignore")
        assert 'name="temperature"' in body_text
        assert "\r\n\r\n0\r\n" in body_text

    async def test_local_whisper_condition_on_previous_text_signature_compatibility(self) -> None:
        received_kwargs: dict[str, Any] = {}

        class _FullWhisperModel:
            def transcribe(
                self,
                audio_input: Any,
                *,
                language: str | None = None,
                vad_filter: bool = True,
                condition_on_previous_text: bool = True,
            ) -> tuple[list[_FakeSeg], _FakeInfo]:
                received_kwargs["condition_on_previous_text"] = condition_on_previous_text
                return (
                    [_FakeSeg(text="Chào buổi tối", no_speech_prob=0.05, avg_logprob=-0.2)],
                    _FakeInfo(language="vi", language_probability=0.98),
                )

        provider = LocalWhisperSTTProvider(
            model_size="small",
            device="cpu",
            model_factory=lambda _m, _d, _c: _FullWhisperModel(),
        )
        res = await provider.transcribe(_header_only_wav_stub(), mime_type="audio/wav", duration_ms=1200)
        assert res.text == "Chào buổi tối"
        assert received_kwargs["condition_on_previous_text"] is False

        class _StrictLegacyMockModel:
            def transcribe(
                self,
                audio_input: Any,
                *,
                language: str | None = None,
                vad_filter: bool = True,
            ) -> tuple[list[_FakeSeg], _FakeInfo]:
                return (
                    [_FakeSeg(text="Miku ơi", no_speech_prob=0.04, avg_logprob=-0.15)],
                    _FakeInfo(language="vi", language_probability=0.95),
                )

        legacy_provider = LocalWhisperSTTProvider(
            model_size="small",
            device="cpu",
            model_factory=lambda _m, _d, _c: _StrictLegacyMockModel(),
        )
        res_legacy = await legacy_provider.transcribe(
            _header_only_wav_stub(), mime_type="audio/wav", duration_ms=1200
        )
        assert res_legacy.text == "Miku ơi"
