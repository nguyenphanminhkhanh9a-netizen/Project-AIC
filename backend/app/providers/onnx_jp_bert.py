"""Zero-PyTorch ONNX Japanese DeBERTa-v2-large engine & 1-click downloader (ADR-016).

Runs `model_fp16.onnx` + `vocab.txt` purely with `onnxruntime` + `numpy` + stdlib
(no `torch`, `transformers`, `tokenizers`, or `num2words` required).
"""

from __future__ import annotations

import asyncio
import contextlib
import hashlib
import importlib
import logging
import os
import shutil
import threading
import time
from collections.abc import Callable, Sequence
from pathlib import Path
from typing import Any, Literal
from urllib.parse import urljoin

import httpx
import numpy as np
from pydantic import BaseModel, Field

from app.orchestrator.visual_engine import normalize_emotion
from app.providers.onnx_jp_g2p import _distribute_phone, normalize_jp_text
from app.providers.onnx_voice_installer import (
    OnnxVoiceInstallerError,
    sanitize_installer_error,
    validate_catalog_download_url,
)
from app.storage.custom_asset_store import CustomAssetStore

logger = logging.getLogger(__name__)

DEBERTA_ONNX_MODEL_FILENAME = "model_fp16.onnx"
DEBERTA_ONNX_VOCAB_FILENAME = "vocab.txt"
DEBERTA_ONNX_MODEL_URL = (
    "https://huggingface.co/tsukumijima/deberta-v2-large-japanese-char-wwm-onnx"
    "/resolve/main/model_fp16.onnx"
)
DEBERTA_ONNX_MODEL_SHA256 = (
    "23f633ae7c5900ff82b35a428b67a54e7e7911d5d6a6dcfc77967be8f1c94dc6"
)
DEBERTA_ONNX_VOCAB_URL = (
    "https://huggingface.co/tsukumijima/deberta-v2-large-japanese-char-wwm-onnx"
    "/resolve/main/vocab.txt"
)
DEBERTA_ONNX_VOCAB_SHA256 = (
    "fe15351ccc0778982c529321f75a75e071427792a4ed38eecb6fc5f6b79fa5dd"
)
DEBERTA_MIN_FREE_DISK_BYTES = 800 * 1024 * 1024
DEBERTA_HIDDEN_DIM = 1024
_MAX_DOWNLOAD_REDIRECTS = 5

ONNX_EMOTION_ASSIST_TEXTS: dict[str, str] = {
    "neutral": "",
    "happy": "わーい！すっごく嬉しいよ！ふふっ、楽しいね！",
    "shy": "えっと…その…ちょっと恥ずかしいかも…",
    "pout": "もう！ひどいよ！ちゃんと聞いてよね！",
    "sad": "はぁ…少し寂しいな…そばにいてほしいの…",
    "surprised": "えっ！？うそ…ほんとに！？すっごくびっくりしたよ！",
    "angry": "ダメだよ！いい加減にして！本当に怒ってるんだからね！",
    "thinking": "うーん…どうしようかな…えっと、もう少し考えてみよう…",
    "comforting": "大丈夫だよ…無理しないでね、ゆっくり休んでいいんだよ。",
}


class CharVocabTokenizer:
    """Pure-Python character-level tokenizer reading `vocab.txt` in first-occurrence order."""

    def __init__(self, vocab_path: Path) -> None:
        vocab: dict[str, int] = {}
        with vocab_path.open("r", encoding="utf-8") as fh:
            for idx, raw_line in enumerate(fh):
                tok = raw_line.rstrip("\r\n")
                if tok not in vocab:
                    vocab[tok] = idx
        self.vocab = vocab
        self.cls_id = vocab.get("[CLS]", 2)
        self.sep_id = vocab.get("[SEP]", 3)
        self.unk_id = vocab.get("[UNK]", 1)

    def encode(self, clean_text: str) -> list[int]:
        """Encode normalized Japanese text into `[CLS, *char_ids, SEP]`."""
        return [
            self.cls_id,
            *(self.vocab.get(ch, self.unk_id) for ch in clean_text),
            self.sep_id,
        ]

    def count_unks(self, token_ids: Sequence[int]) -> int:
        """Count `[UNK]` tokens in an encoded token ID sequence."""
        return sum(1 for tid in token_ids if tid == self.unk_id)


def default_managed_deberta_dir() -> Path:
    """Return shared internal directory for managed DeBERTa ONNX model files."""
    return CustomAssetStore().root_dir / "_shared" / "deberta-jp-onnx"


def default_bundled_deberta_dir() -> Path:
    """Return bundled offline DeBERTa ONNX directory shipped with app resources."""
    return Path(__file__).resolve().parent.parent / "resources" / "_shared" / "deberta-jp-onnx"


def _has_deberta_files(directory: Path) -> bool:
    return (
        (directory / DEBERTA_ONNX_MODEL_FILENAME).is_file()
        and (directory / DEBERTA_ONNX_VOCAB_FILENAME).is_file()
    )


def resolve_deberta_model_dir(
    external_dir: str | Path | None = None,
    *,
    managed_dir: Path | None = None,
    bundled_dir: Path | None = None,
) -> tuple[Path | None, Literal["external", "managed", "bundled", "missing"]]:
    """Resolve DeBERTa model directory (`external` -> `managed` -> `bundled` -> `missing`)."""
    clean_ext = str(external_dir).strip() if external_dir is not None else ""
    if clean_ext:
        if "\x00" in clean_ext:
            raise ValueError("Đường dẫn thư mục DeBERTa ONNX không hợp lệ.")
        ext_path = Path(clean_ext).expanduser().resolve()
        if _has_deberta_files(ext_path):
            return ext_path, "external"

    resolved_managed = (
        managed_dir if managed_dir is not None else default_managed_deberta_dir()
    )
    if _has_deberta_files(resolved_managed):
        return resolved_managed, "managed"

    resolved_bundled = (
        bundled_dir if bundled_dir is not None else default_bundled_deberta_dir()
    )
    if _has_deberta_files(resolved_bundled):
        return resolved_bundled, "bundled"

    return None, "missing"


class OnnxBertStatus(BaseModel):
    """Sanitized status & download progress for shared DeBERTa ONNX Soul Engine."""

    ready: bool = False
    source_kind: Literal["external", "managed", "bundled", "missing"] = "missing"
    state: Literal[
        "idle",
        "downloading",
        "verifying",
        "completed",
        "failed",
        "cancelled",
    ] = "idle"
    progress_percent: float = 0.0
    downloaded_bytes: int = 0
    total_bytes: int = 0
    model_size_mb: float = 0.0
    active_providers: list[str] = Field(default_factory=list)
    message: str = ""
    error: str | None = None


def _select_bert_providers() -> list[str]:
    try:
        ort = importlib.import_module("onnxruntime")
        available = list(ort.get_available_providers())
    except ImportError:
        return ["CPUExecutionProvider"]
    selected: list[str] = []
    if "DmlExecutionProvider" in available:
        selected.append("DmlExecutionProvider")
    selected.append("CPUExecutionProvider")
    return selected


def _create_deberta_session(model_path: Path, providers: list[str]) -> tuple[Any, list[str]]:
    ort = importlib.import_module("onnxruntime")
    sess_options = ort.SessionOptions()
    sess_options.graph_optimization_level = ort.GraphOptimizationLevel.ORT_DISABLE_ALL
    sess_options.log_severity_level = 3
    if providers == ["CPUExecutionProvider"]:
        sess_options.enable_cpu_mem_arena = False
    session = ort.InferenceSession(str(model_path), sess_options=sess_options, providers=providers)
    active = (
        list(session.get_providers())
        if hasattr(session, "get_providers")
        else list(providers)
    )
    return session, active


class OnnxJapaneseDebertaEngine:
    """Thread-safe lazy-loaded singleton for Japanese DeBERTa-v2-large ONNX embeddings."""

    def __init__(
        self,
        *,
        external_dir: str | Path | None = None,
        managed_dir: Path | None = None,
        bundled_dir: Path | None = None,
        idle_timeout_seconds: float = 600.0,
        session_factory: Callable[[Path, list[str]], Any] | None = None,
    ) -> None:
        self._external_dir: str | None = (
            str(external_dir).strip() if external_dir is not None else None
        ) or None
        self._managed_dir = managed_dir
        self._bundled_dir = bundled_dir
        self._idle_timeout_seconds = max(0.0, float(idle_timeout_seconds))
        self._session_factory = session_factory

        self._lock = threading.Lock()
        self._session: Any = None
        self._tokenizer: CharVocabTokenizer | None = None
        self._loaded_dir: Path | None = None
        self._active_providers: list[str] = []
        self._assist_means: dict[str, np.ndarray] = {}
        self._last_used_at: float = 0.0
        self._last_degraded_reason: Literal["missing_model", "load_error", "inference_error"] | None = (
            None
        )

    @property
    def is_loaded(self) -> bool:
        """Return whether a DeBERTa ONNX session is currently loaded in RAM/VRAM."""
        return self._session is not None

    @property
    def active_providers(self) -> list[str]:
        """Return active ONNX Runtime execution providers."""
        return list(self._active_providers)

    @property
    def last_degraded_reason(
        self,
    ) -> Literal["missing_model", "load_error", "inference_error"] | None:
        """Return the last reason DeBERTa Soul Engine degraded, or None when healthy."""
        with self._lock:
            return self._last_degraded_reason

    def configure_dir(
        self,
        external_dir: str | Path | None = None,
        *,
        managed_dir: Path | None = None,
        bundled_dir: Path | None = None,
    ) -> None:
        """Update configured DeBERTa directories and unload if the resolved path changed."""
        clean_ext = str(external_dir).strip() if external_dir is not None else ""
        next_ext = clean_ext or None
        with self._lock:
            self._external_dir = next_ext
            if managed_dir is not None:
                self._managed_dir = managed_dir
            if bundled_dir is not None:
                self._bundled_dir = bundled_dir
            try:
                resolved, _ = resolve_deberta_model_dir(
                    self._external_dir,
                    managed_dir=self._managed_dir,
                    bundled_dir=self._bundled_dir,
                )
            except ValueError:
                resolved = None
            if self._loaded_dir is not None and resolved != self._loaded_dir:
                self._unload_locked()

    def _unload_locked(self) -> None:
        self._session = None
        self._tokenizer = None
        self._loaded_dir = None
        self._active_providers = []
        self._assist_means.clear()
        self._last_used_at = 0.0

    def unload(self) -> None:
        """Release DeBERTa ONNX session and cached emotion assist vectors."""
        with self._lock:
            self._unload_locked()

    def evict_if_idle(self, *, now: float | None = None) -> bool:
        """Evict DeBERTa ONNX session if idle longer than `idle_timeout_seconds`."""
        current = time.monotonic() if now is None else now
        with self._lock:
            if self._session is None or self._idle_timeout_seconds <= 0.0:
                return False
            if current - self._last_used_at >= self._idle_timeout_seconds:
                self._unload_locked()
                return True
            return False

    def inspect_status(
        self,
        external_dir: str | Path | None = None,
        *,
        managed_dir: Path | None = None,
        bundled_dir: Path | None = None,
    ) -> tuple[bool, Literal["external", "managed", "bundled", "missing"], float, list[str]]:
        """Inspect DeBERTa availability without exposing host filesystem paths."""
        ext = external_dir if external_dir is not None else self._external_dir
        mgd = managed_dir if managed_dir is not None else self._managed_dir
        bnd = bundled_dir if bundled_dir is not None else self._bundled_dir
        try:
            resolved, source_kind = resolve_deberta_model_dir(
                ext, managed_dir=mgd, bundled_dir=bnd
            )
        except ValueError:
            return False, "missing", 0.0, _select_bert_providers()
        if resolved is None:
            return False, "missing", 0.0, _select_bert_providers()
        size_mb = round((resolved / DEBERTA_ONNX_MODEL_FILENAME).stat().st_size / (1024 * 1024), 2)
        providers = self._active_providers if self._active_providers else _select_bert_providers()
        return True, source_kind, size_mb, providers

    def is_available(self) -> bool:
        """Return True if DeBERTa ONNX files are present on disk."""
        ready, _, _, _ = self.inspect_status()
        return ready

    def _ensure_loaded_locked(self) -> bool:
        try:
            resolved_dir, _ = resolve_deberta_model_dir(
                self._external_dir,
                managed_dir=self._managed_dir,
                bundled_dir=self._bundled_dir,
            )
        except ValueError:
            self._last_degraded_reason = "missing_model"
            return False
        if resolved_dir is None:
            self._last_degraded_reason = "missing_model"
            return False

        if self._session is not None and self._loaded_dir == resolved_dir:
            self._last_used_at = time.monotonic()
            return True

        self._unload_locked()
        model_path = resolved_dir / DEBERTA_ONNX_MODEL_FILENAME
        vocab_path = resolved_dir / DEBERTA_ONNX_VOCAB_FILENAME
        try:
            self._tokenizer = CharVocabTokenizer(vocab_path)

            providers = _select_bert_providers()
            if self._session_factory is not None:
                session = self._session_factory(model_path, providers)
                active = (
                    list(session.get_providers())
                    if hasattr(session, "get_providers")
                    else list(providers)
                )
            else:
                try:
                    session, active = _create_deberta_session(model_path, providers)
                except (RuntimeError, ValueError, OSError) as exc:
                    if "DmlExecutionProvider" in providers:
                        logger.warning(
                            "DirectML init failed for DeBERTa ONNX; falling back to CPUExecutionProvider: %s",
                            exc,
                        )
                        session, active = _create_deberta_session(
                            model_path, ["CPUExecutionProvider"]
                        )
                    else:
                        raise
        except Exception:
            self._last_degraded_reason = "load_error"
            raise

        self._session = session
        self._loaded_dir = resolved_dir
        self._active_providers = active
        self._last_used_at = time.monotonic()
        return True

    def _run_bert_tokens_locked(self, token_ids: list[int]) -> np.ndarray:
        assert self._session is not None
        assert self._loaded_dir is not None

        ids_arr = np.array([token_ids], dtype=np.int64)
        mask_arr = np.ones_like(ids_arr, dtype=np.int64)
        type_arr = np.zeros_like(ids_arr, dtype=np.int64)
        raw_feeds: dict[str, np.ndarray] = {
            "input_ids": ids_arr,
            "attention_mask": mask_arr,
            "token_type_ids": type_arr,
        }
        input_names = {
            getattr(inp, "name", "")
            for inp in (
                self._session.get_inputs() if hasattr(self._session, "get_inputs") else []
            )
        }
        feeds = (
            {k: v for k, v in raw_feeds.items() if k in input_names}
            if input_names
            else raw_feeds
        )

        try:
            outputs = self._session.run(None, feeds)
        except (RuntimeError, ValueError, OSError) as exc:
            if "DmlExecutionProvider" in self._active_providers:
                logger.warning(
                    "DirectML FP16 inference failed for DeBERTa ONNX; falling back to CPUExecutionProvider: %s",
                    exc,
                )
                model_path = self._loaded_dir / DEBERTA_ONNX_MODEL_FILENAME
                if self._session_factory is not None:
                    self._session = self._session_factory(model_path, ["CPUExecutionProvider"])
                    self._active_providers = ["CPUExecutionProvider"]
                else:
                    self._session, self._active_providers = _create_deberta_session(
                        model_path, ["CPUExecutionProvider"]
                    )
                self._assist_means.clear()
                outputs = self._session.run(None, feeds)
            else:
                raise

        hidden = np.asarray(outputs[0], dtype=np.float32)
        if hidden.ndim == 3:
            hidden = hidden[0]
        return np.ascontiguousarray(hidden, dtype=np.float32)

    def _get_assist_mean_locked(self, emotion: str) -> np.ndarray | None:
        clean_emotion = normalize_emotion(emotion)
        assist_text = ONNX_EMOTION_ASSIST_TEXTS.get(clean_emotion, "")
        if not assist_text:
            return None
        cached = self._assist_means.get(clean_emotion)
        if cached is not None:
            return cached
        assert self._tokenizer is not None
        norm_assist = normalize_jp_text(assist_text)
        if not norm_assist:
            return None
        token_ids = self._tokenizer.encode(norm_assist)
        hidden = self._run_bert_tokens_locked(token_ids)
        if hidden.shape[0] == 0:
            return None
        mean_vec = np.ascontiguousarray(hidden.mean(axis=0), dtype=np.float32)
        self._assist_means[clean_emotion] = mean_vec
        return mean_vec

    def extract_ja_bert(
        self,
        clean_text: str,
        word2ph: Sequence[int],
        *,
        emotion: str = "neutral",
        assist_weight: float = 0.0,
        add_blank: bool = True,
    ) -> np.ndarray | None:
        """Compute `(1, 1024, T_ph)` float32 `ja_bert` tensor, or `None` if unavailable."""
        if not clean_text or not word2ph:
            return None
        with self._lock:
            try:
                loaded = self._ensure_loaded_locked()
            except (RuntimeError, ValueError, OSError, ImportError) as exc:
                logger.warning("Failed to load DeBERTa ONNX session: %s", exc)
                self._last_degraded_reason = "load_error"
                return None
            if not loaded or self._tokenizer is None:
                if self._last_degraded_reason is None:
                    self._last_degraded_reason = "missing_model"
                return None

            token_ids = self._tokenizer.encode(clean_text)
            try:
                hidden = self._run_bert_tokens_locked(token_ids)
            except (RuntimeError, ValueError, OSError) as exc:
                logger.warning("DeBERTa ONNX inference failed; falling back to zeros: %s", exc)
                self._last_degraded_reason = "inference_error"
                return None

            n_tok = int(hidden.shape[0])
            if n_tok <= 0:
                self._last_degraded_reason = "inference_error"
                return None

            w2p = [int(v) for v in word2ph]
            if len(w2p) != n_tok:
                w2p = _distribute_phone(max(n_tok, sum(w2p)), n_tok)

            if add_blank:
                w2p_eff = [c * 2 for c in w2p]
                w2p_eff[0] += 1
            else:
                w2p_eff = w2p

            clamped_assist_w = max(0.0, min(0.6, float(assist_weight)))
            if clamped_assist_w > 0.0:
                assist_mean = self._get_assist_mean_locked(emotion)
                if assist_mean is not None and assist_mean.shape[0] == hidden.shape[1]:
                    hidden = (1.0 - clamped_assist_w) * hidden + clamped_assist_w * assist_mean[
                        None, :
                    ]

            repeated = np.repeat(hidden, w2p_eff, axis=0)
            ja_bert = np.ascontiguousarray(repeated.T[None, :, :], dtype=np.float32)
            self._last_used_at = time.monotonic()
            self._last_degraded_reason = None
            return ja_bert


def _sha256_file(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as fh:
        while True:
            chunk = fh.read(1024 * 1024)
            if not chunk:
                break
            digest.update(chunk)
    return digest.hexdigest().lower()


class OnnxDebertaDownloader:
    """Async 1-click downloader for shared DeBERTa-v2-large JP ONNX (SHA-256 + SSRF safe)."""

    def __init__(
        self,
        *,
        managed_dir: Path | None = None,
        transport: httpx.AsyncBaseTransport | None = None,
        min_free_bytes: int = DEBERTA_MIN_FREE_DISK_BYTES,
        on_download_complete: Callable[[Path], None] | None = None,
    ) -> None:
        self._default_managed_dir = managed_dir
        self._transport = transport
        self._min_free_bytes = min_free_bytes
        self._on_download_complete = on_download_complete
        self._lock = asyncio.Lock()
        self._task: asyncio.Task[None] | None = None
        self._status = OnnxBertStatus()
        self._part_paths: list[Path] = []
        self._active_target_dir: Path | None = None

    def get_status(
        self,
        *,
        external_dir: str | Path | None = None,
        managed_dir: Path | None = None,
        bundled_dir: Path | None = None,
    ) -> OnnxBertStatus:
        """Return sanitized DeBERTa status combining active download state & disk readiness."""
        eff_managed = managed_dir if managed_dir is not None else self._default_managed_dir
        clean_ext = str(external_dir).strip() if external_dir is not None else ""
        eff_external: str | Path | None = (
            external_dir
            if clean_ext
            else (
                self._active_target_dir
                if self._active_target_dir is not None and self._active_target_dir != eff_managed
                else None
            )
        )
        try:
            resolved, source_kind = resolve_deberta_model_dir(
                eff_external, managed_dir=eff_managed, bundled_dir=bundled_dir
            )
        except ValueError:
            resolved, source_kind = None, "missing"

        ready = resolved is not None
        size_mb = (
            round((resolved / DEBERTA_ONNX_MODEL_FILENAME).stat().st_size / (1024 * 1024), 2)
            if resolved is not None
            else 0.0
        )
        providers = _select_bert_providers()

        if self._task is not None and not self._task.done():
            return self._status.model_copy(
                update={
                    "ready": ready,
                    "source_kind": source_kind,
                    "model_size_mb": size_mb,
                    "active_providers": providers,
                }
            )

        if ready and self._status.state in ("idle", "completed"):
            if source_kind == "external":
                msg = "Bộ não ngữ điệu DeBERTa ONNX đã sẵn sàng (thư mục ngoài)."
            elif source_kind == "bundled":
                msg = "Bộ não ngữ điệu DeBERTa ONNX đã sẵn sàng (tích hợp sẵn)."
            else:
                msg = "Bộ não ngữ điệu DeBERTa ONNX đã sẵn sàng (dùng chung)."
            return OnnxBertStatus(
                ready=True,
                source_kind=source_kind,
                state="completed" if self._status.state == "completed" else "idle",
                progress_percent=100.0 if self._status.state == "completed" else 0.0,
                model_size_mb=size_mb,
                active_providers=providers,
                message=msg,
            )

        return self._status.model_copy(
            update={
                "ready": ready,
                "source_kind": source_kind,
                "model_size_mb": size_mb,
                "active_providers": providers,
                "message": self._status.message
                or ("Chưa tải bộ não ngữ điệu DeBERTa ONNX (~623 MB)."),
            }
        )

    def _resolve_target_dir(self, target_dir: str | None) -> Path:
        if target_dir is not None and target_dir.strip():
            clean = target_dir.strip()
            if "\x00" in clean:
                raise OnnxVoiceInstallerError(
                    "invalid_target_dir", "Thư mục lưu DeBERTa ONNX không hợp lệ."
                )
            return Path(clean).expanduser().resolve()
        return (
            self._default_managed_dir
            if self._default_managed_dir is not None
            else default_managed_deberta_dir()
        )

    async def start_download(self, target_dir: str | None = None) -> OnnxBertStatus:
        """Start background download of `vocab.txt` + `model_fp16.onnx` with lock protection."""
        async with self._lock:
            if self._task is not None and not self._task.done():
                return self.get_status()

            dest_dir = self._resolve_target_dir(target_dir)
            self._active_target_dir = dest_dir
            if _has_deberta_files(dest_dir):
                self._status = OnnxBertStatus(
                    ready=True,
                    source_kind="managed",
                    state="completed",
                    progress_percent=100.0,
                    message="Bộ não ngữ điệu DeBERTa ONNX đã có sẵn.",
                )
                return self.get_status(managed_dir=dest_dir)

            dest_dir.mkdir(parents=True, exist_ok=True)
            disk_usage = shutil.disk_usage(dest_dir)
            if disk_usage.free < self._min_free_bytes:
                raise OnnxVoiceInstallerError(
                    "insufficient_disk_space",
                    "Không đủ dung lượng ổ đĩa trống (cần tối thiểu 800 MB để tải DeBERTa ONNX).",
                    status_code=507,
                )

            self._status = OnnxBertStatus(
                ready=False,
                source_kind="missing",
                state="downloading",
                progress_percent=0.0,
                message="Đang kết nối tải bộ não ngữ điệu DeBERTa ONNX...",
            )
            self._task = asyncio.create_task(self._run_download(dest_dir))
            return self.get_status(managed_dir=dest_dir)

    def _cleanup_parts(self) -> None:
        for p in self._part_paths:
            with contextlib.suppress(OSError):
                p.unlink(missing_ok=True)
        self._part_paths.clear()

    async def cancel_download(self) -> OnnxBertStatus:
        """Cancel in-flight DeBERTa download and clean `.part` temporary files."""
        task = self._task
        if task is not None and not task.done():
            task.cancel()
            with contextlib.suppress(asyncio.CancelledError, Exception):
                await task
        self._cleanup_parts()
        self._status = OnnxBertStatus(
            ready=False,
            source_kind="missing",
            state="cancelled",
            progress_percent=0.0,
            message="Đã hủy tải bộ não ngữ điệu DeBERTa ONNX.",
        )
        return self.get_status()

    async def shutdown(self) -> None:
        """Cancel any active download task cleanly on app shutdown."""
        task = self._task
        if task is not None and not task.done():
            task.cancel()
            with contextlib.suppress(asyncio.CancelledError, Exception):
                await task
        self._cleanup_parts()

    async def _download_single_file(
        self,
        client: httpx.AsyncClient,
        *,
        url: str,
        dest_path: Path,
        expected_sha256: str,
        base_downloaded: int,
        known_total: int,
    ) -> int:
        part_path = dest_path.with_name(f"{dest_path.name}.part")
        self._part_paths.append(part_path)

        existing_bytes = part_path.stat().st_size if part_path.is_file() else 0
        current_url = validate_catalog_download_url(url)

        for _hop in range(_MAX_DOWNLOAD_REDIRECTS + 1):
            headers: dict[str, str] = {}
            if existing_bytes > 0:
                headers["Range"] = f"bytes={existing_bytes}-"

            async with client.stream("GET", current_url, headers=headers) as resp:
                if resp.status_code in (301, 302, 303, 307, 308):
                    location = resp.headers.get("Location") or resp.headers.get("location")
                    if not location:
                        raise OnnxVoiceInstallerError(
                            "download_failed", "Máy chủ chuyển hướng không hợp lệ."
                        )
                    next_url = urljoin(current_url, location)
                    current_url = validate_catalog_download_url(next_url)
                    continue

                if resp.status_code not in (200, 206):
                    raise OnnxVoiceInstallerError(
                        "download_failed",
                        f"Máy chủ tải trả về mã lỗi HTTP {resp.status_code}.",
                    )

                mode = "ab" if (resp.status_code == 206 and existing_bytes > 0) else "wb"
                if mode == "wb":
                    existing_bytes = 0

                content_len_raw = resp.headers.get("Content-Length") or resp.headers.get(
                    "content-length"
                )
                file_total = (
                    int(content_len_raw) + existing_bytes
                    if content_len_raw and content_len_raw.isdigit()
                    else 0
                )
                eff_total = max(known_total, base_downloaded + file_total)
                downloaded_here = existing_bytes

                with part_path.open(mode) as fh:
                    async for chunk in resp.aiter_bytes(chunk_size=1024 * 256):
                        if not chunk:
                            continue
                        fh.write(chunk)
                        downloaded_here += len(chunk)
                        total_so_far = base_downloaded + downloaded_here
                        pct = (
                            round(min(99.0, (total_so_far / eff_total) * 100.0), 1)
                            if eff_total > 0
                            else 0.0
                        )
                        self._status = OnnxBertStatus(
                            ready=False,
                            source_kind="missing",
                            state="downloading",
                            progress_percent=pct,
                            downloaded_bytes=total_so_far,
                            total_bytes=eff_total,
                            message="Đang tải bộ não ngữ điệu DeBERTa ONNX...",
                        )

                self._status = self._status.model_copy(
                    update={
                        "state": "verifying",
                        "message": f"Đang kiểm tra toàn vẹn SHA-256 ({dest_path.name})...",
                    }
                )
                actual_sha = await asyncio.to_thread(_sha256_file, part_path)
                if actual_sha != expected_sha256.lower():
                    raise OnnxVoiceInstallerError(
                        "sha256_mismatch",
                        f"Kiểm tra toàn vẹn SHA-256 thất bại cho {dest_path.name}.",
                    )
                os.replace(part_path, dest_path)
                return downloaded_here

        raise OnnxVoiceInstallerError(
            "download_failed",
            "Quá số lần chuyển hướng tối đa khi tải bộ não DeBERTa ONNX.",
        )

    async def _run_download(self, dest_dir: Path) -> None:
        vocab_path = dest_dir / DEBERTA_ONNX_VOCAB_FILENAME
        model_path = dest_dir / DEBERTA_ONNX_MODEL_FILENAME
        try:
            async with httpx.AsyncClient(
                follow_redirects=False,
                timeout=httpx.Timeout(connect=20.0, read=120.0, write=20.0, pool=20.0),
                transport=self._transport,
            ) as client:
                vocab_bytes = await self._download_single_file(
                    client,
                    url=DEBERTA_ONNX_VOCAB_URL,
                    dest_path=vocab_path,
                    expected_sha256=DEBERTA_ONNX_VOCAB_SHA256,
                    base_downloaded=0,
                    known_total=0,
                )
                model_bytes = await self._download_single_file(
                    client,
                    url=DEBERTA_ONNX_MODEL_URL,
                    dest_path=model_path,
                    expected_sha256=DEBERTA_ONNX_MODEL_SHA256,
                    base_downloaded=vocab_bytes,
                    known_total=vocab_bytes,
                )

            total_bytes = vocab_bytes + model_bytes
            self._part_paths.clear()
            self._status = OnnxBertStatus(
                ready=True,
                source_kind="managed",
                state="completed",
                progress_percent=100.0,
                downloaded_bytes=total_bytes,
                total_bytes=total_bytes,
                model_size_mb=round(model_path.stat().st_size / (1024 * 1024), 2),
                active_providers=_select_bert_providers(),
                message="Đã tải và xác minh bộ não ngữ điệu DeBERTa ONNX thành công.",
            )
            if self._on_download_complete is not None:
                with contextlib.suppress(Exception):
                    self._on_download_complete(dest_dir)
        except asyncio.CancelledError:
            self._cleanup_parts()
            self._status = OnnxBertStatus(
                ready=False,
                source_kind="missing",
                state="cancelled",
                progress_percent=0.0,
                message="Đã hủy tải bộ não ngữ điệu DeBERTa ONNX.",
            )
            raise
        except (OnnxVoiceInstallerError, httpx.HTTPError, OSError, ValueError) as exc:
            self._cleanup_parts()
            raw_msg = exc.message if isinstance(exc, OnnxVoiceInstallerError) else str(exc)
            safe_msg = sanitize_installer_error(raw_msg, dest_dir, dest_dir.parent)
            self._status = OnnxBertStatus(
                ready=False,
                source_kind="missing",
                state="failed",
                progress_percent=0.0,
                error=safe_msg,
                message=safe_msg or "Tải bộ não ngữ điệu DeBERTa ONNX thất bại.",
            )
        finally:
            self._task = None
