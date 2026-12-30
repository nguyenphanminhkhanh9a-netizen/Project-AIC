"""Tests for custom static/live scene storage, REST API, and loop importer helpers."""

from __future__ import annotations

import importlib.util
import io
import json
import shutil
import subprocess
import sys
from collections.abc import Callable, Iterator
from pathlib import Path

import pytest
from fastapi.testclient import TestClient
from PIL import Image

from app.core.config import settings
from app.main import create_app
from app.storage import scene_store as scene_store_mod
from app.storage.database import DatabaseManager
from app.storage.scene_store import SceneStore
from scripts.import_live_scene_loop import (
    _render_seamless_loop,
    build_seamless_loop_filtergraph,
    format_timestamp_seconds,
    parse_timestamp_seconds,
    resolve_ytdlp_command,
)
from scripts.import_live_scene_loop import (
    main as import_live_scene_main,
)


def _make_image_bytes(color: tuple[int, int, int], fmt: str = "PNG", size: tuple[int, int] = (320, 180)) -> bytes:
    buf = io.BytesIO()
    Image.new("RGB", size, color=color).save(buf, format=fmt)
    return buf.getvalue()


def _make_fake_mp4_bytes(extra_len: int = 128) -> bytes:
    # ISO BMFF ftyp header at bytes 4..8
    return b"\x00\x00\x00\x18ftypisom\x00\x00\x02\x00isomiso2mp41" + (b"\x00" * extra_len)


@pytest.fixture
def isolated_scenes_env(tmp_path: Path) -> Iterator[tuple[TestClient, dict[str, str], SceneStore]]:
    app = create_app()
    app.state.db_manager = DatabaseManager(str(tmp_path / "test.db"))
    app.state.auto_warmup_onnx_on_boot = False
    store = SceneStore(tmp_path / "scenes", disable_ffmpeg_probe=True)
    app.state.scene_store = store
    headers = {"X-AIC-Session-Token": settings.session_token}
    with TestClient(app) as client:
        yield client, headers, store


def test_upload_dark_and_bright_images_stream_and_delete(
    isolated_scenes_env: tuple[TestClient, dict[str, str], SceneStore],
) -> None:
    client, headers, store = isolated_scenes_env

    dark_png = _make_image_bytes((15, 22, 36), fmt="PNG")
    res_dark = client.post(
        "/api/v1/scenes/upload",
        headers=headers,
        data={"title": "Đêm tĩnh"},
        files={"file": ("dark_night.png", dark_png, "image/png")},
    )
    assert res_dark.status_code == 201
    dark_entry = res_dark.json()
    assert dark_entry["kind"] == "image"
    assert dark_entry["mime_type"] == "image/png"
    assert dark_entry["has_thumbnail"] is True
    assert dark_entry["thumb_file_name"] == "thumb.webp"
    assert dark_entry["luminance"] < 0.25

    bright_webp = _make_image_bytes((240, 242, 245), fmt="WEBP")
    res_bright = client.post(
        "/api/v1/scenes/upload",
        headers=headers,
        data={"title": "Ban ngày sáng"},
        files={"file": ("day.webp", bright_webp, "image/webp")},
    )
    assert res_bright.status_code == 201
    bright_entry = res_bright.json()
    assert bright_entry["kind"] == "image"
    assert bright_entry["mime_type"] == "image/webp"
    assert bright_entry["luminance"] > 0.80

    list_res = client.get("/api/v1/scenes", headers=headers)
    assert list_res.status_code == 200
    assert len(list_res.json()["scenes"]) == 2

    media_res = client.get(f"/api/v1/scenes/{dark_entry['scene_id']}/media", headers=headers)
    assert media_res.status_code == 200
    assert media_res.headers["content-type"].startswith("image/png")

    thumb_res = client.get(f"/api/v1/scenes/{dark_entry['scene_id']}/thumb", headers=headers)
    assert thumb_res.status_code == 200
    assert thumb_res.headers["content-type"].startswith("image/webp")

    del_res = client.delete(f"/api/v1/scenes/{dark_entry['scene_id']}", headers=headers)
    assert del_res.status_code == 200
    assert del_res.json()["deleted"] is True
    assert not (store.root_dir / dark_entry["scene_id"]).exists()
    assert len(client.get("/api/v1/scenes", headers=headers).json()["scenes"]) == 1


def test_upload_video_with_and_without_thumbnail(
    isolated_scenes_env: tuple[TestClient, dict[str, str], SceneStore],
) -> None:
    client, headers, _ = isolated_scenes_env
    mp4_bytes = _make_fake_mp4_bytes()
    bright_thumb = _make_image_bytes((225, 225, 225), fmt="JPEG")

    res_with_thumb = client.post(
        "/api/v1/scenes/upload",
        headers=headers,
        data={"title": "Video có thumb", "width": "1920", "height": "1080", "duration_s": "18.5"},
        files={
            "file": ("clip.mp4", mp4_bytes, "video/mp4"),
            "thumbnail": ("poster.jpg", bright_thumb, "image/jpeg"),
        },
    )
    assert res_with_thumb.status_code == 201
    entry_thumb = res_with_thumb.json()
    assert entry_thumb["kind"] == "video"
    assert entry_thumb["has_thumbnail"] is True
    assert entry_thumb["thumb_file_name"] == "thumb.webp"
    assert entry_thumb["luminance"] > 0.80
    assert entry_thumb["width"] == 1920
    assert entry_thumb["height"] == 1080
    assert entry_thumb["duration_s"] == pytest.approx(18.5)

    res_no_thumb = client.post(
        "/api/v1/scenes/upload",
        headers=headers,
        data={"title": "Video không thumb"},
        files={"file": ("clip2.mp4", mp4_bytes, "video/mp4")},
    )
    assert res_no_thumb.status_code == 201
    entry_no_thumb = res_no_thumb.json()
    assert entry_no_thumb["kind"] == "video"
    assert entry_no_thumb["has_thumbnail"] is False
    assert entry_no_thumb["thumb_file_name"] is None
    assert entry_no_thumb["luminance"] == pytest.approx(0.22)

    missing_thumb = client.get(f"/api/v1/scenes/{entry_no_thumb['scene_id']}/thumb", headers=headers)
    assert missing_thumb.status_code == 404


def test_security_magic_bytes_size_limit_traversal_and_auth(
    isolated_scenes_env: tuple[TestClient, dict[str, str], SceneStore],
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    client, headers, _ = isolated_scenes_env

    # Missing token -> 401
    assert client.get("/api/v1/scenes").status_code == 401
    assert client.post("/api/v1/scenes/upload").status_code == 401

    # Spoofed magic bytes -> 400
    spoof = client.post(
        "/api/v1/scenes/upload",
        headers=headers,
        files={"file": ("fake.png", b"not-a-real-image-file", "image/png")},
    )
    assert spoof.status_code == 400

    # Path traversal -> 400
    assert client.get("/api/v1/scenes/..%2Fsecret/media", headers=headers).status_code in (400, 404)
    assert client.delete("/api/v1/scenes/bad..id", headers=headers).status_code == 400

    # Size limit -> 413
    monkeypatch.setattr(scene_store_mod, "MAX_IMAGE_BYTES", 500)
    big_png = _make_image_bytes((30, 40, 50), fmt="PNG", size=(1024, 576))
    too_big = client.post(
        "/api/v1/scenes/upload",
        headers=headers,
        files={"file": ("big.png", big_png, "image/png")},
    )
    assert too_big.status_code == 413


def test_max_custom_scenes_limit_enforced(
    isolated_scenes_env: tuple[TestClient, dict[str, str], SceneStore],
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    client, headers, _ = isolated_scenes_env
    monkeypatch.setattr(scene_store_mod, "MAX_CUSTOM_SCENES", 2)
    png = _make_image_bytes((20, 30, 45), fmt="PNG", size=(64, 64))

    for idx in range(2):
        res = client.post(
            "/api/v1/scenes/upload",
            headers=headers,
            data={"title": f"Scene {idx + 1}"},
            files={"file": (f"s{idx}.png", png, "image/png")},
        )
        assert res.status_code == 201

    overflow = client.post(
        "/api/v1/scenes/upload",
        headers=headers,
        data={"title": "Scene 3"},
        files={"file": ("s3.png", png, "image/png")},
    )
    assert overflow.status_code == 400


def test_import_live_scene_loop_helpers() -> None:
    assert parse_timestamp_seconds("00:01:30") == pytest.approx(90.0)
    assert parse_timestamp_seconds("02:15") == pytest.approx(135.0)
    assert format_timestamp_seconds(90.0) == "00:01:30"

    graph = build_seamless_loop_filtergraph(duration_s=18.0, fade_s=2.0)
    assert "trim=start=2.000:end=18.000" in graph
    assert "trim=start=18.000:end=20.000" in graph
    assert "fade=t=in:st=0:d=2.000:alpha=1" in graph
    assert "concat=n=2:v=1:a=0" in graph
    assert "yuv420p" in graph

    with pytest.raises(ValueError):
        build_seamless_loop_filtergraph(duration_s=3.0, fade_s=2.0)


def test_bundled_builtin_live_scenes_load_stream_readonly_and_dedup(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    app = create_app()
    app.state.db_manager = DatabaseManager(str(tmp_path / "test_builtin.db"))
    app.state.auto_warmup_onnx_on_boot = False
    store = SceneStore(
        tmp_path / "user_scenes",
        include_builtins=True,
        disable_ffmpeg_probe=True,
    )
    app.state.scene_store = store
    headers = {"X-AIC-Session-Token": settings.session_token}

    with TestClient(app) as client:
        res = client.get("/api/v1/scenes", headers=headers)
        assert res.status_code == 200
        scenes = res.json()["scenes"]
        assert len(scenes) == 3

        expected_ids = {
            "builtin_rainy_highrise",
            "builtin_2am_city",
            "builtin_ny_blue_hour_rain",
        }
        assert {s["scene_id"] for s in scenes} == expected_ids

        for entry in scenes:
            assert entry["is_builtin"] is True
            assert entry["kind"] == "video"
            assert entry["mime_type"] == "video/mp4"
            assert entry["has_thumbnail"] is True

            media_res = client.get(f"/api/v1/scenes/{entry['scene_id']}/media", headers=headers)
            assert media_res.status_code == 200
            assert media_res.headers["content-type"].startswith("video/mp4")
            raw_mp4 = media_res.content
            assert len(raw_mp4) >= 12 and raw_mp4[4:8] == b"ftyp"
            assert b"soun" not in raw_mp4

            thumb_res = client.get(f"/api/v1/scenes/{entry['scene_id']}/thumb", headers=headers)
            assert thumb_res.status_code == 200
            assert thumb_res.headers["content-type"].startswith("image/webp")
            with Image.open(io.BytesIO(thumb_res.content)) as im:
                assert im.size == (640, 360)

            del_res = client.delete(f"/api/v1/scenes/{entry['scene_id']}", headers=headers)
            assert del_res.status_code == 403

        # Dedup hides user scene matching (title.strip().lower(), kind, file_size_bytes)
        # without deleting the user's file on disk.
        sample_builtin = scenes[0]
        dup_mp4 = _make_fake_mp4_bytes(extra_len=sample_builtin["file_size_bytes"] - 28)
        assert len(dup_mp4) == sample_builtin["file_size_bytes"]
        dup_entry = store.save_scene_from_file(
            tmp_path / "dup.mp4"
            if (tmp_path / "dup.mp4").exists()
            else _write_bytes(tmp_path / "dup.mp4", dup_mp4),
            original_filename="dup.mp4",
            title=f"  {sample_builtin['title'].upper()}  ",
        )
        listed_after_dup = client.get("/api/v1/scenes", headers=headers).json()["scenes"]
        assert len(listed_after_dup) == 3
        assert (store.root_dir / dup_entry.scene_id / "media.mp4").is_file()

        # MAX_CUSTOM_SCENES counts user scenes only (not built-ins).
        monkeypatch.setattr(scene_store_mod, "MAX_CUSTOM_SCENES", 2)
        png = _make_image_bytes((20, 30, 45), fmt="PNG", size=(64, 64))
        upload_user = client.post(
            "/api/v1/scenes/upload",
            headers=headers,
            data={"title": "Cảnh riêng của tôi"},
            files={"file": ("mine.png", png, "image/png")},
        )
        assert upload_user.status_code == 201
        assert upload_user.json()["is_builtin"] is False

        overflow = client.post(
            "/api/v1/scenes/upload",
            headers=headers,
            data={"title": "Vượt giới hạn"},
            files={"file": ("mine2.png", png, "image/png")},
        )
        assert overflow.status_code == 400


def test_scene_preference_persistence_validation_and_delete_auto_clear(
    isolated_scenes_env: tuple[TestClient, dict[str, str], SceneStore],
) -> None:
    client, headers, store = isolated_scenes_env

    # Auth required
    assert client.get("/api/v1/scenes/preference").status_code == 401
    assert client.put("/api/v1/scenes/preference", json={"preset_scene": "cozy_study"}).status_code == 401

    # Default preference
    default_res = client.get("/api/v1/scenes/preference", headers=headers)
    assert default_res.status_code == 200
    assert default_res.json() == {
        "preset_scene": "default",
        "custom_scene_id": None,
        "live_motion_enabled": True,
        "has_saved_preference": False,
    }

    # Upload a custom scene to reference
    png = _make_image_bytes((15, 22, 36), fmt="PNG")
    uploaded = client.post(
        "/api/v1/scenes/upload",
        headers=headers,
        data={"title": "Cảnh lưu SQLite"},
        files={"file": ("saved.png", png, "image/png")},
    )
    assert uploaded.status_code == 201
    scene_id = uploaded.json()["scene_id"]

    # Partial merge updates
    r1 = client.put(
        "/api/v1/scenes/preference",
        headers=headers,
        json={"preset_scene": "sunset_warm"},
    )
    assert r1.status_code == 200
    assert r1.json() == {
        "preset_scene": "sunset_warm",
        "custom_scene_id": None,
        "live_motion_enabled": True,
        "has_saved_preference": True,
    }

    r2 = client.put(
        "/api/v1/scenes/preference",
        headers=headers,
        json={"custom_scene_id": scene_id, "live_motion_enabled": False},
    )
    assert r2.status_code == 200
    assert r2.json() == {
        "preset_scene": "sunset_warm",
        "custom_scene_id": scene_id,
        "live_motion_enabled": False,
        "has_saved_preference": True,
    }

    # Validation errors
    assert (
        client.put(
            "/api/v1/scenes/preference",
            headers=headers,
            json={"preset_scene": "invalid_preset"},
        ).status_code
        in (400, 422)
    )
    assert (
        client.put(
            "/api/v1/scenes/preference",
            headers=headers,
            json={"custom_scene_id": "missing_scene_id"},
        ).status_code
        == 404
    )

    # Deleting the active custom scene auto-clears custom_scene_id in DB
    del_res = client.delete(f"/api/v1/scenes/{scene_id}", headers=headers)
    assert del_res.status_code == 200
    after_del = client.get("/api/v1/scenes/preference", headers=headers)
    assert after_del.status_code == 200
    assert after_del.json() == {
        "preset_scene": "sunset_warm",
        "custom_scene_id": None,
        "live_motion_enabled": False,
        "has_saved_preference": True,
    }

    # Safe fallback if a scene folder is removed outside the API
    uploaded2 = client.post(
        "/api/v1/scenes/upload",
        headers=headers,
        data={"title": "Cảnh xoá ngoài"},
        files={"file": ("outside.png", png, "image/png")},
    )
    scene_id2 = uploaded2.json()["scene_id"]
    assert (
        client.put(
            "/api/v1/scenes/preference",
            headers=headers,
            json={"custom_scene_id": scene_id2},
        ).status_code
        == 200
    )
    import shutil

    shutil.rmtree(store.root_dir / scene_id2)
    fallback_res = client.get("/api/v1/scenes/preference", headers=headers)
    assert fallback_res.status_code == 200
    assert fallback_res.json()["custom_scene_id"] is None


def _write_bytes(path: Path, data: bytes) -> Path:
    path.write_bytes(data)
    return path


def test_build_seamless_loop_filtergraph_uses_shortest_overlay() -> None:
    graph = build_seamless_loop_filtergraph(duration_s=18.0, fade_s=2.5)
    assert "overlay=shortest=1:eof_action=pass,format=yuv420p[blend]" in graph
    assert "trim=start=2.500:end=18.000" in graph
    assert "trim=start=18.000:end=20.500" in graph
    assert "fade=t=in:st=0:d=2.500:alpha=1" in graph


def test_resolve_ytdlp_command_priority(monkeypatch: pytest.MonkeyPatch) -> None:
    def _fake_which(ytdlp_path: str | None, uvx_path: str | None) -> Callable[[str], str | None]:
        def _which(name: str) -> str | None:
            if name == "yt-dlp":
                return ytdlp_path
            if name == "uvx":
                return uvx_path
            return None

        return _which

    # 1. Binary yt-dlp wins over python module and uvx
    monkeypatch.setattr(shutil, "which", _fake_which("C:/bin/yt-dlp.exe", "C:/bin/uvx.exe"))
    monkeypatch.setattr(importlib.util, "find_spec", lambda name: object() if name == "yt_dlp" else None)
    assert resolve_ytdlp_command() == ["C:/bin/yt-dlp.exe"]

    # 2. python -m yt_dlp wins over uvx when yt-dlp binary is missing
    monkeypatch.setattr(shutil, "which", _fake_which(None, "C:/bin/uvx.exe"))
    assert resolve_ytdlp_command() == [sys.executable, "-m", "yt_dlp"]

    # 3. uvx fallback returns [uvx_exe, "yt-dlp"]
    monkeypatch.setattr(importlib.util, "find_spec", lambda _name: None)
    assert resolve_ytdlp_command() == ["C:/bin/uvx.exe", "yt-dlp"]

    # 4. None when nothing is available
    monkeypatch.setattr(shutil, "which", _fake_which(None, None))
    assert resolve_ytdlp_command() is None


def test_render_seamless_loop_and_cli_quality_and_url_margin(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    recorded_cmds: list[list[str]] = []
    fake_ffmpeg = tmp_path / "ffmpeg.exe"
    fake_ffmpeg.write_bytes(b"fake-ffmpeg")
    fake_input = tmp_path / "source.mp4"
    fake_input.write_bytes(_make_fake_mp4_bytes(256))

    def _fake_run(
        cmd: list[str],
        *,
        check: bool = False,
        timeout: int | None = None,
        capture_output: bool = False,
    ) -> subprocess.CompletedProcess[bytes]:
        del check, timeout, capture_output
        recorded_cmds.append(list(cmd))
        if cmd[0] == "yt-dlp":
            out_idx = cmd.index("-o") + 1
            out_dir = Path(cmd[out_idx]).parent
            (out_dir / "clip.mp4").write_bytes(_make_fake_mp4_bytes(256))
            return subprocess.CompletedProcess(cmd, 0, b"", b"")
        if cmd[0] == str(fake_ffmpeg):
            if "-frames:v" in cmd:
                return subprocess.CompletedProcess(cmd, 1, b"", b"")
            Path(cmd[-1]).write_bytes(_make_fake_mp4_bytes(512))
            return subprocess.CompletedProcess(cmd, 0, b"", b"")
        raise AssertionError(f"Unexpected subprocess command: {cmd}")

    monkeypatch.setattr(subprocess, "run", _fake_run)
    monkeypatch.setattr("scripts.import_live_scene_loop.resolve_ytdlp_command", lambda: ["yt-dlp"])

    # Direct _render_seamless_loop defaults (crf=16) and x264 quality flags
    direct_out = tmp_path / "direct_loop.mp4"
    _render_seamless_loop(
        fake_input,
        direct_out,
        ffmpeg_path=fake_ffmpeg,
        start_offset_s=0.0,
        duration_s=18.0,
        fade_s=2.5,
    )
    render_cmd = recorded_cmds[-1]
    assert "-tune" not in render_cmd
    assert "-profile:v" in render_cmd and render_cmd[render_cmd.index("-profile:v") + 1] == "high"
    assert "-level:v" in render_cmd and render_cmd[render_cmd.index("-level:v") + 1] == "4.1"
    assert "-crf" in render_cmd and render_cmd[render_cmd.index("-crf") + 1] == "16"
    assert "-preset" in render_cmd and render_cmd[render_cmd.index("-preset") + 1] == "slow"
    assert "-x264-params" in render_cmd
    assert (
        render_cmd[render_cmd.index("-x264-params") + 1]
        == "ref=4:aq-mode=2:aq-strength=0.8:deblock=-1,-1:keyint=600:min-keyint=600:scenecut=0"
    )
    assert "-bf" in render_cmd and render_cmd[render_cmd.index("-bf") + 1] == "2"
    assert "-g" in render_cmd and render_cmd[render_cmd.index("-g") + 1] == "600"
    assert "-keyint_min" in render_cmd and render_cmd[render_cmd.index("-keyint_min") + 1] == "600"
    assert "-sc_threshold" in render_cmd and render_cmd[render_cmd.index("-sc_threshold") + 1] == "0"
    assert "-pix_fmt" in render_cmd and render_cmd[render_cmd.index("-pix_fmt") + 1] == "yuv420p"
    assert "-movflags" in render_cmd and render_cmd[render_cmd.index("-movflags") + 1] == "+faststart"
    fg = render_cmd[render_cmd.index("-filter_complex") + 1]
    assert "overlay=shortest=1:eof_action=pass,format=yuv420p[blend]" in fg

    # CLI main() with --url exercises default --duration 18.0, --fade 2.5, --crf 16, and +3.5s margin
    recorded_cmds.clear()
    scenes_dir = tmp_path / "scenes_default"
    rc = import_live_scene_main(
        [
            "--url",
            "https://www.youtube.com/watch?v=9xhK0Ka4of0",
            "--title",
            "Đêm mưa thử",
            "--start",
            "00:01:00",
            "--scenes-dir",
            str(scenes_dir),
            "--ffmpeg",
            str(fake_ffmpeg),
        ]
    )
    assert rc == 0
    yt_cmd = next(c for c in recorded_cmds if c[0] == "yt-dlp")
    # start=60s, end=60 + 18.0 + 2.5 + 3.5 = 84.0s -> 00:01:24
    assert yt_cmd[yt_cmd.index("--download-sections") + 1] == "*00:01:00-00:01:24"

    ff_cmd = next(c for c in recorded_cmds if c[0] == str(fake_ffmpeg) and "-filter_complex" in c)
    assert ff_cmd[ff_cmd.index("-crf") + 1] == "16"
    assert "fade=t=in:st=0:d=2.500:alpha=1" in ff_cmd[ff_cmd.index("-filter_complex") + 1]

    # CLI overrides --crf and --fade
    recorded_cmds.clear()
    rc2 = import_live_scene_main(
        [
            "--url",
            "https://www.youtube.com/watch?v=9xhK0Ka4of0",
            "--title",
            "Đêm mưa custom",
            "--start",
            "00:01:00",
            "--fade",
            "3.5",
            "--crf",
            "18",
            "--scenes-dir",
            str(scenes_dir),
            "--ffmpeg",
            str(fake_ffmpeg),
        ]
    )
    assert rc2 == 0
    yt_cmd2 = next(c for c in recorded_cmds if c[0] == "yt-dlp")
    # start=60s, end=60 + 18.0 + 3.5 + 3.5 = 85.0s -> 00:01:25
    assert yt_cmd2[yt_cmd2.index("--download-sections") + 1] == "*00:01:00-00:01:25"
    ff_cmd2 = next(c for c in recorded_cmds if c[0] == str(fake_ffmpeg) and "-filter_complex" in c)
    assert ff_cmd2[ff_cmd2.index("-crf") + 1] == "18"
    assert "fade=t=in:st=0:d=3.500:alpha=1" in ff_cmd2[ff_cmd2.index("-filter_complex") + 1]


@pytest.mark.parametrize(
    ("title", "legacy_size"),
    [
        ("Đêm mưa cao tầng", 893385),
        ("  2 GIỜ SÁNG  ", 666160),
        ("mưa đêm new york", 1856109),
    ],
)
def test_legacy_builtin_fingerprints_dedup_hides_only_when_builtins_present(
    tmp_path: Path,
    title: str,
    legacy_size: int,
) -> None:
    mp4_bytes = _make_fake_mp4_bytes(extra_len=legacy_size - 28)
    assert len(mp4_bytes) == legacy_size
    src_file = _write_bytes(tmp_path / "legacy.mp4", mp4_bytes)

    # 1. Built-ins present -> legacy user scene is hidden in list_scenes(), file preserved on disk
    store_with_builtins = SceneStore(
        tmp_path / "user_with_builtins",
        include_builtins=True,
        disable_ffmpeg_probe=True,
    )
    saved_entry = store_with_builtins.save_scene_from_file(
        src_file,
        original_filename="legacy.mp4",
        title=title,
    )
    listed = store_with_builtins.list_scenes()
    assert len(listed) == 3
    assert all(item.is_builtin for item in listed)
    assert all(item.scene_id != saved_entry.scene_id for item in listed)
    assert (store_with_builtins.root_dir / saved_entry.scene_id / "media.mp4").is_file()

    # 2. include_builtins=False -> legacy user scene is NOT hidden
    store_no_builtins = SceneStore(
        tmp_path / "user_no_builtins",
        include_builtins=False,
        disable_ffmpeg_probe=True,
    )
    saved_no_builtins = store_no_builtins.save_scene_from_file(
        src_file,
        original_filename="legacy.mp4",
        title=title,
    )
    assert [item.scene_id for item in store_no_builtins.list_scenes()] == [saved_no_builtins.scene_id]

    # 3. builtins empty -> legacy user scene is NOT hidden
    empty_builtin_dir = tmp_path / "empty_builtins"
    empty_builtin_dir.mkdir(parents=True, exist_ok=True)
    (empty_builtin_dir / "manifest.json").write_text(
        json.dumps({"schema_version": "1.0", "scenes": []}),
        encoding="utf-8",
    )
    store_empty_builtins = SceneStore(
        tmp_path / "user_empty_builtins",
        builtin_scenes_dir=empty_builtin_dir,
        include_builtins=True,
        disable_ffmpeg_probe=True,
    )
    saved_empty_builtins = store_empty_builtins.save_scene_from_file(
        src_file,
        original_filename="legacy.mp4",
        title=title,
    )
    assert [item.scene_id for item in store_empty_builtins.list_scenes()] == [
        saved_empty_builtins.scene_id
    ]
