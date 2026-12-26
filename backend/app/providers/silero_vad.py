"""Local Silero VAD v5 ONNX neural speech gate (PR #72).

Filters pure silence, fan/ambient white noise, and short keyboard/click impulses
in RAM before audio ever reaches Groq/Gemini/Local Whisper STT:
- Loads bundled `backend/app/resources/models/silero_vad.onnx` (MIT, snakers4/silero-vad)
  lazily under a `threading.Lock()` after verifying its pinned SHA-256 checksum.
- Always runs on `CPUExecutionProvider` with freshly reset recurrent state `(2, 1, 128)`
  and 64-sample context per call (zero cross-turn state leakage, zero disk writes).
- Strictly backward-compatible: bypasses safely (`bypassed=True, has_speech=True`) for
  non-WAV inputs (e.g., `audio/webm`), malformed WAV payloads, short/header-only WAV stubs
  (`< 512` 16 kHz mono samples), or missing/corrupted ONNX weights/runtime.
"""

from __future__ import annotations

import hashlib
import io
import logging
import threading
import wave
from collections import deque
from collections.abc import Callable
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Literal

import numpy as np

logger = logging.getLogger("project_aic.silero_vad")

SILERO_VAD_MODEL_PATH: Path = (
    Path(__file__).resolve().parents[1] / "resources" / "models" / "silero_vad.onnx"
)
SILERO_VAD_EXPECTED_SHA256: str = (
    "f6f4407b41e05e277e7f5cfd9b9ae957b1dfe763c6076a934734c0b448e09b31"
)

SILERO_SAMPLE_RATE = 16000
SILERO_WINDOW_SAMPLES = 512
SILERO_CONTEXT_SAMPLES = 64
MIN_DECODABLE_WAV_SAMPLE_RATE = 4000
MAX_DECODABLE_WAV_SAMPLE_RATE = 384000
MAX_DECODABLE_16K_SAMPLES = SILERO_SAMPLE_RATE * 65

DEFAULT_SPEECH_THRESHOLD = 0.38
DEFAULT_NEG_THRESHOLD = 0.22
DEFAULT_MIN_SPEECH_MS = 150
DEFAULT_MIN_SILENCE_MS = 120
DEFAULT_PRE_PAD_MS = 200
DEFAULT_POST_PAD_MS = 250

_WAV_MIME_TYPES = frozenset({"audio/wav", "audio/x-wav"})


@dataclass(frozen=True)
class SileroVadDecision:
    """Result of neural speech-gate evaluation for one incoming voice payload."""

    bypassed: bool
    has_speech: bool
    speech_ms: int
    max_prob: float
    trimmed_wav_bytes: bytes | None = None


def _normalize_mime(mime_type: str) -> str:
    return mime_type.split(";", 1)[0].strip().lower()


def _compute_file_sha256(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as handle:
        for chunk in iter(lambda: handle.read(65536), b""):
            digest.update(chunk)
    return digest.hexdigest().lower()


def _decode_wav_to_mono_16k(audio_bytes: bytes) -> np.ndarray | None:
    """Decode PCM WAV bytes in RAM to contiguous float32 16 kHz mono samples in [-1, 1]."""
    try:
        with wave.open(io.BytesIO(audio_bytes), "rb") as wf:
            channels = wf.getnchannels()
            sampwidth = wf.getsampwidth()
            sample_rate = wf.getframerate()
            n_frames = wf.getnframes()
            if (
                channels <= 0
                or not (MIN_DECODABLE_WAV_SAMPLE_RATE <= sample_rate <= MAX_DECODABLE_WAV_SAMPLE_RATE)
                or n_frames <= 0
                or sampwidth not in (1, 2, 3, 4)
            ):
                return None
            raw_frames = wf.readframes(n_frames)
    except (wave.Error, EOFError, OSError, ValueError):
        return None

    frame_bytes = channels * sampwidth
    usable_len = (len(raw_frames) // frame_bytes) * frame_bytes
    if usable_len <= 0:
        return None
    if usable_len != len(raw_frames):
        raw_frames = raw_frames[:usable_len]

    if sampwidth == 1:
        samples = (np.frombuffer(raw_frames, dtype=np.uint8).astype(np.float32) - 128.0) / 128.0
    elif sampwidth == 2:
        samples = np.frombuffer(raw_frames, dtype="<i2").astype(np.float32) / 32768.0
    elif sampwidth == 3:
        raw_u8 = np.frombuffer(raw_frames, dtype=np.uint8).reshape(-1, 3)
        int32_vals = (
            raw_u8[:, 0].astype(np.int32)
            | (raw_u8[:, 1].astype(np.int32) << 8)
            | (raw_u8[:, 2].astype(np.int32) << 16)
        )
        sign_mask = 1 << 23
        int32_vals = (int32_vals ^ sign_mask) - sign_mask
        samples = int32_vals.astype(np.float32) / 8388608.0
    else:
        samples = np.frombuffer(raw_frames, dtype="<i4").astype(np.float32) / 2147483648.0

    if channels > 1:
        mono = samples.reshape(-1, channels).mean(axis=1, dtype=np.float32)
    else:
        mono = samples

    if mono.size == 0:
        return None

    if sample_rate != SILERO_SAMPLE_RATE:
        target_len = round(mono.size * (SILERO_SAMPLE_RATE / float(sample_rate)))
        if target_len <= 0 or target_len > MAX_DECODABLE_16K_SAMPLES:
            return None
        if mono.size == 1:
            mono = np.full(target_len, float(mono[0]), dtype=np.float32)
        else:
            src_positions = np.arange(target_len, dtype=np.float64) * (
                float(sample_rate) / float(SILERO_SAMPLE_RATE)
            )
            np.clip(src_positions, 0.0, float(mono.size - 1), out=src_positions)
            src_indices = np.arange(mono.size, dtype=np.float64)
            mono = np.interp(src_positions, src_indices, mono).astype(np.float32)

    elif mono.size > MAX_DECODABLE_16K_SAMPLES:
        return None

    return np.ascontiguousarray(np.clip(mono, -1.0, 1.0), dtype=np.float32)


def _encode_mono_16k_wav(samples: np.ndarray) -> bytes:
    """Encode float32 [-1, 1] 16 kHz mono samples into 16-bit PCM WAV bytes in RAM."""
    clipped = np.clip(samples, -1.0, 1.0)
    pcm16 = np.round(clipped * 32767.0).astype("<i2")
    buffer = io.BytesIO()
    with wave.open(buffer, "wb") as wf:
        wf.setnchannels(1)
        wf.setsampwidth(2)
        wf.setframerate(SILERO_SAMPLE_RATE)
        wf.writeframes(pcm16.tobytes())
    return buffer.getvalue()


def _default_session_factory(model_path: Path) -> Any:
    import onnxruntime as ort

    sess_options = ort.SessionOptions()
    sess_options.intra_op_num_threads = 1
    sess_options.inter_op_num_threads = 1
    return ort.InferenceSession(
        str(model_path),
        sess_options=sess_options,
        providers=["CPUExecutionProvider"],
    )


class SileroVadSpeechGate:
    """Thread-safe lazy Silero VAD v5 ONNX speech gate with SHA-256 verification."""

    def __init__(
        self,
        *,
        model_path: Path | None = None,
        expected_sha256: str | None = SILERO_VAD_EXPECTED_SHA256,
        speech_threshold: float = DEFAULT_SPEECH_THRESHOLD,
        neg_threshold: float = DEFAULT_NEG_THRESHOLD,
        min_speech_ms: int = DEFAULT_MIN_SPEECH_MS,
        min_silence_ms: int = DEFAULT_MIN_SILENCE_MS,
        pre_pad_ms: int = DEFAULT_PRE_PAD_MS,
        post_pad_ms: int = DEFAULT_POST_PAD_MS,
        session_factory: Callable[[Path], Any] | None = None,
    ) -> None:
        self._model_path = model_path if model_path is not None else SILERO_VAD_MODEL_PATH
        self._expected_sha256 = (
            expected_sha256.strip().lower() if isinstance(expected_sha256, str) else None
        )
        self._speech_threshold = float(speech_threshold)
        self._neg_threshold = float(neg_threshold)
        self._min_speech_ms = max(32, int(min_speech_ms))
        self._min_silence_samples = max(0, round(min_silence_ms * SILERO_SAMPLE_RATE / 1000.0))
        self._pre_pad_samples = max(0, round(pre_pad_ms * SILERO_SAMPLE_RATE / 1000.0))
        self._post_pad_samples = max(0, round(post_pad_ms * SILERO_SAMPLE_RATE / 1000.0))
        self._session_factory = session_factory or _default_session_factory

        self._load_lock = threading.Lock()
        self._infer_lock = threading.Lock()
        self._session: Any = None
        self._load_attempted = False

    def _ensure_session(self) -> Any | None:
        with self._load_lock:
            if self._session is not None:
                return self._session
            if self._load_attempted:
                return None
            self._load_attempted = True

            if not self._model_path.is_file():
                logger.warning("Silero VAD model missing; speech gate will bypass safely.")
                return None

            if self._expected_sha256:
                try:
                    actual_sha = _compute_file_sha256(self._model_path)
                except OSError as exc:
                    logger.warning(
                        "Failed to hash Silero VAD model (%s); bypassing.",
                        type(exc).__name__,
                    )
                    return None
                if actual_sha != self._expected_sha256:
                    logger.warning(
                        "Silero VAD SHA-256 mismatch (expected=%s, actual=%s); bypassing.",
                        self._expected_sha256[:12],
                        actual_sha[:12],
                    )
                    return None

            try:
                self._session = self._session_factory(self._model_path)
            except Exception as exc:  # noqa: BLE001 - graceful bypass if ORT/model fails
                logger.warning(
                    "Silero VAD session initialization failed (%s); bypassing.",
                    type(exc).__name__,
                )
                self._session = None
            return self._session

    @staticmethod
    def _bypass() -> SileroVadDecision:
        return SileroVadDecision(
            bypassed=True,
            has_speech=True,
            speech_ms=0,
            max_prob=0.0,
            trimmed_wav_bytes=None,
        )

    def infer_frame(
        self,
        chunk_512: np.ndarray,
        state: np.ndarray,
        context: np.ndarray,
    ) -> tuple[float, np.ndarray, np.ndarray] | None:
        """Run one 512-sample (32 ms @ 16 kHz) streaming Silero VAD v5 inference step."""
        session = self._ensure_session()
        if session is None:
            return None

        arr = np.asarray(chunk_512, dtype=np.float32).ravel()
        if arr.size < SILERO_WINDOW_SAMPLES:
            padded = np.zeros(SILERO_WINDOW_SAMPLES, dtype=np.float32)
            padded[: arr.size] = arr
            chunk = padded
        else:
            chunk = arr[:SILERO_WINDOW_SAMPLES]

        ctx = np.asarray(context, dtype=np.float32).ravel()
        if ctx.size != SILERO_CONTEXT_SAMPLES:
            next_ctx_in = np.zeros(SILERO_CONTEXT_SAMPLES, dtype=np.float32)
            copy_n = min(ctx.size, SILERO_CONTEXT_SAMPLES)
            if copy_n > 0:
                next_ctx_in[-copy_n:] = ctx[-copy_n:]
            ctx = next_ctx_in

        inp = np.empty((1, SILERO_CONTEXT_SAMPLES + SILERO_WINDOW_SAMPLES), dtype=np.float32)
        inp[0, :SILERO_CONTEXT_SAMPLES] = ctx
        inp[0, SILERO_CONTEXT_SAMPLES:] = chunk
        sr_tensor = np.array(SILERO_SAMPLE_RATE, dtype=np.int64)

        try:
            with self._infer_lock:
                outputs = session.run(
                    None,
                    {"input": inp, "state": state, "sr": sr_tensor},
                )
            prob = float(np.asarray(outputs[0]).ravel()[0])
            next_state = np.asarray(outputs[1], dtype=np.float32)
            next_context = chunk[-SILERO_CONTEXT_SAMPLES:].copy()
            return prob, next_state, next_context
        except Exception as exc:  # noqa: BLE001 - never crash live stream on ORT error
            logger.warning("Silero VAD frame inference error (%s); bypassing.", type(exc).__name__)
            return None

    def evaluate_wav_speech(self, audio_bytes: bytes, mime_type: str) -> SileroVadDecision:
        """Evaluate whether a WAV clip contains >= min_speech_ms human speech and trim silence."""
        if not audio_bytes or _normalize_mime(mime_type) not in _WAV_MIME_TYPES:
            return self._bypass()

        mono_16k = _decode_wav_to_mono_16k(audio_bytes)
        if mono_16k is None or mono_16k.size < SILERO_WINDOW_SAMPLES:
            return self._bypass()

        session = self._ensure_session()
        if session is None:
            return self._bypass()

        n_samples = int(mono_16k.size)
        state = np.zeros((2, 1, 128), dtype=np.float32)
        context = np.zeros(SILERO_CONTEXT_SAMPLES, dtype=np.float32)
        sr_tensor = np.array(SILERO_SAMPLE_RATE, dtype=np.int64)

        max_prob = 0.0
        in_speech = False
        seg_start = 0
        temp_end = 0
        valid_segments: list[tuple[int, int]] = []

        try:
            with self._infer_lock:
                for start in range(0, n_samples, SILERO_WINDOW_SAMPLES):
                    raw_chunk = mono_16k[start : start + SILERO_WINDOW_SAMPLES]
                    if raw_chunk.size < SILERO_WINDOW_SAMPLES:
                        chunk = np.zeros(SILERO_WINDOW_SAMPLES, dtype=np.float32)
                        chunk[: raw_chunk.size] = raw_chunk
                    else:
                        chunk = raw_chunk

                    inp = np.empty((1, SILERO_CONTEXT_SAMPLES + SILERO_WINDOW_SAMPLES), dtype=np.float32)
                    inp[0, :SILERO_CONTEXT_SAMPLES] = context
                    inp[0, SILERO_CONTEXT_SAMPLES:] = chunk

                    outputs = session.run(
                        None,
                        {"input": inp, "state": state, "sr": sr_tensor},
                    )
                    prob = float(np.asarray(outputs[0]).ravel()[0])
                    state = np.asarray(outputs[1], dtype=np.float32)
                    context = chunk[-SILERO_CONTEXT_SAMPLES:]

                    max_prob = max(max_prob, prob)

                    if prob >= self._speech_threshold:
                        if not in_speech:
                            in_speech = True
                            seg_start = start
                        temp_end = 0
                    elif in_speech and prob < self._neg_threshold:
                        if temp_end == 0:
                            temp_end = start
                        if (start - temp_end) >= self._min_silence_samples:
                            seg_end = min(temp_end, n_samples)
                            seg_ms = round((seg_end - seg_start) * 1000.0 / SILERO_SAMPLE_RATE)
                            if seg_ms >= self._min_speech_ms:
                                valid_segments.append((seg_start, seg_end))
                            in_speech = False
                            temp_end = 0
        except Exception as exc:  # noqa: BLE001 - never break voice turn on ORT runtime error
            logger.warning("Silero VAD inference error (%s); bypassing.", type(exc).__name__)
            return self._bypass()

        if in_speech:
            seg_end = min(temp_end, n_samples) if temp_end > 0 else n_samples
            seg_ms = round((seg_end - seg_start) * 1000.0 / SILERO_SAMPLE_RATE)
            if seg_ms >= self._min_speech_ms:
                valid_segments.append((seg_start, seg_end))

        if not valid_segments:
            return SileroVadDecision(
                bypassed=False,
                has_speech=False,
                speech_ms=0,
                max_prob=max_prob,
                trimmed_wav_bytes=None,
            )

        total_speech_ms = sum(
            round((end - start) * 1000.0 / SILERO_SAMPLE_RATE)
            for start, end in valid_segments
        )
        trim_start = max(0, valid_segments[0][0] - self._pre_pad_samples)
        trim_end = min(n_samples, valid_segments[-1][1] + self._post_pad_samples)
        trimmed_wav = _encode_mono_16k_wav(mono_16k[trim_start:trim_end])

        return SileroVadDecision(
            bypassed=False,
            has_speech=True,
            speech_ms=total_speech_ms,
            max_prob=max_prob,
            trimmed_wav_bytes=trimmed_wav,
        )


_DEFAULT_SPEECH_GATE_LOCK = threading.Lock()
_DEFAULT_SPEECH_GATE: SileroVadSpeechGate | None = None


def get_default_silero_speech_gate() -> SileroVadSpeechGate:
    """Return process-wide thread-safe shared SileroVadSpeechGate instance."""
    global _DEFAULT_SPEECH_GATE
    with _DEFAULT_SPEECH_GATE_LOCK:
        if _DEFAULT_SPEECH_GATE is None:
            _DEFAULT_SPEECH_GATE = SileroVadSpeechGate()
        return _DEFAULT_SPEECH_GATE


VoiceStreamEventKind = Literal[
    "none",
    "soft_duck_start",
    "soft_duck_cancel",
    "hard_barge_in",
    "speech_start",
    "speech_discarded",
    "utterance_ready",
]


@dataclass
class VoiceStreamConfig:
    """Per-session streaming VAD configuration synced in real time from frontend."""

    is_speaking_audio: bool = False
    is_music_playing: bool = False
    effective_output_route: Literal["speaker", "headphone"] = "speaker"
    smart_barge_in_enabled: bool = True


@dataclass(frozen=True)
class VoiceStreamEvent:
    """Event emitted by `SileroStreamingVad` after processing one 32 ms frame."""

    kind: VoiceStreamEventKind
    prob: float
    rms: float
    wav_bytes: bytes | None = None
    duration_ms: int = 0
    speech_ms: int = 0
    max_prob: float = 0.0


class SileroStreamingVad:
    """Per-session RAM-only 32 ms Silero VAD v5 state machine with 512 ms pre-roll."""

    FRAME_MS = 32
    PRE_ROLL_FRAMES = 16  # 512 ms ring buffer
    EMIT_PRE_PAD_FRAMES = 8  # 256 ms pre-pad on emitted WAV
    EMIT_POST_PAD_FRAMES = 6  # 192 ms post-pad after last voiced frame
    MAX_UTTERANCE_FRAMES = 938  # ~30 s cap (< 1 MB RAM)
    MIN_VOICED_FRAMES = 5  # 160 ms real speech
    END_SILENCE_FRAMES = 15  # 480 ms trailing silence for fast turn close
    POST_TTS_RELEASE_FRAMES = 12  # 384 ms speaker echo tail guard

    IDLE_START_PROB = 0.55
    MUSIC_SPEAKER_START_PROB = 0.65
    START_CONFIRM_FRAMES = 3

    SOFT_DUCK_PROB = 0.50
    SOFT_DUCK_CONFIRM_FRAMES = 2
    SOFT_DUCK_CANCEL_PROB = 0.30
    SOFT_DUCK_CANCEL_FRAMES = 4

    HARD_BARGE_IN_PROB = 0.58
    HARD_BARGE_IN_HEADPHONE_FRAMES = 5
    HARD_BARGE_IN_SPEAKER_FRAMES = 6

    ACTIVE_VOICED_PROB = 0.42
    ACTIVE_SILENCE_PROB = 0.35
    ACTIVE_RESET_STREAK = 2

    NOISE_FLOOR_MIN_RMS = 0.0015
    NOISE_FLOOR_MAX_RMS = 0.05
    MIN_START_RMS_HEADPHONE = 0.003
    MIN_START_RMS_SPEAKER = 0.0055
    MIN_START_RMS_ACTIVE_AUDIO = 0.009
    ENERGY_MARGIN_IDLE = 1.6
    ENERGY_MARGIN_ACTIVE_AUDIO = 1.9

    def __init__(
        self,
        speech_gate: SileroVadSpeechGate,
        config: VoiceStreamConfig | None = None,
    ) -> None:
        self._speech_gate = speech_gate
        self._config = config if config is not None else VoiceStreamConfig()
        self._state = np.zeros((2, 1, 128), dtype=np.float32)
        self._context = np.zeros(SILERO_CONTEXT_SAMPLES, dtype=np.float32)
        self._pre_roll: deque[np.ndarray] = deque(maxlen=self.PRE_ROLL_FRAMES)
        self._captured_frames: list[np.ndarray] = []

        self._in_speech = False
        self._start_hits = 0
        self._voiced_frames = 0
        self._silence_frames = 0
        self._active_reset_streak = 0
        self._last_voiced_frame_idx = 0
        self._max_prob = 0.0

        self._noise_floor_rms = self.NOISE_FLOOR_MIN_RMS
        self._noise_floor_initialized = False

        self._soft_ducked = False
        self._soft_duck_hits = 0
        self._soft_duck_cancel_hits = 0
        self._hard_barge_hits = 0
        self._release_guard_frames = 0

    def update_config(
        self,
        *,
        is_speaking_audio: bool | None = None,
        is_music_playing: bool | None = None,
        effective_output_route: Literal["speaker", "headphone"] | None = None,
        smart_barge_in_enabled: bool | None = None,
    ) -> None:
        prev_speaking = self._config.is_speaking_audio
        if is_speaking_audio is not None:
            self._config.is_speaking_audio = bool(is_speaking_audio)
        if is_music_playing is not None:
            self._config.is_music_playing = bool(is_music_playing)
        if effective_output_route in ("speaker", "headphone"):
            self._config.effective_output_route = effective_output_route
        if smart_barge_in_enabled is not None:
            self._config.smart_barge_in_enabled = bool(smart_barge_in_enabled)

        if (
            prev_speaking
            and not self._config.is_speaking_audio
            and not self._in_speech
            and self._config.effective_output_route == "speaker"
        ):
            self._release_guard_frames = self.POST_TTS_RELEASE_FRAMES
            self._reset_barge_counters()
        elif self._config.is_speaking_audio and not prev_speaking:
            self._reset_barge_counters()

    def _reset_barge_counters(self) -> None:
        self._soft_ducked = False
        self._soft_duck_hits = 0
        self._soft_duck_cancel_hits = 0
        self._hard_barge_hits = 0

    def _reset_capture(self) -> None:
        self._in_speech = False
        self._captured_frames.clear()
        self._start_hits = 0
        self._voiced_frames = 0
        self._silence_frames = 0
        self._active_reset_streak = 0
        self._last_voiced_frame_idx = 0
        self._max_prob = 0.0

    def reset(self) -> None:
        self._state = np.zeros((2, 1, 128), dtype=np.float32)
        self._context = np.zeros(SILERO_CONTEXT_SAMPLES, dtype=np.float32)
        self._pre_roll.clear()
        self._reset_capture()
        self._reset_barge_counters()
        self._release_guard_frames = 0
        self._noise_floor_rms = self.NOISE_FLOOR_MIN_RMS
        self._noise_floor_initialized = False

    def _update_noise_floor(self, rms: float) -> None:
        clamped = min(self.NOISE_FLOOR_MAX_RMS, max(self.NOISE_FLOOR_MIN_RMS, rms))
        if not self._noise_floor_initialized:
            self._noise_floor_rms = clamped
            self._noise_floor_initialized = True
            return
        alpha = 0.15 if clamped < self._noise_floor_rms else 0.04
        self._noise_floor_rms = self._noise_floor_rms * (1.0 - alpha) + clamped * alpha

    def _required_start_rms(self) -> float:
        if self._config.effective_output_route == "headphone":
            min_abs = self.MIN_START_RMS_HEADPHONE
            margin = self.ENERGY_MARGIN_IDLE
        elif self._config.is_music_playing or self._config.is_speaking_audio:
            min_abs = self.MIN_START_RMS_ACTIVE_AUDIO
            margin = self.ENERGY_MARGIN_ACTIVE_AUDIO
        else:
            min_abs = self.MIN_START_RMS_SPEAKER
            margin = self.ENERGY_MARGIN_IDLE
        return max(min_abs, self._noise_floor_rms * margin)

    def _enter_speech_with_preroll(
        self,
        current_chunk: np.ndarray,
        prob: float,
        *,
        initial_voiced_frames: int = 1,
    ) -> None:
        self._in_speech = True
        keep_pre = self.EMIT_PRE_PAD_FRAMES + max(0, int(initial_voiced_frames) - 1)
        pre_list = list(self._pre_roll)
        # Exclude trailing copy if current_chunk was already appended to _pre_roll
        if pre_list and pre_list[-1] is current_chunk:
            pre_list = pre_list[:-1]
        if keep_pre > 0 and len(pre_list) > keep_pre:
            pre_list = pre_list[-keep_pre:]
        elif keep_pre <= 0:
            pre_list = []
        self._captured_frames = pre_list
        self._captured_frames.append(current_chunk.copy())
        self._pre_roll.clear()
        self._start_hits = 0
        self._voiced_frames = max(1, int(initial_voiced_frames))
        self._silence_frames = 0
        self._active_reset_streak = 0
        self._last_voiced_frame_idx = len(self._captured_frames) - 1
        self._max_prob = prob

    def process_frame(self, chunk_512: np.ndarray) -> VoiceStreamEvent:
        arr = np.asarray(chunk_512, dtype=np.float32).ravel()
        if arr.size < SILERO_WINDOW_SAMPLES:
            padded = np.zeros(SILERO_WINDOW_SAMPLES, dtype=np.float32)
            padded[: arr.size] = arr
            chunk = padded
        else:
            chunk = arr[:SILERO_WINDOW_SAMPLES].copy()

        rms = float(np.sqrt(np.mean(chunk * chunk, dtype=np.float64))) if chunk.size else 0.0
        result = self._speech_gate.infer_frame(chunk, self._state, self._context)
        if result is None:
            return VoiceStreamEvent(kind="none", prob=0.0, rms=rms)

        prob, next_state, next_context = result
        self._state = next_state
        self._context = next_context

        # Priority 1: Active utterance capture
        if self._in_speech:
            self._captured_frames.append(chunk)
            self._max_prob = max(self._max_prob, prob)
            if prob >= self.ACTIVE_VOICED_PROB:
                self._voiced_frames += 1
                self._active_reset_streak += 1
                self._last_voiced_frame_idx = len(self._captured_frames) - 1
                if self._active_reset_streak >= self.ACTIVE_RESET_STREAK:
                    self._silence_frames = 0
            elif prob < self.ACTIVE_SILENCE_PROB:
                self._active_reset_streak = 0
                self._silence_frames += 1
            else:
                self._active_reset_streak = 0

            if (
                self._silence_frames >= self.END_SILENCE_FRAMES
                or len(self._captured_frames) >= self.MAX_UTTERANCE_FRAMES
            ):
                total_frames = len(self._captured_frames)
                voiced_frames = self._voiced_frames
                max_prob = self._max_prob
                if voiced_frames < self.MIN_VOICED_FRAMES:
                    self._reset_capture()
                    return VoiceStreamEvent(
                        kind="speech_discarded",
                        prob=prob,
                        rms=rms,
                        duration_ms=total_frames * self.FRAME_MS,
                        speech_ms=voiced_frames * self.FRAME_MS,
                        max_prob=max_prob,
                    )
                end_idx = min(
                    len(self._captured_frames),
                    self._last_voiced_frame_idx + 1 + self.EMIT_POST_PAD_FRAMES,
                )
                merged = np.concatenate(self._captured_frames[:end_idx])
                wav_bytes = _encode_mono_16k_wav(merged)
                self._reset_capture()
                return VoiceStreamEvent(
                    kind="utterance_ready",
                    prob=prob,
                    rms=rms,
                    wav_bytes=wav_bytes,
                    duration_ms=round(merged.size * 1000.0 / SILERO_SAMPLE_RATE),
                    speech_ms=voiced_frames * self.FRAME_MS,
                    max_prob=max_prob,
                )
            return VoiceStreamEvent(kind="none", prob=prob, rms=rms)

        # Update adaptive room noise floor strictly on quiet non-speech frames while TTS is idle
        if prob < 0.30 and not self._config.is_speaking_audio:
            self._update_noise_floor(rms)

        # Always maintain 512 ms pre-roll while not actively capturing
        self._pre_roll.append(chunk)

        required_rms = self._required_start_rms()

        # Priority 2: Assistant TTS is actively speaking
        if self._config.is_speaking_audio:
            if not self._config.smart_barge_in_enabled:
                self._reset_barge_counters()
                if self._config.effective_output_route == "speaker":
                    self._release_guard_frames = self.POST_TTS_RELEASE_FRAMES
                return VoiceStreamEvent(kind="none", prob=prob, rms=rms)

            required_hard_frames = (
                self.HARD_BARGE_IN_HEADPHONE_FRAMES
                if self._config.effective_output_route == "headphone"
                else self.HARD_BARGE_IN_SPEAKER_FRAMES
            )

            if prob >= self.HARD_BARGE_IN_PROB and rms >= required_rms:
                self._hard_barge_hits += 1
            else:
                self._hard_barge_hits = 0

            if self._hard_barge_hits >= required_hard_frames:
                confirmed = self._hard_barge_hits
                self._reset_barge_counters()
                self._release_guard_frames = 0
                self._enter_speech_with_preroll(chunk, prob, initial_voiced_frames=confirmed)
                return VoiceStreamEvent(kind="hard_barge_in", prob=prob, rms=rms)

            if not self._soft_ducked:
                if prob >= self.SOFT_DUCK_PROB and rms >= required_rms:
                    self._soft_duck_hits += 1
                    if self._soft_duck_hits >= self.SOFT_DUCK_CONFIRM_FRAMES:
                        self._soft_ducked = True
                        self._soft_duck_cancel_hits = 0
                        return VoiceStreamEvent(kind="soft_duck_start", prob=prob, rms=rms)
                else:
                    self._soft_duck_hits = 0
            else:
                if prob < self.SOFT_DUCK_CANCEL_PROB:
                    self._soft_duck_cancel_hits += 1
                    if self._soft_duck_cancel_hits >= self.SOFT_DUCK_CANCEL_FRAMES:
                        self._reset_barge_counters()
                        return VoiceStreamEvent(kind="soft_duck_cancel", prob=prob, rms=rms)
                else:
                    self._soft_duck_cancel_hits = 0

            return VoiceStreamEvent(kind="none", prob=prob, rms=rms)

        # Priority 3: Post-TTS release guard on speaker to suppress echo tail
        if self._release_guard_frames > 0:
            self._release_guard_frames -= 1
            self._start_hits = 0
            return VoiceStreamEvent(kind="none", prob=prob, rms=rms)

        # Priority 4: Normal idle / music-playing listening
        start_prob = (
            self.MUSIC_SPEAKER_START_PROB
            if self._config.is_music_playing and self._config.effective_output_route == "speaker"
            else self.IDLE_START_PROB
        )
        if prob >= start_prob and rms >= required_rms:
            self._start_hits += 1
            if self._start_hits >= self.START_CONFIRM_FRAMES:
                confirmed = self._start_hits
                self._enter_speech_with_preroll(chunk, prob, initial_voiced_frames=confirmed)
                return VoiceStreamEvent(kind="speech_start", prob=prob, rms=rms)
        else:
            self._start_hits = 0

        return VoiceStreamEvent(kind="none", prob=prob, rms=rms)

    def process_pcm16_frames(self, raw_bytes: bytes) -> list[VoiceStreamEvent]:
        """Process one or more consecutive 512-sample PCM16 LE frames."""
        if not raw_bytes or len(raw_bytes) % 2 != 0:
            return []
        samples = np.frombuffer(raw_bytes, dtype="<i2").astype(np.float32) / 32768.0
        if samples.size < SILERO_WINDOW_SAMPLES:
            return []
        events: list[VoiceStreamEvent] = []
        for start in range(0, samples.size - SILERO_WINDOW_SAMPLES + 1, SILERO_WINDOW_SAMPLES):
            ev = self.process_frame(samples[start : start + SILERO_WINDOW_SAMPLES])
            if ev.kind != "none":
                events.append(ev)
        return events

    def process_pcm16_bytes(self, raw_bytes: bytes) -> VoiceStreamEvent:
        """Process PCM16 LE bytes and return the last non-empty event (or `none`)."""
        events = self.process_pcm16_frames(raw_bytes)
        if events:
            return events[-1]
        return VoiceStreamEvent(kind="none", prob=0.0, rms=0.0)
