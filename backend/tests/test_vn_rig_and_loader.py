"""Unit tests for VN 3-layer rig Pydantic schema and external VN pack loader (ADR-016)."""

from __future__ import annotations

import json
from pathlib import Path

import pytest
from PIL import Image
from pydantic import ValidationError

from app.domain.vn_rig import VnRigManifest
from app.storage.database import DatabaseManager
from app.storage.migrations import run_migrations
from app.storage.vn_pack_loader import (
    clear_vn_rig_cache,
    load_vn_rig,
    set_configured_vn_pack_path,
    try_load_character_vn_rig,
)


def _write_tiny_png(path: Path, color: tuple[int, int, int, int] = (255, 182, 193, 255)) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    img = Image.new("RGBA", (16, 16), color)
    img.save(path, format="PNG")


def _build_valid_vn_pack(pack_root: Path, *, pose_relative_layers: bool = True) -> Path:
    pose_dir = pack_root / "outfits" / "casual" / "poses" / "front"
    _write_tiny_png(pose_dir / "body.png")
    _write_tiny_png(pose_dir / "eyes" / "e_open.png")
    _write_tiny_png(pose_dir / "eyes" / "e_half.png")
    _write_tiny_png(pose_dir / "eyes" / "e_closed.png")
    _write_tiny_png(pose_dir / "mouths" / "m_closed.png")
    _write_tiny_png(pose_dir / "mouths" / "m_half.png")
    _write_tiny_png(pose_dir / "mouths" / "m_open.png")

    eyes_list = (
        ["eyes/e_open.png", "eyes/e_half.png", "eyes/e_closed.png"]
        if pose_relative_layers
        else [
            "outfits/casual/poses/front/eyes/e_open.png",
            "outfits/casual/poses/front/eyes/e_half.png",
            "outfits/casual/poses/front/eyes/e_closed.png",
        ]
    )
    mouth_list = (
        ["mouths/m_closed.png", "mouths/m_half.png", "mouths/m_open.png"]
        if pose_relative_layers
        else [
            "outfits/casual/poses/front/mouths/m_closed.png",
            "outfits/casual/poses/front/mouths/m_half.png",
            "outfits/casual/poses/front/mouths/m_open.png",
        ]
    )

    rig_data = {
        "schema_version": "1.0",
        "character_id": "miku_nakano",
        "render_mode": "vn_layered",
        "default_outfit": "casual",
        "idle_decay_seconds": 25,
        "outfit_schedule": {
            "enabled": False,
            "slots": [{"start_hour": 6, "end_hour": 22, "outfit_id": "casual"}],
        },
        "outfits": {
            "casual": {
                "label": "Thường ngày",
                "default_pose": "front",
                "emotion_to_poses": {"neutral": ["front"], "happy": ["front"]},
                "poses": {
                    "front": {
                        "canvas": {"width": 1024, "height": 1536},
                        "body": "outfits/casual/poses/front/body.png",
                        "layers": {
                            "eye_rect": {"x": 380, "y": 420, "w": 260, "h": 110},
                            "mouth_rect": {"x": 460, "y": 570, "w": 100, "h": 70},
                        },
                        "expressions": {
                            "neutral": [
                                {
                                    "id": "neutral_a",
                                    "min_intensity": 0.0,
                                    "max_intensity": 1.0,
                                    "blink": True,
                                    "eyes": eyes_list,
                                    "mouth": mouth_list,
                                    "motion": "none",
                                }
                            ]
                        },
                    }
                },
            }
        },
    }
    (pack_root / "vn_rig.json").write_text(json.dumps(rig_data), encoding="utf-8")
    return pack_root


def test_vn_rig_schema_rejects_out_of_bounds_layer_rect() -> None:
    with pytest.raises(ValidationError):
        VnRigManifest.model_validate(
            {
                "schema_version": "1.0",
                "character_id": "miku_nakano",
                "default_outfit": "casual",
                "outfits": {
                    "casual": {
                        "label": "Casual",
                        "default_pose": "front",
                        "poses": {
                            "front": {
                                "canvas": {"width": 100, "height": 100},
                                "body": "body.png",
                                "layers": {
                                    "eye_rect": {"x": 80, "y": 10, "w": 30, "h": 20},
                                    "mouth_rect": {"x": 20, "y": 60, "w": 20, "h": 10},
                                },
                                "expressions": {},
                            }
                        },
                    }
                },
            }
        )


def test_load_vn_rig_normalizes_pose_relative_and_pack_relative_paths(tmp_path: Path) -> None:
    pack_a = _build_valid_vn_pack(tmp_path / "pack_a", pose_relative_layers=True)
    manifest_a = load_vn_rig(pack_a, verify_files=True)
    variant_a = manifest_a.outfits["casual"].poses["front"].expressions["neutral"][0]
    assert variant_a.eyes == [
        "outfits/casual/poses/front/eyes/e_open.png",
        "outfits/casual/poses/front/eyes/e_half.png",
        "outfits/casual/poses/front/eyes/e_closed.png",
    ]
    assert variant_a.mouth[0] == "outfits/casual/poses/front/mouths/m_closed.png"

    pack_b = _build_valid_vn_pack(tmp_path / "pack_b", pose_relative_layers=False)
    manifest_b = load_vn_rig(pack_b, verify_files=True)
    variant_b = manifest_b.outfits["casual"].poses["front"].expressions["neutral"][0]
    assert variant_b.eyes == variant_a.eyes


def test_load_vn_rig_blocks_path_traversal_and_invalid_magic_bytes(tmp_path: Path) -> None:
    pack_dir = _build_valid_vn_pack(tmp_path / "pack_sec")
    rig_path = pack_dir / "vn_rig.json"
    data = json.loads(rig_path.read_text(encoding="utf-8"))

    # Path traversal attempt in eye path
    data["outfits"]["casual"]["poses"]["front"]["expressions"]["neutral"][0]["eyes"] = [
        "../../../../etc/passwd"
    ]
    rig_path.write_text(json.dumps(data), encoding="utf-8")
    with pytest.raises(ValueError, match="Path traversal"):
        load_vn_rig(pack_dir, verify_files=True)

    # Restore valid path, then corrupt PNG magic bytes
    data["outfits"]["casual"]["poses"]["front"]["expressions"]["neutral"][0]["eyes"] = [
        "eyes/e_open.png"
    ]
    rig_path.write_text(json.dumps(data), encoding="utf-8")
    (pack_dir / "outfits" / "casual" / "poses" / "front" / "eyes" / "e_open.png").write_bytes(
        b"NOT_A_REAL_PNG_FILE_CONTENT"
    )
    with pytest.raises(ValueError, match="magic bytes"):
        load_vn_rig(pack_dir, verify_files=True)


@pytest.mark.asyncio
async def test_try_load_character_vn_rig_falls_back_to_none_when_corrupt(tmp_path: Path) -> None:
    db = DatabaseManager(db_path=str(tmp_path / "vn_loader.db"))
    pack_dir = _build_valid_vn_pack(tmp_path / "vn_mod")

    async with db.get_connection() as conn:
        await run_migrations(conn)
        result = await set_configured_vn_pack_path(conn, "miku_nakano", str(pack_dir))
        assert result is not None

    loaded = await try_load_character_vn_rig(db, "miku_nakano", verify_files=True)
    assert loaded is not None

    # Cache hit: second load reuses cached manifest
    loaded_cached = await try_load_character_vn_rig(db, "miku_nakano", verify_files=True)
    assert loaded_cached is not None
    assert loaded_cached[1] is loaded[1]

    # Cache invalidates when vn_rig.json mtime changes
    rig_file = pack_dir / "vn_rig.json"
    rig_json = json.loads(rig_file.read_text(encoding="utf-8"))
    rig_json["idle_decay_seconds"] = 30
    rig_file.write_text(json.dumps(rig_json), encoding="utf-8")
    loaded_refreshed = await try_load_character_vn_rig(db, "miku_nakano", verify_files=True)
    assert loaded_refreshed is not None
    assert loaded_refreshed[1].idle_decay_seconds == 30
    assert loaded_refreshed[1] is not loaded[1]

    # Delete body.png and clear cache to simulate missing external file on boot -> must return None safely
    clear_vn_rig_cache(pack_dir)
    (pack_dir / "outfits" / "casual" / "poses" / "front" / "body.png").unlink()
    fallback = await try_load_character_vn_rig(db, "miku_nakano", verify_files=True)
    assert fallback is None


@pytest.mark.asyncio
async def test_try_load_character_vn_rig_auto_loads_builtin_rig_without_app_settings(
    tmp_path: Path,
) -> None:
    db = DatabaseManager(db_path=str(tmp_path / "vn_builtin.db"))
    builtin_dir = _build_valid_vn_pack(tmp_path / "builtin_sora")

    loaded = await try_load_character_vn_rig(
        db,
        "sora_kurosaki",
        verify_files=True,
        builtin_pack_dir=builtin_dir,
    )
    assert loaded is not None
    assert loaded[0] == builtin_dir.resolve()
    assert loaded[1].render_mode == "vn_layered"
