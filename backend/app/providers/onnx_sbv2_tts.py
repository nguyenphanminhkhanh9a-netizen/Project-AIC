"""Character Pack ONNX Style-Bert-VITS2 TTS provider adapter (M2+ / ADR-003, ADR-004, ADR-014).

Runs `characters/<character_id>/voice/voice.onnx` directly inside the backend process via
`onnxruntime` (DirectML on Windows GPU with seamless CPU fallback):
- Strictly local & RAM-only WAV output (`io.BytesIO`, zero disk writes).
- Anti-path-traversal validation via `CharacterPackLoader.safe_resolve_path`.
- Optional SHA-256 integrity verification via `voice_manifest.json`.
- Lazy-load, `asyncio.to_thread` off-loop inference, thread lock, and idle RAM eviction.
- Opt-in Japanese G2P (`pyopenjtalk-plus` / `pyopenjtalk`), failing closed with
  `local_tts_dependency_missing` (never silent-falling back to Cloud).
"""

from __future__ import annotations

import asyncio
import hashlib
import importlib
import importlib.util
import io
import json
import logging
import re
import threading
import time
import wave
from collections.abc import Callable
from dataclasses import dataclass
from datetime import UTC, datetime
from pathlib import Path
from typing import Any, Protocol, cast, runtime_checkable

import numpy as np

from app.providers.gemini import ProbeResult
from app.providers.gpt_sovits_tts import TTSProviderError
from app.storage.character_pack import CharacterPackLoader

_SAFE_CHAR_ID_RE = re.compile(r"^[a-z0-9][a-z0-9_-]{0,63}$")
_SHA256_RE = re.compile(r"^[0-9a-f]{64}$")
DEFAULT_SAMPLING_RATE = 44100
logger = logging.getLogger(__name__)


@dataclass(frozen=True)
class PhonemeFeatures:
    """Normalized Japanese G2P tensor inputs for Style-Bert-VITS2 ONNX."""

    phones: np.ndarray  # int64 [1, T_ph]
    tones: np.ndarray  # int64 [1, T_ph]
    word2ph: np.ndarray  # int64 [1, T_tok]
    language_ids: np.ndarray  # int64 [1, T_ph]


@runtime_checkable
class JapanesePhonemizer(Protocol):
    """Protocol decoupling Japanese G2P (`ja-JP` -> phonemes) from ONNX runtime."""

    def phonemize(self, text: str, symbol_to_id: dict[str, int]) -> PhonemeFeatures:
        """Convert Japanese text into aligned phoneme/tone/word2ph arrays."""
        ...


def is_japanese_phonemizer_installed() -> bool:
    """Return True if optional `pyopenjtalk` (`pyopenjtalk-plus`) is importable."""
    return importlib.util.find_spec("pyopenjtalk") is not None


def select_onnx_providers(available_providers: list[str] | None = None) -> list[str]:
    """Select DirectML first on Windows GPU if available, falling back to CPU."""
    if available_providers is None:
        try:
            ort = importlib.import_module("onnxruntime")
            available_providers = list(ort.get_available_providers())
        except ImportError:
            return ["CPUExecutionProvider"]

    selected: list[str] = []
    if "DmlExecutionProvider" in available_providers:
        selected.append("DmlExecutionProvider")
    selected.append("CPUExecutionProvider")
    return selected


def resolve_voice_pack_dir(characters_dir: Path, character_id: str) -> Path:
    """Safely resolve `characters/<character_id>/voice` against path traversal."""
    clean_id = character_id.strip() if isinstance(character_id, str) else ""
    if not _SAFE_CHAR_ID_RE.match(clean_id):
        raise TTSProviderError(
            "invalid_config",
            f"Character ID '{character_id}' không hợp lệ cho Voice Pack ONNX.",
        )
    try:
        char_dir = CharacterPackLoader.safe_resolve_path(characters_dir, clean_id)
        return CharacterPackLoader.safe_resolve_path(char_dir, "voice")
    except ValueError as exc:
        raise TTSProviderError(
            "invalid_config",
            f"Đường dẫn Voice Pack không hợp lệ: {exc}",
        ) from exc


def _compute_file_sha256(file_path: Path) -> str:
    digest = hashlib.sha256()
    with file_path.open("rb") as fh:
        while True:
            chunk = fh.read(1024 * 1024)
            if not chunk:
                break
            digest.update(chunk)
    return digest.hexdigest().lower()


def verify_voice_pack_integrity(voice_dir: Path) -> None:
    """Verify `voice.onnx` SHA-256 if `voice_manifest.json` declares one."""
    manifest_path = voice_dir / "voice_manifest.json"
    if not manifest_path.is_file():
        return
    try:
        manifest_data = json.loads(manifest_path.read_text(encoding="utf-8"))
    except (OSError, ValueError) as exc:
        raise TTSProviderError(
            "voice_pack_integrity_error",
            "Không thể đọc voice_manifest.json của Voice Pack ONNX.",
        ) from exc

    if not isinstance(manifest_data, dict):
        raise TTSProviderError(
            "voice_pack_integrity_error",
            "voice_manifest.json phải là JSON object.",
        )

    expected = manifest_data.get("sha256")
    if expected is None:
        return
    if not isinstance(expected, str) or not _SHA256_RE.match(expected.strip().lower()):
        raise TTSProviderError(
            "voice_pack_integrity_error",
            "Giá trị sha256 trong voice_manifest.json không đúng định dạng SHA-256.",
        )
    onnx_path = voice_dir / "voice.onnx"
    actual = _compute_file_sha256(onnx_path)
    if actual != expected.strip().lower():
        raise TTSProviderError(
            "voice_pack_integrity_error",
            "Kiểm tra toàn vẹn SHA-256 cho voice.onnx thất bại (file có thể bị hỏng hoặc bị thay đổi).",
        )


def float32_to_wav_bytes(audio: np.ndarray, sampling_rate: int = DEFAULT_SAMPLING_RATE) -> bytes:
    """Convert float32 waveform [-1.0, 1.0] into 16-bit PCM WAV bytes strictly in RAM."""
    arr = np.asarray(audio, dtype=np.float32).reshape(-1)
    if arr.size == 0:
        raise TTSProviderError("invalid_audio_output", "Model ONNX trả về mảng âm thanh rỗng.")
    clipped = np.clip(arr, -1.0, 1.0)
    pcm16 = (clipped * 32767.0).astype("<i2")

    buf = io.BytesIO()
    with wave.open(buf, "wb") as wf:
        wf.setnchannels(1)
        wf.setsampwidth(2)
        wf.setframerate(max(8000, int(sampling_rate)))
        wf.writeframes(pcm16.tobytes())
    return buf.getvalue()


class OpenJTalkPhonemizer:
    """Optional `pyopenjtalk` / `pyopenjtalk-plus` Japanese G2P adapter."""

    def phonemize(self, text: str, symbol_to_id: dict[str, int]) -> PhonemeFeatures:
        try:
            pyopenjtalk = importlib.import_module("pyopenjtalk")
        except ImportError as exc:
            raise TTSProviderError(
                "local_tts_dependency_missing",
                "Chưa cài đặt gói G2P tiếng Nhật (`pyopenjtalk-plus`). Chạy `uv sync --extra tts-onnx` trong thư mục backend/.",
            ) from exc

        labels = pyopenjtalk.extract_fullcontext(text)
        unk_id = symbol_to_id.get("_", 0)
        bos_id = symbol_to_id.get("^", unk_id)
        eos_id = symbol_to_id.get("$", unk_id)

        phone_ids: list[int] = [bos_id]
        tone_ids: list[int] = [0]
        for label in labels:
            # Extract phoneme token between '-' and '+' in HTS full-context label
            match = re.search(r"-([^+]+)\+", str(label))
            phoneme = match.group(1) if match else "pau"
            if phoneme in ("sil", "pau"):
                continue
            phone_ids.append(symbol_to_id.get(phoneme, unk_id))
            tone_ids.append(0)
        phone_ids.append(eos_id)
        tone_ids.append(0)

        length = len(phone_ids)
        phones_arr = np.array([phone_ids], dtype=np.int64)
        tones_arr = np.array([tone_ids], dtype=np.int64)
        word2ph_arr = np.ones((1, length), dtype=np.int64)
        lang_arr = np.zeros((1, length), dtype=np.int64)
        return PhonemeFeatures(
            phones=phones_arr,
            tones=tones_arr,
            word2ph=word2ph_arr,
            language_ids=lang_arr,
        )


def _default_onnx_session_factory(model_path: Path) -> Any:
    try:
        ort = importlib.import_module("onnxruntime")
    except ImportError as exc:
        raise TTSProviderError(
            "local_tts_dependency_missing",
            "Thiếu thư viện `onnxruntime` để chạy Character Pack ONNX.",
        ) from exc
    providers = select_onnx_providers(list(ort.get_available_providers()))
    try:
        return ort.InferenceSession(str(model_path), providers=providers)
    except (RuntimeError, ValueError, OSError) as exc:
        if "DmlExecutionProvider" in providers:
            logger.warning(
                "DmlExecutionProvider initialization failed for ONNX TTS; falling back to CPUExecutionProvider: %s",
                exc,
            )
            try:
                return ort.InferenceSession(
                    str(model_path),
                    providers=["CPUExecutionProvider"],
                )
            except (RuntimeError, ValueError, OSError) as cpu_exc:
                raise TTSProviderError(
                    "invalid_config",
                    "Không thể nạp voice.onnx trên cả DirectML và CPUExecutionProvider.",
                ) from cpu_exc
        raise TTSProviderError(
            "invalid_config",
            "Không thể nạp voice.onnx bằng onnxruntime.",
        ) from exc


def probe_onnx_voice_pack(
    characters_dir: Path,
    character_id: str = "miku_nakano",
    *,
    phonemizer_installed_override: bool | None = None,
) -> ProbeResult:
    """Validate Character Pack ONNX files, SHA-256, onnxruntime, and Japanese G2P readiness."""
    checked_at = datetime.now(UTC).isoformat()
    try:
        voice_dir = resolve_voice_pack_dir(characters_dir, character_id)
    except TTSProviderError as exc:
        return ProbeResult(
            ok=False,
            status="connection_failed",
            error_code="network_error",
            message=exc.message,
            checked_at=checked_at,
        )

    required_files = ["voice.onnx", "config.json", "style_vectors.npy"]
    missing = [name for name in required_files if not (voice_dir / name).is_file()]
    if missing:
        return ProbeResult(
            ok=False,
            status="connection_failed",
            error_code="network_error",
            message=(
                f"Chưa tìm thấy file Voice Pack ONNX ({', '.join(missing)}) tại "
                f"`characters/{character_id}/voice/`."
            ),
            checked_at=checked_at,
        )

    try:
        verify_voice_pack_integrity(voice_dir)
    except TTSProviderError as exc:
        return ProbeResult(
            ok=False,
            status="connection_failed",
            error_code="network_error",
            message=exc.message,
            checked_at=checked_at,
        )

    if importlib.util.find_spec("onnxruntime") is None:
        return ProbeResult(
            ok=False,
            status="connection_failed",
            error_code="network_error",
            message="Thiếu thư viện `onnxruntime` trong môi trường Python để chạy Voice Pack ONNX.",
            checked_at=checked_at,
        )

    g2p_ready = (
        phonemizer_installed_override
        if phonemizer_installed_override is not None
        else is_japanese_phonemizer_installed()
    )
    if not g2p_ready:
        return ProbeResult(
            ok=False,
            status="connection_failed",
            error_code="network_error",
            message=(
                "Đã có Voice Pack ONNX, nhưng thiếu gói G2P tiếng Nhật (`pyopenjtalk-plus`). "
                "Chạy `uv sync --extra tts-onnx` trong thư mục backend/."
            ),
            checked_at=checked_at,
        )

    return ProbeResult(
        ok=True,
        status="configured",
        error_code=None,
        message=f"Voice Pack ONNX cho '{character_id}' sẵn sàng (DirectML/CPU).",
        checked_at=checked_at,
        available_models=["style-bert-vits2-onnx"],
    )


class OnnxStyleBertVits2TTSProvider:
    """In-process Character Pack ONNX TTS adapter conforming to `TTSProvider` Protocol."""

    provider_id: str = "onnx_sbv2"
    mime_type: str = "audio/wav"

    def __init__(
        self,
        *,
        characters_dir: Path,
        character_id: str = "miku_nakano",
        idle_timeout_seconds: float = 300.0,
        session_factory: Callable[[Path], Any] | None = None,
        phonemizer: JapanesePhonemizer | None = None,
    ) -> None:
        self._characters_dir = characters_dir
        self._character_id = character_id
        self._idle_timeout_seconds = max(0.0, idle_timeout_seconds)
        self._session_factory = session_factory
        self._phonemizer = phonemizer if phonemizer is not None else OpenJTalkPhonemizer()

        self._lock = threading.Lock()
        self._session: Any = None
        self._sampling_rate: int = DEFAULT_SAMPLING_RATE
        self._symbol_to_id: dict[str, int] = {}
        self._style2id: dict[str, int] = {}
        self._emotion_to_style: dict[str, str] = {}
        self._style_vectors: np.ndarray | None = None
        self._last_used_at: float = 0.0

    @property
    def is_loaded(self) -> bool:
        """Return whether the ONNX session is currently resident in memory."""
        return self._session is not None

    def unload(self) -> None:
        """Release ONNX session and style vectors from RAM/VRAM."""
        with self._lock:
            self._session = None
            self._style_vectors = None
            self._last_used_at = 0.0

    def evict_if_idle(self, *, now: float | None = None) -> bool:
        """Evict ONNX session if idle longer than `idle_timeout_seconds`."""
        current = time.monotonic() if now is None else now
        with self._lock:
            if self._session is None or self._idle_timeout_seconds <= 0.0:
                return False
            if current - self._last_used_at >= self._idle_timeout_seconds:
                self._session = None
                self._style_vectors = None
                self._last_used_at = 0.0
                return True
            return False

    def _ensure_loaded_locked(self) -> None:
        if self._session is not None and self._style_vectors is not None:
            self._last_used_at = time.monotonic()
            return

        voice_dir = resolve_voice_pack_dir(self._characters_dir, self._character_id)
        onnx_path = voice_dir / "voice.onnx"
        config_path = voice_dir / "config.json"
        style_path = voice_dir / "style_vectors.npy"

        missing = [
            name
            for name, p in (
                ("voice.onnx", onnx_path),
                ("config.json", config_path),
                ("style_vectors.npy", style_path),
            )
            if not p.is_file()
        ]
        if missing:
            raise TTSProviderError(
                "voice_pack_missing",
                f"Thiếu file Voice Pack ONNX ({', '.join(missing)}) tại `characters/{self._character_id}/voice/`.",
            )

        verify_voice_pack_integrity(voice_dir)

        try:
            cfg = json.loads(config_path.read_text(encoding="utf-8"))
        except (OSError, ValueError) as exc:
            raise TTSProviderError("invalid_config", "Không thể đọc config.json của Voice Pack ONNX.") from exc

        data_cfg = cfg.get("data", {}) if isinstance(cfg.get("data"), dict) else {}
        self._sampling_rate = int(
            cfg.get("sampling_rate") or data_cfg.get("sampling_rate") or DEFAULT_SAMPLING_RATE
        )
        raw_symbols = cfg.get("symbols") or data_cfg.get("symbols") or []
        self._symbol_to_id = {str(sym): idx for idx, sym in enumerate(raw_symbols)}

        raw_style2id = cfg.get("style2id") or data_cfg.get("style2id") or {"Neutral": 0}
        self._style2id = {str(k): int(v) for k, v in raw_style2id.items()}

        raw_e2s = cfg.get("emotion_to_style") or {}
        self._emotion_to_style = (
            {str(k).lower(): str(v) for k, v in raw_e2s.items()}
            if isinstance(raw_e2s, dict)
            else {}
        )

        try:
            style_vectors = np.load(style_path, allow_pickle=False)
        except (OSError, ValueError) as exc:
            raise TTSProviderError(
                "invalid_config",
                "Không thể nạp style_vectors.npy của Voice Pack ONNX.",
            ) from exc
        if style_vectors.ndim == 1:
            style_vectors = style_vectors.reshape(1, -1)
        if style_vectors.ndim != 2 or style_vectors.shape[0] == 0:
            raise TTSProviderError("invalid_config", "style_vectors.npy không đúng cấu trúc mảng 2D.")
        self._style_vectors = style_vectors.astype(np.float32)

        factory = self._session_factory or _default_onnx_session_factory
        self._session = factory(onnx_path)
        self._last_used_at = time.monotonic()

    def _resolve_style_vector(self, emotion: str, intensity: float) -> np.ndarray:
        assert self._style_vectors is not None
        num_styles = self._style_vectors.shape[0]
        clean_emotion = emotion.strip().lower() if isinstance(emotion, str) else "neutral"
        style_name = self._emotion_to_style.get(clean_emotion, "Neutral")
        style_idx = self._style2id.get(style_name, self._style2id.get("Neutral", 0))
        if style_idx < 0 or style_idx >= num_styles:
            style_idx = 0

        target_vec = self._style_vectors[style_idx]
        neutral_idx = self._style2id.get("Neutral", 0)
        if 0 <= neutral_idx < num_styles and neutral_idx != style_idx:
            alpha = max(0.0, min(1.0, float(intensity)))
            neutral_vec = self._style_vectors[neutral_idx]
            blended = (1.0 - alpha) * neutral_vec + alpha * target_vec
            return cast(np.ndarray, blended.reshape(1, -1).astype(np.float32))

        return cast(np.ndarray, target_vec.reshape(1, -1).astype(np.float32))

    def _run_synthesize_sync(self, text: str, emotion: str, intensity: float) -> bytes:
        with self._lock:
            self._ensure_loaded_locked()
            features = self._phonemizer.phonemize(text, self._symbol_to_id)
            style_vec = self._resolve_style_vector(emotion, intensity)
            session = self._session
            sampling_rate = self._sampling_rate

            input_names = {
                getattr(inp, "name", "")
                for inp in (session.get_inputs() if hasattr(session, "get_inputs") else [])
            }
            feeds: dict[str, Any] = {
                "x_tst": features.phones,
                "x_tst_lengths": np.array([features.phones.shape[1]], dtype=np.int64),
                "sid": np.array([0], dtype=np.int64),
                "tone": features.tones,
                "language": features.language_ids,
                "bert": np.zeros((1, 1024, features.phones.shape[1]), dtype=np.float32),
                "ja_bert": np.zeros((1, 1024, features.phones.shape[1]), dtype=np.float32),
                "en_bert": np.zeros((1, 1024, features.phones.shape[1]), dtype=np.float32),
                "style_vec": style_vec,
                "sdp_ratio": np.array([0.2], dtype=np.float32),
                "noise_scale": np.array([0.6], dtype=np.float32),
                "noise_scale_w": np.array([0.8], dtype=np.float32),
                "length_scale": np.array([1.0], dtype=np.float32),
            }
            if input_names:
                feeds = {k: v for k, v in feeds.items() if k in input_names}

            try:
                outputs = session.run(None, feeds)
            except (RuntimeError, ValueError, OSError) as exc:
                raise TTSProviderError(
                    "invalid_audio_output",
                    "Suy luận ONNX TTS thất bại khi tổng hợp giọng nói.",
                ) from exc
            self._last_used_at = time.monotonic()

        if not outputs:
            raise TTSProviderError("invalid_audio_output", "Model ONNX không trả về đầu ra âm thanh.")
        waveform = np.asarray(outputs[0], dtype=np.float32)
        return float32_to_wav_bytes(waveform, sampling_rate=sampling_rate)

    async def synthesize(
        self,
        text: str,
        voice_profile_id: str = "default_ja_voice",
        *,
        emotion: str = "neutral",
        intensity: float = 0.5,
    ) -> bytes:
        """Synthesize Japanese (`ja-JP`) text into 16-bit PCM WAV bytes off-loop."""
        clean_text = text.strip() if isinstance(text, str) else ""
        if not clean_text:
            raise TTSProviderError("invalid_config", "Nội dung văn bản TTS không được để trống.")
        return await asyncio.to_thread(
            self._run_synthesize_sync,
            clean_text,
            emotion,
            intensity,
        )
