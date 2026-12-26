"""Optional Local `faster-whisper` STT provider adapter (M2 Task 2.3).

Opt-in local speech-to-text inference:
- Never installed by default (`uv sync --extra stt-local`).
- Fail-closed with `local_stt_not_installed` when `faster-whisper` is missing
  (zero silent fallback to Cloud BYOK).
- Lazy-loads model on first `transcribe()` call, runs inference via `asyncio.to_thread(...)`
  so the FastAPI event loop stays responsive, supports idle RAM eviction, and processes
  audio bytes strictly in memory (`io.BytesIO`, zero disk writes).
"""

from __future__ import annotations

import asyncio
import importlib
import importlib.util
import inspect
import io
import threading
import time
from collections.abc import Callable
from datetime import UTC, datetime
from typing import Any

from app.domain.contracts import (
    MAX_STT_AUDIO_BYTES,
    MAX_STT_DURATION_MS,
    TranscriptResult,
)
from app.providers.gemini import ProbeResult
from app.providers.gemini_stt import STTProviderError, normalize_audio_mime_type
from app.providers.stt_noise_filter import build_stt_context_prompt, filter_whisper_transcript

ALLOWED_WHISPER_MODELS: tuple[str, ...] = ("tiny", "base", "small")
ALLOWED_WHISPER_DEVICES: tuple[str, ...] = ("auto", "cpu", "cuda")
DEFAULT_WHISPER_MODEL = "small"


def is_faster_whisper_installed() -> bool:
    """Return True if optional `faster-whisper` package is importable."""
    return importlib.util.find_spec("faster_whisper") is not None


def resolve_whisper_compute_type(device: str, explicit_compute_type: str | None = None) -> str:
    """Resolve default compute_type (`float16` on CUDA, `int8` on CPU/auto)."""
    if explicit_compute_type and explicit_compute_type.strip():
        return explicit_compute_type.strip()
    return "float16" if device == "cuda" else "int8"


def probe_local_whisper_readiness(
    model_size: str = DEFAULT_WHISPER_MODEL,
    device: str = "auto",
    *,
    installed_override: bool | None = None,
) -> ProbeResult:
    """Verify optional `faster-whisper` package availability without downloading weights."""
    checked_at = datetime.now(UTC).isoformat()
    installed = (
        installed_override if installed_override is not None else is_faster_whisper_installed()
    )
    if not installed:
        return ProbeResult(
            ok=False,
            status="connection_failed",
            error_code="network_error",
            message=(
                "Chưa cài đặt gói tùy chọn faster-whisper. "
                "Chạy `uv sync --extra stt-local` trong thư mục backend/ để bật Local STT."
            ),
            checked_at=checked_at,
            available_models=list(ALLOWED_WHISPER_MODELS),
        )
    normalized_model = model_size if model_size in ALLOWED_WHISPER_MODELS else DEFAULT_WHISPER_MODEL
    normalized_device = device if device in ALLOWED_WHISPER_DEVICES else "auto"
    return ProbeResult(
        ok=True,
        status="configured",
        error_code=None,
        message=(
            f"Local faster-whisper sẵn sàng (model={normalized_model}, device={normalized_device}). "
            "Model sẽ được nạp khi có lượt nói đầu tiên."
        ),
        checked_at=checked_at,
        available_models=list(ALLOWED_WHISPER_MODELS),
    )


def _default_whisper_model_factory(model_size: str, device: str, compute_type: str) -> Any:
    try:
        fw_module = importlib.import_module("faster_whisper")
        whisper_model_cls = fw_module.WhisperModel
    except ImportError as exc:
        raise STTProviderError(
            "local_stt_not_installed",
            "Chưa cài đặt gói tùy chọn faster-whisper. Chạy `uv sync --extra stt-local` để sử dụng Local STT.",
        ) from exc
    return whisper_model_cls(model_size, device=device, compute_type=compute_type)


class LocalWhisperSTTProvider:
    """Offline `faster-whisper` adapter conforming to `STTProvider` Protocol."""

    provider_id: str = "faster_whisper"

    def __init__(
        self,
        *,
        model_size: str = DEFAULT_WHISPER_MODEL,
        device: str = "auto",
        compute_type: str | None = None,
        idle_timeout_seconds: float = 300.0,
        model_factory: Callable[[str, str, str], Any] | None = None,
    ) -> None:
        self._model_size = (
            model_size.strip() if model_size.strip() in ALLOWED_WHISPER_MODELS else DEFAULT_WHISPER_MODEL
        )
        self._device = device.strip() if device.strip() in ALLOWED_WHISPER_DEVICES else "auto"
        self._compute_type = resolve_whisper_compute_type(self._device, compute_type)
        self._idle_timeout_seconds = max(0.0, idle_timeout_seconds)
        self._model_factory = model_factory
        self._model_lock = threading.Lock()
        self._model: Any = None
        self._last_used_at: float = 0.0

    @property
    def is_loaded(self) -> bool:
        """Return whether the WhisperModel instance is currently resident in memory."""
        return self._model is not None

    def unload(self) -> None:
        """Release loaded model reference to free RAM/VRAM."""
        with self._model_lock:
            self._model = None
            self._last_used_at = 0.0

    def evict_if_idle(self, *, now: float | None = None) -> bool:
        """Evict loaded model if idle longer than `idle_timeout_seconds`."""
        current = time.monotonic() if now is None else now
        with self._model_lock:
            if self._model is None or self._idle_timeout_seconds <= 0.0:
                return False
            if current - self._last_used_at >= self._idle_timeout_seconds:
                self._model = None
                self._last_used_at = 0.0
                return True
            return False

    def _ensure_model_loaded(self) -> Any:
        with self._model_lock:
            if self._model is None:
                factory = self._model_factory or _default_whisper_model_factory
                if self._model_factory is None and not is_faster_whisper_installed():
                    raise STTProviderError(
                        "local_stt_not_installed",
                        "Chưa cài đặt gói tùy chọn faster-whisper. Chạy `uv sync --extra stt-local` để sử dụng Local STT.",
                    )
                self._model = factory(self._model_size, self._device, self._compute_type)
            self._last_used_at = time.monotonic()
            return self._model

    def _run_transcribe_sync(
        self,
        audio_data: bytes,
        language: str | None,
        duration_ms: int,
    ) -> TranscriptResult:
        model = self._ensure_model_loaded()
        lang_hint: str | None = None
        if isinstance(language, str) and language.strip():
            lang_hint = language.strip().split("-", 1)[0].lower()

        audio_stream = io.BytesIO(audio_data)
        prompt_hint = build_stt_context_prompt(lang_hint)
        try:
            transcribe_kwargs: dict[str, Any] = {
                "language": lang_hint,
                "vad_filter": True,
            }
            try:
                params = inspect.signature(model.transcribe).parameters
                has_var_kw = any(
                    param.kind == inspect.Parameter.VAR_KEYWORD for param in params.values()
                )
                accepts_condition_flag = "condition_on_previous_text" in params or has_var_kw
                accepts_initial_prompt = "initial_prompt" in params or has_var_kw
            except (TypeError, ValueError):
                accepts_condition_flag = False
                accepts_initial_prompt = False
            if accepts_condition_flag:
                transcribe_kwargs["condition_on_previous_text"] = False
            if accepts_initial_prompt:
                transcribe_kwargs["initial_prompt"] = prompt_hint

            segments_iter, info = model.transcribe(audio_stream, **transcribe_kwargs)
            parts: list[str] = []
            segment_dicts: list[dict[str, Any]] = []
            for seg in segments_iter:
                seg_text = getattr(seg, "text", "")
                if isinstance(seg_text, str) and seg_text.strip():
                    stripped_seg = seg_text.strip()
                    parts.append(stripped_seg)
                    seg_entry: dict[str, Any] = {"text": stripped_seg}
                    for attr in ("no_speech_prob", "avg_logprob", "compression_ratio"):
                        val = getattr(seg, attr, None)
                        if val is not None:
                            seg_entry[attr] = val
                    segment_dicts.append(seg_entry)
            text = filter_whisper_transcript(
                " ".join(parts).strip(),
                segments=segment_dicts or None,
                duration_ms=duration_ms,
                prompt_hint=prompt_hint,
            )

            raw_lang = getattr(info, "language", None)
            detected_lang = (
                raw_lang.strip()
                if isinstance(raw_lang, str) and 2 <= len(raw_lang.strip()) <= 10
                else (lang_hint if lang_hint and 2 <= len(lang_hint) <= 10 else "und")
            )
            raw_prob = getattr(info, "language_probability", None)
            confidence = (
                max(0.0, min(1.0, float(raw_prob)))
                if isinstance(raw_prob, (int, float)) and not isinstance(raw_prob, bool)
                else None
            )
        finally:
            audio_stream.close()
            with self._model_lock:
                self._last_used_at = time.monotonic()

        return TranscriptResult(
            text=text,
            detected_language=detected_lang if text else "und",
            language_confidence=confidence if text else 0.0,
            provider=self.provider_id,
            duration_ms=max(0, duration_ms),
        )

    async def transcribe(
        self,
        audio_data: bytes,
        language: str | None = None,
        *,
        mime_type: str = "audio/webm",
        duration_ms: int = 0,
    ) -> TranscriptResult:
        """Transcribe audio bytes off the event loop via `asyncio.to_thread`."""
        if not audio_data:
            raise STTProviderError("empty_audio", "Dữ liệu âm thanh đầu vào đang rỗng.")
        if len(audio_data) > MAX_STT_AUDIO_BYTES:
            raise STTProviderError(
                "audio_too_large",
                f"Đoạn âm thanh vượt quá giới hạn tối đa {MAX_STT_AUDIO_BYTES // (1024 * 1024)} MB.",
            )
        if duration_ms < 0 or duration_ms > MAX_STT_DURATION_MS:
            raise STTProviderError(
                "audio_too_long",
                f"Thời lượng đoạn nói vượt quá giới hạn tối đa {MAX_STT_DURATION_MS // 1000} giây.",
            )
        normalize_audio_mime_type(mime_type)

        return await asyncio.to_thread(
            self._run_transcribe_sync,
            audio_data,
            language,
            duration_ms,
        )
