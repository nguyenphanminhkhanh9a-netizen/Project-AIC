"""Tests for PR #44: 3-source curated discovery, 3-layer dedup (pHash/dHash), 5-step undo & reset."""

from __future__ import annotations

import io
import json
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
