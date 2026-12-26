"""PR #95 tests: Live 32 ms Silero VAD v5 streaming state machine & WS /api/v1/ws/voice-stream."""

from __future__ import annotations

import base64
import io
import wave
from pathlib import Path
from typing import Any

import numpy as np
import pytest
from fastapi.testclient import TestClient
from starlette.websockets import WebSocketDisconnect

from app.core.config import settings
from app.core.credential_store import InMemoryCredentialStore
from app.main import create_app
from app.providers.silero_vad import (
    SILERO_SAMPLE_RATE,
    SILERO_VAD_MODEL_PATH,
    SILERO_WINDOW_SAMPLES,
    SileroStreamingVad,
    SileroVadSpeechGate,
    VoiceStreamConfig,
)
from app.storage.database import DatabaseManager


class _SequenceSpeechGate:
    """Deterministic fake speech gate returning a scripted probability per 512-sample frame."""

    def __init__(self, probs: list[float]) -> None:
        self._probs = list(probs)
        self._idx = 0

    def infer_frame(
        self,
        chunk_512: np.ndarray,
        state: np.ndarray,
        context: np.ndarray,
    ) -> tuple[float, np.ndarray, np.ndarray] | None:
        if self._idx < len(self._probs):
            prob = self._probs[self._idx]
            self._idx += 1
        else:
            prob = 0.0
        next_ctx = np.asarray(chunk_512, dtype=np.float32)[-64:].copy()
        return prob, state, next_ctx


def _tone_frame(value: float = 0.01) -> np.ndarray:
    return np.full(SILERO_WINDOW_SAMPLES, value, dtype=np.float32)


def _pcm16_frame_bytes(value: int = 300) -> bytes:
    return np.full(SILERO_WINDOW_SAMPLES, value, dtype="<i2").tobytes()


def _make_isolated_app(tmp_path: Path, monkeypatch: pytest.MonkeyPatch, gate: Any) -> Any:
    test_app = create_app()
    test_app.state.db_manager = DatabaseManager(str(tmp_path / "pr95_ws.db"))
    test_app.state.credential_store = InMemoryCredentialStore()
    test_app.state.auto_warmup_onnx_on_boot = False
    test_app.state.silero_speech_gate = gate
    monkeypatch.setattr(settings, "session_token", "pr95-secret-token")
    return test_app


# ---------------------------------------------------------------------------
# 1. SileroStreamingVad state machine unit tests
# ---------------------------------------------------------------------------


def test_streaming_vad_ignores_silence_and_single_frame_glitch() -> None:
    gate = _SequenceSpeechGate([0.05, 0.1, 0.90, 0.10, 0.05, 0.02])
    vad = SileroStreamingVad(gate)  # type: ignore[arg-type]
    events = [vad.process_frame(_tone_frame()).kind for _ in range(6)]
    assert events == ["none"] * 6


def test_streaming_vad_quiet_speech_includes_preroll_and_emits_valid_wav() -> None:
    # 20 frames quiet background (~640 ms) -> pre-roll keeps 16 frames (512 ms)
    # 12 frames speech (0.90) -> speech_start on frame 22, 10 more voiced frames
    # 22 frames silence (0.05) -> utterance_ready
    probs = [0.05] * 20 + [0.90] * 12 + [0.05] * 22
    gate = _SequenceSpeechGate(probs)
    vad = SileroStreamingVad(gate)  # type: ignore[arg-type]

    kinds: list[tuple[int, str]] = []
    ready_ev = None
    for i in range(len(probs)):
        ev = vad.process_frame(_tone_frame(0.0043))  # -47 dBFS laptop mic level
        if ev.kind != "none":
            kinds.append((i, ev.kind))
            if ev.kind == "utterance_ready":
                ready_ev = ev

    assert len(kinds) == 2
    assert kinds[0] == (21, "speech_start")
    assert kinds[1][1] == "utterance_ready"
    assert ready_ev is not None and ready_ev.wav_bytes is not None
    # 16 pre-roll frames + 11 remaining speech frames + 22 trailing silence = 49 frames (~1568 ms)
    assert ready_ev.duration_ms >= 1500
    assert ready_ev.speech_ms >= 320
    assert ready_ev.max_prob >= 0.89

    with wave.open(io.BytesIO(ready_ev.wav_bytes), "rb") as wf:
        assert wf.getnchannels() == 1
        assert wf.getsampwidth() == 2
        assert wf.getframerate() == SILERO_SAMPLE_RATE
        assert wf.getnframes() >= 48 * SILERO_WINDOW_SAMPLES


def test_streaming_vad_discards_short_cough_below_min_voiced_frames() -> None:
    # 2 frames trigger speech_start + 1 voiced frame = 3 voiced frames (< MIN_VOICED_FRAMES=5)
    probs = [0.05] * 5 + [0.88] * 3 + [0.05] * 22
    gate = _SequenceSpeechGate(probs)
    vad = SileroStreamingVad(gate)  # type: ignore[arg-type]

    kinds = [vad.process_frame(_tone_frame()).kind for _ in range(len(probs))]
    assert "speech_start" in kinds
    assert "speech_discarded" in kinds
    assert "utterance_ready" not in kinds


def test_streaming_vad_speaker_music_raises_start_threshold_to_0_55() -> None:
    # 0.48 passes idle (0.45) but must be blocked during speaker+music (0.55)
    probs = [0.48, 0.48, 0.48, 0.85, 0.85]
    gate = _SequenceSpeechGate(probs)
    vad = SileroStreamingVad(
        gate,  # type: ignore[arg-type]
        config=VoiceStreamConfig(
            is_speaking_audio=False,
            is_music_playing=True,
            effective_output_route="speaker",
            smart_barge_in_enabled=True,
        ),
    )
    events = [vad.process_frame(_tone_frame()).kind for _ in range(len(probs))]
    assert events == ["none", "none", "none", "none", "speech_start"]


def test_streaming_vad_smart_barge_in_soft_duck_cancel_and_hard_barge_in() -> None:
    # Part A: soft_duck_start (2x >= 0.50) -> soft_duck_cancel (4x < 0.30)
    cancel_probs = [0.55, 0.55, 0.10, 0.10, 0.10, 0.10]
    vad_cancel = SileroStreamingVad(
        _SequenceSpeechGate(cancel_probs),  # type: ignore[arg-type]
        config=VoiceStreamConfig(
            is_speaking_audio=True,
            effective_output_route="speaker",
            smart_barge_in_enabled=True,
        ),
    )
    cancel_events = [vad_cancel.process_frame(_tone_frame()).kind for _ in cancel_probs]
    assert cancel_events == ["none", "soft_duck_start", "none", "none", "none", "soft_duck_cancel"]

    # Part B: soft_duck_start -> hard_barge_in (6x >= 0.58 on speaker) -> TTS stops -> utterance_ready
    barge_probs = [0.05] * 10 + [0.65] * 6 + [0.80] * 6 + [0.05] * 22
    vad_barge = SileroStreamingVad(
        _SequenceSpeechGate(barge_probs),  # type: ignore[arg-type]
        config=VoiceStreamConfig(
            is_speaking_audio=True,
            effective_output_route="speaker",
            smart_barge_in_enabled=True,
        ),
    )
    emitted: list[str] = []
    ready_ev = None
    for idx in range(len(barge_probs)):
        ev = vad_barge.process_frame(_tone_frame())
        if ev.kind != "none":
            emitted.append(ev.kind)
        if ev.kind == "hard_barge_in":
            # Frontend cancels TTS right after hard_barge_in; must NOT trigger post-TTS guard!
            vad_barge.update_config(is_speaking_audio=False)
        if ev.kind == "utterance_ready":
            ready_ev = ev
        assert idx >= 0

    assert emitted == ["soft_duck_start", "hard_barge_in", "utterance_ready"]
    assert ready_ev is not None and ready_ev.wav_bytes is not None


def test_streaming_vad_short_hard_barge_in_command_emits_utterance_ready() -> None:
    # Speaker mode: 6 frames trigger hard_barge_in + only 2 short spoken frames (~256 ms command)
    probs = [0.05] * 10 + [0.65] * 6 + [0.70] * 2 + [0.05] * 22
    vad = SileroStreamingVad(
        _SequenceSpeechGate(probs),  # type: ignore[arg-type]
        config=VoiceStreamConfig(
            is_speaking_audio=True,
            effective_output_route="speaker",
            smart_barge_in_enabled=True,
        ),
    )
    emitted: list[str] = []
    ready_ev = None
    for _ in range(len(probs)):
        ev = vad.process_frame(_tone_frame())
        if ev.kind != "none":
            emitted.append(ev.kind)
        if ev.kind == "hard_barge_in":
            vad.update_config(is_speaking_audio=False)
        if ev.kind == "utterance_ready":
            ready_ev = ev

    assert "hard_barge_in" in emitted
    assert "utterance_ready" in emitted
    assert "speech_discarded" not in emitted
    assert ready_ev is not None and ready_ev.wav_bytes is not None


def test_voice_stream_ws_ignores_oversized_post_auth_text_frame(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    test_app = _make_isolated_app(tmp_path, monkeypatch, _SequenceSpeechGate([]))
    oversized = "x" * (settings.max_ws_message_bytes + 64)
    with TestClient(test_app) as client, client.websocket_connect("/api/v1/ws/voice-stream") as ws:
        ws.send_json({"type": "auth", "token": "pr95-secret-token"})
        assert ws.receive_json()["type"] == "voice_stream.ready"
        ws.send_text(oversized)
        ws.send_json({"type": "ping"})
        assert ws.receive_json() == {"type": "pong"}


def test_streaming_vad_disabled_barge_in_blocks_tts_and_post_release_tail() -> None:
    probs = [0.90] * 3 + [0.90] * 7 + [0.90, 0.90]
    vad = SileroStreamingVad(
        _SequenceSpeechGate(probs),  # type: ignore[arg-type]
        config=VoiceStreamConfig(
            is_speaking_audio=True,
            effective_output_route="speaker",
            smart_barge_in_enabled=False,
        ),
    )
    during_tts = [vad.process_frame(_tone_frame()).kind for _ in range(3)]
    assert during_tts == ["none", "none", "none"]

    vad.update_config(is_speaking_audio=False)
    during_release = [vad.process_frame(_tone_frame()).kind for _ in range(7)]
    assert during_release == ["none"] * 7

    after_release = [vad.process_frame(_tone_frame()).kind for _ in range(2)]
    assert after_release == ["none", "speech_start"]


def test_real_silero_onnx_infer_frame_runs_cleanly() -> None:
    if not SILERO_VAD_MODEL_PATH.is_file():
        pytest.skip("Bundled silero_vad.onnx not present")
    gate = SileroVadSpeechGate(model_path=SILERO_VAD_MODEL_PATH)
    state = np.zeros((2, 1, 128), dtype=np.float32)
    ctx = np.zeros(64, dtype=np.float32)
    res = gate.infer_frame(np.zeros(SILERO_WINDOW_SAMPLES, dtype=np.float32), state, ctx)
    assert res is not None
    prob, next_state, next_ctx = res
    assert 0.0 <= prob <= 1.0
    assert next_state.shape == (2, 1, 128)
    assert next_ctx.shape == (64,)


# ---------------------------------------------------------------------------
# 2. WebSocket /api/v1/ws/voice-stream security & end-to-end streaming
# ---------------------------------------------------------------------------


def test_voice_stream_ws_rejects_bad_origin_query_token_and_wrong_auth(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    test_app = _make_isolated_app(tmp_path, monkeypatch, _SequenceSpeechGate([]))
    with TestClient(test_app) as client:
        with (
            pytest.raises(WebSocketDisconnect) as bad_origin,
            client.websocket_connect(
                "/api/v1/ws/voice-stream",
                headers={"Origin": "https://evil.example"},
            ),
        ):
            pass
        assert bad_origin.value.code == 1008

        with (
            pytest.raises(WebSocketDisconnect) as query_tok,
            client.websocket_connect("/api/v1/ws/voice-stream?token=pr95-secret-token"),
        ):
            pass
        assert query_tok.value.code == 1008

        with client.websocket_connect("/api/v1/ws/voice-stream") as ws:
            ws.send_json({"type": "auth", "token": "wrong-token"})
            with pytest.raises(WebSocketDisconnect) as wrong_tok:
                ws.receive_json()
            assert wrong_tok.value.code == 1008


def test_voice_stream_ws_end_to_end_binary_pcm16_emits_speech_start_and_wav(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    probs = [0.05] * 4 + [0.92] * 8 + [0.05] * 22
    test_app = _make_isolated_app(tmp_path, monkeypatch, _SequenceSpeechGate(probs))
    frame_bytes = _pcm16_frame_bytes(300)

    with TestClient(test_app) as client, client.websocket_connect("/api/v1/ws/voice-stream") as ws:
        ws.send_json({"type": "auth", "token": "pr95-secret-token"})
        ready = ws.receive_json()
        assert ready == {
            "type": "voice_stream.ready",
            "sample_rate": 16000,
            "frame_samples": 512,
        }

        ws.send_json(
            {
                "type": "config",
                "is_speaking_audio": False,
                "is_music_playing": False,
                "effective_output_route": "speaker",
                "smart_barge_in_enabled": True,
            }
        )
        ws.send_json({"type": "ping"})
        assert ws.receive_json() == {"type": "pong"}

        # Stream all frames as binary PCM16 LE
        payload = frame_bytes * len(probs)
        chunk_size = 1024 * 8  # <= 16384 bytes per WS binary frame
        for offset in range(0, len(payload), chunk_size):
            ws.send_bytes(payload[offset : offset + chunk_size])

        msg1 = ws.receive_json()
        msg2 = ws.receive_json()
        assert msg1["type"] == "speech_start"
        assert msg2["type"] == "utterance_ready"
        wav_bytes = base64.b64decode(msg2["wav_b64"])
        with wave.open(io.BytesIO(wav_bytes), "rb") as wf:
            assert wf.getnchannels() == 1
            assert wf.getsampwidth() == 2
            assert wf.getframerate() == 16000
            assert wf.getnframes() > 0
