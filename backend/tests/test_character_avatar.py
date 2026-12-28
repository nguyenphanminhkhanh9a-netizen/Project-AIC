"""Tests for static character avatar endpoints (PR #104)."""

from __future__ import annotations

import io
import json
from collections.abc import Iterator
from pathlib import Path

import pytest
from fastapi.testclient import TestClient
from PIL import Image

from app.core import config as app_config
from app.main import create_app
from app.storage import custom_asset_store
from app.storage.custom_asset_store import MAX_AVATAR_UPLOAD_BYTES
from app.storage.database import DatabaseManager

_TOKEN = "test-pr104-avatar-token"


def _auth_headers() -> dict[str, str]:
    return {"X-AIC-Session-Token": _TOKEN}


def _make_image_bytes(
    *,
    fmt: str = "PNG",
    size: tuple[int, int] = (800, 600),
    color: tuple[int, int, int] = (90, 120, 160),
) -> bytes:
    buf = io.BytesIO()
    img = Image.new("RGB", size, color=color)
    img.save(buf, format=fmt)
    return buf.getvalue()


@pytest.fixture()
def avatar_client(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> Iterator[tuple[TestClient, Path]]:
    """Create isolated FastAPI TestClient with custom_characters_dir redirected to tmp_path."""
    monkeypatch.setattr(app_config.settings, "session_token", _TOKEN)
    monkeypatch.setattr(
        app_config.settings,
        "custom_characters_dir",
        str(tmp_path / "characters"),
    )
    app = create_app()
    app.state.db_manager = DatabaseManager(str(tmp_path / "test_avatar.db"))
    with TestClient(app) as client:
        yield client, tmp_path


def test_get_miku_default_avatar_and_manifest_intact(
    avatar_client: tuple[TestClient, Path],
) -> None:
    """GET miku_nakano/avatar serves bundled Kimono WebP with no-store and 5 core assets intact."""
    client, _ = avatar_client
    bundled_path = (
        Path(__file__).resolve().parents[1]
        / "app"
        / "resources"
        / "characters"
        / "miku_nakano"
        / "assets"
        / "avatar_default.webp"
    )
    manifest_path = bundled_path.parents[1] / "manifest.json"
    manifest_data = json.loads(manifest_path.read_text(encoding="utf-8"))
    assert len(manifest_data["assets"]) == 5
    assert bundled_path.is_file()

    chars_resp = client.get("/api/v1/characters", headers=_auth_headers())
    assert chars_resp.status_code == 200
    miku = next(
        c for c in chars_resp.json()["characters"] if c["character_id"] == "miku_nakano"
    )
    assert miku["has_custom_avatar"] is False

    resp = client.get("/api/v1/characters/miku_nakano/avatar", headers=_auth_headers())
    assert resp.status_code == 200
    assert resp.headers["content-type"] == "image/webp"
    assert resp.headers["cache-control"] == "no-store"
    assert resp.content == bundled_path.read_bytes()


def test_get_sora_avatar_falls_back_to_core_default(
    avatar_client: tuple[TestClient, Path],
) -> None:
    """Characters without avatar_default.webp fall back cleanly to their core default asset."""
    client, _ = avatar_client
    resp = client.get("/api/v1/characters/sora_kurosaki/avatar", headers=_auth_headers())
    assert resp.status_code == 200
    assert resp.headers["cache-control"] == "no-store"
    assert len(resp.content) > 0


def test_put_avatar_resizes_to_webp_and_persists(
    avatar_client: tuple[TestClient, Path],
) -> None:
    """PUT valid >512px PNG/JPEG resizes to <=512x512 WebP and sets has_custom_avatar=True."""
    client, _ = avatar_client
    raw_png = _make_image_bytes(fmt="PNG", size=(1024, 768), color=(40, 80, 140))

    put_resp = client.put(
        "/api/v1/characters/miku_nakano/avatar",
        headers=_auth_headers(),
        files={"file": ("portrait.png", raw_png, "image/png")},
    )
    assert put_resp.status_code == 200
    assert put_resp.json()["has_custom_avatar"] is True

    get_resp = client.get("/api/v1/characters/miku_nakano/avatar", headers=_auth_headers())
    assert get_resp.status_code == 200
    assert get_resp.headers["content-type"] == "image/webp"
    assert get_resp.headers["cache-control"] == "no-store"

    with Image.open(io.BytesIO(get_resp.content)) as saved_img:
        assert saved_img.format == "WEBP"
        assert saved_img.width <= 512
        assert saved_img.height <= 512

    # Ensure core manifest remains untouched
    manifest_path = (
        Path(__file__).resolve().parents[1]
        / "app"
        / "resources"
        / "characters"
        / "miku_nakano"
        / "manifest.json"
    )
    manifest_data = json.loads(manifest_path.read_text(encoding="utf-8"))
    assert len(manifest_data["assets"]) == 5


def test_put_avatar_validation_errors(
    avatar_client: tuple[TestClient, Path],
) -> None:
    """Reject corrupt files (400), >10MB payloads (413), and traversal IDs (400)."""
    client, _ = avatar_client

    bad_resp = client.put(
        "/api/v1/characters/miku_nakano/avatar",
        headers=_auth_headers(),
        files={"file": ("fake.png", b"not-an-image", "image/png")},
    )
    assert bad_resp.status_code == 400
    assert bad_resp.json()["detail"]["code"] == "invalid_avatar_image"

    too_big = b"x" * (MAX_AVATAR_UPLOAD_BYTES + 1)
    big_resp = client.put(
        "/api/v1/characters/miku_nakano/avatar",
        headers=_auth_headers(),
        files={"file": ("big.png", too_big, "image/png")},
    )
    assert big_resp.status_code == 413
    assert big_resp.json()["detail"]["code"] == "avatar_too_large"

    trav_resp = client.get(
        "/api/v1/characters/..bad$/avatar",
        headers=_auth_headers(),
    )
    assert trav_resp.status_code == 400
    assert trav_resp.json()["detail"]["code"] == "invalid_character_id"


def test_delete_avatar_resets_and_is_idempotent(
    avatar_client: tuple[TestClient, Path],
) -> None:
    """DELETE reverts to bundled Kimono default and succeeds idempotently when called twice."""
    client, _ = avatar_client
    bundled_bytes = (
        Path(__file__).resolve().parents[1]
        / "app"
        / "resources"
        / "characters"
        / "miku_nakano"
        / "assets"
        / "avatar_default.webp"
    ).read_bytes()

    raw_jpg = _make_image_bytes(fmt="JPEG", size=(640, 640), color=(20, 40, 80))
    put_resp = client.put(
        "/api/v1/characters/miku_nakano/avatar",
        headers=_auth_headers(),
        files={"file": ("p.jpg", raw_jpg, "image/jpeg")},
    )
    assert put_resp.status_code == 200
    assert put_resp.json()["has_custom_avatar"] is True

    del_resp = client.delete(
        "/api/v1/characters/miku_nakano/avatar",
        headers=_auth_headers(),
    )
    assert del_resp.status_code == 200
    assert del_resp.json()["has_custom_avatar"] is False

    get_resp = client.get("/api/v1/characters/miku_nakano/avatar", headers=_auth_headers())
    assert get_resp.status_code == 200
    assert get_resp.content == bundled_bytes

    del_again = client.delete(
        "/api/v1/characters/miku_nakano/avatar",
        headers=_auth_headers(),
    )
    assert del_again.status_code == 200
    assert del_again.json()["has_custom_avatar"] is False


def test_put_avatar_rejects_excessive_pixels_and_decompression_bomb(
    avatar_client: tuple[TestClient, Path],
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Reject images exceeding MAX_AVATAR_PIXELS or raising DecompressionBombError with HTTP 400."""
    client, _ = avatar_client
    raw_png = _make_image_bytes(fmt="PNG", size=(200, 200), color=(30, 60, 90))

    monkeypatch.setattr(custom_asset_store, "MAX_AVATAR_PIXELS", 10_000)
    resp_px = client.put(
        "/api/v1/characters/miku_nakano/avatar",
        headers=_auth_headers(),
        files={"file": ("huge.png", raw_png, "image/png")},
    )
    assert resp_px.status_code == 400
    assert resp_px.json()["detail"]["code"] == "invalid_avatar_image"

    def _raise_bomb(*_args: object, **_kwargs: object) -> Image.Image:
        raise Image.DecompressionBombError("simulated decompression bomb")

    monkeypatch.setattr(custom_asset_store.Image, "open", _raise_bomb)
    resp_bomb = client.put(
        "/api/v1/characters/miku_nakano/avatar",
        headers=_auth_headers(),
        files={"file": ("bomb.png", raw_png, "image/png")},
    )
    assert resp_bomb.status_code == 400
    assert resp_bomb.json()["detail"]["code"] == "invalid_avatar_image"
