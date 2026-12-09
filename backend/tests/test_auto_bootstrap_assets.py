"""Tests for non-blocking per-character anime sprite auto-bootstrap."""

from __future__ import annotations

import asyncio
from io import BytesIO
from pathlib import Path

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
)
from app.storage.character_pack import CharacterPackLoader
from app.storage.custom_asset_store import CustomAssetStore


def _make_webp_bytes(color: tuple[int, int, int, int] = (255, 92, 147, 255)) -> bytes:
    img = Image.new("RGBA", (64, 96), color)
    buf = BytesIO()
    img.save(buf, format="WEBP")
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


@pytest.mark.asyncio
async def test_bootstrap_prioritizes_neutral_and_skips_existing_user_assets(
    tmp_path: Path,
) -> None:
    store = CustomAssetStore(custom_root=tmp_path / "custom")
    base_manifest = _load_miku_manifest()

    # Pre-seed user-uploaded "happy" custom sprite — bootstrap must NOT overwrite it.
    user_happy = store.save_custom_asset(
        "miku_nakano",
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
        character_id="miku_nakano",
        base_manifest=base_manifest,
        custom_store=store,
        on_asset_ready=on_ready,
        discover_fn=fake_discover,
    )
    assert plan.status == "started"
    assert plan.started is True
    assert plan.existing_custom_emotions == ["happy"]
    assert plan.missing_emotions == ["neutral", "shy", "pout", "comforting"]

    await manager.wait_for_character("miku_nakano")

    assert discovered_order[0] == "neutral"
    assert discovered_order == ["neutral", "shy", "pout", "comforting"]
    assert ready_callbacks == ["neutral", "shy", "pout", "comforting"]

    final_assets = {a.emotion: a for a in store.load_custom_assets("miku_nakano")}
    assert set(final_assets.keys()) == set(BOOTSTRAP_EMOTION_ORDER)
    assert final_assets["happy"].asset_id == user_happy.asset_id
    assert "auto_discovered" not in final_assets["happy"].tags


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
        if emotion == "neutral":
            await gate.wait()
        target_store = custom_store if custom_store is not None else store
        saved = target_store.save_custom_asset(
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
    first = await manager.start_bootstrap(
        character_id="miku_nakano",
        base_manifest=base_manifest,
        custom_store=store,
        discover_fn=slow_discover,
    )
    assert first.status == "started"

    # Concurrent second call while task is active must NOT spawn a duplicate task.
    second = await manager.start_bootstrap(
        character_id="miku_nakano",
        base_manifest=base_manifest,
        custom_store=store,
        discover_fn=slow_discover,
    )
    assert second.status == "already_running"
    assert second.started is False

    gate.set()
    await manager.wait_for_character("miku_nakano")
    assert calls == 5

    third = await manager.start_bootstrap(
        character_id="miku_nakano",
        base_manifest=base_manifest,
        custom_store=store,
        discover_fn=slow_discover,
    )
    assert third.status == "already_complete"
    assert third.started is False
    assert third.missing_emotions == []
    assert calls == 5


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
        custom_store=store,
        discover_fn=flaky_discover,
    )
    assert plan.status == "started"
    await manager.wait_for_character("miku_nakano")

    saved_emotions = {a.emotion for a in store.load_custom_assets("miku_nakano")}
    assert saved_emotions == {"neutral", "happy", "pout", "comforting"}


def test_auto_bootstrap_endpoint_requires_auth_and_validates_character(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(app_config.settings, "database_path", str(tmp_path / "aic.db"))
    monkeypatch.setattr(app_config.settings, "custom_characters_dir", str(tmp_path / "custom"))
    monkeypatch.setattr(app_config.settings, "session_token", "test-bootstrap-token")

    store = CustomAssetStore(custom_root=tmp_path / "custom")
    base_manifest = _load_miku_manifest()
    for emotion in BOOTSTRAP_EMOTION_ORDER:
        store.save_custom_asset(
            "miku_nakano",
            emotion,
            _make_webp_bytes(),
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
            json={"remove_background": True},
        )
        assert ok.status_code == 200
        body = ok.json()
        assert body["character_id"] == "miku_nakano"
        assert body["status"] == "already_complete"
        assert body["started"] is False
        assert body["missing_emotions"] == []
