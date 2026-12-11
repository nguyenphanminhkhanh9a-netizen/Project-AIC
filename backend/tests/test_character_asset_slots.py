"""Tests for PR #43: per-slot custom asset import/auto-discover (`default`/`v1`/`v2`) and delete revert."""

from __future__ import annotations

import hashlib
import io
import json
from collections.abc import Iterator
from pathlib import Path
from typing import Any

import pytest
from fastapi.testclient import TestClient
from PIL import Image

from app.core import config as app_config
from app.domain.events import EventType
from app.main import app
from app.pipeline.custom_import import CustomAssetImportResult
from app.pipeline.security.safe_downloader import SafeDownloaderError


def _make_png_bytes(color: tuple[int, int, int, int]) -> bytes:
    img = Image.new("RGBA", (600, 800), (0, 0, 0, 0))
    for y in range(100, 700):
        for x in range(150, 450):
            img.putpixel((x, y), color)
    buf = io.BytesIO()
    img.save(buf, format="PNG")
    return buf.getvalue()


class _FakeDownloader:
    def __init__(self, post1_bytes: bytes, post2_bytes: bytes) -> None:
        self._post1 = post1_bytes
        self._post2 = post2_bytes

    async def download(self, url: str) -> bytes:
        if "safebooru.org/index.php" in url:
            payload = [
                {"id": 1001, "rating": "general", "file_url": "https://safebooru.org/images/1.png"},
                {"id": 1002, "rating": "general", "file_url": "https://safebooru.org/images/2.png"},
            ]
            return json.dumps(payload).encode("utf-8")
        if url.endswith("/1.png"):
            return self._post1
        if url.endswith("/2.png"):
            return self._post2
        raise SafeDownloaderError(f"Unexpected URL: {url}")


@pytest.fixture()
def isolated_env(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> Iterator[tuple[TestClient, dict[str, str]]]:
    token = "test-slot-token-123456"
    monkeypatch.setenv("AIC_SESSION_TOKEN", token)
    monkeypatch.setattr(app_config.settings, "session_token", token)
    monkeypatch.setattr(app_config.settings, "custom_characters_dir", str(tmp_path / "custom_characters"))
    monkeypatch.setattr(app_config.settings, "database_path", str(tmp_path / "aic.db"))
    with TestClient(app) as client:
        yield client, {"X-AIC-Session-Token": token}


def test_import_into_v1_preserves_default_and_rejects_invalid_slot(
    isolated_env: tuple[TestClient, dict[str, str]],
) -> None:
    client, headers = isolated_env
    default_png = _make_png_bytes((235, 111, 158, 255))
    v1_png = _make_png_bytes((90, 180, 240, 255))

    # 1. Import default slot
    resp_def = client.post(
        "/api/v1/characters/miku_nakano/assets/import",
        headers=headers,
        data={"emotion": "happy", "remove_background": "false"},
        files={"file": ("happy_default.png", default_png, "image/png")},
    )
    assert resp_def.status_code == 200
    assert resp_def.json()["asset"]["asset_id"] == "custom_happy"

    # 2. Import v1 slot without overwriting default
    resp_v1 = client.post(
        "/api/v1/characters/miku_nakano/assets/import",
        headers=headers,
        data={"emotion": "happy", "remove_background": "false", "slot": "v1"},
        files={"file": ("happy_v1.png", v1_png, "image/png")},
    )
    assert resp_v1.status_code == 200
    assert resp_v1.json()["asset"]["asset_id"] == "custom_happy_v1"

    # 3. Invalid slot rejected with HTTP 400 invalid_slot
    resp_bad = client.post(
        "/api/v1/characters/miku_nakano/assets/import",
        headers=headers,
        data={"emotion": "happy", "remove_background": "false", "slot": "../../evil"},
        files={"file": ("bad.png", v1_png, "image/png")},
    )
    assert resp_bad.status_code == 400
    assert resp_bad.json()["detail"]["code"] == "invalid_slot"


def test_auto_discover_v2_excludes_existing_and_delete_v1_reverts_to_clean_emotion(
    isolated_env: tuple[TestClient, dict[str, str]],
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    client, headers = isolated_env
    img1 = _make_png_bytes((220, 80, 120, 255))
    img2 = _make_png_bytes((80, 200, 140, 255))

    # Seed custom_happy_v1 first via import
    seed_resp = client.post(
        "/api/v1/characters/miku_nakano/assets/import",
        headers=headers,
        data={"emotion": "happy", "remove_background": "false", "slot": "v1"},
        files={"file": ("seed.png", img1, "image/png")},
    )
    assert seed_resp.status_code == 200
    from app.storage.custom_asset_store import CustomAssetStore

    v1_file = CustomAssetStore().resolve_custom_asset_file("miku_nakano", "custom_happy_v1")
    assert v1_file is not None
    v1_saved_hash = hashlib.sha256(v1_file[0].read_bytes()).hexdigest()

    # Inject a fake SafeDownloader + verify exclude_hashes/exclude_post_ids are forwarded
    captured_calls: list[dict[str, Any]] = []
    from app.api.v1 import characters as characters_api
    from app.pipeline.custom_import import auto_discover_anime_asset as real_auto_discover

    async def _wrapped_auto_discover(**kwargs: Any) -> CustomAssetImportResult:
        captured_calls.append(kwargs)
        kwargs["downloader"] = _FakeDownloader(img1, img2)
        return await real_auto_discover(**kwargs)

    monkeypatch.setattr(characters_api, "auto_discover_anime_asset", _wrapped_auto_discover)

    # Invalid slot on auto-discover -> HTTP 400
    bad_disc = client.post(
        "/api/v1/characters/miku_nakano/assets/auto-discover",
        headers=headers,
        json={"emotion": "happy", "remove_background": False, "slot": "v99"},
    )
    assert bad_disc.status_code == 400
    assert bad_disc.json()["detail"]["code"] == "invalid_slot"

    # Auto-discover v2 -> skips img1 (duplicate hash) and saves img2 as custom_happy_v2
    disc_v2 = client.post(
        "/api/v1/characters/miku_nakano/assets/auto-discover",
        headers=headers,
        json={"emotion": "happy", "remove_background": False, "slot": "v2"},
    )
    assert disc_v2.status_code == 200
    assert disc_v2.json()["asset"]["asset_id"] == "custom_happy_v2"
    assert len(captured_calls) == 1
    assert captured_calls[0]["slot"] == "v2"
    assert v1_saved_hash in captured_calls[0]["exclude_hashes"]

    # Deleting custom_happy_v1 keeps custom_happy_v2 and broadcasts emotion == "happy"
    broadcast_events: list[tuple[str, Any]] = []

    class _FakeHub:
        async def list_active_conversation_ids(self) -> list[str]:
            return ["conv-1"]

        async def broadcast(self, conv_id: str, envelope: Any) -> None:
            broadcast_events.append((conv_id, envelope))

    orig_hub = getattr(app.state, "session_hub", None)
    app.state.session_hub = _FakeHub()
    try:
        del_resp = client.delete(
            "/api/v1/characters/miku_nakano/assets/custom/custom_happy_v1",
            headers=headers,
        )
    finally:
        app.state.session_hub = orig_hub
    assert del_resp.status_code == 200
    del_body = del_resp.json()
    assert del_body["deleted"] is True
    assert del_body["asset_id"] == "custom_happy_v1"
    assert del_body["can_undo"] is True
    assert len(broadcast_events) == 1
    _, env = broadcast_events[0]
    assert env.type == EventType.VISUAL_STATE
    assert env.payload["emotion"] == "happy"
