"""PR #95 tests: Live 32 ms Silero VAD v5 streaming state machine & WS /api/v1/ws/voice-stream."""

from __future__ import annotations

import base64
import io
import wave
from pathlib import Path
from typing import Any

import httpx
import numpy as np
import pytest
from fastapi.testclient import TestClient
from starlette.websockets import WebSocketDisconnect

from app.core.audio_store import EphemeralAudioStore
from app.core.config import settings
from app.core.credential_store import InMemoryCredentialStore, build_byok_credential_ref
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
from app.providers.byok_strategy import ByokDirectStrategy
from app.providers.groq_stt import DEFAULT_GROQ_STT_MODEL, GroqWhisperSTTProvider
from app.providers.openai_compatible_llm import GROQ_DEFAULT_BASE_URL
from app.providers.silero_vad import (
    SILERO_SAMPLE_RATE,
    SILERO_VAD_MODEL_PATH,
    SILERO_WINDOW_SAMPLES,
    SileroStreamingVad,
    SileroVadDecision,
    SileroVadSpeechGate,
    VoiceStreamConfig,
)
from app.providers.stt_noise_filter import (
    filter_gemini_transcript,
    filter_whisper_transcript,
    is_likely_assistant_self_echo,
)
from app.storage.database import DatabaseManager
from app.storage.migrations import run_migrations
from app.storage.repositories import ProviderProfileRecord, ProviderProfileRepository

CHARACTERS_DIR = Path(__file__).resolve().parents[1] / "app" / "resources" / "characters"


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
    # 20 frames quiet background (~640 ms) -> emits trimmed 8-frame (256 ms) pre-pad + confirm frames
    # 12 frames speech (0.90) -> speech_start on frame 22 (3 confirm frames)
    # 15 frames silence (0.05) -> utterance_ready trimmed with 6-frame (192 ms) post-pad
    probs = [0.05] * 20 + [0.90] * 12 + [0.05] * 15
    gate = _SequenceSpeechGate(probs)
    vad = SileroStreamingVad(gate)  # type: ignore[arg-type]

    kinds: list[tuple[int, str]] = []
    ready_ev = None
    for i in range(len(probs)):
        rms_val = 0.0018 if i < 20 or i >= 32 else 0.012
        ev = vad.process_frame(_tone_frame(rms_val))
        if ev.kind != "none":
            kinds.append((i, ev.kind))
            if ev.kind == "utterance_ready":
                ready_ev = ev

    assert len(kinds) == 2
    assert kinds[0] == (22, "speech_start")
    assert kinds[1][1] == "utterance_ready"
    assert ready_ev is not None and ready_ev.wav_bytes is not None
    # 8 pre-pad + 12 speech + 6 post-pad = 26 frames (~832 ms)
    assert 750 <= ready_ev.duration_ms <= 920
    assert ready_ev.speech_ms == 12 * 32
    assert ready_ev.max_prob >= 0.89

    with wave.open(io.BytesIO(ready_ev.wav_bytes), "rb") as wf:
        assert wf.getnchannels() == 1
        assert wf.getsampwidth() == 2
        assert wf.getframerate() == SILERO_SAMPLE_RATE
        assert wf.getnframes() == 26 * SILERO_WINDOW_SAMPLES


def test_streaming_vad_discards_short_cough_below_min_voiced_frames() -> None:
    # 3 frames trigger speech_start + 1 voiced frame = 4 voiced frames (< MIN_VOICED_FRAMES=5)
    probs = [0.05] * 5 + [0.88] * 4 + [0.05] * 15
    gate = _SequenceSpeechGate(probs)
    vad = SileroStreamingVad(gate)  # type: ignore[arg-type]

    kinds = [
        vad.process_frame(_tone_frame(0.015 if p >= 0.5 else 0.002)).kind
        for p in probs
    ]
    assert "speech_start" in kinds
    assert "speech_discarded" in kinds
    assert "utterance_ready" not in kinds


def test_streaming_vad_speaker_music_raises_start_threshold_to_0_65() -> None:
    # 0.60 passes idle (0.55) but must be blocked during speaker+music (0.65)
    probs = [0.60, 0.60, 0.60, 0.85, 0.85, 0.85]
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
    events = [vad.process_frame(_tone_frame(0.02)).kind for _ in range(len(probs))]
    assert events == ["none", "none", "none", "none", "none", "speech_start"]


def test_streaming_vad_adaptive_rms_gate_blocks_distant_echo_in_noisy_room() -> None:
    # Warm up noise floor at rms=0.015 -> required speaker RMS = 0.015 * 1.6 = 0.024
    probs = [0.05] * 10 + [0.90] * 5 + [0.85] * 3
    rms_vals = [0.015] * 10 + [0.016] * 5 + [0.035] * 3
    vad = SileroStreamingVad(_SequenceSpeechGate(probs))  # type: ignore[arg-type]

    events = [vad.process_frame(_tone_frame(r)).kind for r in rms_vals]
    assert events[:15] == ["none"] * 15
    assert events[15:] == ["none", "none", "speech_start"]


def test_streaming_vad_single_stray_noise_frame_does_not_reset_end_silence() -> None:
    # 8 speech frames -> 7 silence -> 1 stray noise frame (0.50) -> 8 silence => closes immediately!
    probs = [0.05] * 4 + [0.85] * 8 + [0.05] * 7 + [0.50] + [0.05] * 8
    vad = SileroStreamingVad(_SequenceSpeechGate(probs))  # type: ignore[arg-type]

    events: list[str] = []
    for p in probs:
        ev = vad.process_frame(_tone_frame(0.015 if p >= 0.5 else 0.002))
        if ev.kind != "none":
            events.append(ev.kind)
    assert events == ["speech_start", "utterance_ready"]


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
    cancel_events = [vad_cancel.process_frame(_tone_frame(0.02)).kind for _ in cancel_probs]
    assert cancel_events == ["none", "soft_duck_start", "none", "none", "none", "soft_duck_cancel"]

    # Part B: soft_duck_start -> hard_barge_in (6x >= 0.58 on speaker) -> TTS stops -> utterance_ready
    barge_probs = [0.05] * 10 + [0.65] * 6 + [0.80] * 6 + [0.05] * 15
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
        ev = vad_barge.process_frame(_tone_frame(0.02))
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
    probs = [0.05] * 10 + [0.65] * 6 + [0.70] * 2 + [0.05] * 15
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
        ev = vad.process_frame(_tone_frame(0.02))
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
    probs = [0.90] * 3 + [0.90] * 12 + [0.90, 0.90, 0.90]
    vad = SileroStreamingVad(
        _SequenceSpeechGate(probs),  # type: ignore[arg-type]
        config=VoiceStreamConfig(
            is_speaking_audio=True,
            effective_output_route="speaker",
            smart_barge_in_enabled=False,
        ),
    )
    during_tts = [vad.process_frame(_tone_frame(0.02)).kind for _ in range(3)]
    assert during_tts == ["none", "none", "none"]

    vad.update_config(is_speaking_audio=False)
    during_release = [vad.process_frame(_tone_frame(0.02)).kind for _ in range(12)]
    assert during_release == ["none"] * 12

    after_release = [vad.process_frame(_tone_frame(0.02)).kind for _ in range(3)]
    assert after_release == ["none", "none", "speech_start"]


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
    probs = [0.05] * 4 + [0.92] * 8 + [0.05] * 15
    test_app = _make_isolated_app(tmp_path, monkeypatch, _SequenceSpeechGate(probs))
    quiet_frame = _pcm16_frame_bytes(60)  # ~0.0018 rms background
    speech_frame = _pcm16_frame_bytes(900)  # ~0.0275 rms near-field speech
    payload = quiet_frame * 4 + speech_frame * 8 + quiet_frame * 15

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


# ---------------------------------------------------------------------------
# 3. Gemini noise filter, Groq auto prompt omission, Self-Echo Guard & vad_preverified
# ---------------------------------------------------------------------------


def test_filter_gemini_transcript_blocks_noise_and_preserves_valid_speech() -> None:
    assert filter_gemini_transcript("Huh", confidence=0.92, duration_ms=1200) == ""
    assert filter_gemini_transcript("Yeah", confidence=0.55, duration_ms=900) == ""
    assert filter_gemini_transcript("hello world", confidence=0.25, duration_ms=1500) == ""
    assert filter_gemini_transcript("ok", confidence=0.96, duration_ms=1000) == "ok"
    assert filter_gemini_transcript("hello world", confidence=0.90, duration_ms=1200) == "hello world"
    assert filter_gemini_transcript("こんにちは", confidence=0.92, duration_ms=1100) == "こんにちは"
    assert filter_gemini_transcript("tắt nhạc đi", confidence=0.91, duration_ms=1000) == "tắt nhạc đi"


@pytest.mark.asyncio
async def test_groq_stt_auto_mode_omits_prompt_field() -> None:
    seen_body: dict[str, bytes] = {}

    def handler(request: httpx.Request) -> httpx.Response:
        seen_body["raw"] = request.content
        return httpx.Response(200, json={"text": "tắt nhạc đi", "language": "vi", "segments": []})

    provider = GroqWhisperSTTProvider(
        api_key="gsk_fake_test",
        transport=httpx.MockTransport(handler),
    )
    res = await provider.transcribe(
        b"RIFF" + b"\x00" * 64,
        language=None,
        mime_type="audio/wav",
        duration_ms=1000,
    )
    assert res.text == "tắt nhạc đi"
    assert b'name="prompt"' not in seen_body["raw"]
    assert b"Nakano Miku" not in seen_body["raw"]


def test_is_likely_assistant_self_echo_real_samples() -> None:
    assert is_likely_assistant_self_echo("少し 話", "ja-JP", "うん、少しお話ししましょうか") is True
    assert is_likely_assistant_self_echo("今日", "ja-JP", "うーん、今日はいい天気ですね。") is True
    assert (
        is_likely_assistant_self_echo("この場所", "ja-JP", "えっと…どの場所のことを言っていますか？")
        is True
    )
    assert is_likely_assistant_self_echo("Tắt nhạc đi", "vi-VN", "うん、少しお話ししましょうか") is False
    assert (
        is_likely_assistant_self_echo(
            "Can you tell me about this place?",
            "en-US",
            "えっと…どの場所のことを言っていますか？",
        )
        is False
    )
    assert (
        is_likely_assistant_self_echo(
            "音楽を止めてください、ありがとう。",
            "ja-JP",
            "うん、少しお話ししましょうか",
        )
        is False
    )


class _CountingSpeechGate:
    def __init__(self) -> None:
        self.calls = 0

    def evaluate_wav_speech(self, audio_bytes: bytes, mime_type: str) -> SileroVadDecision:
        _ = (audio_bytes, mime_type)
        self.calls += 1
        return SileroVadDecision(
            bypassed=False,
            has_speech=True,
            speech_ms=500,
            max_prob=0.95,
            trimmed_wav_bytes=None,
        )


class _EchoTestStrategy:
    mode: AIAccessMode = AIAccessMode.BYOK_DIRECT

    def __init__(self, transcript_text: str, lang: str = "ja-JP") -> None:
        self.transcript_text = transcript_text
        self.lang = lang
        self.llm_calls = 0

    async def execute(self, request: AIExecutionRequest) -> AIExecutionResult:
        if request.capability == AICapability.STT:
            return AIExecutionResult(
                success=True,
                route_used=AIAccessMode.BYOK_DIRECT,
                capability=AICapability.STT,
                data={
                    "transcript": {
                        "text": self.transcript_text,
                        "detected_language": self.lang,
                        "language_confidence": 0.9,
                        "provider": "gemini",
                        "duration_ms": 900,
                    }
                },
            )
        self.llm_calls += 1
        return AIExecutionResult(
            success=True,
            route_used=AIAccessMode.BYOK_DIRECT,
            capability=AICapability.LLM,
            data={"assistant_turn": {"turn_id": "t1", "text": "はい", "output_language": "ja-JP"}},
        )


@pytest.mark.asyncio
async def test_orchestrator_self_echo_guard_and_vad_preverified_skip(tmp_path: Path) -> None:
    db = DatabaseManager(str(tmp_path / "echo_guard.db"))
    strategy = _EchoTestStrategy("少し 話", "ja-JP")
    router = AIAccessRouter()
    router.register_strategy(strategy)
    router.set_route(AICapability.STT, AIAccessMode.BYOK_DIRECT)
    router.set_route(AICapability.LLM, AIAccessMode.BYOK_DIRECT)
    gate = _CountingSpeechGate()
    recent: dict[str, tuple[str, float]] = {}

    orch = ConversationOrchestrator(
        db_manager=db,
        ai_router=router,
        session_hub=SessionHub(),
        audio_store=EphemeralAudioStore(),
        characters_dir=CHARACTERS_DIR,
        speech_gate=gate,
        recent_assistant_utterances=recent,
        self_echo_checker=is_likely_assistant_self_echo,
    )
    orch._record_recent_assistant_utterance("conv-echo", "うん、少しお話ししましょうか")

    outcome = await orch.handle_user_audio(
        "conv-echo",
        _pcm16_frame_bytes(300),
        mime_type="audio/wav",
        duration_ms=900,
        vad_preverified=True,
    )
    assert outcome.ignored_empty is True
    assert outcome.transcript.provider == "self_echo_guard"
    assert strategy.llm_calls == 0
    assert gate.calls == 0

    # Without vad_preverified, the gate MUST run
    await orch.handle_user_audio(
        "conv-echo",
        _pcm16_frame_bytes(300),
        mime_type="audio/wav",
        duration_ms=900,
        vad_preverified=False,
    )
    assert gate.calls == 1


@pytest.mark.asyncio
async def test_byok_groq_auto_upgrades_legacy_turbo_model_and_filters_indonesian_hallucinations(
    tmp_path: Path,
) -> None:
    assert DEFAULT_GROQ_STT_MODEL == "whisper-large-v3"
    assert filter_whisper_transcript("Terima kasih.", duration_ms=1000) == ""
    assert filter_whisper_transcript("Terima kasih telah menonton.", duration_ms=1000) == ""

    db = DatabaseManager(str(tmp_path / "groq_upgrade.db"))
    store = InMemoryCredentialStore()
    groq_ref = build_byok_credential_ref("groq", "stt_groq_default")
    store.set(groq_ref, "gsk_fake_upgrade_key")

    async with db.get_connection() as conn:
        await run_migrations(conn)
        await ProviderProfileRepository(conn).upsert(
            ProviderProfileRecord(
                profile_id="stt_groq_default",
                capability="stt",
                provider="groq",
                model_id="whisper-large-v3-turbo",
                access_mode="byok_direct",
                credential_ref=groq_ref,
                base_url=GROQ_DEFAULT_BASE_URL,
                status="configured",
                disclosure_accepted=True,
                extra_config_json={"stt_active": True, "stt_language": "auto"},
            )
        )

    captured_body: dict[str, bytes] = {}

    def handler(request: httpx.Request) -> httpx.Response:
        captured_body["raw"] = request.content
        return httpx.Response(200, json={"text": "tắt nhạc đi", "language": "vietnamese"})

    strategy = ByokDirectStrategy(
        db_manager=db,
        credential_store=store,
        stt_transport=httpx.MockTransport(handler),
        resolve_dns=False,
    )
    wav_b64 = base64.b64encode(_pcm16_frame_bytes(300)).decode("ascii")
    res = await strategy.execute(
        AIExecutionRequest(
            capability=AICapability.STT,
            action="transcribe",
            payload={"audio_bytes_b64": wav_b64, "mime_type": "audio/wav", "duration_ms": 1000},
        )
    )
    assert res.success is True
    assert res.data["model_id"] == "whisper-large-v3"
    assert b"whisper-large-v3\r\n" in captured_body["raw"]
    assert b"whisper-large-v3-turbo" not in captured_body["raw"]
