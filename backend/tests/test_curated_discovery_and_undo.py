"""Tests for PR #44: 3-source curated discovery, 3-layer dedup (pHash/dHash), 5-step undo & reset."""

from __future__ import annotations

import asyncio
import io
import json
import threading
from collections.abc import Iterator
from datetime import UTC, datetime, timedelta
from pathlib import Path
from typing import Any

import pytest
from fastapi.testclient import TestClient
from PIL import Image, ImageDraw

from app.core import config as app_config
from app.main import app
from app.pipeline.custom_import import (
    CustomAssetImportError,
    CustomAssetImportResult,
    DiscoveryCandidate,
    auto_discover_anime_asset,
    is_monochrome_or_lineart,
    score_discovery_candidate,
)
from app.pipeline.security.safe_downloader import SafeDownloaderError
from app.storage.character_pack import CharacterPackLoader
from app.storage.custom_asset_store import CustomAssetStore


def _make_distinct_portrait_png(seed: int, *, fmt: str = "PNG") -> bytes:
    """Create a 640x860 distinct high-contrast portrait image passing CQS quality gate."""
    img = Image.new("RGBA", (640, 860), (0, 0, 0, 0))
    draw = ImageDraw.Draw(img)
    base_r = (seed * 53 + 60) % 200 + 30
    base_g = (seed * 97 + 40) % 200 + 30
    base_b = (seed * 131 + 80) % 200 + 30
    draw.rectangle([140, 80, 500, 780], fill=(base_r, base_g, base_b, 255))
    # Add distinct geometric features per seed so dHash/pHash differ clearly across seeds
    offset = (seed % 5) * 40
    draw.ellipse([200 + offset, 150, 340 + offset, 290], fill=(255 - base_r, 240, 220, 255))
    draw.rectangle([180, 360 + offset, 460, 520 + offset], fill=(40, 255 - base_g, 200, 255))
    if seed % 2 == 0:
        draw.polygon([(160, 720), (320, 540), (480, 720)], fill=(255, 220, 90, 255))
    else:
        draw.ellipse([220, 560, 420, 740], fill=(90, 220, 255, 255))
    buf = io.BytesIO()
    if fmt == "JPEG":
        img.convert("RGB").save(buf, format="JPEG", quality=92)
    else:
        img.save(buf, format="PNG")
    return buf.getvalue()


class _FakeMultiSourceDownloader:
    def __init__(self, routes: dict[str, bytes | Exception]) -> None:
        self._routes = routes

    async def download(self, url: str) -> bytes:
        for prefix, payload in self._routes.items():
            if url.startswith(prefix):
                if isinstance(payload, Exception):
                    raise payload
                return payload
        raise SafeDownloaderError(f"Unmocked URL: {url}")


@pytest.fixture()
def isolated_client(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> Iterator[tuple[TestClient, dict[str, str], Path]]:
    token = "test-pr44-token-123456"
    custom_dir = tmp_path / "custom_characters"
    monkeypatch.setenv("AIC_SESSION_TOKEN", token)
    monkeypatch.setattr(app_config.settings, "session_token", token)
    monkeypatch.setattr(app_config.settings, "custom_characters_dir", str(custom_dir))
    monkeypatch.setattr(app_config.settings, "database_path", str(tmp_path / "aic.db"))
    with TestClient(app) as client:
        yield client, {"X-AIC-Session-Token": token}, custom_dir


def test_aesthetic_ranker_rejects_negative_tags_sisters_and_low_res() -> None:
    bad_chibi = DiscoveryCandidate(
        source="danbooru",
        raw_id="1",
        post_id="danbooru:1",
        file_url="https://danbooru.donmai.us/1.jpg",
        width=800,
        height=1100,
        score=90,
        tags=frozenset({"nakano_miku", "solo", "chibi", "smile"}),
    )
    assert score_discovery_candidate(bad_chibi, "happy", "miku_nakano")[0] is False

    bad_sister = DiscoveryCandidate(
        source="konachan",
        raw_id="2",
        post_id="konachan:2",
        file_url="https://konachan.net/2.jpg",
        width=800,
        height=1100,
        score=90,
        tags=frozenset({"nakano_miku", "nakano_nino", "smile"}),
    )
    assert score_discovery_candidate(bad_sister, "happy", "miku_nakano")[0] is False

    bad_small = DiscoveryCandidate(
        source="danbooru",
        raw_id="3",
        post_id="danbooru:3",
        file_url="https://danbooru.donmai.us/3.jpg",
        width=400,
        height=600,
        score=50,
        tags=frozenset({"nakano_miku", "solo", "smile"}),
    )
    assert score_discovery_candidate(bad_small, "happy", "miku_nakano")[0] is False

    bad_horizontal_konachan = DiscoveryCandidate(
        source="konachan",
        raw_id="4",
        post_id="konachan:4",
        file_url="https://konachan.net/4.jpg",
        width=1200,
        height=800,
        score=80,
        tags=frozenset({"nakano_miku", "smile"}),
    )
    assert score_discovery_candidate(bad_horizontal_konachan, "happy", "miku_nakano")[0] is False

    good_portrait = DiscoveryCandidate(
        source="danbooru",
        raw_id="5",
        post_id="danbooru:5",
        file_url="https://danbooru.donmai.us/5.jpg",
        width=800,
        height=1200,
        score=35,
        tags=frozenset({"nakano_miku", "solo", "upper_body", "smile", "simple_background"}),
    )
    passed, score, emo_match = score_discovery_candidate(good_portrait, "happy", "miku_nakano")
    assert passed is True
    assert emo_match is True
    assert score >= 100.0


@pytest.mark.asyncio
async def test_three_layer_dedup_blocks_reencoded_phash_and_respects_rejected_on_tier3(
    tmp_path: Path,
) -> None:
    core_dir = Path(__file__).resolve().parents[1] / "app" / "resources" / "characters" / "miku_nakano"
    base_manifest = CharacterPackLoader.load_manifest(core_dir, verify_files=True)
    store = CustomAssetStore(tmp_path / "custom")

    png_seed1 = _make_distinct_portrait_png(1, fmt="PNG")
    # Re-encode the exact same visual image as JPEG (different SHA-256 bytes, near-identical pHash/dHash)
    with Image.open(io.BytesIO(png_seed1)) as im:
        buf = io.BytesIO()
        im.convert("RGB").save(buf, format="JPEG", quality=88)
        jpg_reencoded_seed1 = buf.getvalue()

    png_seed2 = _make_distinct_portrait_png(2, fmt="PNG")
    png_seed3 = _make_distinct_portrait_png(3, fmt="PNG")

    # Import seed1 as existing custom_happy
    from app.pipeline.custom_import import import_custom_anime_asset

    await import_custom_anime_asset(
        png_seed1,
        character_id="miku_nakano",
        emotion="happy",
        base_manifest=base_manifest,
        remove_background=False,
        custom_store=store,
        slot="default",
    )

    # Record post 2002 as `rejected` (180d) and post 3003 as `seen` (20d ago)
    store.record_discovery_history(
        "miku_nakano",
        source="danbooru",
        post_id="danbooru:2002",
        sha256="deadbeef",
        emotion="happy",
        status="rejected",
    )
    store.record_discovery_history(
        "miku_nakano",
        source="danbooru",
        post_id="danbooru:3003",
        sha256="cafebabe",
        emotion="happy",
        status="seen",
        now=datetime.now(UTC) - timedelta(days=20),
    )

    danbooru_posts = [
        {
            "id": 1001,
            "rating": "g",
            "tag_string": "nakano_miku solo smile upper_body",
            "image_width": 640,
            "image_height": 860,
            "fav_count": 100,
            "file_url": "https://danbooru.donmai.us/data/1001.jpg",
        },
        {
            "id": 2002,
            "rating": "g",
            "tag_string": "nakano_miku solo smile upper_body",
            "image_width": 640,
            "image_height": 860,
            "fav_count": 95,
            "file_url": "https://danbooru.donmai.us/data/2002.png",
        },
        {
            "id": 3003,
            "rating": "g",
            "tag_string": "nakano_miku solo looking_at_viewer",
            "image_width": 640,
            "image_height": 860,
            "fav_count": 30,
            "file_url": "https://danbooru.donmai.us/data/3003.png",
        },
    ]

    dl = _FakeMultiSourceDownloader(
        {
            "https://danbooru.donmai.us/posts.json?tags=nakano_miku+rating%3Ag&limit=100&page=1": json.dumps(
                danbooru_posts
            ).encode("utf-8"),
            "https://danbooru.donmai.us/posts.json?tags=nakano_miku+rating%3Ag&limit=100&page=2": b"[]",
            "https://danbooru.donmai.us/data/1001.jpg": jpg_reencoded_seed1,
            "https://danbooru.donmai.us/data/2002.png": png_seed2,
            "https://danbooru.donmai.us/data/3003.png": png_seed3,
        }
    )

    # Tier 1 candidate 1001 is rejected by pHash/dHash (re-encoded seed1), 2002 is `rejected`,
    # so Tier 3 falls back to oldest `seen` (3003) and NEVER touches 2002!
    result = await auto_discover_anime_asset(
        character_id="miku_nakano",
        emotion="happy",
        base_manifest=base_manifest,
        remove_background=False,
        custom_store=store,
        downloader=dl,  # type: ignore[arg-type]
        slot="v1",
    )
    assert result.asset.asset_id == "custom_happy_v1"
    assert "booru_post:danbooru:3003" in result.asset.tags
    assert "source:danbooru" in result.asset.tags

    # If ONLY rejected 2002 remains, auto_discover rejects cleanly instead of picking rejected
    dl_only_rejected = _FakeMultiSourceDownloader(
        {
            "https://danbooru.donmai.us/posts.json?tags=nakano_miku+rating%3Ag&limit=100&page=1": json.dumps(
                [danbooru_posts[1]]
            ).encode("utf-8"),
            "https://danbooru.donmai.us/posts.json?tags=nakano_miku+rating%3Ag&limit=100&page=2": b"[]",
            "https://danbooru.donmai.us/data/2002.png": png_seed2,
        }
    )
    with pytest.raises(CustomAssetImportError) as exc_info:
        await auto_discover_anime_asset(
            character_id="miku_nakano",
            emotion="happy",
            base_manifest=base_manifest,
            remove_background=False,
            custom_store=store,
            downloader=dl_only_rejected,  # type: ignore[arg-type]
            slot="v2",
        )
    assert exc_info.value.code == "auto_discover_quality_rejected"


def test_five_step_undo_ring_buffer_unreject_and_reset_discovery_history(
    isolated_client: tuple[TestClient, dict[str, str], Path],
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    client, headers, custom_dir = isolated_client

    # Perform 7 sequential imports on `happy` default -> 1 initial + 6 overwrites
    # Ring buffer must cap at 5 files on disk and pop LIFO 5 times, 6th returns 404.
    for idx in range(1, 8):
        img = _make_distinct_portrait_png(idx)
        resp = client.post(
            "/api/v1/characters/miku_nakano/assets/import",
            headers=headers,
            data={"emotion": "happy", "remove_background": "false", "slot": "default"},
            files={"file": (f"miku_{idx}.png", img, "image/png")},
        )
        assert resp.status_code == 200
        body = resp.json()
        expected_undo = min(idx - 1, 5)
        assert body["undo_count"] == expected_undo
        assert body["can_undo"] is (expected_undo > 0)

    undo_dir = custom_dir / "miku_nakano" / "undo_history"
    webp_backups = list(undo_dir.glob("*.webp"))
    assert len(webp_backups) == 5

    # GET /api/v1/characters reports undo_count == 5 for persistence across tab switches/restarts
    chars_resp = client.get("/api/v1/characters", headers=headers)
    assert chars_resp.status_code == 200
    miku_summary = next(
        c for c in chars_resp.json()["characters"] if c["character_id"] == "miku_nakano"
    )
    assert miku_summary["undo_count"] == 5

    # Pop 5 times LIFO
    for expected_rem in (4, 3, 2, 1, 0):
        undo_resp = client.post(
            "/api/v1/characters/miku_nakano/assets/custom/undo-last",
            headers=headers,
        )
        assert undo_resp.status_code == 200
        undo_body = undo_resp.json()
        assert undo_body["restored"] is True
        assert undo_body["asset"]["asset_id"] == "custom_happy"
        assert undo_body["remaining_undo_count"] == expected_rem

    # 6th undo returns 404 undo_backup_not_found
    empty_undo = client.post(
        "/api/v1/characters/miku_nakano/assets/custom/undo-last",
        headers=headers,
    )
    assert empty_undo.status_code == 404
    assert empty_undo.json()["detail"]["code"] == "undo_backup_not_found"

    # Auto-discover v1, then DELETE it -> records `rejected`, and UNDO unrejects it!
    from app.api.v1 import characters as characters_api
    from app.pipeline.custom_import import auto_discover_anime_asset as real_auto_discover

    seed_v1 = _make_distinct_portrait_png(12)
    danbooru_v1 = [
        {
            "id": 9001,
            "rating": "g",
            "tag_string": "nakano_miku solo smile upper_body",
            "image_width": 640,
            "image_height": 860,
            "fav_count": 50,
            "file_url": "https://danbooru.donmai.us/data/9001.png",
        }
    ]

    async def _wrapped_discover(**kwargs: Any) -> CustomAssetImportResult:
        kwargs["downloader"] = _FakeMultiSourceDownloader(
            {
                "https://danbooru.donmai.us/posts.json?tags=nakano_miku+rating%3Ag&limit=100&page=1": json.dumps(
                    danbooru_v1
                ).encode("utf-8"),
                "https://danbooru.donmai.us/posts.json?tags=nakano_miku+rating%3Ag&limit=100&page=2": b"[]",
                "https://danbooru.donmai.us/data/9001.png": seed_v1,
            }
        )
        return await real_auto_discover(**kwargs)

    monkeypatch.setattr(characters_api, "auto_discover_anime_asset", _wrapped_discover)

    disc_resp = client.post(
        "/api/v1/characters/miku_nakano/assets/auto-discover",
        headers=headers,
        json={"emotion": "happy", "remove_background": False, "slot": "v1"},
    )
    assert disc_resp.status_code == 200

    del_resp = client.delete(
        "/api/v1/characters/miku_nakano/assets/custom/custom_happy_v1",
        headers=headers,
    )
    assert del_resp.status_code == 200
    assert del_resp.json()["can_undo"] is True

    store = CustomAssetStore()
    hist_after_del = store.load_discovery_history("miku_nakano")
    assert any(e.post_id == "danbooru:9001" and e.status == "rejected" for e in hist_after_del)

    # Undo the delete -> restores custom_happy_v1 and removes `rejected` status
    undo_del = client.post(
        "/api/v1/characters/miku_nakano/assets/custom/undo-last",
        headers=headers,
    )
    assert undo_del.status_code == 200
    assert undo_del.json()["asset"]["asset_id"] == "custom_happy_v1"
    hist_after_undo = store.load_discovery_history("miku_nakano")
    assert not any(e.post_id == "danbooru:9001" and e.status == "rejected" for e in hist_after_undo)

    # Reset discovery history endpoint clears remaining entries
    store.record_discovery_history(
        "miku_nakano",
        source="konachan",
        post_id="konachan:555",
        sha256="abc123",
        emotion="happy",
        status="rejected",
    )
    reset_resp = client.delete(
        "/api/v1/characters/miku_nakano/assets/discovery-history",
        headers=headers,
    )
    assert reset_resp.status_code == 200
    assert reset_resp.json()["cleared_count"] >= 1
    assert store.load_discovery_history("miku_nakano") == []


@pytest.mark.asyncio
async def test_auto_discover_skips_corrupt_candidate_raising_sanitization_error(
    tmp_path: Path,
) -> None:
    store = CustomAssetStore(custom_root=tmp_path / "custom")
    pack_dir = Path(__file__).resolve().parents[1] / "app" / "resources" / "characters" / "miku_nakano"
    base_manifest = CharacterPackLoader.load_manifest(pack_dir, verify_files=True)

    good_img = _make_distinct_portrait_png(42)
    danbooru_posts = [
        {
            "id": 7771,
            "file_url": "https://danbooru.donmai.us/data/corrupt.png",
            "rating": "g",
            "tag_string": "nakano_miku solo smile upper_body",
            "fav_count": 300,
            "image_width": 1000,
            "image_height": 1400,
        },
        {
            "id": 7772,
            "file_url": "https://danbooru.donmai.us/data/good.png",
            "rating": "g",
            "tag_string": "nakano_miku solo smile upper_body",
            "fav_count": 250,
            "image_width": 1000,
            "image_height": 1400,
        },
    ]

    dl = _FakeMultiSourceDownloader(
        {
            "https://danbooru.donmai.us/posts.json?tags=nakano_miku+rating%3Ag&limit=100&page=1": json.dumps(
                danbooru_posts
            ).encode("utf-8"),
            "https://danbooru.donmai.us/posts.json?tags=nakano_miku+rating%3Ag&limit=100&page=2": b"[]",
            "https://danbooru.donmai.us/data/corrupt.png": b"<html>not an image</html>",
            "https://danbooru.donmai.us/data/good.png": good_img,
        }
    )

    result = await auto_discover_anime_asset(
        character_id="miku_nakano",
        emotion="happy",
        base_manifest=base_manifest,
        remove_background=False,
        custom_store=store,
        downloader=dl,  # type: ignore[arg-type]
        bg_engine_override="heuristic_fallback",
    )
    assert "booru_post:danbooru:7772" in result.asset.tags


def test_failed_import_or_discover_does_not_push_undo_backup(
    isolated_client: tuple[TestClient, dict[str, str], Path],
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from app.api.v1 import characters as characters_api

    client, headers, _custom_dir = isolated_client
    seed_img = _make_distinct_portrait_png(55)
    imp = client.post(
        "/api/v1/characters/miku_nakano/assets/import",
        headers=headers,
        data={"emotion": "happy", "remove_background": "false", "slot": "default"},
        files={"file": ("seed.png", seed_img, "image/png")},
    )
    assert imp.status_code == 200
    assert imp.json()["undo_count"] == 0

    # Failed upload (corrupt bytes) must not push a snapshot to undo stack
    bad_imp = client.post(
        "/api/v1/characters/miku_nakano/assets/import",
        headers=headers,
        data={"emotion": "happy", "remove_background": "false", "slot": "default"},
        files={"file": ("bad.png", b"not-an-image", "image/png")},
    )
    assert bad_imp.status_code in {400, 422}
    store = CustomAssetStore()
    assert store.get_undo_stack_count("miku_nakano") == 0

    # Failed auto-discover must not push a snapshot to undo stack either
    async def _fail_discover(**_kwargs: Any) -> Any:
        raise CustomAssetImportError("auto_discover_quality_rejected", "failed", status_code=422)

    monkeypatch.setattr(characters_api, "auto_discover_anime_asset", _fail_discover)
    bad_disc = client.post(
        "/api/v1/characters/miku_nakano/assets/auto-discover",
        headers=headers,
        json={"emotion": "happy", "remove_background": False, "slot": "default"},
    )
    assert bad_disc.status_code == 422
    assert store.get_undo_stack_count("miku_nakano") == 0


def test_score_discovery_candidate_rejects_landscape_across_all_3_sources() -> None:
    for src in ("danbooru", "konachan", "safebooru"):
        landscape = DiscoveryCandidate(
            source=src,
            raw_id="888",
            post_id=f"{src}:888",
            file_url=f"https://{src}.example/bg.jpg",
            width=3041,
            height=1710,
            score=100,
            tags=frozenset({"nakano_miku", "solo", "smile"}),
        )
        passed, score, _matched = score_discovery_candidate(landscape, "happy", "miku_nakano")
        assert passed is False, f"{src} should reject landscape 3041x1710"
        assert score == -999.0


def test_is_monochrome_or_lineart_pixel_chroma_gate() -> None:
    # Untagged grayscale manga page -> must be rejected
    bw = Image.new("RGBA", (256, 384), (245, 245, 245, 255))
    bw_draw = ImageDraw.Draw(bw)
    bw_draw.rectangle([40, 40, 210, 340], fill=(90, 90, 90, 255))
    bw_draw.rectangle([70, 80, 180, 220], fill=(25, 25, 25, 255))
    assert is_monochrome_or_lineart(bw) is True

    # Colorful anime character on large pure-white background -> must pass
    color = Image.new("RGBA", (256, 384), (255, 255, 255, 255))
    c_draw = ImageDraw.Draw(color)
    c_draw.rectangle([80, 60, 176, 340], fill=(235, 110, 160, 255))
    c_draw.ellipse([96, 80, 160, 144], fill=(95, 180, 245, 255))
    assert is_monochrome_or_lineart(color) is False


@pytest.mark.asyncio
async def test_auto_discover_rejects_poor_post_matting_framing_and_picks_next(
    tmp_path: Path,
) -> None:
    store = CustomAssetStore(custom_root=tmp_path / "custom")
    pack_dir = Path(__file__).resolve().parents[1] / "app" / "resources" / "characters" / "miku_nakano"
    base_manifest = CharacterPackLoader.load_manifest(pack_dir, verify_files=True)

    tiny_cut_img = _make_distinct_portrait_png(101)
    good_img = _make_distinct_portrait_png(102)
    danbooru_posts = [
        {
            "id": 8101,
            "file_url": "https://danbooru.donmai.us/data/tiny.png",
            "rating": "g",
            "tag_string": "nakano_miku solo smile upper_body",
            "fav_count": 500,
            "image_width": 900,
            "image_height": 1200,
        },
        {
            "id": 8102,
            "file_url": "https://danbooru.donmai.us/data/good.png",
            "rating": "g",
            "tag_string": "nakano_miku solo smile upper_body",
            "fav_count": 400,
            "image_width": 900,
            "image_height": 1200,
        },
    ]

    class _FramingGateBg:
        execution_provider = "CPUExecutionProvider"
        model_name = "test-framing-bg"

        async def remove_background(
            self, image_bytes: bytes, **_kwargs: Any
        ) -> tuple[bytes, dict[str, Any]]:
            # First candidate becomes a tiny 240x180 figure at the bottom; second stays full-height
            if image_bytes == tiny_cut_img:
                tiny = Image.new("RGBA", (640, 860), (0, 0, 0, 0))
                ImageDraw.Draw(tiny).rectangle([200, 680, 440, 860], fill=(220, 120, 160, 255))
                buf = io.BytesIO()
                tiny.save(buf, format="PNG")
                return buf.getvalue(), {}
            return image_bytes, {}

        def release(self) -> None:
            return None

    dl = _FakeMultiSourceDownloader(
        {
            "https://danbooru.donmai.us/posts.json?tags=nakano_miku+rating%3Ag&limit=100&page=1": json.dumps(
                danbooru_posts
            ).encode("utf-8"),
            "https://danbooru.donmai.us/posts.json?tags=nakano_miku+rating%3Ag&limit=100&page=2": b"[]",
            "https://danbooru.donmai.us/data/tiny.png": tiny_cut_img,
            "https://danbooru.donmai.us/data/good.png": good_img,
        }
    )

    result = await auto_discover_anime_asset(
        character_id="miku_nakano",
        emotion="happy",
        base_manifest=base_manifest,
        remove_background=True,
        custom_store=store,
        downloader=dl,  # type: ignore[arg-type]
        bg_provider=_FramingGateBg(),
    )
    assert "booru_post:danbooru:8102" in result.asset.tags


def test_history_preserves_source_sha256_and_fills_missing_perceptual_hashes(
    isolated_client: tuple[TestClient, dict[str, str], Path],
) -> None:
    client, headers, _custom_dir = isolated_client
    store = CustomAssetStore()
    legacy_bytes = _make_distinct_portrait_png(66)
    original_src_hash = "a" * 64
    # Seed an asset that has `source_sha256` but intentionally lacks `dhash:`/`phash:` tags
    store.save_custom_asset(
        "miku_nakano",
        "shy",
        legacy_bytes,
        state="speaking",
        outfit="school_uniform",
        slot="v1",
        tags=["auto_discovered", "source:danbooru", "booru_post:danbooru:6601", f"source_sha256:{original_src_hash}"],
    )

    del_resp = client.delete(
        "/api/v1/characters/miku_nakano/assets/custom/custom_shy_v1",
        headers=headers,
    )
    assert del_resp.status_code == 200
    history = store.load_discovery_history("miku_nakano")
    entry = next(e for e in history if e.post_id == "danbooru:6601")
    assert entry.sha256 == original_src_hash
    assert entry.dhash is not None
    assert entry.phash is not None


@pytest.mark.asyncio
async def test_delete_variant_auto_refill_and_undo_cancellation(
    isolated_client: tuple[TestClient, dict[str, str], Path],
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from app.api.v1 import characters as characters_api
    from app.main import app as fastapi_app

    client, headers, _custom_dir = isolated_client
    store = CustomAssetStore()
    old_bytes = _make_distinct_portrait_png(71)
    store.save_custom_asset(
        "miku_nakano",
        "happy",
        old_bytes,
        state="speaking",
        outfit="school_uniform",
        slot="v2",
        tags=["auto_discovered", "source:danbooru", "booru_post:danbooru:7101"],
    )
    # Also seed a default asset so we can verify `auto_refill=true` does NOT trigger for default
    store.save_custom_asset(
        "miku_nakano",
        "pout",
        _make_distinct_portrait_png(72),
        state="speaking",
        outfit="school_uniform",
        slot="default",
        tags=["user_uploaded"],
    )

    refill_started = threading.Event()
    allow_refill_finish = threading.Event()

    async def _slow_discover(**kwargs: Any) -> CustomAssetImportResult:
        refill_started.set()
        while not allow_refill_finish.is_set():
            await asyncio.sleep(0.01)
        should_abort = kwargs.get("should_abort")
        if callable(should_abort) and should_abort():
            raise asyncio.CancelledError("aborted")
        pack_dir = Path(__file__).resolve().parents[1] / "app" / "resources" / "characters" / "miku_nakano"
        manifest = CharacterPackLoader.load_manifest(pack_dir, verify_files=True)
        return await import_custom_anime_asset(
            _make_distinct_portrait_png(73),
            character_id="miku_nakano",
            emotion=kwargs["emotion"],
            base_manifest=manifest,
            remove_background=False,
            custom_store=store,
            slot=kwargs["slot"],
            should_abort=should_abort,
        )

    from app.pipeline.custom_import import import_custom_anime_asset

    monkeypatch.setattr(characters_api, "auto_discover_anime_asset", _slow_discover)

    # 1. Default slot with auto_refill=true MUST NOT schedule refill
    del_default = client.delete(
        "/api/v1/characters/miku_nakano/assets/custom/custom_pout?auto_refill=true",
        headers=headers,
    )
    assert del_default.status_code == 200
    assert del_default.json()["auto_refill_scheduled"] is False

    # 2. Variant v2 with auto_refill=true schedules refill, then Undo cancels it cleanly
    del_v2 = client.delete(
        "/api/v1/characters/miku_nakano/assets/custom/custom_happy_v2?auto_refill=true",
        headers=headers,
    )
    assert del_v2.status_code == 200
    assert del_v2.json()["auto_refill_scheduled"] is True
    undo_before = del_v2.json()["undo_count"]

    for _ in range(200):
        if refill_started.is_set():
            break
        await asyncio.sleep(0.01)
    assert refill_started.is_set()

    undo_resp = client.post(
        "/api/v1/characters/miku_nakano/assets/custom/undo-last",
        headers=headers,
    )
    assert undo_resp.status_code == 200
    assert undo_resp.json()["asset"]["asset_id"] == "custom_happy_v2"
    assert undo_resp.json()["remaining_undo_count"] == undo_before - 1

    allow_refill_finish.set()
    await asyncio.sleep(0.05)
    # Old asset must still be intact (not overwritten by aborted refill)
    resolved = store.resolve_custom_asset_file("miku_nakano", "custom_happy_v2")
    assert resolved is not None
    assert resolved[0].read_bytes() == old_bytes

    # 3. Verify refill completes & does NOT push an extra undo entry when not cancelled
    del_v2_again = client.delete(
        "/api/v1/characters/miku_nakano/assets/custom/custom_happy_v2?auto_refill=true",
        headers=headers,
    )
    assert del_v2_again.status_code == 200
    assert del_v2_again.json()["auto_refill_scheduled"] is True
    undo_after_delete = del_v2_again.json()["undo_count"]
    for _ in range(200):
        if store.resolve_custom_asset_file("miku_nakano", "custom_happy_v2") is not None:
            break
        await asyncio.sleep(0.01)
    assert store.resolve_custom_asset_file("miku_nakano", "custom_happy_v2") is not None
    assert store.get_undo_stack_count("miku_nakano") == undo_after_delete
    _ = fastapi_app


@pytest.mark.asyncio
async def test_rotate_stale_variant_respects_active_refill_and_user_cancellation(
    tmp_path: Path,
) -> None:
    from app.pipeline.custom_import import (
        CharacterAssetBootstrapManager,
        import_custom_anime_asset,
    )

    store = CustomAssetStore(custom_root=tmp_path / "custom")
    pack_dir = Path(__file__).resolve().parents[1] / "app" / "resources" / "characters" / "miku_nakano"
    base_manifest = CharacterPackLoader.load_manifest(pack_dir, verify_files=True)

    # Seed all v1/v2 except comforting_v2 so rotate_stale_variant targets comforting_v2
    for emo in ("neutral", "happy", "shy", "pout", "comforting"):
        for slot in ("v1", "v2"):
            if emo == "comforting" and slot == "v2":
                continue
            store.save_custom_asset(
                "miku_nakano",
                emo,
                _make_distinct_portrait_png(80),
                state="speaking",
                outfit=base_manifest.default_outfit,
                slot=slot,
            )

    manager = CharacterAssetBootstrapManager()
    refill_started = asyncio.Event()
    allow_refill_finish = asyncio.Event()

    async def _blocking_refill_discover(**kwargs: Any) -> CustomAssetImportResult:
        refill_started.set()
        await allow_refill_finish.wait()
        return await import_custom_anime_asset(
            _make_distinct_portrait_png(81),
            character_id="miku_nakano",
            emotion=kwargs["emotion"],
            base_manifest=base_manifest,
            remove_background=False,
            custom_store=store,
            slot=kwargs["slot"],
        )

    # (a) While schedule_slot_refill is active on comforting_v2, rotate_stale_variant returns bootstrap_running
    assert manager.schedule_slot_refill(
        character_id="miku_nakano",
        emotion="comforting",
        slot="v2",
        base_manifest=base_manifest,
        remove_background=False,
        custom_store=store,
        discover_fn=_blocking_refill_discover,
    )
    await asyncio.wait_for(refill_started.wait(), timeout=2.0)

    busy_res = await manager.rotate_stale_variant(
        character_id="miku_nakano",
        base_manifest=base_manifest,
        remove_background=False,
        custom_store=store,
        discover_fn=_blocking_refill_discover,
    )
    assert busy_res.rotated is False
    assert busy_res.reason == "bootstrap_running"

    allow_refill_finish.set()
    await manager.wait_for_slot_refill("miku_nakano", "custom_comforting_v2")

    # (b) While rotate_stale_variant is running on an empty slot, cancel_slot_refill aborts cleanly
    store.delete_custom_asset("miku_nakano", "custom_comforting_v2")
    rot_started = asyncio.Event()
    allow_rot_finish = asyncio.Event()
    user_restored_bytes = _make_distinct_portrait_png(99)

    async def _slow_rotate_discover(**kwargs: Any) -> CustomAssetImportResult:
        rot_started.set()
        await allow_rot_finish.wait()
        return await import_custom_anime_asset(
            _make_distinct_portrait_png(82),
            character_id="miku_nakano",
            emotion=kwargs["emotion"],
            base_manifest=base_manifest,
            remove_background=False,
            custom_store=store,
            slot=kwargs["slot"],
            should_abort=kwargs.get("should_abort"),
        )

    rot_task = asyncio.create_task(
        manager.rotate_stale_variant(
            character_id="miku_nakano",
            base_manifest=base_manifest,
            remove_background=False,
            custom_store=store,
            discover_fn=_slow_rotate_discover,
        )
    )
    await asyncio.wait_for(rot_started.wait(), timeout=2.0)

    # Simulate user Undo/Upload restoring custom_comforting_v2 and cancelling slot
    store.save_custom_asset(
        "miku_nakano",
        "comforting",
        user_restored_bytes,
        state="speaking",
        outfit=base_manifest.default_outfit,
        slot="v2",
        tags=["user_uploaded"],
    )
    manager.cancel_slot_refill("miku_nakano", "custom_comforting_v2")
    allow_rot_finish.set()

    rot_res = await rot_task
    assert rot_res.rotated is False
    assert rot_res.reason == "aborted_by_user_action"

    # Restored user image must remain untouched
    resolved = store.resolve_custom_asset_file("miku_nakano", "custom_comforting_v2")
    assert resolved is not None
    assert resolved[0].read_bytes() == user_restored_bytes
    await manager.shutdown()


@pytest.mark.asyncio
async def test_rotation_settings_endpoint_auth_validation_and_persistence(
    isolated_client: tuple[TestClient, dict[str, str], Path],
) -> None:
    client, headers, _custom_dir = isolated_client

    # 401 without session token
    unauth = client.patch(
        "/api/v1/characters/miku_nakano/assets/rotation-settings",
        json={"auto_rotate_all": False},
    )
    assert unauth.status_code == 401

    # 422 on invalid emotion name
    bad_emo = client.patch(
        "/api/v1/characters/miku_nakano/assets/rotation-settings",
        headers=headers,
        json={"paused_emotions": ["excited_nonexistent"]},
    )
    assert bad_emo.status_code == 422

    # Valid PATCH persists to rotation_prefs.json and shows on GET /api/v1/characters
    ok_resp = client.patch(
        "/api/v1/characters/miku_nakano/assets/rotation-settings",
        headers=headers,
        json={"auto_rotate_all": False, "paused_emotions": ["SHY", "happy", "shy"]},
    )
    assert ok_resp.status_code == 200
    assert ok_resp.json() == {
        "character_id": "miku_nakano",
        "auto_rotate_all": False,
        "paused_emotions": ["happy", "shy"],
    }

    chars_resp = client.get("/api/v1/characters", headers=headers)
    assert chars_resp.status_code == 200
    miku = next(c for c in chars_resp.json()["characters"] if c["character_id"] == "miku_nakano")
    assert miku["auto_rotate_all"] is False
    assert miku["paused_rotation_emotions"] == ["happy", "shy"]


@pytest.mark.asyncio
async def test_global_pause_blocks_background_discovery_but_allows_manual_and_chat_rotation(
    isolated_client: tuple[TestClient, dict[str, str], Path],
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from app.api.v1 import characters as characters_api
    from app.domain.asset_resolver import CharacterAssetResolver
    from app.orchestrator.visual_engine import EmotionVisualEngine
    from app.pipeline.custom_import import CharacterAssetBootstrapManager, auto_discover_anime_asset

    client, headers, _custom_dir = isolated_client
    store = CustomAssetStore()
    pack_dir = Path(__file__).resolve().parents[1] / "app" / "resources" / "characters" / "miku_nakano"
    base_manifest = CharacterPackLoader.load_manifest(pack_dir, verify_files=True)

    for slot in ("default", "v1", "v2"):
        store.save_custom_asset(
            "miku_nakano",
            "happy",
            _make_distinct_portrait_png(90 + (0 if slot == "default" else int(slot[1]))),
            state="speaking",
            outfit=base_manifest.default_outfit,
            slot=slot,
        )

    patch_resp = client.patch(
        "/api/v1/characters/miku_nakano/assets/rotation-settings",
        headers=headers,
        json={"auto_rotate_all": False},
    )
    assert patch_resp.status_code == 200

    # 1. Background rotate_stale_variant & start_bootstrap are blocked
    manager = CharacterAssetBootstrapManager()
    rot_res = await manager.rotate_stale_variant(
        character_id="miku_nakano",
        base_manifest=base_manifest,
        remove_background=False,
        custom_store=store,
    )
    assert rot_res.rotated is False
    assert rot_res.reason == "rotation_paused_by_user"

    boot_plan = await manager.start_bootstrap(
        character_id="miku_nakano",
        base_manifest=base_manifest,
        remove_background=False,
        custom_store=store,
    )
    assert boot_plan.started is False
    assert boot_plan.status == "already_complete"

    # 2. DELETE ?auto_refill=true does NOT schedule refill when paused
    del_resp = client.delete(
        "/api/v1/characters/miku_nakano/assets/custom/custom_happy_v2?auto_refill=true",
        headers=headers,
    )
    assert del_resp.status_code == 200
    assert del_resp.json()["auto_refill_scheduled"] is False

    # Restore v2 via manual upload -> MUST succeed (200)
    imp_resp = client.post(
        "/api/v1/characters/miku_nakano/assets/import",
        headers=headers,
        data={"emotion": "happy", "remove_background": "false", "slot": "v2"},
        files={"file": ("manual.png", _make_distinct_portrait_png(93), "image/png")},
    )
    assert imp_resp.status_code == 200

    # Manual auto-discover -> MUST succeed (200)
    manual_img = _make_distinct_portrait_png(94)

    async def _wrapped_manual_discover(**kwargs: Any) -> CustomAssetImportResult:
        kwargs["downloader"] = _FakeMultiSourceDownloader(
            {
                "https://danbooru.donmai.us/posts.json?tags=nakano_miku+rating%3Ag&limit=100&page=1": json.dumps(
                    [
                        {
                            "id": 9401,
                            "rating": "g",
                            "tag_string": "nakano_miku solo smile upper_body",
                            "image_width": 640,
                            "image_height": 860,
                            "fav_count": 50,
                            "file_url": "https://danbooru.donmai.us/data/9401.png",
                        }
                    ]
                ).encode("utf-8"),
                "https://danbooru.donmai.us/posts.json?tags=nakano_miku+rating%3Ag&limit=100&page=2": b"[]",
                "https://danbooru.donmai.us/data/9401.png": manual_img,
            }
        )
        return await auto_discover_anime_asset(**kwargs)

    monkeypatch.setattr(characters_api, "auto_discover_anime_asset", _wrapped_manual_discover)
    disc_resp = client.post(
        "/api/v1/characters/miku_nakano/assets/auto-discover",
        headers=headers,
        json={"emotion": "happy", "remove_background": False, "slot": "v1"},
    )
    assert disc_resp.status_code == 200

    # 3. Chat rotation across existing 3 sprites (default -> v1 -> v2) STILL works!
    merged_manifest = store.overlay_manifest(base_manifest)
    engine = EmotionVisualEngine(CharacterAssetResolver(merged_manifest))
    seen: list[str] = []
    prev: str | None = None
    for _ in range(3):
        st = engine.resolve_visual_state(
            character_id="miku_nakano",
            emotion="happy",
            previous_asset_id=prev,
        )
        seen.append(st.asset_id)
        prev = st.asset_id
    assert seen == ["custom_happy", "custom_happy_v1", "custom_happy_v2"]


@pytest.mark.asyncio
async def test_per_emotion_pause_skips_paused_emotion_and_cancels_inflight_rotate(
    isolated_client: tuple[TestClient, dict[str, str], Path],
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from app.api.v1 import characters as characters_api
    from app.pipeline.custom_import import CharacterAssetBootstrapManager, import_custom_anime_asset

    client, headers, _custom_dir = isolated_client
    store = CustomAssetStore()
    pack_dir = Path(__file__).resolve().parents[1] / "app" / "resources" / "characters" / "miku_nakano"
    base_manifest = CharacterPackLoader.load_manifest(pack_dir, verify_files=True)

    # Seed neutral & happy v1/v2, leave shy_v1 missing -> with shy paused, rotate must skip shy
    for emo in ("neutral", "happy", "shy", "pout", "comforting"):
        for slot in ("v1", "v2"):
            if emo in ("shy", "happy") and slot == "v2":
                continue
            store.save_custom_asset(
                "miku_nakano",
                emo,
                _make_distinct_portrait_png(95),
                state="speaking",
                outfit=base_manifest.default_outfit,
                slot=slot,
            )

    patch_resp = client.patch(
        "/api/v1/characters/miku_nakano/assets/rotation-settings",
        headers=headers,
        json={"auto_rotate_all": True, "paused_emotions": ["shy"]},
    )
    assert patch_resp.status_code == 200

    async def _fast_refill_stub(**kwargs: Any) -> CustomAssetImportResult:
        return await import_custom_anime_asset(
            _make_distinct_portrait_png(96),
            character_id="miku_nakano",
            emotion=kwargs["emotion"],
            base_manifest=base_manifest,
            remove_background=False,
            custom_store=store,
            slot=kwargs["slot"],
            should_abort=kwargs.get("should_abort"),
        )

    monkeypatch.setattr(characters_api, "auto_discover_anime_asset", _fast_refill_stub)

    # DELETE shy_v1 with auto_refill=true -> NOT scheduled; DELETE happy_v1 -> scheduled
    del_shy = client.delete(
        "/api/v1/characters/miku_nakano/assets/custom/custom_shy_v1?auto_refill=true",
        headers=headers,
    )
    assert del_shy.status_code == 200
    assert del_shy.json()["auto_refill_scheduled"] is False

    del_happy = client.delete(
        "/api/v1/characters/miku_nakano/assets/custom/custom_happy_v1?auto_refill=true",
        headers=headers,
    )
    assert del_happy.status_code == 200
    assert del_happy.json()["auto_refill_scheduled"] is True

    # Test rotate_stale_variant on a clean manager: skips shy_v2 and fills happy_v1
    store.delete_custom_asset("miku_nakano", "custom_happy_v1")
    manager = CharacterAssetBootstrapManager()

    picked_targets: list[tuple[str, str]] = []

    async def _pick_happy(**kwargs: Any) -> CustomAssetImportResult:
        picked_targets.append((kwargs["emotion"], kwargs["slot"]))
        return await import_custom_anime_asset(
            _make_distinct_portrait_png(96),
            character_id="miku_nakano",
            emotion=kwargs["emotion"],
            base_manifest=base_manifest,
            remove_background=False,
            custom_store=store,
            slot=kwargs["slot"],
            should_abort=kwargs.get("should_abort"),
        )

    rot_res = await manager.rotate_stale_variant(
        character_id="miku_nakano",
        base_manifest=base_manifest,
        remove_background=False,
        custom_store=store,
        discover_fn=_pick_happy,
    )
    assert rot_res.rotated is True
    assert picked_targets == [("happy", "v1")]

    # Concurrency test: unlock shy, start rotate_stale_variant for shy_v2, then PATCH lock shy mid-flight
    client.patch(
        "/api/v1/characters/miku_nakano/assets/rotation-settings",
        headers=headers,
        json={"paused_emotions": []},
    )
    rot_started = asyncio.Event()
    allow_finish = asyncio.Event()

    async def _slow_shy_discover(**kwargs: Any) -> CustomAssetImportResult:
        rot_started.set()
        while not allow_finish.is_set():
            await asyncio.sleep(0.01)
        return await import_custom_anime_asset(
            _make_distinct_portrait_png(97),
            character_id="miku_nakano",
            emotion=kwargs["emotion"],
            base_manifest=base_manifest,
            remove_background=False,
            custom_store=store,
            slot=kwargs["slot"],
            should_abort=kwargs.get("should_abort"),
        )

    rot_task = asyncio.create_task(
        manager.rotate_stale_variant(
            character_id="miku_nakano",
            base_manifest=base_manifest,
            remove_background=False,
            custom_store=store,
            discover_fn=_slow_shy_discover,
        )
    )
    await asyncio.wait_for(rot_started.wait(), timeout=2.0)

    lock_resp = client.patch(
        "/api/v1/characters/miku_nakano/assets/rotation-settings",
        headers=headers,
        json={"paused_emotions": ["shy"]},
    )
    assert lock_resp.status_code == 200
    allow_finish.set()

    aborted_res = await rot_task
    assert aborted_res.rotated is False
    assert aborted_res.reason == "aborted_by_user_action"
    assert store.resolve_custom_asset_file("miku_nakano", "custom_shy_v2") is None
