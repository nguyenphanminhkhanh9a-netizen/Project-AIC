"""Tests for non-blocking per-character anime sprite auto-bootstrap."""

from __future__ import annotations

import asyncio
import hashlib
import json
from io import BytesIO
from pathlib import Path
from typing import Any

import pytest
from fastapi.testclient import TestClient
from PIL import Image

from app.core import config as app_config
from app.domain.character import AssetDefinition, CharacterManifest
from app.main import create_app
from app.pipeline.custom_import import (
    BOOTSTRAP_EMOTION_ORDER,
    CharacterAssetBootstrapManager,
    CustomAssetImportError,
    CustomAssetImportResult,
    auto_discover_anime_asset,
)
from app.pipeline.security.safe_downloader import SafeDownloaderError
from app.storage.character_pack import CharacterPackLoader
from app.storage.custom_asset_store import CustomAssetStore


def _make_webp_bytes(color: tuple[int, int, int, int] = (255, 92, 147, 255)) -> bytes:
    img = Image.new("RGBA", (64, 96), color)
    buf = BytesIO()
    img.save(buf, format="WEBP")
    return buf.getvalue()


def _load_character_manifest(character_id: str) -> CharacterManifest:
    pack_dir = (
        Path(__file__).resolve().parents[1]
        / "app"
        / "resources"
        / "characters"
        / character_id
    )
    return CharacterPackLoader.load_manifest(pack_dir, verify_files=True)


def _load_miku_manifest() -> CharacterManifest:
    return _load_character_manifest("miku_nakano")


@pytest.mark.asyncio
async def test_bootstrap_prioritizes_neutral_and_skips_existing_user_assets(
    tmp_path: Path,
) -> None:
    store = CustomAssetStore(custom_root=tmp_path / "custom")
    base_manifest = _load_character_manifest("sora_kurosaki")

    # Pre-seed user-uploaded "happy" custom sprite — bootstrap must NOT overwrite it.
    user_happy = store.save_custom_asset(
        "sora_kurosaki",
        "happy",
        _make_webp_bytes((10, 200, 120, 255)),
        state="speaking",
        outfit=base_manifest.default_outfit,
        width=64,
        height=96,
    )

    discovered_order: list[str] = []
    ready_callbacks: list[str] = []

    async def fake_discover(
        *,
        character_id: str,
        emotion: str,
        base_manifest: CharacterManifest,
        remove_background: bool = True,
        custom_store: CustomAssetStore | None = None,
    ) -> CustomAssetImportResult:
        discovered_order.append(emotion)
        target_store = custom_store if custom_store is not None else store
        saved = target_store.save_custom_asset(
            character_id,
            emotion,
            _make_webp_bytes(),
            state="idle" if emotion == "neutral" else "speaking",
            outfit=base_manifest.default_outfit,
            width=64,
            height=96,
            tags=["auto_discovered"],
        )
        return CustomAssetImportResult(
            asset=saved,
            bg_removal_engine="heuristic_fallback",
            width=64,
            height=96,
        )

    async def on_ready(_char_id: str, result: CustomAssetImportResult) -> None:
        ready_callbacks.append(result.asset.emotion)

    manager = CharacterAssetBootstrapManager()
    plan = await manager.start_bootstrap(
        character_id="sora_kurosaki",
        base_manifest=base_manifest,
        fill_variants=False,
        custom_store=store,
        on_asset_ready=on_ready,
        discover_fn=fake_discover,
    )
    assert plan.status == "started"
    assert plan.started is True
    assert plan.existing_custom_emotions == ["happy"]
    assert plan.missing_emotions == ["neutral", "shy", "pout", "comforting"]

    await manager.wait_for_character("sora_kurosaki")

    assert discovered_order[0] == "neutral"
    assert discovered_order == ["neutral", "shy", "pout", "comforting"]
    assert ready_callbacks == ["neutral", "shy", "pout", "comforting"]

    final_assets = {a.emotion: a for a in store.load_custom_assets("sora_kurosaki")}
    assert set(final_assets.keys()) == set(BOOTSTRAP_EMOTION_ORDER)
    assert final_assets["happy"].asset_id == user_happy.asset_id
    assert "auto_discovered" not in final_assets["happy"].tags


@pytest.mark.asyncio
async def test_miku_bootstrap_preserves_core_neutral_and_discovers_four_emotions(
    tmp_path: Path,
) -> None:
    store = CustomAssetStore(custom_root=tmp_path / "custom")
    base_manifest = _load_miku_manifest()
    discovered_order: list[str] = []

    async def fake_discover(
        *,
        character_id: str,
        emotion: str,
        base_manifest: CharacterManifest,
        remove_background: bool = True,
        custom_store: CustomAssetStore | None = None,
    ) -> CustomAssetImportResult:
        discovered_order.append(emotion)
        target_store = custom_store if custom_store is not None else store
        saved = target_store.save_custom_asset(
            character_id,
            emotion,
            _make_webp_bytes((20 + len(discovered_order) * 30, 92, 147, 255)),
            state="speaking",
            outfit=base_manifest.default_outfit,
            width=64,
            height=96,
            tags=["auto_discovered"],
        )
        return CustomAssetImportResult(
            asset=saved,
            bg_removal_engine="heuristic_fallback",
            width=64,
            height=96,
        )

    manager = CharacterAssetBootstrapManager()
    plan = await manager.start_bootstrap(
        character_id="miku_nakano",
        base_manifest=base_manifest,
        fill_variants=False,
        custom_store=store,
        discover_fn=fake_discover,
    )
    assert plan.status == "started"
    assert plan.missing_emotions == ["happy", "shy", "pout", "comforting"]
    await manager.wait_for_character("miku_nakano")
    assert discovered_order == ["happy", "shy", "pout", "comforting"]

    final_assets = {a.emotion: a for a in store.load_custom_assets("miku_nakano")}
    assert "neutral" not in final_assets
    assert set(final_assets.keys()) == {"happy", "shy", "pout", "comforting"}


@pytest.mark.asyncio
async def test_bootstrap_is_idempotent_while_running_and_after_completion(
    tmp_path: Path,
) -> None:
    store = CustomAssetStore(custom_root=tmp_path / "custom")
    base_manifest = _load_miku_manifest()
    gate = asyncio.Event()
    calls = 0

    async def slow_discover(
        *,
        character_id: str,
        emotion: str,
        base_manifest: CharacterManifest,
        remove_background: bool = True,
        custom_store: CustomAssetStore | None = None,
    ) -> CustomAssetImportResult:
        nonlocal calls
        calls += 1
        if emotion == "happy":
            await gate.wait()
        target_store = custom_store if custom_store is not None else store
        saved = target_store.save_custom_asset(
            character_id,
            emotion,
            _make_webp_bytes((10 + calls * 35, 92, 147, 255)),
            state="idle",
            outfit=base_manifest.default_outfit,
            width=64,
            height=96,
        )
        return CustomAssetImportResult(
            asset=saved,
            bg_removal_engine="heuristic_fallback",
            width=64,
            height=96,
        )

    manager = CharacterAssetBootstrapManager()
    first = await manager.start_bootstrap(
        character_id="miku_nakano",
        base_manifest=base_manifest,
        fill_variants=False,
        custom_store=store,
        discover_fn=slow_discover,
    )
    assert first.status == "started"

    # Concurrent second call while task is active must NOT spawn a duplicate task.
    second = await manager.start_bootstrap(
        character_id="miku_nakano",
        base_manifest=base_manifest,
        fill_variants=False,
        custom_store=store,
        discover_fn=slow_discover,
    )
    assert second.status == "already_running"
    assert second.started is False

    gate.set()
    await manager.wait_for_character("miku_nakano")
    assert calls == 4

    third = await manager.start_bootstrap(
        character_id="miku_nakano",
        base_manifest=base_manifest,
        fill_variants=False,
        custom_store=store,
        discover_fn=slow_discover,
    )
    assert third.status == "already_complete"
    assert third.started is False
    assert third.missing_emotions == []
    assert calls == 4


@pytest.mark.asyncio
async def test_bootstrap_continues_when_one_emotion_fails_network(
    tmp_path: Path,
) -> None:
    store = CustomAssetStore(custom_root=tmp_path / "custom")
    base_manifest = _load_miku_manifest()

    async def flaky_discover(
        *,
        character_id: str,
        emotion: str,
        base_manifest: CharacterManifest,
        remove_background: bool = True,
        custom_store: CustomAssetStore | None = None,
    ) -> CustomAssetImportResult:
        if emotion == "shy":
            raise CustomAssetImportError(
                "auto_discover_network_error",
                "Simulated offline error",
                status_code=502,
            )
        target_store = custom_store if custom_store is not None else store
        saved: AssetDefinition = target_store.save_custom_asset(
            character_id,
            emotion,
            _make_webp_bytes(),
            state="idle",
            outfit=base_manifest.default_outfit,
            width=64,
            height=96,
        )
        return CustomAssetImportResult(
            asset=saved,
            bg_removal_engine="heuristic_fallback",
            width=64,
            height=96,
        )

    manager = CharacterAssetBootstrapManager()
    plan = await manager.start_bootstrap(
        character_id="miku_nakano",
        base_manifest=base_manifest,
        fill_variants=False,
        custom_store=store,
        discover_fn=flaky_discover,
    )
    assert plan.status == "started"
    await manager.wait_for_character("miku_nakano")

    saved_emotions = {a.emotion for a in store.load_custom_assets("miku_nakano")}
    assert saved_emotions == {"happy", "pout", "comforting"}


def test_auto_bootstrap_endpoint_requires_auth_and_validates_character(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(app_config.settings, "database_path", str(tmp_path / "aic.db"))
    monkeypatch.setattr(app_config.settings, "custom_characters_dir", str(tmp_path / "custom"))
    monkeypatch.setattr(app_config.settings, "session_token", "test-bootstrap-token")

    store = CustomAssetStore(custom_root=tmp_path / "custom")
    base_manifest = _load_miku_manifest()
    for idx, emotion in enumerate(BOOTSTRAP_EMOTION_ORDER):
        store.save_custom_asset(
            "miku_nakano",
            emotion,
            _make_webp_bytes((20 + idx * 40, 80 + idx * 20, 180 - idx * 20, 255)),
            state="idle",
            outfit=base_manifest.default_outfit,
            width=64,
            height=96,
        )

    app = create_app()
    with TestClient(app) as client:
        unauth = client.post("/api/v1/characters/miku_nakano/assets/auto-bootstrap", json={})
        assert unauth.status_code == 401

        invalid_id = client.post(
            "/api/v1/characters/..bad/assets/auto-bootstrap",
            headers={"X-AIC-Session-Token": "test-bootstrap-token"},
            json={},
        )
        assert invalid_id.status_code == 400

        missing_char = client.post(
            "/api/v1/characters/unknown_char/assets/auto-bootstrap",
            headers={"X-AIC-Session-Token": "test-bootstrap-token"},
            json={},
        )
        assert missing_char.status_code == 404

        ok = client.post(
            "/api/v1/characters/miku_nakano/assets/auto-bootstrap",
            headers={"X-AIC-Session-Token": "test-bootstrap-token"},
            json={"remove_background": True, "fill_variants": False},
        )
        assert ok.status_code == 200
        body = ok.json()
        assert body["character_id"] == "miku_nakano"
        assert body["status"] == "already_complete"
        assert body["started"] is False
        assert body["missing_emotions"] == []


def test_miku_manifest_verifies_promoted_idle_neutral_sha256() -> None:
    manifest = _load_miku_manifest()
    neutral = next(a for a in manifest.assets if a.asset_id == "miku_core_idle_neutral")
    assert neutral.sha256 == "6045e0377c58e5fa603afcaf721484cb250df2124834340035260b020c1fcffe"
    assert neutral.resolution.width == 1024
    assert neutral.resolution.height == 1536


def _make_distinct_cqs_png(seed_r: int, seed_g: int, seed_b: int) -> bytes:
    """Create a 512x768 RGBA checkerboard silhouette that passes CQSQualityGate cleanly."""
    img = Image.new("RGBA", (512, 768), (0, 0, 0, 0))
    from PIL import ImageDraw

    draw = ImageDraw.Draw(img)
    for y in range(64, 704, 32):
        for x in range(80, 432, 32):
            color = (
                (seed_r, seed_g, seed_b, 255)
                if ((x // 32) + (y // 32)) % 2 == 0
                else (255 - seed_r, 255 - seed_g, seed_b, 255)
            )
            draw.rectangle([x, y, x + 31, y + 31], fill=color)
    # Add seed-unique spatial geometry so dHash/pHash distinguish candidates
    shift_x = 90 + (seed_r % 7) * 35
    shift_y = 110 + (seed_g % 6) * 85
    draw.ellipse([shift_x, shift_y, shift_x + 120, shift_y + 140], fill=(255, 250, 240, 255))
    draw.rectangle([100, 700 - (seed_b % 5) * 90, 410, 730 - (seed_b % 5) * 90], fill=(20, 20, 40, 255))
    buf = BytesIO()
    img.save(buf, format="PNG")
    return buf.getvalue()


@pytest.mark.asyncio
async def test_auto_bootstrap_and_rediscover_never_duplicate_candidates(
    tmp_path: Path,
) -> None:
    store = CustomAssetStore(custom_root=tmp_path / "custom")
    base_manifest = _load_miku_manifest()

    # 6 distinct candidates, always returned in the exact same order across all queries
    candidate_imgs = {
        f"https://safebooru.org/images/p{i}.png": _make_distinct_cqs_png(
            30 + i * 35, 60 + i * 25, 220 - i * 25
        )
        for i in range(1, 7)
    }
    posts_payload = [
        {"id": 100 + i, "file_url": f"https://safebooru.org/images/p{i}.png"}
        for i in range(1, 7)
    ]

    class _FakeDownloader:
        async def download(self, url: str) -> bytes:
            if "safebooru.org/index.php" in url:
                return json.dumps(posts_payload).encode("utf-8")
            if url in candidate_imgs:
                return candidate_imgs[url]
            raise SafeDownloaderError(f"Unmocked URL: {url}")

    class _NoopBg:
        execution_provider = "CPUExecutionProvider"
        model_name = "noop"

        async def remove_background(
            self, image_bytes: bytes, **kwargs: Any
        ) -> tuple[bytes, dict[str, Any]]:
            return image_bytes, {}

        def release(self) -> None:
            return None

    fake_dl = _FakeDownloader()
    fake_bg = _NoopBg()

    manager = CharacterAssetBootstrapManager()
    plan = await manager.start_bootstrap(
        character_id="miku_nakano",
        base_manifest=base_manifest,
        fill_variants=False,
        custom_store=store,
        discover_fn=auto_discover_anime_asset,
        discover_kwargs={
            "downloader": fake_dl,
            "bg_provider": fake_bg,
            "bg_engine_override": "heuristic_fallback",
        },
    )
    assert plan.status == "started"
    await manager.wait_for_character("miku_nakano")

    saved = store.load_custom_assets("miku_nakano")
    assert len(saved) == 4
    assert {a.emotion for a in saved} == {"happy", "shy", "pout", "comforting"}

    # All 4 bootstrapped emotions must have 4 completely distinct post IDs and 4 distinct WebP file hashes
    booru_tags = {t for a in saved for t in a.tags if t.startswith("booru_post:")}
    assert len(booru_tags) == 4

    file_hashes: set[str] = set()
    for a in saved:
        resolved = store.resolve_custom_asset_file("miku_nakano", a.asset_id)
        assert resolved is not None
        file_hashes.add(hashlib.sha256(resolved[0].read_bytes()).hexdigest())
    assert len(file_hashes) == 4

    # Clicking "Tìm lại ảnh khác" on happy must pick the 5th unseen candidate (post 105), never 101..104
    rediscover_res = await auto_discover_anime_asset(
        character_id="miku_nakano",
        emotion="happy",
        base_manifest=base_manifest,
        custom_store=store,
        downloader=fake_dl,  # type: ignore[arg-type]
        bg_provider=fake_bg,
        bg_engine_override="heuristic_fallback",
    )
    assert any(
        t
        in {
            "booru_post:105",
            "booru_post:safebooru:105",
            "booru_post:106",
            "booru_post:safebooru:106",
        }
        for t in rediscover_res.asset.tags
    )


@pytest.mark.asyncio
async def test_bootstrap_detects_and_replaces_legacy_byte_duplicate_assets(
    tmp_path: Path,
) -> None:
    store = CustomAssetStore(custom_root=tmp_path / "custom")
    base_manifest = _load_miku_manifest()

    duplicate_webp = _make_webp_bytes((180, 90, 220, 255))
    user_unique_webp = _make_webp_bytes((20, 220, 140, 255))

    # Simulate legacy duplicate files for neutral, happy, shy, pout + unique user upload on comforting
    for emo in ("neutral", "happy", "shy", "pout"):
        store.save_custom_asset(
            "miku_nakano",
            emo,
            duplicate_webp,
            state="idle",
            outfit=base_manifest.default_outfit,
            width=64,
            height=96,
            tags=["auto_discovered"],
        )
    user_comforting = store.save_custom_asset(
        "miku_nakano",
        "comforting",
        user_unique_webp,
        state="speaking",
        outfit=base_manifest.default_outfit,
        width=64,
        height=96,
        tags=["user_uploaded"],
    )

    replaced: list[str] = []

    async def fake_discover(
        *,
        character_id: str,
        emotion: str,
        base_manifest: CharacterManifest,
        remove_background: bool = True,
        custom_store: CustomAssetStore | None = None,
        exclude_post_ids: set[str] | None = None,
        exclude_hashes: set[str] | None = None,
    ) -> CustomAssetImportResult:
        replaced.append(emotion)
        target_store = custom_store if custom_store is not None else store
        idx = len(replaced)
        saved = target_store.save_custom_asset(
            character_id,
            emotion,
            _make_webp_bytes((10 * idx, 50 + 30 * idx, 200 - 20 * idx, 255)),
            state="speaking",
            outfit=base_manifest.default_outfit,
            width=64,
            height=96,
            tags=["auto_discovered"],
        )
        return CustomAssetImportResult(
            asset=saved,
            bg_removal_engine="heuristic_fallback",
            width=64,
            height=96,
        )

    manager = CharacterAssetBootstrapManager()
    plan = await manager.start_bootstrap(
        character_id="miku_nakano",
        base_manifest=base_manifest,
        fill_variants=False,
        custom_store=store,
        discover_fn=fake_discover,
    )
    assert plan.status == "started"
    # neutral keeps the first copy; happy, shy, pout are flagged as duplicates to replace; comforting is user_uploaded
    assert plan.missing_emotions == ["happy", "shy", "pout"]
    await manager.wait_for_character("miku_nakano")
    assert replaced == ["happy", "shy", "pout"]

    final_assets = {a.emotion: a for a in store.load_custom_assets("miku_nakano")}
    assert "user_uploaded" in final_assets["comforting"].tags
    assert final_assets["comforting"].asset_id == user_comforting.asset_id

    hashes = set()
    for emo in BOOTSTRAP_EMOTION_ORDER:
        resolved = store.resolve_custom_asset_file("miku_nakano", final_assets[emo].asset_id)
        assert resolved is not None
        hashes.add(hashlib.sha256(resolved[0].read_bytes()).hexdigest())
    assert len(hashes) == 5


def test_miku_core_assets_all_match_manifest_sha256() -> None:
    pack_dir = (
        Path(__file__).resolve().parents[1]
        / "app"
        / "resources"
        / "characters"
        / "miku_nakano"
    )
    manifest = CharacterPackLoader.load_manifest(pack_dir, verify_files=True)
    expected_sha256 = "6045e0377c58e5fa603afcaf721484cb250df2124834340035260b020c1fcffe"
    assert len(manifest.assets) == 5
    for asset in manifest.assets:
        asset_path = pack_dir / asset.path
        assert asset_path.is_file()
        assert asset.sha256 == expected_sha256
        assert hashlib.sha256(asset_path.read_bytes()).hexdigest() == expected_sha256
