"""Tests for Multi-Variant Emotion Pool (1 Default + 2 Rotating Variants)."""

from __future__ import annotations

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
    img = Image.new("RGBA", (640, 960), (0, 0, 0, 0))
    for y in range(100, 920):
        for x in range(180, 460):
            img.putpixel((x, y), (r, g, b, 255))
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
            return candidate_imgs[url]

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

    app = create_app()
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
