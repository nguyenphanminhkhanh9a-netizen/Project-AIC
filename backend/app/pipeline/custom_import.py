"""Custom anime sprite import, IS-Net background removal, and auto-discover service.

Milestone M3 — Task 3.2:
Reuses the Phase 0.5A pipeline (`ImageSanitizer`, `ISNetDirectMLProvider`,
`ISNetONNXProvider`, `MockBackgroundRemovalProvider`, `SpriteNormalizer`,
`SafeDownloader`, `CQSQualityGate`) to convert user-uploaded or discovered anime
images into normalized 1024x1536 transparent WebP assets stored in `CustomAssetStore`.
"""

from __future__ import annotations

import asyncio
import hashlib
import inspect
import json
import logging
from collections.abc import Awaitable, Callable
from datetime import UTC, datetime, timedelta
from io import BytesIO
from pathlib import Path
from typing import Any, Literal
from urllib.parse import quote_plus

from PIL import Image
from pydantic import BaseModel, Field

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
from app.storage.custom_asset_store import (
    DEFAULT_CUSTOM_SLOT,
    VARIANT_SLOTS,
    CustomAssetStore,
)

logger = logging.getLogger(__name__)

VALID_IMPORT_EMOTIONS: frozenset[str] = frozenset(
    {"neutral", "happy", "shy", "pout", "comforting"}
)
MAX_IMPORT_IMAGE_BYTES = 15 * 1024 * 1024  # 15 MB hard cap

BgRemovalEngine = Literal["isnet_directml", "isnet_cpu", "heuristic_fallback", "skipped"]

_EMOTION_BOORU_TAGS: dict[str, str] = {
    "neutral": "looking_at_viewer",
    "happy": "smile open_mouth",
    "shy": "blush embarrassed",
    "pout": "pout",
    "comforting": "gentle_smile closed_eyes",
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

# `miku_nakano` ships with an Owner-approved anime sprite at `assets/core/idle_neutral.webp`,
# so auto-bootstrap preserves it and only auto-discovers the other 4 emotions.
_CHARACTERS_WITH_CORE_NEUTRAL_SPRITE: frozenset[str] = frozenset({"miku_nakano"})


def _bootstrap_emotions_for_character(character_id: str) -> tuple[str, ...]:
    """Return target auto-bootstrap emotion order for a character."""
    if character_id in _CHARACTERS_WITH_CORE_NEUTRAL_SPRITE:
        return tuple(e for e in BOOTSTRAP_EMOTION_ORDER if e != "neutral")
    return BOOTSTRAP_EMOTION_ORDER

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
    slot: str = DEFAULT_CUSTOM_SLOT,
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
        slot=slot,
    )

    return CustomAssetImportResult(
        asset=saved_asset,
        bg_removal_engine=used_engine,
        width=normalized_img.width,
        height=normalized_img.height,
    )


def _sha256_bytes(data: bytes) -> str:
    """Return lowercase hex SHA-256 digest for in-memory bytes."""
    return hashlib.sha256(data).hexdigest()


def _sha256_file(path: Path) -> str | None:
    """Return lowercase hex SHA-256 digest for an existing file, or None."""
    try:
        if not path.is_file():
            return None
        return hashlib.sha256(path.read_bytes()).hexdigest()
    except OSError:
        return None


def _extract_tag_values(tags: list[str], prefix: str) -> set[str]:
    """Extract values from `prefix:<value>` asset tags."""
    out: set[str] = set()
    for tag in tags:
        if tag.startswith(prefix):
            val = tag[len(prefix) :].strip()
            if val:
                out.add(val)
    return out


def _collect_existing_dedupe_sets(
    character_id: str,
    store: CustomAssetStore,
    base_manifest: CharacterManifest,
) -> tuple[set[str], set[str]]:
    """Collect known Safebooru post IDs and file/source SHA-256 hashes to prevent duplicates."""
    post_ids: set[str] = set()
    hashes: set[str] = set()

    for asset in store.load_custom_assets(character_id):
        post_ids.update(_extract_tag_values(asset.tags, "booru_post:"))
        hashes.update(_extract_tag_values(asset.tags, "source_sha256:"))
        resolved = store.resolve_custom_asset_file(character_id, asset.asset_id)
        if resolved is not None:
            file_hash = _sha256_file(resolved[0])
            if file_hash:
                hashes.add(file_hash)

    # Also exclude the character's default idle_neutral.webp so auto-discover never picks it again
    default_id = base_manifest.fallbacks.default_asset_id
    default_asset = next((a for a in base_manifest.assets if a.asset_id == default_id), None)
    if default_asset is not None:
        base_pack_dir = Path(__file__).resolve().parents[1] / "resources" / "characters" / character_id
        candidate = base_pack_dir / default_asset.path
        default_hash = _sha256_file(candidate)
        if default_hash:
            hashes.add(default_hash)

    return post_ids, hashes


def _is_variant_custom_asset(asset: AssetDefinition) -> bool:
    """Return True if `asset` occupies a rotating variant slot (`v1`/`v2`)."""
    return "variant" in asset.tags or asset.asset_id.endswith(("_v1", "_v2"))


def _is_default_custom_asset(asset: AssetDefinition) -> bool:
    """Return True if `asset` occupies the primary custom default slot (`custom_<emotion>`)."""
    return asset.asset_id == f"custom_{asset.emotion}" and not _is_variant_custom_asset(asset)


def _find_duplicate_custom_emotions(
    character_id: str,
    store: CustomAssetStore,
) -> set[str]:
    """Detect emotions sharing byte-identical custom WebP files (legacy duplicates)."""
    assets_by_emotion = {
        asset.emotion: asset
        for asset in store.load_custom_assets(character_id)
        if (
            asset.status == "ready"
            and asset.emotion in VALID_IMPORT_EMOTIONS
            and _is_default_custom_asset(asset)
        )
    }
    if len(assets_by_emotion) < 2:
        return set()

    seen_hashes: dict[str, str] = {}
    duplicates: set[str] = set()

    # Check user-uploaded assets first so they always win deduplication priority
    ordered_emotions = sorted(
        (e for e in BOOTSTRAP_EMOTION_ORDER if e in assets_by_emotion),
        key=lambda e: (0 if "user_uploaded" in assets_by_emotion[e].tags else 1, BOOTSTRAP_EMOTION_ORDER.index(e)),
    )
    for emotion in ordered_emotions:
        asset = assets_by_emotion[emotion]
        resolved = store.resolve_custom_asset_file(character_id, asset.asset_id)
        if resolved is None:
            continue
        file_hash = _sha256_file(resolved[0])
        if not file_hash:
            continue
        if file_hash in seen_hashes:
            if "user_uploaded" not in asset.tags:
                duplicates.add(emotion)
        else:
            seen_hashes[file_hash] = emotion

    return duplicates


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
    exclude_post_ids: set[str] | None = None,
    exclude_hashes: set[str] | None = None,
    slot: str = DEFAULT_CUSTOM_SLOT,
) -> CustomAssetImportResult:
    """Discover a unique, safe anime sprite candidate via Safebooru, quality-gate it, and import it."""
    normalized_emotion = emotion.strip().lower()
    if normalized_emotion not in VALID_IMPORT_EMOTIONS:
        raise CustomAssetImportError(
            "invalid_emotion",
            f"Cảm xúc '{emotion}' không hợp lệ.",
            status_code=422,
        )

    cfg = config if config is not None else pipeline_config
    store = custom_store if custom_store is not None else CustomAssetStore()
    safe_dl = downloader if downloader is not None else SafeDownloader(max_size_bytes=MAX_IMPORT_IMAGE_BYTES)

    existing_post_ids, existing_hashes = await asyncio.to_thread(
        _collect_existing_dedupe_sets,
        character_id,
        store,
        base_manifest,
    )
    blocked_post_ids = set(existing_post_ids)
    if exclude_post_ids:
        blocked_post_ids.update(exclude_post_ids)
    blocked_hashes = set(existing_hashes)
    if exclude_hashes:
        blocked_hashes.update(exclude_hashes)

    char_tag = _CHARACTER_BOORU_TAGS.get(character_id, character_id)
    emotion_tag = _EMOTION_BOORU_TAGS.get(normalized_emotion, "looking_at_viewer")
    search_queries: list[tuple[str, int]] = [
        (f"{char_tag} solo {emotion_tag} rating:general", 0),
        (f"{char_tag} solo {emotion_tag} rating:general", 1),
        (f"{char_tag} solo rating:general", 0),
    ]

    sanitizer = ImageSanitizer(max_pixels=cfg.max_image_pixels)
    quality_gate = CQSQualityGate(cfg)

    any_network_success = False
    last_network_error: Exception | None = None
    saw_any_posts = False
    last_reason = "Không có ứng viên nào đạt chuẩn chất lượng."

    for raw_tags, pid in search_queries:
        tags_query = quote_plus(raw_tags)
        search_url = (
            f"https://safebooru.org/index.php?page=dapi&s=post&q=index&json=1&limit=25&pid={pid}&tags={tags_query}"
        )
        try:
            raw_index = await safe_dl.download(search_url)
            posts = json.loads(raw_index.decode("utf-8"))
            any_network_success = True
        except (SafeDownloaderError, SSRFSecurityError, json.JSONDecodeError, UnicodeDecodeError) as exc:
            last_network_error = exc
            continue

        if not isinstance(posts, list) or not posts:
            continue
        saw_any_posts = True

        for post in posts:
            if not isinstance(post, dict):
                continue
            raw_id = post.get("id")
            post_id = str(raw_id).strip() if raw_id is not None else ""
            if post_id and post_id in blocked_post_ids:
                last_reason = "Ứng viên trùng ảnh đã sử dụng ở biểu cảm khác."
                continue

            file_url = post.get("file_url") or post.get("sample_url")
            if not isinstance(file_url, str) or not file_url.startswith("https://"):
                continue

            try:
                image_bytes = await safe_dl.download(file_url)
                raw_hash = _sha256_bytes(image_bytes)
                if raw_hash in blocked_hashes:
                    last_reason = "Ứng viên trùng hash ảnh đã lưu."
                    if post_id:
                        blocked_post_ids.add(post_id)
                    continue

                clean_img = await asyncio.to_thread(sanitizer.sanitize_image, image_bytes)
                qa_result = await asyncio.to_thread(quality_gate.evaluate, clean_img)
                if not qa_result.passed:
                    last_reason = qa_result.rejection_reason or last_reason
                    if post_id:
                        blocked_post_ids.add(post_id)
                    blocked_hashes.add(raw_hash)
                    continue

                extra_tags = ["auto_discovered", f"source_sha256:{raw_hash}"]
                if post_id:
                    extra_tags.append(f"booru_post:{post_id}")

                result = await import_custom_anime_asset(
                    image_bytes,
                    character_id=character_id,
                    emotion=normalized_emotion,
                    base_manifest=base_manifest,
                    remove_background=remove_background,
                    custom_store=store,
                    config=cfg,
                    bg_provider=bg_provider,
                    bg_engine_override=bg_engine_override,
                    extra_tags=extra_tags,
                    slot=slot,
                )

                saved_resolved = await asyncio.to_thread(
                    store.resolve_custom_asset_file,
                    character_id,
                    result.asset.asset_id,
                )
                saved_hash = await asyncio.to_thread(_sha256_file, saved_resolved[0]) if saved_resolved else None

                if post_id:
                    blocked_post_ids.add(post_id)
                    if exclude_post_ids is not None:
                        exclude_post_ids.add(post_id)
                blocked_hashes.add(raw_hash)
                if exclude_hashes is not None:
                    exclude_hashes.add(raw_hash)
                if saved_hash:
                    blocked_hashes.add(saved_hash)
                    if exclude_hashes is not None:
                        exclude_hashes.add(saved_hash)

                return result
            except (SafeDownloaderError, SSRFSecurityError, CustomAssetImportError) as exc:
                last_reason = str(exc)
                continue

    if not any_network_success and last_network_error is not None:
        raise CustomAssetImportError(
            "auto_discover_network_error",
            f"Không thể tìm ảnh biểu cảm từ nguồn trực tuyến: {last_network_error}",
            status_code=502,
        ) from last_network_error

    if not saw_any_posts:
        raise CustomAssetImportError(
            "no_candidates_found",
            f"Không tìm thấy ảnh phù hợp cho '{character_id}' ({normalized_emotion}).",
            status_code=404,
        )

    raise CustomAssetImportError(
        "auto_discover_quality_rejected",
        f"Không thể nạp ảnh tự tìm mới (không trùng) cho '{normalized_emotion}': {last_reason}",
        status_code=422,
    )


class AutoBootstrapPlan(BaseModel):
    """Summary returned when starting or checking background sprite auto-bootstrap."""

    character_id: str
    status: AutoBootstrapStatus
    started: bool
    missing_emotions: list[str]
    missing_variant_slots: list[str] = Field(default_factory=list)
    existing_custom_emotions: list[str]


class RotateVariantsResult(BaseModel):
    """Summary returned after an idle variant fill/rotation attempt."""

    character_id: str
    rotated: bool
    emotion: str | None = None
    slot: str | None = None
    asset_id: str | None = None
    reason: str


def _parse_fetched_at(tags: list[str]) -> datetime | None:
    """Parse `fetched_at:<iso>` tag into an aware UTC datetime."""
    for tag in tags:
        if not tag.startswith("fetched_at:"):
            continue
        raw = tag.removeprefix("fetched_at:").strip()
        if not raw:
            continue
        try:
            parsed = datetime.fromisoformat(raw)
        except ValueError:
            continue
        if parsed.tzinfo is None:
            return parsed.replace(tzinfo=UTC)
        return parsed.astimezone(UTC)
    return None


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
        fill_variants: bool = True,
        variant_delay_seconds: float = 1.5,
        custom_store: CustomAssetStore | None = None,
        on_asset_ready: Callable[[str, CustomAssetImportResult], Awaitable[None]] | None = None,
        discover_fn: Callable[..., Awaitable[CustomAssetImportResult]] = auto_discover_anime_asset,
        discover_kwargs: dict[str, Any] | None = None,
    ) -> AutoBootstrapPlan:
        """Start background discovery for missing defaults and Stage-1 rotating variants."""
        store = custom_store if custom_store is not None else CustomAssetStore()
        async with self._lock_for(character_id):
            existing_assets = await asyncio.to_thread(store.load_custom_assets, character_id)
            ready_assets = [
                asset
                for asset in existing_assets
                if asset.status == "ready" and asset.emotion in VALID_IMPORT_EMOTIONS
            ]
            ready_by_id = {asset.asset_id: asset for asset in ready_assets}
            existing_emotions = sorted(
                {asset.emotion for asset in ready_assets if _is_default_custom_asset(asset)}
            )
            duplicate_emotions = await asyncio.to_thread(
                _find_duplicate_custom_emotions,
                character_id,
                store,
            )
            target_emotions = _bootstrap_emotions_for_character(character_id)
            missing = [
                e
                for e in target_emotions
                if e not in existing_emotions or e in duplicate_emotions
            ]

            missing_variant_pairs: list[tuple[str, str]] = []
            if fill_variants:
                for slot_name in VARIANT_SLOTS:
                    for emotion in BOOTSTRAP_EMOTION_ORDER:
                        if f"custom_{emotion}_{slot_name}" not in ready_by_id:
                            missing_variant_pairs.append((emotion, slot_name))
            missing_variant_slots = [f"{e}:{s}" for e, s in missing_variant_pairs]

            if not missing and not missing_variant_pairs:
                return AutoBootstrapPlan(
                    character_id=character_id,
                    status="already_complete",
                    started=False,
                    missing_emotions=[],
                    missing_variant_slots=[],
                    existing_custom_emotions=existing_emotions,
                )

            existing_task = self._tasks.get(character_id)
            if existing_task is not None and not existing_task.done():
                return AutoBootstrapPlan(
                    character_id=character_id,
                    status="already_running",
                    started=False,
                    missing_emotions=missing,
                    missing_variant_slots=missing_variant_slots,
                    existing_custom_emotions=existing_emotions,
                )

            task = asyncio.create_task(
                self._run_loop(
                    character_id=character_id,
                    missing_emotions=missing,
                    missing_variant_pairs=missing_variant_pairs,
                    replace_emotions=duplicate_emotions,
                    variant_delay_seconds=max(0.0, float(variant_delay_seconds)),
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
                missing_variant_slots=missing_variant_slots,
                existing_custom_emotions=existing_emotions,
            )

    async def _run_loop(
        self,
        *,
        character_id: str,
        missing_emotions: list[str],
        missing_variant_pairs: list[tuple[str, str]],
        replace_emotions: set[str],
        variant_delay_seconds: float,
        base_manifest: CharacterManifest,
        remove_background: bool,
        store: CustomAssetStore,
        on_asset_ready: Callable[[str, CustomAssetImportResult], Awaitable[None]] | None,
        discover_fn: Callable[..., Awaitable[CustomAssetImportResult]],
        discover_kwargs: dict[str, Any],
    ) -> None:
        current_task = asyncio.current_task()
        session_excluded_post_ids: set[str] = set()
        session_excluded_hashes: set[str] = set()
        sig = inspect.signature(discover_fn)
        accepts_exclude = (
            "exclude_post_ids" in sig.parameters and "exclude_hashes" in sig.parameters
        )
        accepts_slot = "slot" in sig.parameters
        try:
            # Phase 1: fill missing/duplicate default custom sprites
            for emotion in missing_emotions:
                latest_assets = await asyncio.to_thread(store.load_custom_assets, character_id)
                existing_default = next(
                    (
                        a
                        for a in latest_assets
                        if a.emotion == emotion and a.status == "ready" and _is_default_custom_asset(a)
                    ),
                    None,
                )
                if existing_default is not None:
                    if "user_uploaded" in existing_default.tags:
                        continue
                    if emotion not in replace_emotions:
                        continue

                call_kwargs = dict(discover_kwargs)
                if accepts_exclude:
                    call_kwargs["exclude_post_ids"] = session_excluded_post_ids
                    call_kwargs["exclude_hashes"] = session_excluded_hashes
                if accepts_slot:
                    call_kwargs["slot"] = DEFAULT_CUSTOM_SLOT

                try:
                    result = await discover_fn(
                        character_id=character_id,
                        emotion=emotion,
                        base_manifest=base_manifest,
                        remove_background=remove_background,
                        custom_store=store,
                        **call_kwargs,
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

            # Phase 2: Stage-1 fill of missing rotating variants (v1 across 5 emotions, then v2)
            for idx, (emotion, slot_name) in enumerate(missing_variant_pairs):
                if variant_delay_seconds > 0 and (idx > 0 or missing_emotions):
                    await asyncio.sleep(variant_delay_seconds)

                latest_assets = await asyncio.to_thread(store.load_custom_assets, character_id)
                expected_id = f"custom_{emotion}_{slot_name}"
                if any(a.asset_id == expected_id and a.status == "ready" for a in latest_assets):
                    continue

                call_kwargs = dict(discover_kwargs)
                if accepts_exclude:
                    call_kwargs["exclude_post_ids"] = session_excluded_post_ids
                    call_kwargs["exclude_hashes"] = session_excluded_hashes
                if accepts_slot:
                    call_kwargs["slot"] = slot_name

                try:
                    result = await discover_fn(
                        character_id=character_id,
                        emotion=emotion,
                        base_manifest=base_manifest,
                        remove_background=remove_background,
                        custom_store=store,
                        **call_kwargs,
                    )
                except (CustomAssetImportError, OSError, RuntimeError, ValueError, TimeoutError) as exc:
                    logger.warning(
                        "Auto-bootstrap variant skipped '%s/%s (%s)': %s",
                        character_id,
                        emotion,
                        slot_name,
                        exc,
                    )
                    continue

                if on_asset_ready is not None:
                    try:
                        await on_asset_ready(character_id, result)
                    except (RuntimeError, OSError, ValueError) as cb_exc:
                        logger.warning(
                            "Auto-bootstrap variant callback failed for '%s/%s (%s)': %s",
                            character_id,
                            emotion,
                            slot_name,
                            cb_exc,
                        )
        except asyncio.CancelledError:
            logger.debug("Auto-bootstrap task cancelled for '%s'.", character_id)
            raise
        finally:
            if self._tasks.get(character_id) is current_task:
                self._tasks.pop(character_id, None)

    async def rotate_stale_variant(
        self,
        *,
        character_id: str,
        base_manifest: CharacterManifest,
        max_age_hours: float = 24.0,
        remove_background: bool = True,
        custom_store: CustomAssetStore | None = None,
        on_asset_ready: Callable[[str, CustomAssetImportResult], Awaitable[None]] | None = None,
        discover_fn: Callable[..., Awaitable[CustomAssetImportResult]] = auto_discover_anime_asset,
        discover_kwargs: dict[str, Any] | None = None,
    ) -> RotateVariantsResult:
        """Fill one missing variant slot (`v1`/`v2`) or refresh the oldest stale variant during idle."""
        store = custom_store if custom_store is not None else CustomAssetStore()
        async with self._lock_for(character_id):
            existing_task = self._tasks.get(character_id)
            if existing_task is not None and not existing_task.done():
                return RotateVariantsResult(
                    character_id=character_id,
                    rotated=False,
                    reason="bootstrap_running",
                )

            existing_assets = await asyncio.to_thread(store.load_custom_assets, character_id)
            by_id = {
                asset.asset_id: asset
                for asset in existing_assets
                if asset.status == "ready" and asset.emotion in VALID_IMPORT_EMOTIONS
            }

            target_emotion: str | None = None
            target_slot: str | None = None
            action_reason = "variant_pool_fresh"

            # Priority 1: fill missing variant slots (`v1` then `v2`)
            for slot_name in VARIANT_SLOTS:
                for emotion in BOOTSTRAP_EMOTION_ORDER:
                    expected_id = f"custom_{emotion}_{slot_name}"
                    if expected_id not in by_id:
                        target_emotion = emotion
                        target_slot = slot_name
                        action_reason = "filled_missing_variant"
                        break
                if target_emotion is not None:
                    break

            # Priority 2: rotate oldest non-user-uploaded variant exceeding max_age_hours
            if target_emotion is None:
                now = datetime.now(UTC)
                threshold = timedelta(hours=max(0.0, max_age_hours))
                stale_candidates: list[tuple[datetime, str, str]] = []
                for emotion in BOOTSTRAP_EMOTION_ORDER:
                    for slot_name in VARIANT_SLOTS:
                        asset = by_id.get(f"custom_{emotion}_{slot_name}")
                        if asset is None or "user_uploaded" in asset.tags:
                            continue
                        fetched_at = _parse_fetched_at(asset.tags)
                        age_ok = fetched_at is None or (now - fetched_at) >= threshold
                        if age_ok:
                            sort_ts = fetched_at or datetime.min.replace(tzinfo=UTC)
                            stale_candidates.append((sort_ts, emotion, slot_name))

                if stale_candidates:
                    stale_candidates.sort(key=lambda item: (item[0], item[2], item[1]))
                    _, target_emotion, target_slot = stale_candidates[0]
                    action_reason = "rotated_stale_variant"

            if target_emotion is None or target_slot is None:
                return RotateVariantsResult(
                    character_id=character_id,
                    rotated=False,
                    reason=action_reason,
                )

            call_kwargs = dict(discover_kwargs or {})
            sig = inspect.signature(discover_fn)
            if "slot" in sig.parameters:
                call_kwargs["slot"] = target_slot

            try:
                result = await discover_fn(
                    character_id=character_id,
                    emotion=target_emotion,
                    base_manifest=base_manifest,
                    remove_background=remove_background,
                    custom_store=store,
                    **call_kwargs,
                )
            except (CustomAssetImportError, OSError, RuntimeError, ValueError, TimeoutError) as exc:
                logger.warning(
                    "Idle variant rotation skipped '%s/%s (%s)': %s",
                    character_id,
                    target_emotion,
                    target_slot,
                    exc,
                )
                return RotateVariantsResult(
                    character_id=character_id,
                    rotated=False,
                    emotion=target_emotion,
                    slot=target_slot,
                    reason="discovery_failed",
                )

            if on_asset_ready is not None:
                try:
                    await on_asset_ready(character_id, result)
                except (RuntimeError, OSError, ValueError) as cb_exc:
                    logger.warning(
                        "Idle variant callback failed for '%s/%s': %s",
                        character_id,
                        target_emotion,
                        cb_exc,
                    )

            return RotateVariantsResult(
                character_id=character_id,
                rotated=True,
                emotion=target_emotion,
                slot=target_slot,
                asset_id=result.asset.asset_id,
                reason=action_reason,
            )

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
