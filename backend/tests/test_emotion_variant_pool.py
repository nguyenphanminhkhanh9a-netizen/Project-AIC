"""Tests for Multi-Variant Emotion Pool (1 Default + 2 Rotating Variants)."""

from __future__ import annotations

import asyncio
import hashlib
import json
from datetime import UTC, datetime, timedelta
from io import BytesIO
from pathlib import Path
from typing import Any

import pytest
from fastapi.testclient import TestClient
from PIL import Image

from app.core import config as app_config
from app.domain.asset_resolver import CharacterAssetResolver
from app.domain.character import CharacterManifest
from app.main import create_app
from app.orchestrator.visual_engine import EmotionVisualEngine
from app.pipeline.custom_import import (
    BOOTSTRAP_EMOTION_ORDER,
    CharacterAssetBootstrapManager,
    auto_discover_anime_asset,
)
from app.pipeline.security.safe_downloader import SafeDownloaderError
from app.storage.character_pack import CharacterPackLoader
from app.storage.custom_asset_store import (
    CUSTOM_ASSET_PRIORITY,
    VARIANT_ASSET_PRIORITY,
    CustomAssetStore,
)


def _make_webp_bytes(color: tuple[int, int, int, int]) -> bytes:
    img = Image.new("RGBA", (64, 96), color)
    buf = BytesIO()
    img.save(buf, format="WEBP")
    return buf.getvalue()


def _make_distinct_cqs_png(r: int, g: int, b: int) -> bytes:
    import hashlib
    import random

    from PIL import ImageDraw

    digest = hashlib.sha256(f"{r}:{g}:{b}".encode()).digest()
    rng = random.Random(int.from_bytes(digest[:8], "big"))
    img = Image.new("RGBA", (640, 960), (0, 0, 0, 0))
    draw = ImageDraw.Draw(img)
    # Fill central character silhouette with a high-entropy 5x8 checker/mosaic
    # derived from the SHA-256 digest so dHash & pHash stay far apart (> 12).
    cols, rows = 5, 8
    cell_w = 320 // cols
    cell_h = 830 // rows
    for row in range(rows):
        for col in range(cols):
            bit_idx = row * cols + col
            is_bright = bool((digest[bit_idx // 8] >> (bit_idx % 8)) & 1)
            base_lum = 235 if is_bright else 25
            fill = (
                max(10, min(250, (base_lum + rng.randint(-20, 20) + r) // 2)),
                max(10, min(250, (base_lum + rng.randint(-20, 20) + g) // 2)),
                max(10, min(250, (base_lum + rng.randint(-20, 20) + b) // 2)),
                255,
            )
            x0 = 160 + col * cell_w
            y0 = 90 + row * cell_h
            draw.rectangle([x0, y0, x0 + cell_w, y0 + cell_h], fill=fill)
    buf = BytesIO()
    img.save(buf, format="PNG")
    return buf.getvalue()


def _load_miku_manifest() -> CharacterManifest:
    pack_dir = (
        Path(__file__).resolve().parents[1]
        / "app"
        / "resources"
        / "characters"
        / "miku_nakano"
    )
    return CharacterPackLoader.load_manifest(pack_dir, verify_files=True)


def test_custom_asset_store_enforces_default_plus_two_variants_cap(tmp_path: Path) -> None:
    store = CustomAssetStore(custom_root=tmp_path / "custom")

    default_asset = store.save_custom_asset(
        "miku_nakano",
        "happy",
        _make_webp_bytes((255, 100, 140, 255)),
        state="speaking",
        slot="default",
    )
    v1_asset = store.save_custom_asset(
        "miku_nakano",
        "happy",
        _make_webp_bytes((120, 200, 255, 255)),
        state="speaking",
        slot="v1",
    )
    v2_asset = store.save_custom_asset(
        "miku_nakano",
        "happy",
        _make_webp_bytes((180, 255, 160, 255)),
        state="speaking",
        slot="v2",
    )

    assert default_asset.asset_id == "custom_happy"
    assert default_asset.priority == CUSTOM_ASSET_PRIORITY
    assert "slot:default" in default_asset.tags
    assert "variant" not in default_asset.tags

    assert v1_asset.asset_id == "custom_happy_v1"
    assert v1_asset.priority == VARIANT_ASSET_PRIORITY
    assert "variant" in v1_asset.tags
    assert "slot:v1" in v1_asset.tags

    assert v2_asset.asset_id == "custom_happy_v2"
    assert v2_asset.priority == VARIANT_ASSET_PRIORITY
    assert "variant" in v2_asset.tags
    assert "slot:v2" in v2_asset.tags

    # Invalid slot > 2 variants must raise ValueError
    with pytest.raises(ValueError, match="Invalid custom slot"):
        store.save_custom_asset(
            "miku_nakano",
            "happy",
            _make_webp_bytes((50, 50, 50, 255)),
            slot="v3",
        )

    # Overwriting v1 atomically replaces file without growing asset count
    store.save_custom_asset(
        "miku_nakano",
        "happy",
        _make_webp_bytes((220, 120, 240, 255)),
        state="speaking",
        slot="v1",
    )
    loaded = store.load_custom_assets("miku_nakano")
    assert len(loaded) == 3
    assert {a.asset_id for a in loaded} == {"custom_happy", "custom_happy_v1", "custom_happy_v2"}
    custom_files = list((tmp_path / "custom" / "miku_nakano" / "custom_assets").glob("*.webp"))
    assert len(custom_files) == 3


def test_visual_engine_returns_default_when_no_variants_ready(tmp_path: Path) -> None:
    store = CustomAssetStore(custom_root=tmp_path / "custom")
    base_manifest = _load_miku_manifest()
    store.save_custom_asset(
        "miku_nakano",
        "happy",
        _make_webp_bytes((255, 92, 147, 255)),
        state="speaking",
        outfit=base_manifest.default_outfit,
        slot="default",
    )
    manifest = store.overlay_manifest(base_manifest)
    engine = EmotionVisualEngine(CharacterAssetResolver(manifest))

    turn1 = engine.resolve_visual_state(character_id="miku_nakano", emotion="happy")
    turn2 = engine.resolve_visual_state(
        character_id="miku_nakano",
        emotion="happy",
        previous_asset_id=turn1.asset_id,
    )
    assert turn1.asset_id == "custom_happy"
    assert turn2.asset_id == "custom_happy"


def test_visual_engine_rotates_variants_without_consecutive_repeats(tmp_path: Path) -> None:
    store = CustomAssetStore(custom_root=tmp_path / "custom")
    base_manifest = _load_miku_manifest()
    store.save_custom_asset(
        "miku_nakano",
        "happy",
        _make_webp_bytes((255, 80, 120, 255)),
        state="speaking",
        outfit=base_manifest.default_outfit,
        slot="default",
    )
    store.save_custom_asset(
        "miku_nakano",
        "happy",
        _make_webp_bytes((80, 200, 255, 255)),
        state="speaking",
        outfit=base_manifest.default_outfit,
        slot="v1",
    )
    store.save_custom_asset(
        "miku_nakano",
        "happy",
        _make_webp_bytes((120, 255, 160, 255)),
        state="speaking",
        outfit=base_manifest.default_outfit,
        slot="v2",
    )

    manifest = store.overlay_manifest(base_manifest)
    engine = EmotionVisualEngine(CharacterAssetResolver(manifest))

    vs1 = engine.resolve_visual_state(character_id="miku_nakano", emotion="happy")
    vs2 = engine.resolve_visual_state(
        character_id="miku_nakano", emotion="happy", previous_asset_id=vs1.asset_id
    )
    vs3 = engine.resolve_visual_state(
        character_id="miku_nakano", emotion="happy", previous_asset_id=vs2.asset_id
    )
    vs4 = engine.resolve_visual_state(
        character_id="miku_nakano", emotion="happy", previous_asset_id=vs3.asset_id
    )

    assert vs1.asset_id == "custom_happy"
    assert vs2.asset_id == "custom_happy_v1"
    assert vs3.asset_id == "custom_happy_v2"
    assert vs4.asset_id == "custom_happy"
    assert vs1.asset_id != vs2.asset_id
    assert vs2.asset_id != vs3.asset_id


@pytest.mark.asyncio
async def test_rotate_stale_variant_fills_missing_then_rotates_oldest_preserving_default_and_user_uploads(
    tmp_path: Path,
) -> None:
    store = CustomAssetStore(custom_root=tmp_path / "custom")
    base_manifest = _load_miku_manifest()

    # Pre-seed defaults (including user_uploaded neutral) and all v1/v2 variants EXCEPT comforting_v2,
    # making happy_v1 the oldest stale variant and shy_v1 user_uploaded (must be protected).
    old_ts = (datetime.now(UTC) - timedelta(hours=48)).isoformat()
    fresh_ts = datetime.now(UTC).isoformat()

    user_neutral = store.save_custom_asset(
        "miku_nakano",
        "neutral",
        _make_distinct_cqs_png(25, 40, 210),
        state="idle",
        slot="default",
        tags=["user_uploaded", f"fetched_at:{old_ts}"],
    )
    for idx, emo in enumerate(BOOTSTRAP_EMOTION_ORDER):
        if emo != "neutral":
            store.save_custom_asset(
                "miku_nakano",
                emo,
                _make_webp_bytes((20 + idx * 30, 80, 140, 255)),
                state="speaking",
                slot="default",
                tags=[f"fetched_at:{old_ts}"],
            )
        v1_tags = ["user_uploaded", f"fetched_at:{old_ts}"] if emo == "shy" else [f"fetched_at:{old_ts if emo == 'happy' else fresh_ts}"]
        store.save_custom_asset(
            "miku_nakano",
            emo,
            _make_webp_bytes((40 + idx * 30, 120, 180, 255)),
            state="speaking",
            slot="v1",
            tags=v1_tags,
        )
        if emo != "comforting":
            store.save_custom_asset(
                "miku_nakano",
                emo,
                _make_webp_bytes((60 + idx * 30, 160, 220, 255)),
                state="speaking",
                slot="v2",
                tags=[f"fetched_at:{fresh_ts}"],
            )

    candidate_imgs = {
        f"https://safebooru.org/images/v{i}.png": _make_distinct_cqs_png(
            30 + i * 35, 90 + i * 20, 210 - i * 20
        )
        for i in range(1, 5)
    }
    posts_payload = [
        {"id": 900 + i, "file_url": f"https://safebooru.org/images/v{i}.png"}
        for i in range(1, 5)
    ]

    class _FakeDownloader:
        def __init__(self, *, fail: bool = False) -> None:
            self.fail = fail

        async def download(self, url: str) -> bytes:
            if self.fail:
                raise OSError("Simulated offline")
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

    manager = CharacterAssetBootstrapManager()
    fake_bg = _NoopBg()

    # 1. Missing comforting_v2 is filled first
    res1 = await manager.rotate_stale_variant(
        character_id="miku_nakano",
        base_manifest=base_manifest,
        custom_store=store,
        discover_fn=auto_discover_anime_asset,
        discover_kwargs={
            "downloader": _FakeDownloader(),
            "bg_provider": fake_bg,
            "bg_engine_override": "heuristic_fallback",
        },
    )
    assert res1.rotated is True
    assert res1.emotion == "comforting"
    assert res1.slot == "v2"
    assert res1.asset_id == "custom_comforting_v2"
    assert res1.reason == "filled_missing_variant"

    # 2. Next idle rotation picks oldest stale non-user-uploaded variant (happy_v1), skipping user_uploaded shy_v1 and defaults
    res2 = await manager.rotate_stale_variant(
        character_id="miku_nakano",
        base_manifest=base_manifest,
        max_age_hours=24.0,
        custom_store=store,
        discover_fn=auto_discover_anime_asset,
        discover_kwargs={
            "downloader": _FakeDownloader(),
            "bg_provider": fake_bg,
            "bg_engine_override": "heuristic_fallback",
        },
    )
    assert res2.rotated is True
    assert res2.emotion == "happy"
    assert res2.slot == "v1"
    assert res2.asset_id == "custom_happy_v1"
    assert res2.reason == "rotated_stale_variant"

    # 3. Offline failure returns rotated=False gracefully without deleting any existing sprites
    res_fail = await manager.rotate_stale_variant(
        character_id="miku_nakano",
        base_manifest=base_manifest,
        max_age_hours=0.0,
        custom_store=store,
        discover_fn=auto_discover_anime_asset,
        discover_kwargs={
            "downloader": _FakeDownloader(fail=True),
            "bg_provider": fake_bg,
            "bg_engine_override": "heuristic_fallback",
        },
    )
    assert res_fail.rotated is False
    assert res_fail.reason == "discovery_failed"

    final_assets = {a.asset_id: a for a in store.load_custom_assets("miku_nakano")}
    assert len(final_assets) == 15  # 5 emotions * (1 default + 2 variants)
    assert final_assets["custom_neutral"].asset_id == user_neutral.asset_id
    assert "user_uploaded" in final_assets["custom_neutral"].tags
    assert "user_uploaded" in final_assets["custom_shy_v1"].tags
    # happy_v1 and comforting_v2 have distinct booru posts and file hashes
    happy_v1_posts = [t for t in final_assets["custom_happy_v1"].tags if t.startswith("booru_post:")]
    comfort_v2_posts = [
        t for t in final_assets["custom_comforting_v2"].tags if t.startswith("booru_post:")
    ]
    assert len(happy_v1_posts) == 1
    assert len(comfort_v2_posts) == 1
    assert happy_v1_posts[0] != comfort_v2_posts[0]
    p1 = store.resolve_custom_asset_file("miku_nakano", "custom_happy_v1")
    p2 = store.resolve_custom_asset_file("miku_nakano", "custom_comforting_v2")
    assert p1 is not None and p2 is not None
    assert hashlib.sha256(p1[0].read_bytes()).hexdigest() != hashlib.sha256(p2[0].read_bytes()).hexdigest()


def test_rotate_variants_endpoint_requires_auth(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(app_config.settings, "database_path", str(tmp_path / "aic.db"))
    monkeypatch.setattr(app_config.settings, "custom_characters_dir", str(tmp_path / "custom"))
    monkeypatch.setattr(app_config.settings, "session_token", "test-variant-token")

    from app.storage.database import DatabaseManager

    app = create_app()
    app.state.db_manager = DatabaseManager(db_path=str(tmp_path / "aic.db"))
    with TestClient(app) as client:
        unauth = client.post("/api/v1/characters/miku_nakano/assets/rotate-variants")
        assert unauth.status_code == 401

        missing_char = client.post(
            "/api/v1/characters/unknown_char/assets/rotate-variants",
            headers={"X-AIC-Session-Token": "test-variant-token"},
        )
        assert missing_char.status_code == 404

        async def _fake_rotate(self: Any, **kwargs: Any) -> Any:
            from app.pipeline.custom_import import RotateVariantsResult

            return RotateVariantsResult(
                character_id=kwargs["character_id"],
                rotated=False,
                reason="variant_pool_fresh",
            )

        monkeypatch.setattr(CharacterAssetBootstrapManager, "rotate_stale_variant", _fake_rotate)
        ok = client.post(
            "/api/v1/characters/miku_nakano/assets/rotate-variants",
            headers={"X-AIC-Session-Token": "test-variant-token"},
            json={"max_age_hours": 24.0, "remove_background": True},
        )
        assert ok.status_code == 200
        assert ok.json()["character_id"] == "miku_nakano"
        assert ok.json()["reason"] == "variant_pool_fresh"


@pytest.mark.asyncio
async def test_bootstrap_stage1_fills_v1_then_v2_deduped_and_preserves_miku_neutral_and_user_uploads(
    tmp_path: Path,
) -> None:
    store = CustomAssetStore(custom_root=tmp_path / "custom")
    base_manifest = _load_miku_manifest()

    # Pre-seed a user_uploaded happy default sprite -> must never be overwritten.
    user_happy = store.save_custom_asset(
        "miku_nakano",
        "happy",
        _make_distinct_cqs_png(15, 220, 100),
        state="speaking",
        outfit=base_manifest.default_outfit,
        slot="default",
        tags=["user_uploaded"],
    )

    # 20 distinct candidates (more than enough for 3 remaining defaults + 10 variants)
    candidate_imgs = {
        f"https://safebooru.org/images/s{i}.png": _make_distinct_cqs_png(
            30 + i * 10, 220 - i * 8, 40 + ((i * 37) % 190)
        )
        for i in range(1, 21)
    }
    posts_payload = [
        {"id": 1000 + i, "file_url": f"https://safebooru.org/images/s{i}.png"}
        for i in range(1, 21)
    ]

    class _FakeDownloader:
        def __init__(self) -> None:
            self.calls = 0

        async def download(self, url: str) -> bytes:
            self.calls += 1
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
    callback_events: list[tuple[str, str]] = []

    async def _on_ready(_char_id: str, result: Any) -> None:
        is_variant = "variant" in result.asset.tags or result.asset.asset_id.endswith(("_v1", "_v2"))
        callback_events.append((result.asset.asset_id, "variant" if is_variant else "default"))

    manager = CharacterAssetBootstrapManager()
    plan = await manager.start_bootstrap(
        character_id="miku_nakano",
        base_manifest=base_manifest,
        fill_variants=True,
        variant_delay_seconds=0.0,
        custom_store=store,
        on_asset_ready=_on_ready,
        discover_fn=auto_discover_anime_asset,
        discover_kwargs={
            "downloader": fake_dl,
            "bg_provider": fake_bg,
            "bg_engine_override": "heuristic_fallback",
        },
    )
    assert plan.status == "started"
    assert plan.missing_emotions == ["shy", "pout", "comforting"]
    assert plan.missing_variant_slots == [
        "neutral:v1",
        "happy:v1",
        "shy:v1",
        "pout:v1",
        "comforting:v1",
        "neutral:v2",
        "happy:v2",
        "shy:v2",
        "pout:v2",
        "comforting:v2",
    ]

    await manager.wait_for_character("miku_nakano")

    # Verify Phase 1 defaults ran first, then all 5 v1s, then all 5 v2s
    assert callback_events[:3] == [
        ("custom_shy", "default"),
        ("custom_pout", "default"),
        ("custom_comforting", "default"),
    ]
    assert callback_events[3:8] == [
        ("custom_neutral_v1", "variant"),
        ("custom_happy_v1", "variant"),
        ("custom_shy_v1", "variant"),
        ("custom_pout_v1", "variant"),
        ("custom_comforting_v1", "variant"),
    ]
    assert callback_events[8:13] == [
        ("custom_neutral_v2", "variant"),
        ("custom_happy_v2", "variant"),
        ("custom_shy_v2", "variant"),
        ("custom_pout_v2", "variant"),
        ("custom_comforting_v2", "variant"),
    ]

    final_assets = {a.asset_id: a for a in store.load_custom_assets("miku_nakano")}
    # 4 custom defaults (no custom_neutral) + 10 variants = 14 custom assets; core idle_neutral preserved
    assert "custom_neutral" not in final_assets
    assert len(final_assets) == 14
    assert final_assets["custom_happy"].asset_id == user_happy.asset_id
    assert "user_uploaded" in final_assets["custom_happy"].tags

    # All 13 discovered sprites have 13 distinct booru_post IDs and 13 distinct WebP hashes
    discovered_assets = [a for a in final_assets.values() if a.asset_id != "custom_happy"]
    post_tags = {t for a in discovered_assets for t in a.tags if t.startswith("booru_post:")}
    assert len(post_tags) == 13
    file_hashes = set()
    for a in final_assets.values():
        resolved = store.resolve_custom_asset_file("miku_nakano", a.asset_id)
        assert resolved is not None
        file_hashes.add(hashlib.sha256(resolved[0].read_bytes()).hexdigest())
    assert len(file_hashes) == 14

    # Stage 2 check: calling start_bootstrap again returns already_complete with 0 network calls
    calls_before = fake_dl.calls
    second_plan = await manager.start_bootstrap(
        character_id="miku_nakano",
        base_manifest=base_manifest,
        fill_variants=True,
        variant_delay_seconds=0.0,
        custom_store=store,
        discover_fn=auto_discover_anime_asset,
        discover_kwargs={"downloader": fake_dl, "bg_provider": fake_bg},
    )
    assert second_plan.status == "already_complete"
    assert second_plan.missing_emotions == []
    assert second_plan.missing_variant_slots == []
    assert fake_dl.calls == calls_before


@pytest.mark.asyncio
async def test_rotate_stale_variant_returns_bootstrap_running_while_bootstrap_active(
    tmp_path: Path,
) -> None:
    store = CustomAssetStore(custom_root=tmp_path / "custom")
    base_manifest = _load_miku_manifest()
    gate = asyncio.Event()

    async def _slow_discover(
        *,
        character_id: str,
        emotion: str,
        base_manifest: CharacterManifest,
        remove_background: bool = True,
        custom_store: CustomAssetStore | None = None,
        slot: str = "default",
    ) -> Any:
        from app.pipeline.custom_import import CustomAssetImportResult

        await gate.wait()
        target_store = custom_store if custom_store is not None else store
        saved = target_store.save_custom_asset(
            character_id,
            emotion,
            _make_webp_bytes((120, 140, 220, 255)),
            state="speaking",
            outfit=base_manifest.default_outfit,
            slot=slot,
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
        fill_variants=True,
        variant_delay_seconds=0.0,
        custom_store=store,
        discover_fn=_slow_discover,
    )
    assert plan.status == "started"

    rotate_res = await manager.rotate_stale_variant(
        character_id="miku_nakano",
        base_manifest=base_manifest,
        custom_store=store,
        discover_fn=_slow_discover,
    )
    assert rotate_res.rotated is False
    assert rotate_res.reason == "bootstrap_running"

    gate.set()
    await manager.shutdown()


@pytest.mark.asyncio
async def test_bootstrap_stage1_continues_when_one_variant_fails_network(
    tmp_path: Path,
) -> None:
    store = CustomAssetStore(custom_root=tmp_path / "custom")
    base_manifest = _load_miku_manifest()
    for emo in ("happy", "shy", "pout", "comforting"):
        store.save_custom_asset(
            "miku_nakano",
            emo,
            _make_webp_bytes((100, 110, 120, 255)),
            state="speaking",
            outfit=base_manifest.default_outfit,
            slot="default",
        )

    async def _flaky_variant_discover(
        *,
        character_id: str,
        emotion: str,
        base_manifest: CharacterManifest,
        remove_background: bool = True,
        custom_store: CustomAssetStore | None = None,
        slot: str = "default",
    ) -> Any:
        from app.pipeline.custom_import import CustomAssetImportError, CustomAssetImportResult

        if emotion == "shy" and slot == "v1":
            raise CustomAssetImportError("auto_discover_network_error", "Transient failure", 502)
        target_store = custom_store if custom_store is not None else store
        saved = target_store.save_custom_asset(
            character_id,
            emotion,
            _make_webp_bytes((150, 180, 210, 255)),
            state="speaking",
            outfit=base_manifest.default_outfit,
            slot=slot,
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
        fill_variants=True,
        variant_delay_seconds=0.0,
        custom_store=store,
        discover_fn=_flaky_variant_discover,
    )
    assert plan.status == "started"
    await manager.wait_for_character("miku_nakano")

    saved_ids = {a.asset_id for a in store.load_custom_assets("miku_nakano")}
    assert "custom_shy_v1" not in saved_ids
    assert "custom_neutral_v1" in saved_ids
    assert "custom_comforting_v2" in saved_ids


def test_visual_engine_natural_variant_sorting_and_deleted_fallback() -> None:
    from app.domain.asset_resolver import CharacterAssetResolver
    from app.domain.character import AssetDefinition, Resolution
    from app.orchestrator.visual_engine import EmotionVisualEngine

    base_manifest = _load_miku_manifest()

    def _make_var(asset_id: str) -> AssetDefinition:
        return AssetDefinition(
            asset_id=asset_id,
            path=f"custom_assets/{asset_id}.webp",
            format="webp",
            state="speaking",
            emotion="happy",
            intensity=0.7,
            outfit=base_manifest.default_outfit,
            pose="portrait",
            action="none",
            asset_type="sprite_2d",
            is_core=False,
            status="ready",
            tags=["custom", "variant", "happy"],
            priority=200,
            resolution=Resolution(width=1024, height=1536),
        )

    # Deliberately insert v10 before v2 and v3 to verify natural numeric sort
    custom_default = _make_var("custom_happy")
    custom_default.tags = ["custom", "happy"]
    manifest_with_many = base_manifest.model_copy(
        update={
            "assets": [
                *base_manifest.assets,
                custom_default,
                _make_var("custom_happy_v10"),
                _make_var("custom_happy_v2"),
                _make_var("custom_happy_v1"),
                _make_var("custom_happy_v3"),
            ]
        }
    )
    engine = EmotionVisualEngine(CharacterAssetResolver(manifest_with_many))

    seen: list[str] = []
    prev: str | None = None
    for _ in range(6):
        state = engine.resolve_visual_state(
            character_id="miku_nakano",
            emotion="happy",
            previous_asset_id=prev,
        )
        seen.append(state.asset_id)
        prev = state.asset_id

    assert seen == [
        "custom_happy",
        "custom_happy_v1",
        "custom_happy_v2",
        "custom_happy_v3",
        "custom_happy_v10",
        "custom_happy",
    ]

    # If previous_asset_id was deleted from manifest, fallback safely to default
    fallback = engine.resolve_visual_state(
        character_id="miku_nakano",
        emotion="happy",
        previous_asset_id="custom_happy_deleted_v99",
    )
    assert fallback.asset_id == "custom_happy"


@pytest.mark.asyncio
async def test_rest_turns_rotate_per_emotion_across_fresh_orchestrator_instances(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    import httpx
    from fastapi.testclient import TestClient

    from app.core import config as app_config
    from app.core.credential_store import InMemoryCredentialStore, build_byok_credential_ref
    from app.main import create_app
    from app.storage.database import DatabaseManager
    from app.storage.migrations import run_migrations
    from app.storage.repositories import ProviderProfileRecord, ProviderProfileRepository

    token = "test-rotation-token-123"
    db_path = tmp_path / "rot.db"
    custom_dir = tmp_path / "custom"
    monkeypatch.setenv("AIC_SESSION_TOKEN", token)
    monkeypatch.setattr(app_config.settings, "session_token", token)
    monkeypatch.setattr(app_config.settings, "custom_characters_dir", str(custom_dir))
    monkeypatch.setattr(app_config.settings, "database_path", str(db_path))

    test_db = DatabaseManager(db_path=str(db_path))
    base_manifest = _load_miku_manifest()
    store = CustomAssetStore(custom_root=custom_dir)
    for emo, slots in (
        ("shy", ("default", "v1", "v2")),
        ("happy", ("default", "v1")),
        ("comforting", ("default",)),
    ):
        for slot in slots:
            store.save_custom_asset(
                "miku_nakano",
                emo,
                _make_webp_bytes((120, 150, 220, 255)),
                state="speaking",
                outfit=base_manifest.default_outfit,
                slot=slot,
            )

    cred_store = InMemoryCredentialStore()
    cred_ref = build_byok_credential_ref("gemini", "llm_gemini_default")
    cred_store.set(cred_ref, "AIzaFakeKey1234567890")
    async with test_db.get_connection() as conn:
        await run_migrations(conn)
        await ProviderProfileRepository(conn).upsert(
            ProviderProfileRecord(
                profile_id="llm_gemini_default",
                capability="llm",
                provider="gemini",
                model_id="gemini-2.5-flash",
                access_mode="byok_direct",
                credential_ref=cred_ref,
                base_url="https://generativelanguage.googleapis.com",
                disclosure_accepted=True,
                status="configured",
            )
        )

    emotion_sequence = iter(["shy", "happy", "shy", "comforting", "shy", "happy"])

    def _gemini_handler(_request: httpx.Request) -> httpx.Response:
        emo = next(emotion_sequence)
        body = {
            "candidates": [
                {
                    "content": {
                        "parts": [
                            {
                                "text": json.dumps(
                                    {
                                        "reply_ja": f"こんにちは ({emo})",
                                        "subtitle_vi": f"Xin chào ({emo})",
                                        "emotion": emo,
                                        "intensity": 0.7,
                                    }
                                )
                            }
                        ]
                    }
                }
            ]
        }
        return httpx.Response(200, json=body)

    test_app = create_app()
    test_app.state.db_manager = test_db
    test_app.state.credential_store = cred_store
    test_app.state.gemini_llm_transport = httpx.MockTransport(_gemini_handler)
    test_app.state.resolve_provider_dns = False
    test_app.state.visual_rotation_state = {}

    asset_ids: list[str] = []
    with TestClient(test_app) as client:
        for idx in range(6):
            resp = client.post(
                "/api/v1/conversations/conv-rot-1/turns",
                headers={"X-AIC-Session-Token": token},
                json={"character_id": "miku_nakano", "text": f"turn {idx}"},
            )
            assert resp.status_code == 200, resp.text
            asset_ids.append(resp.json()["asset_id"])

    assert asset_ids == [
        "custom_shy",
        "custom_happy",
        "custom_shy_v1",
        "custom_comforting",
        "custom_shy_v2",
        "custom_happy_v1",
    ]
