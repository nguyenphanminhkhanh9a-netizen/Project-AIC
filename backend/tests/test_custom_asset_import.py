"""Tests for M3 Task 3.2: CustomAssetStore, AI Anime Import, Auto-Discover & Delete."""

from __future__ import annotations

import io
from pathlib import Path
from typing import Any

import pytest
from fastapi.testclient import TestClient
from PIL import Image

from app.core import config as app_config
from app.domain.asset_resolver import CharacterAssetResolver
from app.domain.pipeline import BackgroundRemovalProvider
from app.main import app
from app.pipeline.security.safe_downloader import SafeDownloaderError
from app.storage.character_pack import CharacterPackLoader
from app.storage.custom_asset_store import CustomAssetStore


class _FakeMattingProvider(BackgroundRemovalProvider):
    """Deterministic offline background removal provider for tests."""

    @property
    def model_name(self) -> str:
        return "fake_isnet_anime"

    @property
    def execution_provider(self) -> str:
        return "dml_test"

    async def remove_background(
        self, image_bytes: bytes, **_kwargs: Any
    ) -> tuple[bytes, dict[str, Any]]:
        with Image.open(io.BytesIO(image_bytes)) as img:
            rgba = img.convert("RGBA")
        # Keep center opaque, corners transparent
        alpha = Image.new("L", rgba.size, 0)
        w, h = rgba.size
        for y in range(h // 6, (5 * h) // 6):
            for x in range(w // 6, (5 * w) // 6):
                alpha.putpixel((x, y), 255)
        rgba.putalpha(alpha)
        buf = io.BytesIO()
        rgba.save(buf, format="PNG")
        return buf.getvalue(), {"model_name": self.model_name}

    def release(self) -> None:
        return None


class _FakeSafeDownloader:
    """Offline stub for SafeDownloader used by auto-discover tests."""

    def __init__(self, responses: dict[str, bytes | Exception]) -> None:
        self._responses = responses

    async def download(self, url: str) -> bytes:
        for prefix, payload in self._responses.items():
            if url.startswith(prefix):
                if isinstance(payload, Exception):
                    raise payload
                return payload
        raise SafeDownloaderError(f"Unexpected URL in fake downloader: {url}")


def _make_png_bytes(width: int = 640, height: int = 860, color: tuple[int, int, int] = (240, 120, 160)) -> bytes:
    """Create a valid high-contrast RGBA PNG image in memory (passes CQS sharpness/contrast/coverage)."""
    _ = color
    img = Image.new("RGBA", (width, height), (0, 0, 0, 0))
    from PIL import ImageDraw

    draw = ImageDraw.Draw(img)
    # Centered character-sized silhouette (~50% coverage) with sharp high-contrast bands
    x0, x1 = width // 5, (4 * width) // 5
    y0, y1 = height // 8, (7 * height) // 8
    for row, y in enumerate(range(y0, y1, 8)):
        for col, x in enumerate(range(x0, x1, 8)):
            fill = (35, 95, 210, 255) if (row + col) % 2 == 0 else (245, 130, 175, 255)
            draw.rectangle([x, y, min(x + 7, x1), min(y + 7, y1)], fill=fill)
    buf = io.BytesIO()
    img.save(buf, format="PNG")
    return buf.getvalue()


def _auth_headers() -> dict[str, str]:
    return {"X-AIC-Session-Token": app_config.settings.session_token}


@pytest.fixture
def isolated_custom_dir(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> Path:
    custom_dir = tmp_path / "custom_characters"
    monkeypatch.setattr(app_config.settings, "custom_characters_dir", str(custom_dir))
    return custom_dir


def test_import_custom_anime_asset_overlays_manifest_and_deletes_cleanly(
    isolated_custom_dir: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(
        "app.pipeline.custom_import._select_bg_provider",
        lambda _cfg: (_FakeMattingProvider(), "isnet_directml"),
    )

    png_bytes = _make_png_bytes(600, 900)
    with TestClient(app) as client:
        resp = client.post(
            "/api/v1/characters/miku_nakano/assets/import",
            headers=_auth_headers(),
            data={"emotion": "shy", "remove_background": "true"},
            files={"file": ("miku_shy.png", png_bytes, "image/png")},
        )
        assert resp.status_code == 200, resp.text
        body = resp.json()
        assert body["asset"]["asset_id"] == "custom_shy"
        assert body["asset"]["emotion"] == "shy"
        assert body["asset"]["is_core"] is False
        assert body["asset"]["priority"] == 200
        assert body["bg_removal_engine"] == "isnet_directml"
        assert body["width"] == 1024
        assert body["height"] == 1536

        saved_webp = isolated_custom_dir / "miku_nakano" / "custom_assets" / "custom_shy.webp"
        assert saved_webp.is_file()

        # Core resources in app/resources must remain untouched
        core_pack_dir = Path(__file__).resolve().parents[1] / "app" / "resources" / "characters" / "miku_nakano"
        assert not (core_pack_dir / "custom_assets").exists()

        # GET /api/v1/characters merges custom asset with priority 200
        chars_resp = client.get("/api/v1/characters", headers=_auth_headers())
        assert chars_resp.status_code == 200
        miku = chars_resp.json()["characters"][0]
        custom_entries = [a for a in miku["assets"] if a["asset_id"] == "custom_shy"]
        assert len(custom_entries) == 1
        assert custom_entries[0]["priority"] == 200

        # CharacterAssetResolver must select custom_shy over core shy placeholder
        base_manifest = CharacterPackLoader.load_manifest(core_pack_dir, verify_files=True)
        merged_manifest = CustomAssetStore(isolated_custom_dir).overlay_manifest(base_manifest)
        resolved = CharacterAssetResolver(merged_manifest).resolve(state="speaking", emotion="shy")
        assert resolved.asset.asset_id == "custom_shy"

        # Fetch custom asset binary via authenticated endpoint
        img_resp = client.get(
            "/api/v1/characters/miku_nakano/assets/custom_shy",
            headers=_auth_headers(),
        )
        assert img_resp.status_code == 200
        assert img_resp.headers["content-type"] == "image/webp"
        assert img_resp.headers["cache-control"] == "no-store"

        # Delete custom asset reverts cleanly
        del_resp = client.delete(
            "/api/v1/characters/miku_nakano/assets/custom/custom_shy",
            headers=_auth_headers(),
        )
        assert del_resp.status_code == 200
        del_body = del_resp.json()
        assert del_body["deleted"] is True
        assert del_body["asset_id"] == "custom_shy"
        assert del_body["can_undo"] is True
        assert not saved_webp.exists()

        chars_after = client.get("/api/v1/characters", headers=_auth_headers()).json()["characters"][0]
        assert all(a["asset_id"] != "custom_shy" for a in chars_after["assets"])


def test_import_rejects_fake_image_oversized_payload_and_path_traversal(
    isolated_custom_dir: Path,
) -> None:
    _ = isolated_custom_dir
    with TestClient(app) as client:
        # 1. Fake image magic bytes
        bad_resp = client.post(
            "/api/v1/characters/miku_nakano/assets/import",
            headers=_auth_headers(),
            data={"emotion": "happy", "remove_background": "true"},
            files={"file": ("evil.png", b"NOT_A_REAL_PNG_PAYLOAD", "image/png")},
        )
        assert bad_resp.status_code == 400
        assert bad_resp.json()["detail"]["code"] == "invalid_image"

        # 2. Oversized payload (> 15 MB)
        oversized = b"\x89PNG\r\n\x1a\n" + (b"\x00" * (15 * 1024 * 1024 + 64))
        big_resp = client.post(
            "/api/v1/characters/miku_nakano/assets/import",
            headers=_auth_headers(),
            data={"emotion": "happy", "remove_background": "false"},
            files={"file": ("huge.png", oversized, "image/png")},
        )
        assert big_resp.status_code == 413

        # 3. Path traversal in character_id / asset_id
        trav_resp = client.delete(
            "/api/v1/characters/miku_nakano/assets/custom/..%2F..%2Fsecret",
            headers=_auth_headers(),
        )
        assert trav_resp.status_code in (400, 404)


@pytest.mark.asyncio
async def test_auto_discover_anime_asset_with_mock_downloader_and_network_error(
    isolated_custom_dir: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from app.pipeline.custom_import import CustomAssetImportError, auto_discover_anime_asset

    core_pack_dir = Path(__file__).resolve().parents[1] / "app" / "resources" / "characters" / "miku_nakano"
    base_manifest = CharacterPackLoader.load_manifest(core_pack_dir, verify_files=True)
    png_bytes = _make_png_bytes(600, 800)

    fake_dl = _FakeSafeDownloader(
        {
            "https://safebooru.org/index.php": b'[{"file_url": "https://safebooru.org/images/1/miku.png"}]',
            "https://safebooru.org/images/1/miku.png": png_bytes,
        }
    )

    monkeypatch.setattr(
        "app.pipeline.custom_import._select_bg_provider",
        lambda _cfg: (_FakeMattingProvider(), "isnet_cpu"),
    )

    result = await auto_discover_anime_asset(
        character_id="miku_nakano",
        emotion="happy",
        base_manifest=base_manifest,
        remove_background=True,
        custom_store=CustomAssetStore(isolated_custom_dir),
        downloader=fake_dl,  # type: ignore[arg-type]
    )
    assert result.asset.asset_id == "custom_happy"
    assert result.bg_removal_engine == "isnet_cpu"
    assert "auto_discovered" in result.asset.tags

    # Network error returns structured CustomAssetImportError
    failing_dl = _FakeSafeDownloader(
        {"https://safebooru.org/index.php": SafeDownloaderError("offline")}
    )
    with pytest.raises(CustomAssetImportError) as exc_info:
        await auto_discover_anime_asset(
            character_id="miku_nakano",
            emotion="happy",
            base_manifest=base_manifest,
            custom_store=CustomAssetStore(isolated_custom_dir),
            downloader=failing_dl,  # type: ignore[arg-type]
        )
    assert exc_info.value.code == "auto_discover_network_error"
    assert exc_info.value.status_code == 502


def test_auto_discover_endpoint_handles_structured_error_cleanly(
    isolated_custom_dir: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    _ = isolated_custom_dir
    from app.pipeline.custom_import import CustomAssetImportError

    async def _fail_discover(**_kwargs: Any) -> Any:
        raise CustomAssetImportError("no_candidates_found", "Không tìm thấy ảnh phù hợp.", 404)

    monkeypatch.setattr("app.api.v1.characters.auto_discover_anime_asset", _fail_discover)

    with TestClient(app) as client:
        resp = client.post(
            "/api/v1/characters/miku_nakano/assets/auto-discover",
            headers=_auth_headers(),
            json={"emotion": "pout", "remove_background": True},
        )
        assert resp.status_code == 404
        assert resp.json()["detail"]["code"] == "no_candidates_found"
