"""Custom anime sprite import, IS-Net background removal, and auto-discover service.

Milestone M3 — Task 3.2:
Reuses the Phase 0.5A pipeline (`ImageSanitizer`, `ISNetDirectMLProvider`,
`ISNetONNXProvider`, `MockBackgroundRemovalProvider`, `SpriteNormalizer`,
`SafeDownloader`, `CQSQualityGate`) to convert user-uploaded or discovered anime
images into normalized 1024x1536 transparent WebP assets stored in `CustomAssetStore`.
"""

from __future__ import annotations

import asyncio
import json
import logging
from collections.abc import Awaitable, Callable
from io import BytesIO
from pathlib import Path
from typing import Any, Literal
from urllib.parse import quote_plus

from PIL import Image
from pydantic import BaseModel

from app.domain.character import AssetDefinition, CharacterManifest
from app.domain.pipeline import BackgroundRemovalProvider
from app.pipeline.background.isnet_directml_provider import ISNetDirectMLProvider
from app.pipeline.background.isnet_provider import ISNetONNXProvider
from app.pipeline.background.mock_provider import MockBackgroundRemovalProvider
from app.pipeline.config import PipelineConfig, pipeline_config
from app.pipeline.processing.normalizer import SpriteNormalizer
from app.pipeline.quality.cqs_gate import CQSQualityGate
from app.pipeline.security.safe_downloader import SafeDownloader, SafeDownloaderError
from app.pipeline.security.sanitizer import (
    ImageSanitizationError,
    ImageSanitizer,
    SecurityViolationError,
)
from app.pipeline.security.ssrf_guard import SSRFSecurityError
from app.storage.custom_asset_store import CustomAssetStore

logger = logging.getLogger(__name__)

VALID_IMPORT_EMOTIONS: frozenset[str] = frozenset(
    {"neutral", "happy", "shy", "pout", "comforting"}
)
MAX_IMPORT_IMAGE_BYTES = 15 * 1024 * 1024  # 15 MB hard cap

BgRemovalEngine = Literal["isnet_directml", "isnet_cpu", "heuristic_fallback", "skipped"]

_EMOTION_BOORU_TAGS: dict[str, str] = {
    "neutral": "looking_at_viewer",
    "happy": "smile",
    "shy": "blush",
    "pout": "pout",
    "comforting": "smile",
}

_CHARACTER_BOORU_TAGS: dict[str, str] = {
    "miku_nakano": "nakano_miku",
    "sora_kurosaki": "blue_hair school_uniform",
}

BOOTSTRAP_EMOTION_ORDER: tuple[str, ...] = (
    "neutral",
    "happy",
    "shy",
    "pout",
    "comforting",
)

AutoBootstrapStatus = Literal["started", "already_running", "already_complete"]


class CustomAssetImportError(Exception):
    """Structured error raised during custom asset import or auto-discovery."""

    def __init__(self, code: str, message: str, status_code: int = 400) -> None:
        super().__init__(message)
        self.code = code
        self.message = message
        self.status_code = status_code


class CustomAssetImportResult(BaseModel):
    """Normalized outcome of importing or auto-discovering a custom character asset."""

    asset: AssetDefinition
    bg_removal_engine: BgRemovalEngine
    width: int
    height: int


def _has_isnet_model_file(config: PipelineConfig) -> bool:
    """Check primary and fallback model locations matching ISNet*Provider._resolve_model_path."""
    candidates = (
        config.isnet_anime_model_path,
        Path("data/models/isnetis.onnx"),
        Path("data/models/isnet-anime.onnx"),
    )
    return any(path.is_file() for path in candidates)


def _select_bg_provider(
    config: PipelineConfig,
) -> tuple[BackgroundRemovalProvider, Literal["isnet_directml", "isnet_cpu", "heuristic_fallback"]]:
    """Select the best available background removal provider without crashing if weights are absent."""
    if not _has_isnet_model_file(config):
        return MockBackgroundRemovalProvider(), "heuristic_fallback"

    try:
        import onnxruntime as ort

        available = ort.get_available_providers()
        if "DmlExecutionProvider" in available:
            return ISNetDirectMLProvider(config=config), "isnet_directml"
    except (ImportError, RuntimeError, OSError) as exc:
        logger.debug("DirectML probe fell back to CPU/mock: %s", exc)

    return ISNetONNXProvider(config=config), "isnet_cpu"


def _resolve_target_state(base_manifest: CharacterManifest, emotion: str) -> str:
    """Match the core asset's state for `emotion`, defaulting cleanly."""
    for asset in base_manifest.assets:
        if asset.emotion == emotion and asset.is_core:
            return asset.state
    return "idle" if emotion == "neutral" else "speaking"


def _encode_webp_bytes(img: Image.Image) -> bytes:
    """Encode RGBA PIL Image as clean WebP bytes in RAM."""
    buf = BytesIO()
    img.convert("RGBA").save(buf, format="WEBP", quality=92, method=4)
    return buf.getvalue()


def _decode_rgba_bytes(image_bytes: bytes) -> Image.Image:
    """Decode matted PNG/WebP bytes into a fresh RGBA PIL Image."""
    with Image.open(BytesIO(image_bytes)) as img:
        img.load()
        return img.convert("RGBA")


async def import_custom_anime_asset(
    raw_bytes: bytes,
    *,
    character_id: str,
    emotion: str,
    base_manifest: CharacterManifest,
    remove_background: bool = True,
    custom_store: CustomAssetStore | None = None,
    config: PipelineConfig | None = None,
    bg_provider: BackgroundRemovalProvider | None = None,
    bg_engine_override: BgRemovalEngine | None = None,
    extra_tags: list[str] | None = None,
) -> CustomAssetImportResult:
    """Sanitize, optionally AI-mat, normalize to 1024x1536 WebP, and persist a custom sprite."""
    normalized_emotion = emotion.strip().lower()
    if normalized_emotion not in VALID_IMPORT_EMOTIONS:
        raise CustomAssetImportError(
            "invalid_emotion",
            f"Cảm xúc '{emotion}' không hợp lệ. Hỗ trợ: {', '.join(sorted(VALID_IMPORT_EMOTIONS))}.",
            status_code=422,
        )

    cfg = config if config is not None else pipeline_config
    sanitizer = ImageSanitizer(max_pixels=cfg.max_image_pixels)

    try:
        if len(raw_bytes) > MAX_IMPORT_IMAGE_BYTES:
            raise SecurityViolationError(
                f"Kích thước ảnh ({len(raw_bytes)} bytes) vượt quá giới hạn 15 MB."
            )
        clean_img = await asyncio.to_thread(sanitizer.sanitize_image, raw_bytes)
    except SecurityViolationError as exc:
        status_code = 413 if "vượt quá" in str(exc).lower() or "size" in str(exc).lower() else 400
        raise CustomAssetImportError("image_security_violation", str(exc), status_code) from exc
    except ImageSanitizationError as exc:
        raise CustomAssetImportError("invalid_image", str(exc), 400) from exc

    used_engine: BgRemovalEngine = "skipped"
    working_img = clean_img

    if remove_background:
        owns_provider = bg_provider is None
        if bg_provider is not None:
            provider = bg_provider
            used_engine = bg_engine_override or "heuristic_fallback"
        else:
            provider, used_engine = _select_bg_provider(cfg)

        clean_png_bytes = await asyncio.to_thread(sanitizer.to_png_bytes, clean_img)
        try:
            matted_bytes, _meta = await asyncio.wait_for(
                provider.remove_background(clean_png_bytes),
                timeout=45.0,
            )
            working_img = await asyncio.to_thread(_decode_rgba_bytes, matted_bytes)
        except (RuntimeError, OSError, TimeoutError, ValueError) as exc:
            logger.warning(
                "Background removal engine '%s' failed; falling back to heuristic matting: %s",
                used_engine,
                exc,
            )
            fallback_provider = MockBackgroundRemovalProvider()
            fallback_bytes, _meta = await fallback_provider.remove_background(clean_png_bytes)
            working_img = await asyncio.to_thread(_decode_rgba_bytes, fallback_bytes)
            used_engine = "heuristic_fallback"
        finally:
            if owns_provider:
                try:
                    await asyncio.to_thread(provider.release)
                except (RuntimeError, OSError) as release_exc:
                    logger.debug("Ignoring error releasing bg provider: %s", release_exc)

    normalizer = SpriteNormalizer(
        canvas_width=cfg.target_canvas_width,
        canvas_height=cfg.target_canvas_height,
    )
    normalized_img, alignment = await asyncio.to_thread(normalizer.normalize, working_img)
    webp_bytes = await asyncio.to_thread(_encode_webp_bytes, normalized_img)

    store = custom_store if custom_store is not None else CustomAssetStore()
    target_state = _resolve_target_state(base_manifest, normalized_emotion)
    saved_asset = await asyncio.to_thread(
        store.save_custom_asset,
        character_id,
        normalized_emotion,
        webp_bytes,
        state=target_state,
        outfit=base_manifest.default_outfit,
        width=normalized_img.width,
        height=normalized_img.height,
        alignment=alignment,
        tags=extra_tags,
    )

    return CustomAssetImportResult(
        asset=saved_asset,
        bg_removal_engine=used_engine,
        width=normalized_img.width,
        height=normalized_img.height,
    )


async def auto_discover_anime_asset(
    *,
    character_id: str,
    emotion: str,
    base_manifest: CharacterManifest,
    remove_background: bool = True,
    custom_store: CustomAssetStore | None = None,
    config: PipelineConfig | None = None,
    downloader: SafeDownloader | None = None,
    bg_provider: BackgroundRemovalProvider | None = None,
    bg_engine_override: BgRemovalEngine | None = None,
) -> CustomAssetImportResult:
    """Discover a safe anime sprite candidate via Safebooru, quality-gate it, and import it."""
    normalized_emotion = emotion.strip().lower()
    if normalized_emotion not in VALID_IMPORT_EMOTIONS:
        raise CustomAssetImportError(
            "invalid_emotion",
            f"Cảm xúc '{emotion}' không hợp lệ.",
            status_code=422,
        )

    cfg = config if config is not None else pipeline_config
    safe_dl = downloader if downloader is not None else SafeDownloader(max_size_bytes=MAX_IMPORT_IMAGE_BYTES)
    char_tag = _CHARACTER_BOORU_TAGS.get(character_id, character_id)
    emotion_tag = _EMOTION_BOORU_TAGS.get(normalized_emotion, "looking_at_viewer")
    tags_query = quote_plus(f"{char_tag} solo {emotion_tag} rating:general")
    search_url = (
        f"https://safebooru.org/index.php?page=dapi&s=post&q=index&json=1&limit=5&tags={tags_query}"
    )

    try:
        raw_index = await safe_dl.download(search_url)
        posts = json.loads(raw_index.decode("utf-8"))
    except (SafeDownloaderError, SSRFSecurityError, json.JSONDecodeError, UnicodeDecodeError) as exc:
        raise CustomAssetImportError(
            "auto_discover_network_error",
            f"Không thể tìm ảnh biểu cảm từ nguồn trực tuyến: {exc}",
            status_code=502,
        ) from exc

    if not isinstance(posts, list) or not posts:
        raise CustomAssetImportError(
            "no_candidates_found",
            f"Không tìm thấy ảnh phù hợp cho '{character_id}' ({normalized_emotion}).",
            status_code=404,
        )

    sanitizer = ImageSanitizer(max_pixels=cfg.max_image_pixels)
    quality_gate = CQSQualityGate(cfg)

    last_reason = "Không có ứng viên nào đạt chuẩn chất lượng."
    for post in posts[:3]:
        if not isinstance(post, dict):
            continue
        file_url = post.get("file_url") or post.get("sample_url")
        if not isinstance(file_url, str) or not file_url.startswith("https://"):
            continue
        try:
            image_bytes = await safe_dl.download(file_url)
            clean_img = await asyncio.to_thread(sanitizer.sanitize_image, image_bytes)
            qa_result = await asyncio.to_thread(quality_gate.evaluate, clean_img)
            if not qa_result.passed:
                last_reason = qa_result.rejection_reason or last_reason
                continue

            return await import_custom_anime_asset(
                image_bytes,
                character_id=character_id,
                emotion=normalized_emotion,
                base_manifest=base_manifest,
                remove_background=remove_background,
                custom_store=custom_store,
                config=cfg,
                bg_provider=bg_provider,
                bg_engine_override=bg_engine_override,
                extra_tags=["auto_discovered"],
            )
        except (SafeDownloaderError, SSRFSecurityError, CustomAssetImportError) as exc:
            last_reason = str(exc)
            continue

    raise CustomAssetImportError(
        "auto_discover_quality_rejected",
        f"Không thể nạp ảnh tự tìm cho '{normalized_emotion}': {last_reason}",
        status_code=422,
    )


class AutoBootstrapPlan(BaseModel):
    """Summary returned when starting or checking background sprite auto-bootstrap."""

    character_id: str
    status: AutoBootstrapStatus
    started: bool
    missing_emotions: list[str]
    existing_custom_emotions: list[str]


class CharacterAssetBootstrapManager:
    """Idempotent per-character background worker that auto-discovers missing anime sprites."""

    def __init__(self) -> None:
        self._locks: dict[str, asyncio.Lock] = {}
        self._tasks: dict[str, asyncio.Task[None]] = {}

    def _lock_for(self, character_id: str) -> asyncio.Lock:
        lock = self._locks.get(character_id)
        if lock is None:
            lock = asyncio.Lock()
            self._locks[character_id] = lock
        return lock

    async def start_bootstrap(
        self,
        *,
        character_id: str,
        base_manifest: CharacterManifest,
        remove_background: bool = True,
        custom_store: CustomAssetStore | None = None,
        on_asset_ready: Callable[[str, CustomAssetImportResult], Awaitable[None]] | None = None,
        discover_fn: Callable[..., Awaitable[CustomAssetImportResult]] = auto_discover_anime_asset,
        discover_kwargs: dict[str, Any] | None = None,
    ) -> AutoBootstrapPlan:
        """Start background discovery for missing emotions in priority order (`neutral` first)."""
        store = custom_store if custom_store is not None else CustomAssetStore()
        async with self._lock_for(character_id):
            existing_assets = await asyncio.to_thread(store.load_custom_assets, character_id)
            existing_emotions = sorted(
                {
                    asset.emotion
                    for asset in existing_assets
                    if asset.status == "ready" and asset.emotion in VALID_IMPORT_EMOTIONS
                }
            )
            missing = [e for e in BOOTSTRAP_EMOTION_ORDER if e not in existing_emotions]
            if not missing:
                return AutoBootstrapPlan(
                    character_id=character_id,
                    status="already_complete",
                    started=False,
                    missing_emotions=[],
                    existing_custom_emotions=existing_emotions,
                )

            existing_task = self._tasks.get(character_id)
            if existing_task is not None and not existing_task.done():
                return AutoBootstrapPlan(
                    character_id=character_id,
                    status="already_running",
                    started=False,
                    missing_emotions=missing,
                    existing_custom_emotions=existing_emotions,
                )

            task = asyncio.create_task(
                self._run_loop(
                    character_id=character_id,
                    missing_emotions=missing,
                    base_manifest=base_manifest,
                    remove_background=remove_background,
                    store=store,
                    on_asset_ready=on_asset_ready,
                    discover_fn=discover_fn,
                    discover_kwargs=discover_kwargs or {},
                )
            )
            self._tasks[character_id] = task
            return AutoBootstrapPlan(
                character_id=character_id,
                status="started",
                started=True,
                missing_emotions=missing,
                existing_custom_emotions=existing_emotions,
            )

    async def _run_loop(
        self,
        *,
        character_id: str,
        missing_emotions: list[str],
        base_manifest: CharacterManifest,
        remove_background: bool,
        store: CustomAssetStore,
        on_asset_ready: Callable[[str, CustomAssetImportResult], Awaitable[None]] | None,
        discover_fn: Callable[..., Awaitable[CustomAssetImportResult]],
        discover_kwargs: dict[str, Any],
    ) -> None:
        current_task = asyncio.current_task()
        try:
            for emotion in missing_emotions:
                latest_assets = await asyncio.to_thread(store.load_custom_assets, character_id)
                if any(a.emotion == emotion and a.status == "ready" for a in latest_assets):
                    continue

                try:
                    result = await discover_fn(
                        character_id=character_id,
                        emotion=emotion,
                        base_manifest=base_manifest,
                        remove_background=remove_background,
                        custom_store=store,
                        **discover_kwargs,
                    )
                except (CustomAssetImportError, OSError, RuntimeError, ValueError, TimeoutError) as exc:
                    logger.warning(
                        "Auto-bootstrap skipped '%s/%s' (keeping fallback sprite): %s",
                        character_id,
                        emotion,
                        exc,
                    )
                    continue

                if on_asset_ready is not None:
                    try:
                        await on_asset_ready(character_id, result)
                    except (RuntimeError, OSError, ValueError) as cb_exc:
                        logger.warning(
                            "Auto-bootstrap callback failed for '%s/%s': %s",
                            character_id,
                            emotion,
                            cb_exc,
                        )
        except asyncio.CancelledError:
            logger.debug("Auto-bootstrap task cancelled for '%s'.", character_id)
            raise
        finally:
            if self._tasks.get(character_id) is current_task:
                self._tasks.pop(character_id, None)

    async def wait_for_character(self, character_id: str) -> None:
        """Await any active bootstrap task for `character_id` (primarily for tests)."""
        task = self._tasks.get(character_id)
        if task is not None:
            await task

    async def shutdown(self) -> None:
        """Cancel and drain all active background bootstrap tasks cleanly."""
        active_tasks = [task for task in self._tasks.values() if not task.done()]
        for task in active_tasks:
            task.cancel()
        if active_tasks:
            await asyncio.gather(*active_tasks, return_exceptions=True)
        self._tasks.clear()
