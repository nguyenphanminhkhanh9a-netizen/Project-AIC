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
from collections.abc import Callable
from dataclasses import dataclass
from pathlib import Path
from typing import Any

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
