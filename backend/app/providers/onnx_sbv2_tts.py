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
import math
import re
import threading
import time
import wave
from collections.abc import Callable, Mapping
from dataclasses import dataclass
from datetime import UTC, datetime
from pathlib import Path
from typing import TYPE_CHECKING, Any, Literal, Protocol, cast, runtime_checkable

import numpy as np
from pydantic import BaseModel, Field

from app.orchestrator.visual_engine import normalize_emotion
from app.providers.gemini import ProbeResult
from app.providers.onnx_jp_g2p import g2p_jp_sbv2
from app.providers.tts_errors import TTSProviderError
from app.storage.character_pack import CharacterPackLoader

if TYPE_CHECKING:
    from app.providers.onnx_jp_bert import OnnxJapaneseDebertaEngine

_SAFE_CHAR_ID_RE = re.compile(r"^[a-z0-9][a-z0-9_-]{0,63}$")
_SHA256_RE = re.compile(r"^[0-9a-f]{64}$")
_HTS_PHONEME_RE = re.compile(r"-([^+]+)\+")
_HTS_ACCENT_RE = re.compile(r"/A:(-?\d+|xx)\+(\d+|xx)\+(\d+|xx)/")
DEFAULT_SAMPLING_RATE = 44100
DEFAULT_ONNX_LENGTH_SCALE = 1.0
DEFAULT_ONNX_SDP_RATIO = 0.45
DEFAULT_ONNX_NOISE_SCALE = 0.6
DEFAULT_ONNX_NOISE_SCALE_W = 0.82
SBV2_JP_LANGUAGE_ID = 1
SBV2_JP_TONE_START = 6
DEFAULT_SBV2_SYMBOLS: tuple[str, ...] = (
    "_", "AA", "E", "EE", "En", "N", "OO", "V", "a", "a:", "aa", "ae", "ah", "ai", "an", "ang",
    "ao", "aw", "ay", "b", "by", "c", "ch", "d", "dh", "dy", "e", "e:", "eh", "ei", "en", "eng",
    "er", "ey", "f", "g", "gy", "h", "hh", "hy", "i", "i0", "i:", "ia", "ian", "iang", "iao",
    "ie", "ih", "in", "ing", "iong", "ir", "iu", "iy", "j", "jh", "k", "ky", "l", "m", "my", "n",
    "ng", "ny", "o", "o:", "ong", "ou", "ow", "oy", "p", "py", "q", "r", "ry", "s", "sh", "t",
    "th", "ts", "ty", "u", "u:", "ua", "uai", "uan", "uang", "uh", "ui", "un", "uo", "uw", "v",
    "van", "ve", "vn", "w", "x", "y", "z", "zh", "zy", "!", "?", "…", ",", ".", "'", "-", "SP",
    "UNK",
)
logger = logging.getLogger(__name__)

@dataclass(frozen=True)
class OnnxEmotionActingRecipe:
    """9-emotion acting recipe combining style extrapolation, DeBERTa assist & prosody."""

    peak_style_weight: float
    peak_assist_w: float
    delta_ls: float
    delta_sdp: float


ONNX_EMOTION_ACTING_RECIPES: dict[str, OnnxEmotionActingRecipe] = {
    "neutral": OnnxEmotionActingRecipe(1.00, 0.00, 0.00, -0.03),
    "happy": OnnxEmotionActingRecipe(1.80, 0.35, -0.02, 0.03),
    "shy": OnnxEmotionActingRecipe(1.85, 0.35, 0.03, 0.03),
    "pout": OnnxEmotionActingRecipe(1.80, 0.35, -0.02, 0.03),
    "sad": OnnxEmotionActingRecipe(1.80, 0.35, 0.03, 0.03),
    "surprised": OnnxEmotionActingRecipe(1.65, 0.42, -0.07, 0.10),
    "angry": OnnxEmotionActingRecipe(1.95, 0.40, -0.05, 0.03),
    "thinking": OnnxEmotionActingRecipe(1.00, 0.42, 0.06, 0.05),
    "comforting": OnnxEmotionActingRecipe(1.75, 0.35, 0.04, 0.03),
}

_DEFAULT_STYLE_CANDIDATES: dict[str, tuple[str, ...]] = {
    "neutral": ("Neutral",),
    "happy": ("Happy", "Joy", "Smile", "Cheerful", "Laugh"),
    "shy": ("Shy", "Embarrassed", "Whisper", "Gentle", "Soft"),
    "comforting": ("Gentle", "Soft", "Kind", "Warm", "Happy"),
    "pout": ("Angry", "Pout", "Tsundere", "Annoyed"),
    "sad": ("Sad", "Cry", "Depressed", "Sorrow"),
    "surprised": ("Surprise", "Surprised", "Shock"),
    "thinking": ("Thinking", "Calm", "Whisper", "Neutral"),
    "angry": ("Angry", "Rage", "Mad"),
}


class OnnxVoiceRecommendedProsody(BaseModel):
    """Recommended base prosody declared in `voice_manifest.json` or App Default."""

    length_scale: float = Field(default=DEFAULT_ONNX_LENGTH_SCALE, ge=0.75, le=1.35)
    sdp_ratio: float = Field(default=DEFAULT_ONNX_SDP_RATIO, ge=0.0, le=0.8)
    noise_scale: float = Field(default=DEFAULT_ONNX_NOISE_SCALE, ge=0.1, le=1.0)
    noise_scale_w: float = Field(default=DEFAULT_ONNX_NOISE_SCALE_W, ge=0.2, le=1.2)
    soul_engine_enabled: bool | None = None
    emotion_prosody_enabled: bool | None = None


def _coerce_clamped_float(value: Any, *, lo: float, hi: float) -> float | None:
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        return None
    fval = float(value)
    if not math.isfinite(fval):
        return None
    return max(lo, min(hi, fval))


def parse_manifest_recommended_prosody(voice_dir: Path) -> OnnxVoiceRecommendedProsody | None:
    """Parse optional `recommended_prosody` from `voice_manifest.json`, returning None if absent/invalid."""
    manifest_path = voice_dir / "voice_manifest.json"
    if not manifest_path.is_file():
        return None
    try:
        manifest_data = json.loads(manifest_path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return None
    if not isinstance(manifest_data, dict):
        return None
    raw_rec = manifest_data.get("recommended_prosody")
    if not isinstance(raw_rec, dict) or not raw_rec:
        return None

    parsed: dict[str, Any] = {}
    has_valid_field = False
    bounds: dict[str, tuple[float, float]] = {
        "length_scale": (0.75, 1.35),
        "sdp_ratio": (0.0, 0.8),
        "noise_scale": (0.1, 1.0),
        "noise_scale_w": (0.2, 1.2),
    }
    for key, (lo, hi) in bounds.items():
        if key in raw_rec:
            coerced = _coerce_clamped_float(raw_rec[key], lo=lo, hi=hi)
            if coerced is not None:
                parsed[key] = coerced
                has_valid_field = True

    for bool_key in ("soul_engine_enabled", "emotion_prosody_enabled"):
        if bool_key in raw_rec and isinstance(raw_rec[bool_key], bool):
            parsed[bool_key] = raw_rec[bool_key]
            has_valid_field = True

    if not has_valid_field:
        return None
    return OnnxVoiceRecommendedProsody(**parsed)


def resolve_effective_onnx_base_prosody(
    recommended: OnnxVoiceRecommendedProsody | None,
    *,
    mode: Literal["auto", "custom"] = "auto",
    length_scale: float | None = None,
    sdp_ratio: float | None = None,
    noise_scale: float | None = None,
    noise_scale_w: float | None = None,
) -> tuple[float, float, float, float]:
    """Resolve 3-tier ONNX base prosody (`User Override` -> `Pack Manifest` -> `App Default`)."""
    base_ls = recommended.length_scale if recommended is not None else DEFAULT_ONNX_LENGTH_SCALE
    base_sdp = recommended.sdp_ratio if recommended is not None else DEFAULT_ONNX_SDP_RATIO
    base_ns = recommended.noise_scale if recommended is not None else DEFAULT_ONNX_NOISE_SCALE
    base_nsw = recommended.noise_scale_w if recommended is not None else DEFAULT_ONNX_NOISE_SCALE_W

    if mode == "auto":
        return base_ls, base_sdp, base_ns, base_nsw

    eff_ls = _coerce_clamped_float(length_scale, lo=0.75, hi=1.35)
    eff_sdp = _coerce_clamped_float(sdp_ratio, lo=0.0, hi=0.8)
    eff_ns = _coerce_clamped_float(noise_scale, lo=0.1, hi=1.0)
    eff_nsw = _coerce_clamped_float(noise_scale_w, lo=0.2, hi=1.2)
    return (
        eff_ls if eff_ls is not None else base_ls,
        eff_sdp if eff_sdp is not None else base_sdp,
        eff_ns if eff_ns is not None else base_ns,
        eff_nsw if eff_nsw is not None else base_nsw,
    )


def infer_onnx_prosody_mode(extra: Mapping[str, Any] | None) -> Literal["auto", "custom"]:
    """Infer `auto` vs `custom` prosody mode while keeping legacy custom profiles intact."""
    if not extra:
        return "auto"
    raw_mode = extra.get("prosody_mode")
    if raw_mode in ("auto", "custom"):
        return cast(Literal["auto", "custom"], raw_mode)

    def _is_default(key: str, allowed: tuple[float, ...]) -> bool:
        val = extra.get(key)
        if val is None or isinstance(val, bool) or not isinstance(val, (int, float)):
            return True
        fval = float(val)
        if not math.isfinite(fval):
            return True
        return any(abs(fval - target) <= 1e-6 for target in allowed)

    if (
        _is_default("length_scale", (DEFAULT_ONNX_LENGTH_SCALE,))
        and _is_default("sdp_ratio", (0.2, DEFAULT_ONNX_SDP_RATIO))
        and _is_default("noise_scale", (DEFAULT_ONNX_NOISE_SCALE,))
        and _is_default("noise_scale_w", (DEFAULT_ONNX_NOISE_SCALE_W,))
    ):
        return "auto"
    return "custom"


class OnnxVoicePackInspection(BaseModel):
    """Sanitized public metadata & readiness report for an ONNX Voice Pack."""

    character_id: str
    ready: bool
    source_kind: Literal["external", "imported", "builtin", "missing"]
    pack_folder_name: str | None = None
    sampling_rate: int = DEFAULT_SAMPLING_RATE
    available_styles: list[str] = Field(default_factory=list)
    mapped_emotions: dict[str, str] = Field(default_factory=dict)
    has_manifest_sha256: bool = False
    sha256_verified: bool = False
    onnx_size_mb: float = 0.0
    onnxruntime_ready: bool = False
    g2p_ready: bool = False
    bert_ready: bool = False
    bert_source_kind: Literal["external", "managed", "bundled", "missing"] = "missing"
    soul_engine_active: bool = False
    recommended_prosody: OnnxVoiceRecommendedProsody | None = None
    effective_default_prosody: OnnxVoiceRecommendedProsody = Field(
        default_factory=OnnxVoiceRecommendedProsody
    )
    prosody_source: Literal["pack_manifest", "app_default"] = "app_default"
    active_providers: list[str] = Field(default_factory=list)
    missing_files: list[str] = Field(default_factory=list)
    message: str


def resolve_onnx_acting_weights(
    emotion: str,
    intensity: float = 0.7,
    *,
    enabled: bool = True,
) -> tuple[float, float]:
    """Compute `(style_weight, assist_weight)` for 9-emotion acting with intensity scaling."""
    clamped_intensity = max(0.0, min(1.0, float(intensity)))
    if not enabled:
        return round(clamped_intensity, 4), 0.0
    if clamped_intensity <= 0.0:
        return 0.0, 0.0

    normalized_emotion = normalize_emotion(emotion)
    recipe = ONNX_EMOTION_ACTING_RECIPES.get(
        normalized_emotion, ONNX_EMOTION_ACTING_RECIPES["neutral"]
    )
    style_weight = min(2.0, 0.35 + (recipe.peak_style_weight - 0.35) * clamped_intensity)
    assist_w = (
        recipe.peak_assist_w * (0.30 + 0.70 * clamped_intensity)
        if recipe.peak_assist_w > 0.0
        else 0.0
    )
    return round(style_weight, 4), round(assist_w, 4)


def resolve_onnx_emotion_prosody(
    emotion: str,
    intensity: float = 0.7,
    *,
    base_length_scale: float = 1.0,
    base_sdp_ratio: float = 0.45,
    base_noise_scale: float = 0.6,
    base_noise_scale_w: float = 0.82,
    enabled: bool = True,
) -> tuple[float, float, float, float]:
    """Modulate `(length_scale, sdp_ratio, noise_scale, noise_scale_w)` by emotion."""

    def _clamp_round(
        ls: float, sdp: float, ns: float, nsw: float
    ) -> tuple[float, float, float, float]:
        return (
            round(max(0.75, min(1.35, float(ls))), 3),
            round(max(0.0, min(0.8, float(sdp))), 3),
            round(max(0.3, min(0.9, float(ns))), 3),
            round(max(0.4, min(1.1, float(nsw))), 3),
        )

    if not enabled:
        return _clamp_round(
            base_length_scale, base_sdp_ratio, base_noise_scale, base_noise_scale_w
        )

    normalized_emotion = normalize_emotion(emotion)
    recipe = ONNX_EMOTION_ACTING_RECIPES.get(normalized_emotion)
    if recipe is None:
        return _clamp_round(
            base_length_scale, base_sdp_ratio, base_noise_scale, base_noise_scale_w
        )

    clamped_intensity = max(0.0, min(1.0, float(intensity)))
    return _clamp_round(
        base_length_scale + recipe.delta_ls * clamped_intensity,
        base_sdp_ratio + recipe.delta_sdp * clamped_intensity,
        base_noise_scale,
        base_noise_scale_w,
    )


def resolve_mapped_emotions(
    style2id: dict[str, int],
    explicit_e2s: dict[str, str],
) -> dict[str, str]:
    """Map all 9 Project AIC emotions to available `style2id` keys cleanly."""
    lower_to_actual = {k.strip().lower(): k for k in style2id if isinstance(k, str)}
    neutral_style = lower_to_actual.get("neutral") or next(iter(style2id), "Neutral")
    mapped: dict[str, str] = {}

    for emo, candidates in _DEFAULT_STYLE_CANDIDATES.items():
        explicit = explicit_e2s.get(emo)
        if isinstance(explicit, str):
            matched_explicit = lower_to_actual.get(explicit.strip().lower())
            if matched_explicit:
                mapped[emo] = matched_explicit
                continue

        chosen: str | None = None
        for candidate in candidates:
            found = lower_to_actual.get(candidate.lower())
            if found:
                chosen = found
                break
        mapped[emo] = chosen or neutral_style
    return mapped


@dataclass(frozen=True)
class PhonemeFeatures:
    """Normalized Japanese G2P tensor inputs for Style-Bert-VITS2 ONNX."""

    phones: np.ndarray  # int64 [1, T_ph]
    tones: np.ndarray  # int64 [1, T_ph]
    word2ph: np.ndarray  # int64 [1, T_tok]
    language_ids: np.ndarray  # int64 [1, T_ph]
    clean_text: str = ""
    char_word2ph: tuple[int, ...] = ()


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


def resolve_effective_voice_pack_dir(
    characters_dir: Path,
    character_id: str,
    external_pack_dir: str | Path | None = None,
    *,
    imported_voice_dir: Path | None = None,
) -> Path:
    """Resolve Voice Pack dir: external_pack_dir -> imported_voice_dir -> built-in."""
    clean_ext = str(external_pack_dir).strip() if external_pack_dir is not None else ""
    if clean_ext:
        if "\x00" in clean_ext:
            raise TTSProviderError("invalid_config", "Đường dẫn Voice Pack ONNX không hợp lệ.")
        candidate = Path(clean_ext).expanduser().resolve()
        nested_voice = candidate / "voice"
        if (nested_voice / "voice.onnx").is_file():
            return nested_voice
        if candidate.is_dir():
            return candidate
        raise TTSProviderError(
            "voice_pack_missing",
            "Không tìm thấy thư mục Voice Pack ONNX đã chọn.",
        )

    if imported_voice_dir is not None and (imported_voice_dir / "voice.onnx").is_file():
        return imported_voice_dir

    return resolve_voice_pack_dir(characters_dir, character_id)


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


def _intersperse_zeros(values: list[int]) -> list[int]:
    """Insert `0` blanks at every even index (Style-Bert-VITS2 `add_blank` format)."""
    result = [0] * (len(values) * 2 + 1)
    result[1::2] = values
    return result


class OpenJTalkPhonemizer:
    """Optional `pyopenjtalk` / `pyopenjtalk-plus` Japanese G2P adapter."""

    def phonemize(
        self,
        text: str,
        symbol_to_id: dict[str, int],
        *,
        add_blank: bool | None = None,
    ) -> PhonemeFeatures:
        try:
            pyopenjtalk = importlib.import_module("pyopenjtalk")
        except ImportError as exc:
            raise TTSProviderError(
                "local_tts_dependency_missing",
                "Chưa cài đặt gói G2P tiếng Nhật (`pyopenjtalk-plus`). Chạy `uv sync --extra tts-onnx` trong thư mục backend/.",
            ) from exc

        is_sbv2 = "q" in symbol_to_id and "N" in symbol_to_id and "^" not in symbol_to_id
        use_add_blank = add_blank if add_blank is not None else is_sbv2

        clean_text_out = ""
        char_word2ph_out: tuple[int, ...] = ()

        if (
            is_sbv2
            and hasattr(pyopenjtalk, "run_frontend")
            and hasattr(pyopenjtalk, "make_label")
        ):
            pad_id = symbol_to_id.get("_", 0)
            unk_id = symbol_to_id.get("UNK", pad_id)
            clean_text_out, phones_sym, tones_raw, raw_w2p = g2p_jp_sbv2(text, pyopenjtalk)
            char_word2ph_out = tuple(raw_w2p)
            phone_ids = [symbol_to_id.get(sym, unk_id) for sym in phones_sym]
            # Authentic Style-Bert-VITS2 `cleaned_text_to_sequence`:
            # EVERY non-blank symbol (including `_` and punctuations) receives
            # `tone = SBV2_JP_TONE_START + t` (6 or 7) and `lang = SBV2_JP_LANGUAGE_ID` (1).
            tone_ids = [SBV2_JP_TONE_START + t for t in tones_raw]
            lang_ids = [SBV2_JP_LANGUAGE_ID] * len(phone_ids)
        else:
            labels = pyopenjtalk.extract_fullcontext(text)
            raw_labels = list(labels)
            total_labels = len(raw_labels)

            if is_sbv2:
                pad_id = symbol_to_id.get("_", 0)
                unk_id = symbol_to_id.get("UNK", pad_id)
                pau_id = symbol_to_id.get(",", symbol_to_id.get("pau", pad_id))

                phone_ids = [pad_id]
                tone_ids = [SBV2_JP_TONE_START]
                lang_ids = [SBV2_JP_LANGUAGE_ID]

                for idx, raw_label in enumerate(raw_labels):
                    label_str = str(raw_label)
                    match = _HTS_PHONEME_RE.search(label_str)
                    phoneme = match.group(1) if match else "pau"
                    if phoneme == "sil":
                        continue
                    if phoneme == "pau":
                        if idx == 0 or idx == total_labels - 1 or pau_id == pad_id:
                            continue
                        phone_ids.append(pau_id)
                        tone_ids.append(SBV2_JP_TONE_START)
                        lang_ids.append(SBV2_JP_LANGUAGE_ID)
                        continue

                    if phoneme == "cl":
                        phoneme = "q"
                    elif phoneme in ("A", "I", "U", "E", "O"):
                        phoneme = phoneme.lower()

                    tone_val = 0
                    accent_match = _HTS_ACCENT_RE.search(label_str)
                    if accent_match is not None:
                        a1_raw, a2_raw, _a3_raw = accent_match.groups()
                        if a1_raw != "xx" and a2_raw != "xx":
                            try:
                                a1 = int(a1_raw)
                                a2 = int(a2_raw)
                                if (a2 == 1 and a1 == 0) or (a2 >= 2 and a1 <= 0):
                                    tone_val = 1
                            except ValueError:
                                tone_val = 0

                    phone_ids.append(symbol_to_id.get(phoneme, unk_id))
                    tone_ids.append(SBV2_JP_TONE_START + tone_val)
                    lang_ids.append(SBV2_JP_LANGUAGE_ID)

                stripped_text = text.strip()
                if stripped_text.endswith(("？", "?")) and "?" in symbol_to_id:
                    phone_ids.append(symbol_to_id["?"])
                    tone_ids.append(SBV2_JP_TONE_START)
                    lang_ids.append(SBV2_JP_LANGUAGE_ID)
                elif stripped_text.endswith(("！", "!")) and "!" in symbol_to_id:
                    phone_ids.append(symbol_to_id["!"])
                    tone_ids.append(SBV2_JP_TONE_START)
                    lang_ids.append(SBV2_JP_LANGUAGE_ID)
                elif stripped_text.endswith(("…", "...")) and "…" in symbol_to_id:
                    phone_ids.append(symbol_to_id["…"])
                    tone_ids.append(SBV2_JP_TONE_START)
                    lang_ids.append(SBV2_JP_LANGUAGE_ID)

                phone_ids.append(pad_id)
                tone_ids.append(SBV2_JP_TONE_START)
                lang_ids.append(SBV2_JP_LANGUAGE_ID)
            else:
                unk_id = symbol_to_id.get("_", 0)
                bos_id = symbol_to_id.get("^", unk_id)
                eos_id = symbol_to_id.get("$", unk_id)

                phone_ids = [bos_id]
                tone_ids = [0]
                pau_id = symbol_to_id.get("pau", symbol_to_id.get(",", unk_id))

                for idx, raw_label in enumerate(raw_labels):
                    label_str = str(raw_label)
                    match = _HTS_PHONEME_RE.search(label_str)
                    phoneme = match.group(1) if match else "pau"
                    if phoneme == "sil":
                        continue
                    if phoneme == "pau":
                        if idx == 0 or idx == total_labels - 1 or pau_id == unk_id:
                            continue
                        phone_ids.append(pau_id)
                        tone_ids.append(0)
                        continue

                    tone = 0
                    accent_match = _HTS_ACCENT_RE.search(label_str)
                    if accent_match is not None:
                        a1_raw, a2_raw, _a3_raw = accent_match.groups()
                        if a1_raw != "xx" and a2_raw != "xx":
                            try:
                                a1 = int(a1_raw)
                                a2 = int(a2_raw)
                                if (a2 == 1 and a1 == 0) or (a2 >= 2 and a1 <= 0):
                                    tone = 1
                            except ValueError:
                                tone = 0

                    phone_ids.append(symbol_to_id.get(phoneme, unk_id))
                    tone_ids.append(tone)

                phone_ids.append(eos_id)
                tone_ids.append(0)
                lang_ids = [0] * len(phone_ids)

        if use_add_blank:
            phone_ids = _intersperse_zeros(phone_ids)
            tone_ids = _intersperse_zeros(tone_ids)
            lang_ids = _intersperse_zeros(lang_ids)

        length = len(phone_ids)
        phones_arr = np.array([phone_ids], dtype=np.int64)
        tones_arr = np.array([tone_ids], dtype=np.int64)
        word2ph_arr = np.ones((1, length), dtype=np.int64)
        lang_arr = np.array([lang_ids], dtype=np.int64)
        return PhonemeFeatures(
            phones=phones_arr,
            tones=tones_arr,
            word2ph=word2ph_arr,
            language_ids=lang_arr,
            clean_text=clean_text_out,
            char_word2ph=char_word2ph_out,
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


def inspect_onnx_voice_pack(
    characters_dir: Path,
    character_id: str = "miku_nakano",
    *,
    voice_pack_dir: str | Path | None = None,
    imported_voice_dir: Path | None = None,
    phonemizer_installed_override: bool | None = None,
    bert_model_dir: str | Path | None = None,
    managed_bert_dir: Path | None = None,
) -> OnnxVoicePackInspection:
    """Inspect ONNX Voice Pack files, styles, SHA-256, runtime & G2P without host path leaks."""
    onnxruntime_ready = importlib.util.find_spec("onnxruntime") is not None
    active_providers = select_onnx_providers() if onnxruntime_ready else ["CPUExecutionProvider"]
    g2p_ready = (
        phonemizer_installed_override
        if phonemizer_installed_override is not None
        else is_japanese_phonemizer_installed()
    )

    from app.providers.onnx_jp_bert import resolve_deberta_model_dir

    try:
        resolved_bert_dir, bert_source_kind = resolve_deberta_model_dir(
            bert_model_dir,
            managed_dir=managed_bert_dir,
        )
    except ValueError:
        resolved_bert_dir, bert_source_kind = None, "missing"
    bert_ready = resolved_bert_dir is not None

    clean_ext = str(voice_pack_dir).strip() if voice_pack_dir is not None else ""
    source_kind: Literal["external", "imported", "builtin", "missing"] = "builtin"
    if clean_ext:
        source_kind = "external"
    elif imported_voice_dir is not None and (imported_voice_dir / "voice.onnx").is_file():
        source_kind = "imported"

    try:
        voice_dir = resolve_effective_voice_pack_dir(
            characters_dir,
            character_id,
            voice_pack_dir,
            imported_voice_dir=imported_voice_dir,
        )
    except TTSProviderError as exc:
        return OnnxVoicePackInspection(
            character_id=character_id,
            ready=False,
            source_kind="missing",
            pack_folder_name=Path(clean_ext).name if clean_ext else None,
            onnxruntime_ready=onnxruntime_ready,
            g2p_ready=g2p_ready,
            bert_ready=bert_ready,
            bert_source_kind=bert_source_kind,
            soul_engine_active=False,
            active_providers=active_providers,
            missing_files=["voice.onnx", "config.json", "style_vectors.npy"],
            message=exc.message,
        )

    required_files = ["voice.onnx", "config.json", "style_vectors.npy"]
    missing = [name for name in required_files if not (voice_dir / name).is_file()]
    folder_name = voice_dir.name if source_kind == "external" else f"{character_id}_voice"

    if missing:
        return OnnxVoicePackInspection(
            character_id=character_id,
            ready=False,
            source_kind="missing" if source_kind == "builtin" else source_kind,
            pack_folder_name=folder_name,
            onnxruntime_ready=onnxruntime_ready,
            g2p_ready=g2p_ready,
            bert_ready=bert_ready,
            bert_source_kind=bert_source_kind,
            soul_engine_active=False,
            active_providers=active_providers,
            missing_files=missing,
            message=f"Chưa đủ file Voice Pack ONNX ({', '.join(missing)}).",
        )

    manifest_path = voice_dir / "voice_manifest.json"
    has_manifest_sha256 = False
    sha256_verified = False
    if manifest_path.is_file():
        try:
            manifest_data = json.loads(manifest_path.read_text(encoding="utf-8"))
            if isinstance(manifest_data, dict) and isinstance(manifest_data.get("sha256"), str):
                has_manifest_sha256 = True
        except (OSError, ValueError):
            has_manifest_sha256 = False

    try:
        verify_voice_pack_integrity(voice_dir)
        sha256_verified = has_manifest_sha256
    except TTSProviderError as exc:
        return OnnxVoicePackInspection(
            character_id=character_id,
            ready=False,
            source_kind=source_kind,
            pack_folder_name=folder_name,
            has_manifest_sha256=has_manifest_sha256,
            sha256_verified=False,
            onnxruntime_ready=onnxruntime_ready,
            g2p_ready=g2p_ready,
            bert_ready=bert_ready,
            bert_source_kind=bert_source_kind,
            soul_engine_active=False,
            active_providers=active_providers,
            message=exc.message,
        )

    sampling_rate = DEFAULT_SAMPLING_RATE
    available_styles: list[str] = []
    mapped_emotions: dict[str, str] = {}
    try:
        cfg = json.loads((voice_dir / "config.json").read_text(encoding="utf-8"))
        data_cfg = cfg.get("data", {}) if isinstance(cfg.get("data"), dict) else {}
        sampling_rate = int(
            cfg.get("sampling_rate") or data_cfg.get("sampling_rate") or DEFAULT_SAMPLING_RATE
        )
        raw_style2id = cfg.get("style2id") or data_cfg.get("style2id") or {"Neutral": 0}
        style2id = {str(k): int(v) for k, v in raw_style2id.items()}
        available_styles = list(style2id.keys())
        raw_e2s = cfg.get("emotion_to_style") or {}
        explicit_e2s = (
            {str(k).lower(): str(v) for k, v in raw_e2s.items()}
            if isinstance(raw_e2s, dict)
            else {}
        )
        mapped_emotions = resolve_mapped_emotions(style2id, explicit_e2s)
    except (OSError, ValueError, TypeError):
        pass

    onnx_size_mb = round((voice_dir / "voice.onnx").stat().st_size / (1024 * 1024), 2)
    recommended_prosody = parse_manifest_recommended_prosody(voice_dir)
    effective_default_prosody = (
        recommended_prosody
        if recommended_prosody is not None
        else OnnxVoiceRecommendedProsody()
    )
    prosody_source: Literal["pack_manifest", "app_default"] = (
        "pack_manifest" if recommended_prosody is not None else "app_default"
    )
    ready = onnxruntime_ready and g2p_ready
    soul_engine_active = ready and bert_ready
    if not onnxruntime_ready:
        msg = "Thiếu thư viện `onnxruntime` trong môi trường Python để chạy Voice Pack ONNX."
    elif not g2p_ready:
        msg = (
            "Đã có Voice Pack ONNX, nhưng thiếu gói G2P tiếng Nhật (`pyopenjtalk-plus`). "
            "Chạy `uv sync --extra tts-onnx` trong thư mục backend/."
        )
    else:
        msg = f"Voice Pack ONNX cho '{character_id}' sẵn sàng (DirectML/CPU)."

    return OnnxVoicePackInspection(
        character_id=character_id,
        ready=ready,
        source_kind=source_kind,
        pack_folder_name=folder_name,
        sampling_rate=sampling_rate,
        available_styles=available_styles,
        mapped_emotions=mapped_emotions,
        has_manifest_sha256=has_manifest_sha256,
        sha256_verified=sha256_verified,
        onnx_size_mb=onnx_size_mb,
        onnxruntime_ready=onnxruntime_ready,
        g2p_ready=g2p_ready,
        bert_ready=bert_ready,
        bert_source_kind=bert_source_kind,
        soul_engine_active=soul_engine_active,
        recommended_prosody=recommended_prosody,
        effective_default_prosody=effective_default_prosody,
        prosody_source=prosody_source,
        active_providers=active_providers,
        missing_files=[],
        message=msg,
    )


def probe_onnx_voice_pack(
    characters_dir: Path,
    character_id: str = "miku_nakano",
    *,
    phonemizer_installed_override: bool | None = None,
    voice_pack_dir: str | Path | None = None,
    imported_voice_dir: Path | None = None,
) -> ProbeResult:
    """Validate Character Pack ONNX files, SHA-256, onnxruntime, and Japanese G2P readiness."""
    checked_at = datetime.now(UTC).isoformat()
    inspection = inspect_onnx_voice_pack(
        characters_dir,
        character_id,
        voice_pack_dir=voice_pack_dir,
        imported_voice_dir=imported_voice_dir,
        phonemizer_installed_override=phonemizer_installed_override,
    )
    if not inspection.ready:
        return ProbeResult(
            ok=False,
            status="connection_failed",
            error_code="network_error",
            message=inspection.message,
            checked_at=checked_at,
        )
    return ProbeResult(
        ok=True,
        status="configured",
        error_code=None,
        message=inspection.message,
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
        voice_pack_dir: str | Path | None = None,
        imported_voice_dir: Path | None = None,
        idle_timeout_seconds: float = 300.0,
        session_factory: Callable[[Path], Any] | None = None,
        phonemizer: JapanesePhonemizer | None = None,
        bert_engine: OnnxJapaneseDebertaEngine | None = None,
        soul_engine_enabled: bool = True,
        owns_bert_engine: bool = False,
    ) -> None:
        self._characters_dir = characters_dir
        self._character_id = character_id
        clean_ext = str(voice_pack_dir).strip() if voice_pack_dir is not None else ""
        self._voice_pack_dir: str | None = clean_ext or None
        self._imported_voice_dir = imported_voice_dir
        self._idle_timeout_seconds = max(0.0, idle_timeout_seconds)
        self._session_factory = session_factory
        self._phonemizer = phonemizer if phonemizer is not None else OpenJTalkPhonemizer()
        self._bert_engine = bert_engine
        self._soul_engine_enabled = bool(soul_engine_enabled)
        self._owns_bert_engine = bool(owns_bert_engine)

        self._lock = threading.Lock()
        self._session: Any = None
        self._sampling_rate: int = DEFAULT_SAMPLING_RATE
        self._symbol_to_id: dict[str, int] = {}
        self._add_blank: bool = True
        self._style2id: dict[str, int] = {}
        self._emotion_to_style: dict[str, str] = {}
        self._style_vectors: np.ndarray | None = None
        self._pack_recommended_prosody: OnnxVoiceRecommendedProsody | None = None
        self._last_soul_engine_degraded: bool = False
        self._last_soul_engine_degraded_reason: str | None = None
        self._last_used_at: float = 0.0

    def configure_soul_engine(
        self,
        *,
        bert_engine: OnnxJapaneseDebertaEngine | None = None,
        soul_engine_enabled: bool | None = None,
    ) -> None:
        """Update DeBERTa Soul Engine reference or toggle without dropping voice session."""
        with self._lock:
            if bert_engine is not None:
                self._bert_engine = bert_engine
            if soul_engine_enabled is not None:
                self._soul_engine_enabled = bool(soul_engine_enabled)

    @property
    def voice_pack_dir(self) -> str | None:
        """Configured external voice pack directory string, if any."""
        return self._voice_pack_dir

    @property
    def is_loaded(self) -> bool:
        """Return whether the ONNX session is currently resident in memory."""
        return self._session is not None

    @property
    def last_soul_engine_degraded(self) -> bool:
        """Return whether the most recent synthesis degraded DeBERTa `ja_bert` to zeros."""
        with self._lock:
            return self._last_soul_engine_degraded

    @property
    def last_soul_engine_degraded_reason(self) -> str | None:
        """Return the reason the most recent synthesis degraded Soul Engine, if any."""
        with self._lock:
            return self._last_soul_engine_degraded_reason

    def unload(self) -> None:
        """Release ONNX session and style vectors from RAM/VRAM."""
        with self._lock:
            self._session = None
            self._style_vectors = None
            self._pack_recommended_prosody = None
            self._last_used_at = 0.0
            if self._owns_bert_engine and self._bert_engine is not None:
                self._bert_engine.unload()

    def evict_if_idle(self, *, now: float | None = None) -> bool:
        """Evict ONNX session if idle longer than `idle_timeout_seconds`."""
        current = time.monotonic() if now is None else now
        with self._lock:
            if self._session is None or self._idle_timeout_seconds <= 0.0:
                return False
            if current - self._last_used_at >= self._idle_timeout_seconds:
                self._session = None
                self._style_vectors = None
                self._pack_recommended_prosody = None
                self._last_used_at = 0.0
                if self._owns_bert_engine and self._bert_engine is not None:
                    self._bert_engine.unload()
                return True
            return False

    def _ensure_loaded_locked(self) -> None:
        if self._session is not None and self._style_vectors is not None:
            self._last_used_at = time.monotonic()
            return

        voice_dir = resolve_effective_voice_pack_dir(
            self._characters_dir,
            self._character_id,
            self._voice_pack_dir,
            imported_voice_dir=self._imported_voice_dir,
        )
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
        self._pack_recommended_prosody = parse_manifest_recommended_prosody(voice_dir)

        try:
            cfg = json.loads(config_path.read_text(encoding="utf-8"))
        except (OSError, ValueError) as exc:
            raise TTSProviderError("invalid_config", "Không thể đọc config.json của Voice Pack ONNX.") from exc

        data_cfg = cfg.get("data", {}) if isinstance(cfg.get("data"), dict) else {}
        self._sampling_rate = int(
            cfg.get("sampling_rate") or data_cfg.get("sampling_rate") or DEFAULT_SAMPLING_RATE
        )
        raw_symbols = cfg.get("symbols") or data_cfg.get("symbols") or list(DEFAULT_SBV2_SYMBOLS)
        self._symbol_to_id = {str(sym): idx for idx, sym in enumerate(raw_symbols)}
        raw_add_blank = cfg.get("add_blank") if "add_blank" in cfg else data_cfg.get("add_blank")
        if raw_add_blank is None:
            self._add_blank = (
                "q" in self._symbol_to_id
                and "N" in self._symbol_to_id
                and "^" not in self._symbol_to_id
            )
        else:
            self._add_blank = bool(raw_add_blank)

        raw_style2id = cfg.get("style2id") or data_cfg.get("style2id") or {"Neutral": 0}
        self._style2id = {str(k): int(v) for k, v in raw_style2id.items()}

        raw_e2s = cfg.get("emotion_to_style") or {}
        explicit_e2s = (
            {str(k).lower(): str(v) for k, v in raw_e2s.items()}
            if isinstance(raw_e2s, dict)
            else {}
        )
        self._emotion_to_style = resolve_mapped_emotions(self._style2id, explicit_e2s)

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

    def _resolve_style_vector(
        self,
        emotion: str,
        intensity: float,
        *,
        emotion_prosody_enabled: bool = True,
    ) -> np.ndarray:
        assert self._style_vectors is not None
        num_styles = self._style_vectors.shape[0]
        clean_emotion = normalize_emotion(emotion)
        style_name = self._emotion_to_style.get(clean_emotion)
        if not style_name:
            mapped = resolve_mapped_emotions(self._style2id, self._emotion_to_style)
            style_name = mapped.get(clean_emotion, "Neutral")
        style_idx = self._style2id.get(style_name, self._style2id.get("Neutral", 0))
        if style_idx < 0 or style_idx >= num_styles:
            style_idx = 0

        target_vec = self._style_vectors[style_idx]
        neutral_idx = self._style2id.get("Neutral", 0)
        if 0 <= neutral_idx < num_styles and neutral_idx != style_idx:
            style_weight, _ = resolve_onnx_acting_weights(
                clean_emotion, intensity, enabled=emotion_prosody_enabled
            )
            neutral_vec = self._style_vectors[neutral_idx]
            blended = neutral_vec + (target_vec - neutral_vec) * style_weight
            return cast(np.ndarray, blended.reshape(1, -1).astype(np.float32))

        return cast(np.ndarray, target_vec.reshape(1, -1).astype(np.float32))

    def _run_synthesize_sync(
        self,
        text: str,
        emotion: str,
        intensity: float,
        *,
        prosody_mode: Literal["auto", "custom"] | None = None,
        length_scale: float | None = None,
        sdp_ratio: float | None = None,
        noise_scale: float | None = None,
        noise_scale_w: float | None = None,
        emotion_prosody_enabled: bool = True,
        soul_engine_enabled: bool | None = None,
    ) -> bytes:
        _, eff_assist_w = resolve_onnx_acting_weights(
            emotion, intensity, enabled=emotion_prosody_enabled
        )
        with self._lock:
            self._ensure_loaded_locked()
            effective_soul = (
                self._soul_engine_enabled
                if soul_engine_enabled is None
                else bool(soul_engine_enabled)
            )
            effective_mode: Literal["auto", "custom"] = (
                prosody_mode
                if prosody_mode in ("auto", "custom")
                else (
                    "custom"
                    if any(
                        v is not None
                        for v in (length_scale, sdp_ratio, noise_scale, noise_scale_w)
                    )
                    else "auto"
                )
            )
            base_ls, base_sdp, base_ns, base_nsw = resolve_effective_onnx_base_prosody(
                self._pack_recommended_prosody,
                mode=effective_mode,
                length_scale=length_scale,
                sdp_ratio=sdp_ratio,
                noise_scale=noise_scale,
                noise_scale_w=noise_scale_w,
            )
            eff_ls, eff_sdp, eff_ns, eff_nsw = resolve_onnx_emotion_prosody(
                emotion,
                intensity,
                base_length_scale=base_ls,
                base_sdp_ratio=base_sdp,
                base_noise_scale=base_ns,
                base_noise_scale_w=base_nsw,
                enabled=emotion_prosody_enabled,
            )
            if isinstance(self._phonemizer, OpenJTalkPhonemizer):
                features = self._phonemizer.phonemize(
                    text, self._symbol_to_id, add_blank=self._add_blank
                )
            else:
                features = self._phonemizer.phonemize(text, self._symbol_to_id)
            style_vec = self._resolve_style_vector(
                emotion, intensity, emotion_prosody_enabled=emotion_prosody_enabled
            )
            session = self._session
            sampling_rate = self._sampling_rate

            input_names = {
                getattr(inp, "name", "")
                for inp in (session.get_inputs() if hasattr(session, "get_inputs") else [])
            }
            expects_ja_bert = not input_names or "ja_bert" in input_names
            t_ph = features.phones.shape[1]
            ja_bert: np.ndarray | None = None
            if (
                expects_ja_bert
                and effective_soul
                and self._bert_engine is not None
                and features.clean_text
                and features.char_word2ph
            ):
                candidate_bert = self._bert_engine.extract_ja_bert(
                    features.clean_text,
                    features.char_word2ph,
                    emotion=emotion,
                    assist_weight=eff_assist_w,
                    add_blank=self._add_blank,
                )
                if candidate_bert is not None and candidate_bert.shape == (1, 1024, t_ph):
                    ja_bert = candidate_bert
            if expects_ja_bert and effective_soul:
                if ja_bert is None:
                    self._last_soul_engine_degraded = True
                    self._last_soul_engine_degraded_reason = (
                        self._bert_engine.last_degraded_reason
                        if self._bert_engine is not None
                        else None
                    ) or "missing_model"
                else:
                    self._last_soul_engine_degraded = False
                    self._last_soul_engine_degraded_reason = None
            else:
                self._last_soul_engine_degraded = False
                self._last_soul_engine_degraded_reason = None
            if ja_bert is None:
                ja_bert = np.zeros((1, 1024, t_ph), dtype=np.float32)

            feeds: dict[str, Any] = {
                "x_tst": features.phones,
                "x_tst_lengths": np.array([t_ph], dtype=np.int64),
                "sid": np.array([0], dtype=np.int64),
                "tone": features.tones,
                "tones": features.tones,
                "language": features.language_ids,
                "bert": np.zeros((1, 1024, t_ph), dtype=np.float32),
                "ja_bert": ja_bert,
                "en_bert": np.zeros((1, 1024, t_ph), dtype=np.float32),
                "style_vec": style_vec,
                "sdp_ratio": np.array([eff_sdp], dtype=np.float32),
                "noise_scale": np.array([eff_ns], dtype=np.float32),
                "noise_scale_w": np.array([eff_nsw], dtype=np.float32),
                "length_scale": np.array([eff_ls], dtype=np.float32),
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
        prosody_mode: Literal["auto", "custom"] | None = None,
        length_scale: float | None = None,
        sdp_ratio: float | None = None,
        noise_scale: float | None = None,
        noise_scale_w: float | None = None,
        emotion_prosody_enabled: bool | None = None,
        soul_engine_enabled: bool | None = None,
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
            prosody_mode=prosody_mode,
            length_scale=None if length_scale is None else float(length_scale),
            sdp_ratio=None if sdp_ratio is None else float(sdp_ratio),
            noise_scale=None if noise_scale is None else float(noise_scale),
            noise_scale_w=None if noise_scale_w is None else float(noise_scale_w),
            emotion_prosody_enabled=(
                True if emotion_prosody_enabled is None else bool(emotion_prosody_enabled)
            ),
            soul_engine_enabled=soul_engine_enabled,
        )
