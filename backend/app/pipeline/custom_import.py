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
import random
import threading
import time
from collections.abc import Awaitable, Callable
from dataclasses import dataclass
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
from app.pipeline.deduplication.phash import compute_dhash, compute_phash, hamming_distance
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
    resolve_custom_asset_id,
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
    "sora_kurosaki": "blue_hair",
}

DHASH_MAX_DISTANCE = 6
PHASH_MAX_DISTANCE = 6
DISCOVERY_SOURCES: tuple[str, ...] = ("danbooru", "konachan", "safebooru")
CANDIDATE_CACHE_TTL_SECONDS = 900.0
CANDIDATE_CACHE_MAX_KEYS = 16

_NEGATIVE_TAGS: frozenset[str] = frozenset(
    {
        "comic",
        "4koma",
        "manga",
        "monochrome",
        "greyscale",
        "grayscale",
        "black_and_white",
        "screentones",
        "spot_color",
        "sketch",
        "rough_sketch",
        "lineart",
        "ink",
        "coloring_page",
        "pencil",
        "chibi",
        "2girls",
        "3girls",
        "4girls",
        "5girls",
        "multiple_girls",
        "group",
        "cosplay",
        "photo",
        "speech_bubble",
        "text",
        "english_text",
        "japanese_text",
        "ai_generated",
        "pixel_art",
        "dakimakura",
        "swimsuit",
        "bikini",
        "underwear",
        "lingerie",
        "nsfw",
        "animated",
        "gif",
        "video",
        "bad_anatomy",
    }
)

_MULTI_GIRL_TAGS: frozenset[str] = frozenset(
    {"2girls", "3girls", "4girls", "5girls", "multiple_girls", "group"}
)

_OTHER_NAKANO_SISTERS: frozenset[str] = frozenset(
    {"nakano_ichika", "nakano_nino", "nakano_yotsuba", "nakano_itsuki"}
)

_EMOTION_POSITIVE_TAGS: dict[str, frozenset[str]] = {
    "neutral": frozenset({"looking_at_viewer", "portrait", "smile", "calm", "standing"}),
    "happy": frozenset({"smile", "open_mouth", "happy", "grin", "sparkle", "laugh"}),
    "shy": frozenset({"blush", "embarrassed", "shy", "looking_away", "nervous"}),
    "pout": frozenset({"pout", "annoyed", "tsundere", "frown", "glare"}),
    "comforting": frozenset({"gentle_smile", "closed_eyes", "warm", "kind", "soft_smile"}),
}

_VALID_IMAGE_EXTS: tuple[str, ...] = (".jpg", ".jpeg", ".png", ".webp")
_CANDIDATE_CACHE_LOCK = threading.Lock()
_CANDIDATE_CACHE: dict[str, tuple[float, list[DiscoveryCandidate]]] = {}


@dataclass(slots=True)
class DiscoveryCandidate:
    """Normalized image discovery candidate before download."""

    source: str
    raw_id: str
    post_id: str
    file_url: str
    width: int
    height: int
    score: int
    tags: frozenset[str]
    aesthetic_score: float = 0.0
    emotion_matched: bool = False


def clear_discovery_candidate_cache(character_id: str | None = None) -> None:
    """Clear in-memory candidate cache globally or for a specific `character_id`."""
    with _CANDIDATE_CACHE_LOCK:
        if character_id is None:
            _CANDIDATE_CACHE.clear()
            return
        prefix = f"{character_id}:"
        for key in [k for k in _CANDIDATE_CACHE if k.startswith(prefix)]:
            _CANDIDATE_CACHE.pop(key, None)


def score_discovery_candidate(
    candidate: DiscoveryCandidate,
    target_emotion: str,
    character_id: str,
) -> tuple[bool, float, bool]:
    """Evaluate hard quality filters and compute aesthetic rank score (< 2ms on JSON)."""
    if candidate.tags & _NEGATIVE_TAGS:
        return False, -999.0, False
    if character_id == "miku_nakano" and (candidate.tags & _OTHER_NAKANO_SISTERS):
        return False, -999.0, False

    if candidate.width > 0 and candidate.height > 0:
        if candidate.width < 512 or candidate.height < 768:
            return False, -999.0, False
        if candidate.height < candidate.width * 0.92:
            return False, -999.0, False

    score = min(float(max(0, candidate.score)), 40.0)
    if candidate.tags & frozenset({"upper_body", "cowboy_shot", "portrait"}):
        score += 18.0
    if "looking_at_viewer" in candidate.tags:
        score += 10.0
    if candidate.width > 0 and candidate.height > 0:
        if candidate.height >= candidate.width * 1.15:
            score += 15.0
        elif candidate.width > candidate.height * 1.15:
            score -= 25.0
        if candidate.width >= 700 and candidate.height >= 900:
            score += 8.0
    if candidate.tags & frozenset(
        {"simple_background", "white_background", "transparent_background"}
    ):
        score += 14.0
    if character_id == "sora_kurosaki" and "school_uniform" in candidate.tags:
        score += 12.0

    emotion_tags = _EMOTION_POSITIVE_TAGS.get(target_emotion, frozenset())
    emotion_matched = bool(candidate.tags & emotion_tags)
    if emotion_matched:
        score += 28.0

    return True, score, emotion_matched


def is_monochrome_or_lineart(img: Image.Image) -> bool:
    """Detect untagged black-and-white / grayscale manga or lineart (< 2ms on 128x128)."""
    sample = img.convert("RGBA").resize((128, 128), Image.Resampling.BILINEAR)
    raw_bytes = sample.tobytes()
    opaque: list[tuple[int, int, int]] = []
    non_white: list[tuple[int, int, int]] = []
    for idx in range(0, len(raw_bytes), 4):
        r = raw_bytes[idx]
        g = raw_bytes[idx + 1]
        b = raw_bytes[idx + 2]
        a = raw_bytes[idx + 3]
        if a <= 20:
            continue
        rgb = (r, g, b)
        opaque.append(rgb)
        if not (r > 240 and g > 240 and b > 240):
            non_white.append(rgb)

    if not opaque:
        return True

    measured = non_white if len(non_white) >= len(opaque) * 0.05 else opaque
    total = len(measured)
    colorful = 0
    chroma_sum = 0
    for r, g, b in measured:
        chroma = max(r, g, b) - min(r, g, b)
        chroma_sum += chroma
        if chroma >= 24:
            colorful += 1

    colorful_ratio = colorful / total
    avg_chroma = chroma_sum / total
    return colorful_ratio < 0.08 or avg_chroma < 8.0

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
    min_post_matting_height_ratio: float | None = None,
    should_abort: Callable[[], bool] | None = None,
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
    if min_post_matting_height_ratio is not None:
        if alignment.bounding_box is None:
            raise CustomAssetImportError(
                "auto_discover_poor_framing",
                "Bố cục nhân vật sau tách nền quá nhỏ hoặc bị cắt lệch.",
                status_code=422,
            )
        x1, y1, x2, y2 = alignment.bounding_box
        bbox_h = max(0, y2 - y1)
        bbox_w = max(0, x2 - x1)
        if (
            normalized_img.height <= 0
            or normalized_img.width <= 0
            or (bbox_h / normalized_img.height) < min_post_matting_height_ratio
            or (bbox_w / normalized_img.width) < 0.22
        ):
            raise CustomAssetImportError(
                "auto_discover_poor_framing",
                "Bố cục nhân vật sau tách nền quá nhỏ hoặc bị cắt lệch.",
                status_code=422,
            )

    if should_abort is not None and should_abort():
        raise asyncio.CancelledError("Slot refill aborted before save")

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


def _parse_int_hash_tag(tags: list[str], prefix: str) -> int | None:
    for val in _extract_tag_values(tags, prefix):
        try:
            return int(val, 16)
        except ValueError:
            continue
    return None


def _compute_image_perceptual_hashes(path: Path) -> tuple[int, int] | None:
    try:
        with Image.open(path) as img:
            return compute_dhash(img), compute_phash(img)
    except OSError:
        return None


def _collect_existing_dedupe_sets(
    character_id: str,
    store: CustomAssetStore,
    base_manifest: CharacterManifest,
) -> tuple[set[str], set[str], list[int], list[int]]:
    """Collect active post IDs, SHA-256 hashes, and perceptual hashes (dHash/pHash)."""
    post_ids: set[str] = set()
    hashes: set[str] = set()
    dhashes: list[int] = []
    phashes: list[int] = []

    for asset in store.load_custom_assets(character_id):
        for raw_post in _extract_tag_values(asset.tags, "booru_post:"):
            post_ids.add(raw_post)
            if ":" in raw_post:
                post_ids.add(raw_post.split(":", 1)[1])
        hashes.update(_extract_tag_values(asset.tags, "source_sha256:"))
        dhash_val = _parse_int_hash_tag(asset.tags, "dhash:")
        phash_val = _parse_int_hash_tag(asset.tags, "phash:")
        resolved = store.resolve_custom_asset_file(character_id, asset.asset_id)
        if resolved is not None:
            file_hash = _sha256_file(resolved[0])
            if file_hash:
                hashes.add(file_hash)
            if dhash_val is None or phash_val is None:
                computed = _compute_image_perceptual_hashes(resolved[0])
                if computed is not None:
                    dhash_val = dhash_val if dhash_val is not None else computed[0]
                    phash_val = phash_val if phash_val is not None else computed[1]
        if dhash_val is not None:
            dhashes.append(dhash_val)
        if phash_val is not None:
            phashes.append(phash_val)

    # Also exclude the character's default idle_neutral.webp so auto-discover never picks it again
    default_id = base_manifest.fallbacks.default_asset_id
    default_asset = next((a for a in base_manifest.assets if a.asset_id == default_id), None)
    if default_asset is not None:
        base_pack_dir = Path(__file__).resolve().parents[1] / "resources" / "characters" / character_id
        candidate = base_pack_dir / default_asset.path
        default_hash = _sha256_file(candidate)
        if default_hash:
            hashes.add(default_hash)
        default_perceptual = _compute_image_perceptual_hashes(candidate)
        if default_perceptual is not None:
            dhashes.append(default_perceptual[0])
            phashes.append(default_perceptual[1])

    return post_ids, hashes, dhashes, phashes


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


def _has_valid_image_ext(url: str) -> bool:
    clean = url.split("?", 1)[0].lower()
    return clean.endswith(_VALID_IMAGE_EXTS)


def _is_near_perceptual_duplicate(
    dhash_val: int,
    phash_val: int,
    existing_dhashes: list[int],
    existing_phashes: list[int],
) -> bool:
    for prev_d in existing_dhashes:
        if hamming_distance(dhash_val, prev_d) <= DHASH_MAX_DISTANCE:
            return True
    for prev_p in existing_phashes:
        if hamming_distance(phash_val, prev_p) <= PHASH_MAX_DISTANCE:
            return True
    return False


async def _fetch_danbooru_candidates(
    character_id: str,
    safe_dl: SafeDownloader,
) -> tuple[list[DiscoveryCandidate], bool, Exception | None]:
    char_tag = _CHARACTER_BOORU_TAGS.get(character_id, character_id)
    max_pages = 5 if character_id == "miku_nakano" else 4
    out: list[DiscoveryCandidate] = []
    any_ok = False
    last_err: Exception | None = None

    for page in range(1, max_pages + 1):
        tags_q = quote_plus(f"{char_tag} rating:g")
        url = f"https://danbooru.donmai.us/posts.json?tags={tags_q}&limit=100&page={page}"
        try:
            raw = await safe_dl.download(url)
            posts = json.loads(raw.decode("utf-8"))
            any_ok = True
        except (SafeDownloaderError, SSRFSecurityError, json.JSONDecodeError, UnicodeDecodeError) as exc:
            last_err = exc
            break

        if not isinstance(posts, list) or not posts:
            break
        for post in posts:
            if not isinstance(post, dict):
                continue
            if str(post.get("rating") or "").lower() != "g":
                continue
            tag_set = frozenset(str(post.get("tag_string") or "").split())
            if "solo" not in tag_set:
                continue
            width = int(post.get("image_width") or 0)
            height = int(post.get("image_height") or 0)
            if width < 512 or height < 768:
                continue

            file_url = post.get("file_url")
            large_url = post.get("large_file_url")
            chosen_url: str | None = None
            if isinstance(large_url, str) and large_url.startswith("https://") and _has_valid_image_ext(large_url):
                scaled_h = (height * (850.0 / width)) if width > 850 else float(height)
                if scaled_h >= 768.0:
                    chosen_url = large_url
            if chosen_url is None and isinstance(file_url, str) and file_url.startswith("https://") and _has_valid_image_ext(file_url):
                chosen_url = file_url
            if chosen_url is None:
                continue

            raw_id = str(post.get("id") or "").strip()
            if not raw_id:
                continue
            fav_count = int(post.get("fav_count") or post.get("score") or 0)
            out.append(
                DiscoveryCandidate(
                    source="danbooru",
                    raw_id=raw_id,
                    post_id=f"danbooru:{raw_id}",
                    file_url=chosen_url,
                    width=width,
                    height=height,
                    score=fav_count,
                    tags=tag_set,
                )
            )
    return out, any_ok, last_err


async def _fetch_konachan_candidates(
    character_id: str,
    safe_dl: SafeDownloader,
) -> tuple[list[DiscoveryCandidate], bool, Exception | None]:
    char_tag = _CHARACTER_BOORU_TAGS.get(character_id, character_id)
    out: list[DiscoveryCandidate] = []
    any_ok = False
    last_err: Exception | None = None

    for page in range(1, 4):
        tags_q = quote_plus(f"{char_tag} order:score")
        url = f"https://konachan.net/post.json?tags={tags_q}&limit=100&page={page}"
        try:
            raw = await safe_dl.download(url)
            posts = json.loads(raw.decode("utf-8"))
            any_ok = True
        except (SafeDownloaderError, SSRFSecurityError, json.JSONDecodeError, UnicodeDecodeError) as exc:
            last_err = exc
            break

        if not isinstance(posts, list) or not posts:
            break
        for post in posts:
            if not isinstance(post, dict):
                continue
            if str(post.get("rating") or "").lower() != "s":
                continue
            tag_set = frozenset(str(post.get("tags") or "").split())
            if tag_set & _MULTI_GIRL_TAGS:
                continue
            if character_id == "miku_nakano" and (tag_set & _OTHER_NAKANO_SISTERS):
                continue

            width = int(post.get("width") or 0)
            height = int(post.get("height") or 0)
            if width < 512 or height < 768 or height < width * 0.92:
                continue

            sample_url = post.get("sample_url")
            sample_w = int(post.get("sample_width") or 0)
            sample_h = int(post.get("sample_height") or 0)
            file_url = post.get("file_url")
            chosen_url: str | None = None
            if (
                isinstance(sample_url, str)
                and sample_url.startswith("https://")
                and sample_w >= 512
                and sample_h >= 768
                and _has_valid_image_ext(sample_url)
            ):
                chosen_url = sample_url
            elif isinstance(file_url, str) and file_url.startswith("https://") and _has_valid_image_ext(file_url):
                chosen_url = file_url
            if chosen_url is None:
                continue

            raw_id = str(post.get("id") or "").strip()
            if not raw_id:
                continue
            out.append(
                DiscoveryCandidate(
                    source="konachan",
                    raw_id=raw_id,
                    post_id=f"konachan:{raw_id}",
                    file_url=chosen_url,
                    width=width,
                    height=height,
                    score=int(post.get("score") or 0),
                    tags=tag_set,
                )
            )
    return out, any_ok, last_err


async def _fetch_safebooru_candidates(
    character_id: str,
    safe_dl: SafeDownloader,
) -> tuple[list[DiscoveryCandidate], bool, Exception | None]:
    char_tag = _CHARACTER_BOORU_TAGS.get(character_id, character_id)
    out: list[DiscoveryCandidate] = []
    any_ok = False
    last_err: Exception | None = None

    for pid in range(3):
        tags_q = quote_plus(f"{char_tag} solo sort:score:desc rating:general")
        url = f"https://safebooru.org/index.php?page=dapi&s=post&q=index&json=1&limit=100&pid={pid}&tags={tags_q}"
        try:
            raw = await safe_dl.download(url)
            posts = json.loads(raw.decode("utf-8"))
            any_ok = True
        except (SafeDownloaderError, SSRFSecurityError, json.JSONDecodeError, UnicodeDecodeError) as exc:
            last_err = exc
            break

        if not isinstance(posts, list) or not posts:
            break
        for post in posts:
            if not isinstance(post, dict):
                continue
            file_url = post.get("file_url") or post.get("sample_url")
            if not isinstance(file_url, str) or not file_url.startswith("https://"):
                continue
            raw_id = str(post.get("id") or "").strip()
            tag_set = frozenset(str(post.get("tags") or "").split())
            width = int(post.get("width") or 0)
            height = int(post.get("height") or 0)
            out.append(
                DiscoveryCandidate(
                    source="safebooru",
                    raw_id=raw_id,
                    post_id=f"safebooru:{raw_id}" if raw_id else "",
                    file_url=file_url,
                    width=width,
                    height=height,
                    score=int(post.get("score") or 0),
                    tags=tag_set,
                )
            )
    return out, any_ok, last_err


async def _fetch_source_candidates_cached(
    *,
    character_id: str,
    source: str,
    safe_dl: SafeDownloader,
    use_cache: bool,
) -> tuple[list[DiscoveryCandidate], bool, Exception | None]:
    cache_key = f"{character_id}:{source}"
    now_mono = time.monotonic()
    if use_cache:
        with _CANDIDATE_CACHE_LOCK:
            cached = _CANDIDATE_CACHE.get(cache_key)
            if cached is not None and (now_mono - cached[0]) < CANDIDATE_CACHE_TTL_SECONDS:
                return list(cached[1]), True, None

    if source == "danbooru":
        items, ok, err = await _fetch_danbooru_candidates(character_id, safe_dl)
    elif source == "konachan":
        items, ok, err = await _fetch_konachan_candidates(character_id, safe_dl)
    else:
        items, ok, err = await _fetch_safebooru_candidates(character_id, safe_dl)

    if use_cache and ok and items:
        with _CANDIDATE_CACHE_LOCK:
            if len(_CANDIDATE_CACHE) >= CANDIDATE_CACHE_MAX_KEYS:
                oldest_key = min(_CANDIDATE_CACHE.items(), key=lambda kv: kv[1][0])[0]
                _CANDIDATE_CACHE.pop(oldest_key, None)
            _CANDIDATE_CACHE[cache_key] = (now_mono, list(items))

    return items, ok, err


def _pick_weighted_top_candidates(
    candidates: list[DiscoveryCandidate],
    *,
    limit: int = 5,
) -> list[DiscoveryCandidate]:
    """Return candidates ordered by weighted-random selection inside top-5 slices."""
    remaining = list(candidates)
    ordered: list[DiscoveryCandidate] = []
    while remaining:
        window = remaining[:limit]
        weights = [max(1.0, item.aesthetic_score + 30.0) for item in window]
        chosen = random.choices(window, weights=weights, k=1)[0]
        ordered.append(chosen)
        remaining.remove(chosen)
    return ordered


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
    should_abort: Callable[[], bool] | None = None,
) -> CustomAssetImportResult:
    """Discover a unique, high-aesthetic anime sprite across 3 sources with 3-layer dedup."""
    normalized_emotion = emotion.strip().lower()
    if normalized_emotion not in VALID_IMPORT_EMOTIONS:
        raise CustomAssetImportError(
            "invalid_emotion",
            f"Cảm xúc '{emotion}' không hợp lệ.",
            status_code=422,
        )

    cfg = config if config is not None else pipeline_config
    store = custom_store if custom_store is not None else CustomAssetStore()
    use_cache = downloader is None
    safe_dl = (
        downloader
        if downloader is not None
        else SafeDownloader(max_size_bytes=MAX_IMPORT_IMAGE_BYTES)
    )

    active_post_ids, active_hashes, active_dhashes, active_phashes = await asyncio.to_thread(
        _collect_existing_dedupe_sets,
        character_id,
        store,
        base_manifest,
    )
    if exclude_post_ids:
        for pid in exclude_post_ids:
            active_post_ids.add(pid)
            if ":" in pid:
                active_post_ids.add(pid.split(":", 1)[1])
    if exclude_hashes:
        active_hashes.update(exclude_hashes)

    history_entries = await asyncio.to_thread(store.load_discovery_history, character_id)
    rejected_post_ids: set[str] = set()
    rejected_hashes: set[str] = set()
    rejected_dhashes: list[int] = []
    rejected_phashes: list[int] = []

    seen_post_recorded: dict[str, str] = {}
    seen_hashes: set[str] = set()
    seen_dhashes: list[int] = []
    seen_phashes: list[int] = []

    for entry in history_entries:
        raw_part = entry.post_id.split(":", 1)[1] if ":" in entry.post_id else entry.post_id
        if entry.status == "rejected":
            if entry.post_id:
                rejected_post_ids.add(entry.post_id)
            if raw_part:
                rejected_post_ids.add(raw_part)
            if entry.sha256:
                rejected_hashes.add(entry.sha256)
            if entry.dhash is not None:
                rejected_dhashes.append(entry.dhash)
            if entry.phash is not None:
                rejected_phashes.append(entry.phash)
        else:
            if entry.post_id:
                seen_post_recorded[entry.post_id] = entry.recorded_at
            if raw_part:
                seen_post_recorded[raw_part] = entry.recorded_at
            if entry.sha256:
                seen_hashes.add(entry.sha256)
            if entry.dhash is not None:
                seen_dhashes.append(entry.dhash)
            if entry.phash is not None:
                seen_phashes.append(entry.phash)

    sanitizer = ImageSanitizer(max_pixels=cfg.max_image_pixels)
    quality_gate = CQSQualityGate(cfg)

    any_network_success = False
    last_network_error: Exception | None = None
    raw_pool: list[DiscoveryCandidate] = []

    source_results = await asyncio.gather(
        *[
            _fetch_source_candidates_cached(
                character_id=character_id,
                source=source,
                safe_dl=safe_dl,
                use_cache=use_cache,
            )
            for source in DISCOVERY_SOURCES
        ]
    )
    for items, ok, err in source_results:
        if ok:
            any_network_success = True
        elif err is not None:
            last_network_error = err
        raw_pool.extend(items)

    if not any_network_success and last_network_error is not None:
        raise CustomAssetImportError(
            "auto_discover_network_error",
            f"Không thể tìm ảnh biểu cảm từ nguồn trực tuyến: {last_network_error}",
            status_code=502,
        ) from last_network_error

    if not raw_pool:
        raise CustomAssetImportError(
            "no_candidates_found",
            f"Không tìm thấy ảnh phù hợp cho '{character_id}' ({normalized_emotion}).",
            status_code=404,
        )

    scored_pool: list[DiscoveryCandidate] = []
    for cand in raw_pool:
        passed, aes_score, emo_match = score_discovery_candidate(
            cand,
            normalized_emotion,
            character_id,
        )
        if not passed:
            continue
        cand.aesthetic_score = aes_score
        cand.emotion_matched = emo_match
        scored_pool.append(cand)

    def _is_active_or_rejected_post(cand: DiscoveryCandidate) -> bool:
        if cand.post_id and (cand.post_id in active_post_ids or cand.post_id in rejected_post_ids):
            return True
        return bool(cand.raw_id and (cand.raw_id in active_post_ids or cand.raw_id in rejected_post_ids))

    def _is_seen_post(cand: DiscoveryCandidate) -> str | None:
        if cand.post_id and cand.post_id in seen_post_recorded:
            return seen_post_recorded[cand.post_id]
        if cand.raw_id and cand.raw_id in seen_post_recorded:
            return seen_post_recorded[cand.raw_id]
        return None

    tier1: list[DiscoveryCandidate] = []
    tier2: list[DiscoveryCandidate] = []
    tier3_with_ts: list[tuple[str, DiscoveryCandidate]] = []

    for cand in scored_pool:
        if _is_active_or_rejected_post(cand):
            continue
        seen_ts = _is_seen_post(cand)
        if seen_ts is None:
            if cand.emotion_matched:
                tier1.append(cand)
            else:
                tier2.append(cand)
        else:
            tier3_with_ts.append((seen_ts, cand))

    tier1.sort(key=lambda c: c.aesthetic_score, reverse=True)
    tier2.sort(key=lambda c: c.aesthetic_score, reverse=True)
    tier3_with_ts.sort(key=lambda pair: (pair[0], -pair[1].aesthetic_score))

    ordered_tiers: list[tuple[int, list[DiscoveryCandidate]]] = [
        (1, _pick_weighted_top_candidates(tier1)),
        (2, _pick_weighted_top_candidates(tier2)),
        (3, [pair[1] for pair in tier3_with_ts]),
    ]

    last_reason = "Không có ứng viên nào đạt chuẩn chất lượng hoặc không trùng."
    for tier_num, candidates in ordered_tiers:
        for cand in candidates:
            if _is_active_or_rejected_post(cand):
                continue
            try:
                image_bytes = await safe_dl.download(cand.file_url)
                raw_hash = _sha256_bytes(image_bytes)
                if raw_hash in active_hashes or raw_hash in rejected_hashes:
                    last_reason = "Ứng viên trùng hash ảnh đã lưu hoặc đã ẩn."
                    continue
                if tier_num < 3 and raw_hash in seen_hashes:
                    last_reason = "Ứng viên trùng hash ảnh vừa xem gần đây."
                    continue

                clean_img = await asyncio.to_thread(sanitizer.sanitize_image, image_bytes)
                if await asyncio.to_thread(is_monochrome_or_lineart, clean_img):
                    last_reason = "Ứng viên là ảnh đen trắng / manga / lineart."
                    continue

                dhash_val = await asyncio.to_thread(compute_dhash, clean_img)
                phash_val = await asyncio.to_thread(compute_phash, clean_img)

                if _is_near_perceptual_duplicate(
                    dhash_val,
                    phash_val,
                    active_dhashes + rejected_dhashes,
                    active_phashes + rejected_phashes,
                ):
                    last_reason = "Ứng viên quá giống ảnh đang dùng hoặc ảnh đã ẩn (pHash/dHash)."
                    continue

                if tier_num < 3 and _is_near_perceptual_duplicate(
                    dhash_val,
                    phash_val,
                    seen_dhashes,
                    seen_phashes,
                ):
                    last_reason = "Ứng viên quá giống ảnh vừa xem gần đây (pHash/dHash)."
                    continue

                qa_result = await asyncio.to_thread(quality_gate.evaluate, clean_img)
                if not qa_result.passed:
                    last_reason = qa_result.rejection_reason or last_reason
                    continue

                extra_tags = [
                    "auto_discovered",
                    f"source:{cand.source}",
                    f"source_sha256:{raw_hash}",
                    f"dhash:{dhash_val:016x}",
                    f"phash:{phash_val:016x}",
                ]
                if cand.post_id:
                    extra_tags.append(f"booru_post:{cand.post_id}")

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
                    min_post_matting_height_ratio=0.48,
                    should_abort=should_abort,
                )

                saved_resolved = await asyncio.to_thread(
                    store.resolve_custom_asset_file,
                    character_id,
                    result.asset.asset_id,
                )
                saved_hash = (
                    await asyncio.to_thread(_sha256_file, saved_resolved[0])
                    if saved_resolved
                    else None
                )

                await asyncio.to_thread(
                    store.record_discovery_history,
                    character_id,
                    source=cand.source,
                    post_id=cand.post_id or f"{cand.source}:{raw_hash[:12]}",
                    sha256=raw_hash,
                    dhash=dhash_val,
                    phash=phash_val,
                    emotion=normalized_emotion,
                    status="seen",
                )

                if cand.post_id:
                    active_post_ids.add(cand.post_id)
                    if exclude_post_ids is not None:
                        exclude_post_ids.add(cand.post_id)
                if cand.raw_id:
                    active_post_ids.add(cand.raw_id)
                active_hashes.add(raw_hash)
                active_dhashes.append(dhash_val)
                active_phashes.append(phash_val)
                if exclude_hashes is not None:
                    exclude_hashes.add(raw_hash)
                if saved_hash:
                    active_hashes.add(saved_hash)
                    if exclude_hashes is not None:
                        exclude_hashes.add(saved_hash)

                return result
            except (
                SafeDownloaderError,
                SSRFSecurityError,
                CustomAssetImportError,
                ImageSanitizationError,
            ) as exc:
                last_reason = str(exc)
                continue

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
        self._refill_tasks: dict[tuple[str, str], asyncio.Task[None]] = {}
        self._refill_generations: dict[tuple[str, str], int] = {}

    def cancel_slot_refill(self, character_id: str, asset_id: str) -> None:
        """Invalidate and cancel any pending background refill for `(character_id, asset_id)`."""
        key = (character_id, asset_id)
        self._refill_generations[key] = self._refill_generations.get(key, 0) + 1
        task = self._refill_tasks.get(key)
        if task is not None and not task.done():
            task.cancel()

    def schedule_slot_refill(
        self,
        *,
        character_id: str,
        emotion: str,
        slot: str,
        base_manifest: CharacterManifest,
        remove_background: bool = True,
        custom_store: CustomAssetStore | None = None,
        on_asset_ready: Callable[[str, CustomAssetImportResult], Awaitable[None]] | None = None,
        discover_fn: Callable[..., Awaitable[CustomAssetImportResult]] = auto_discover_anime_asset,
        discover_kwargs: dict[str, Any] | None = None,
    ) -> bool:
        """Schedule a cancellable background refill for a deleted variant slot (`v1`/`v2`)."""
        if slot not in VARIANT_SLOTS:
            return False

        target_asset_id = resolve_custom_asset_id(emotion, slot)
        key = (character_id, target_asset_id)
        self.cancel_slot_refill(character_id, target_asset_id)
        generation = self._refill_generations[key]
        store = custom_store if custom_store is not None else CustomAssetStore()
        extra_kwargs = dict(discover_kwargs) if discover_kwargs else {}

        async def _run_refill() -> None:
            def _should_abort() -> bool:
                if self._refill_generations.get(key) != generation:
                    return True
                return store.resolve_custom_asset_file(character_id, target_asset_id) is not None

            try:
                if _should_abort():
                    return

                call_kwargs: dict[str, Any] = {
                    **extra_kwargs,
                    "slot": slot,
                }
                try:
                    sig = inspect.signature(discover_fn)
                    if "should_abort" in sig.parameters or any(
                        p.kind == inspect.Parameter.VAR_KEYWORD
                        for p in sig.parameters.values()
                    ):
                        call_kwargs["should_abort"] = _should_abort
                except (TypeError, ValueError):
                    pass

                result = await discover_fn(
                    character_id=character_id,
                    emotion=emotion,
                    base_manifest=base_manifest,
                    remove_background=remove_background,
                    custom_store=store,
                    **call_kwargs,
                )
                if self._refill_generations.get(key) != generation:
                    return
                if on_asset_ready is not None:
                    await on_asset_ready(character_id, result)
            except asyncio.CancelledError:
                logger.debug("Cancelled slot refill for '%s/%s'", character_id, target_asset_id)
            except (CustomAssetImportError, OSError, RuntimeError, ValueError, TimeoutError) as exc:
                logger.warning(
                    "Slot refill skipped '%s/%s': %s",
                    character_id,
                    target_asset_id,
                    exc,
                )
            finally:
                current = self._refill_tasks.get(key)
                if current is asyncio.current_task():
                    self._refill_tasks.pop(key, None)

        self._refill_tasks[key] = asyncio.create_task(
            _run_refill(),
            name=f"aic-slot-refill-{character_id}-{target_asset_id}",
        )
        return True

    async def wait_for_slot_refill(self, character_id: str, asset_id: str) -> None:
        """Await any active slot refill task for `(character_id, asset_id)` (primarily for tests)."""
        task = self._refill_tasks.get((character_id, asset_id))
        if task is not None:
            await task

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
            prefs = await asyncio.to_thread(store.load_rotation_prefs, character_id)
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
            if not prefs.auto_rotate_all:
                return AutoBootstrapPlan(
                    character_id=character_id,
                    status="already_complete",
                    started=False,
                    missing_emotions=[],
                    missing_variant_slots=[],
                    existing_custom_emotions=existing_emotions,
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
                if prefs.is_emotion_enabled(e)
                and (e not in existing_emotions or e in duplicate_emotions)
            ]

            missing_variant_pairs: list[tuple[str, str]] = []
            if fill_variants:
                for slot_name in VARIANT_SLOTS:
                    for emotion in BOOTSTRAP_EMOTION_ORDER:
                        if not prefs.is_emotion_enabled(emotion):
                            continue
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
        accepts_slot = "slot" in sig.parameters or any(
            p.kind == inspect.Parameter.VAR_KEYWORD for p in sig.parameters.values()
        )
        accepts_should_abort = "should_abort" in sig.parameters or any(
            p.kind == inspect.Parameter.VAR_KEYWORD for p in sig.parameters.values()
        )
        try:
            # Phase 1: fill missing/duplicate default custom sprites
            for emotion in missing_emotions:
                if not await asyncio.to_thread(
                    store.is_emotion_auto_discovery_enabled, character_id, emotion
                ):
                    continue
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
                if accepts_should_abort:
                    call_kwargs["should_abort"] = lambda emo=emotion: (
                        not store.is_emotion_auto_discovery_enabled(character_id, emo)
                    )

                try:
                    result = await discover_fn(
                        character_id=character_id,
                        emotion=emotion,
                        base_manifest=base_manifest,
                        remove_background=remove_background,
                        custom_store=store,
                        **call_kwargs,
                    )
                except asyncio.CancelledError:
                    if not await asyncio.to_thread(
                        store.is_emotion_auto_discovery_enabled, character_id, emotion
                    ):
                        continue
                    raise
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

                if not await asyncio.to_thread(
                    store.is_emotion_auto_discovery_enabled, character_id, emotion
                ):
                    continue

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
                if accepts_should_abort:
                    call_kwargs["should_abort"] = lambda emo=emotion: (
                        not store.is_emotion_auto_discovery_enabled(character_id, emo)
                    )

                try:
                    result = await discover_fn(
                        character_id=character_id,
                        emotion=emotion,
                        base_manifest=base_manifest,
                        remove_background=remove_background,
                        custom_store=store,
                        **call_kwargs,
                    )
                except asyncio.CancelledError:
                    if not await asyncio.to_thread(
                        store.is_emotion_auto_discovery_enabled, character_id, emotion
                    ):
                        continue
                    raise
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
            if (existing_task is not None and not existing_task.done()) or any(
                c == character_id and not t.done() for (c, _), t in self._refill_tasks.items()
            ):
                return RotateVariantsResult(
                    character_id=character_id,
                    rotated=False,
                    reason="bootstrap_running",
                )

            prefs = await asyncio.to_thread(store.load_rotation_prefs, character_id)
            if not prefs.auto_rotate_all or not any(
                prefs.is_emotion_enabled(emo) for emo in BOOTSTRAP_EMOTION_ORDER
            ):
                return RotateVariantsResult(
                    character_id=character_id,
                    rotated=False,
                    reason="rotation_paused_by_user",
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
                    if not prefs.is_emotion_enabled(emotion):
                        continue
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
                    if not prefs.is_emotion_enabled(emotion):
                        continue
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

            target_asset_id = resolve_custom_asset_id(target_emotion, target_slot)
            key = (character_id, target_asset_id)
            start_gen = self._refill_generations.get(key, 0)

            call_kwargs = dict(discover_kwargs or {})
            sig = inspect.signature(discover_fn)
            has_var_keyword = any(
                p.kind == inspect.Parameter.VAR_KEYWORD for p in sig.parameters.values()
            )
            if "slot" in sig.parameters or has_var_keyword:
                call_kwargs["slot"] = target_slot
            if "should_abort" in sig.parameters or has_var_keyword:
                call_kwargs["should_abort"] = lambda: (
                    self._refill_generations.get(key, 0) != start_gen
                    or not store.is_emotion_auto_discovery_enabled(character_id, target_emotion)
                )

            try:
                result = await discover_fn(
                    character_id=character_id,
                    emotion=target_emotion,
                    base_manifest=base_manifest,
                    remove_background=remove_background,
                    custom_store=store,
                    **call_kwargs,
                )
            except asyncio.CancelledError:
                if self._refill_generations.get(key, 0) != start_gen or not await asyncio.to_thread(
                    store.is_emotion_auto_discovery_enabled, character_id, target_emotion
                ):
                    return RotateVariantsResult(
                        character_id=character_id,
                        rotated=False,
                        emotion=target_emotion,
                        slot=target_slot,
                        reason="aborted_by_user_action",
                    )
                raise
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

            if self._refill_generations.get(key, 0) != start_gen or not await asyncio.to_thread(
                store.is_emotion_auto_discovery_enabled, character_id, target_emotion
            ):
                return RotateVariantsResult(
                    character_id=character_id,
                    rotated=False,
                    emotion=target_emotion,
                    slot=target_slot,
                    reason="aborted_by_user_action",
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
        """Cancel and drain all active background bootstrap and slot refill tasks cleanly."""
        active_tasks = [
            *[task for task in self._tasks.values() if not task.done()],
            *[task for task in self._refill_tasks.values() if not task.done()],
        ]
        for task in active_tasks:
            task.cancel()
        if active_tasks:
            await asyncio.gather(*active_tasks, return_exceptions=True)
        self._tasks.clear()
        self._refill_tasks.clear()
