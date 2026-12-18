"""Unit & API tests for 9-emotion VisualEngine, TTS prosody, VN endpoints, and FIFO guard."""

from __future__ import annotations

import json
import re
import zipfile
from io import BytesIO
from pathlib import Path
from typing import Any

import pytest
from fastapi.testclient import TestClient
from PIL import Image

from app.core import config as app_config
from app.core.session_hub import SessionHub
from app.domain.asset_resolver import CharacterAssetResolver
from app.domain.character import AssetDefinition, CharacterManifest, FallbackConfig
from app.domain.contracts import (
    AIAccessMode,
    AIAccessRouter,
    AICapability,
    AIExecutionRequest,
    AIExecutionResult,
)
from app.domain.vn_rig import VnRigManifest
from app.main import create_app
from app.orchestrator.conversation_orchestrator import ConversationOrchestrator
from app.orchestrator.prompt_composer import CharacterPersona, PromptComposer
from app.orchestrator.visual_engine import (
    KNOWN_EMOTIONS,
    EmotionVisualEngine,
    detect_explicit_pose_change_request,
    normalize_emotion,
    resolve_vn_render_state,
)
from app.providers.onnx_sbv2_tts import resolve_onnx_emotion_prosody
from app.storage.database import DatabaseManager
from app.storage.vn_pack_loader import load_vn_rig


def _write_png(path: Path) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    Image.new("RGBA", (16, 16), (244, 114, 182, 255)).save(path, format="PNG")


def _make_static_manifest() -> CharacterManifest:
    return CharacterManifest(
        character_id="miku_nakano",
        display_name="Nakano Miku",
        default_outfit="default",
        assets=[
            AssetDefinition(
                asset_id="core_neutral",
                path="assets/core/neutral.png",
                emotion="neutral",
                status="ready",
            ),
            AssetDefinition(
                asset_id="core_happy",
                path="assets/core/happy.png",
                emotion="happy",
                status="ready",
            ),
            AssetDefinition(
                asset_id="core_pout",
                path="assets/core/pout.png",
                emotion="pout",
                status="ready",
            ),
            AssetDefinition(
                asset_id="core_comforting",
                path="assets/core/comforting.png",
                emotion="comforting",
                status="ready",
            ),
        ],
        fallbacks=FallbackConfig(default_asset_id="core_neutral"),
    )


def _create_vn_pack_with_multi_poses(pack_root: Path) -> VnRigManifest:
    for pose in ("pose_a", "pose_b"):
        pose_dir = pack_root / "outfits" / "school" / "poses" / pose
        _write_png(pose_dir / "body.png")
        _write_png(pose_dir / "eyes" / "open.png")
        _write_png(pose_dir / "eyes" / "half.png")
        _write_png(pose_dir / "eyes" / "closed.png")
        _write_png(pose_dir / "mouths" / "closed.png")
        _write_png(pose_dir / "mouths" / "half.png")
        _write_png(pose_dir / "mouths" / "open.png")

    rig = {
        "schema_version": "1.0",
        "character_id": "miku_nakano",
        "render_mode": "vn_layered",
        "default_outfit": "school",
        "idle_decay_seconds": 25,
        "outfits": {
            "school": {
                "label": "Đồng phục",
                "default_pose": "pose_a",
                "emotion_to_poses": {
                    "neutral": ["pose_a", "pose_b"],
                    "happy": ["pose_a", "pose_b"],
                    "surprised": ["pose_b"],
                },
                "poses": {
                    "pose_a": {
                        "canvas": {"width": 1000, "height": 1500},
                        "body": "outfits/school/poses/pose_a/body.png",
                        "layers": {
                            "eye_rect": {"x": 350, "y": 400, "w": 300, "h": 120},
                            "mouth_rect": {"x": 450, "y": 560, "w": 100, "h": 70},
                        },
                        "expressions": {
                            "neutral": [
                                {
                                    "id": "n1",
                                    "min_intensity": 0.0,
                                    "max_intensity": 1.0,
                                    "blink": True,
                                    "eyes": ["eyes/open.png", "eyes/half.png", "eyes/closed.png"],
                                    "mouth": ["mouths/closed.png", "mouths/half.png", "mouths/open.png"],
                                    "motion": "none",
                                }
                            ],
                            "happy": [
                                {
                                    "id": "happy_soft",
                                    "min_intensity": 0.0,
                                    "max_intensity": 0.6,
                                    "blink": True,
                                    "eyes": ["eyes/open.png"],
                                    "mouth": ["mouths/closed.png", "mouths/open.png"],
                                    "motion": "hop_soft",
                                },
                                {
                                    "id": "happy_bright_1",
                                    "min_intensity": 0.6,
                                    "max_intensity": 1.0,
                                    "blink": True,
                                    "eyes": ["eyes/open.png"],
                                    "mouth": ["mouths/closed.png", "mouths/open.png"],
                                    "motion": "hop_double",
                                },
                                {
                                    "id": "happy_bright_2",
                                    "min_intensity": 0.6,
                                    "max_intensity": 1.0,
                                    "blink": True,
                                    "eyes": ["eyes/open.png"],
                                    "mouth": ["mouths/closed.png", "mouths/open.png"],
                                    "motion": "sway",
                                },
                            ],
                        },
                    },
                    "pose_b": {
                        "canvas": {"width": 1000, "height": 1500},
                        "body": "outfits/school/poses/pose_b/body.png",
                        "layers": {
                            "eye_rect": {"x": 360, "y": 410, "w": 280, "h": 110},
                            "mouth_rect": {"x": 455, "y": 565, "w": 90, "h": 65},
                        },
                        "expressions": {
                            "neutral": [
                                {
                                    "id": "n_b",
                                    "min_intensity": 0.0,
                                    "max_intensity": 1.0,
                                    "blink": True,
                                    "eyes": ["eyes/open.png"],
                                    "mouth": ["mouths/closed.png"],
                                    "motion": "none",
                                }
                            ],
                            "surprised": [
                                {
                                    "id": "surp_1",
                                    "min_intensity": 0.0,
                                    "max_intensity": 1.0,
                                    "blink": False,
                                    "eyes": ["eyes/open.png"],
                                    "mouth": ["mouths/closed.png", "mouths/open.png"],
                                    "motion": "surprised_jump",
                                }
                            ],
                        },
                    },
                },
            }
        },
    }
    (pack_root / "vn_rig.json").write_text(json.dumps(rig), encoding="utf-8")
    return load_vn_rig(pack_root, verify_files=True)


def test_nine_emotions_synonyms_and_static_fallbacks() -> None:
    assert len(KNOWN_EMOTIONS) == 9
    assert normalize_emotion("excited") == "happy"
    assert normalize_emotion("blush") == "shy"
    assert normalize_emotion("shock") == "surprised"
    assert normalize_emotion("curious") == "thinking"
    assert normalize_emotion("furious") == "angry"
    assert normalize_emotion("unknown_xyz") == "neutral"

    engine = EmotionVisualEngine(CharacterAssetResolver(_make_static_manifest()))
    sad_state = engine.resolve_visual_state(
        character_id="miku_nakano", emotion="sad", intensity=0.7, animation="idle"
    )
    assert sad_state.emotion == "sad"
    assert sad_state.asset_id == "core_comforting"

    surp_state = engine.resolve_visual_state(
        character_id="miku_nakano", emotion="shock", intensity=0.8, animation="idle"
    )
    assert surp_state.emotion == "surprised"
    assert surp_state.asset_id == "core_happy"

    think_state = engine.resolve_visual_state(
        character_id="miku_nakano", emotion="curious", animation="idle"
    )
    assert think_state.emotion == "thinking"
    assert think_state.asset_id == "core_neutral"

    angry_state = engine.resolve_visual_state(
        character_id="miku_nakano", emotion="mad", animation="idle"
    )
    assert angry_state.emotion == "angry"
    assert angry_state.asset_id == "core_pout"


def test_vn_pose_anti_jitter_and_variant_anti_repeat(tmp_path: Path) -> None:
    vn_rig = _create_vn_pack_with_multi_poses(tmp_path / "vn_pack")
    engine = EmotionVisualEngine(CharacterAssetResolver(_make_static_manifest()))
    session_state: dict[str, object] = {}

    # Turn 1..3: happy stays on pose_a (cooldown 3) and cycles bright variants
    v1 = engine.resolve_visual_state(
        character_id="miku_nakano",
        emotion="happy",
        intensity=0.8,
        vn_rig=vn_rig,
        vn_session_state=session_state,
    )
    assert v1.vn_state is not None
    assert v1.vn_state["pose_id"] == "pose_a"
    assert v1.vn_state["variant_id"] == "happy_bright_1"
    assert v1.vn_state["neutral_eye_paths"] == [
        "outfits/school/poses/pose_a/eyes/open.png",
        "outfits/school/poses/pose_a/eyes/half.png",
        "outfits/school/poses/pose_a/eyes/closed.png",
    ]
    assert v1.vn_state["neutral_mouth_paths"] == [
        "outfits/school/poses/pose_a/mouths/closed.png",
        "outfits/school/poses/pose_a/mouths/half.png",
        "outfits/school/poses/pose_a/mouths/open.png",
    ]
    assert v1.vn_state["neutral_blink"] is True

    v2 = engine.resolve_visual_state(
        character_id="miku_nakano",
        emotion="happy",
        intensity=0.8,
        vn_rig=vn_rig,
        vn_session_state=session_state,
    )
    assert v2.vn_state is not None
    assert v2.vn_state["pose_id"] == "pose_a"
    assert v2.vn_state["variant_id"] == "happy_bright_2"

    v3 = engine.resolve_visual_state(
        character_id="miku_nakano",
        emotion="happy",
        intensity=0.8,
        vn_rig=vn_rig,
        vn_session_state=session_state,
    )
    assert v3.vn_state is not None
    assert v3.vn_state["pose_id"] == "pose_a"

    # Turn 4: cooldown reached (>=3), switches to pose_b
    v4 = engine.resolve_visual_state(
        character_id="miku_nakano",
        emotion="happy",
        intensity=0.8,
        vn_rig=vn_rig,
        vn_session_state=session_state,
    )
    assert v4.vn_state is not None
    assert v4.vn_state["pose_id"] == "pose_b"
    assert "outfits/school/poses/pose_b/body.png" in v4.vn_state["pose_preload_paths"]


def test_prompt_composer_and_tts_prosody_support_nine_emotions() -> None:
    persona = CharacterPersona(
        character_id="miku_nakano",
        display_name="Nakano Miku",
        locale="ja-JP",
        system_prompt_intro="You are Miku.",
        default_tone="calm",
        favorite_topics=("history",),
    )
    instruction = PromptComposer.build_system_instruction(persona)
    assert "sad, surprised, thinking, angry" in instruction

    for emo in KNOWN_EMOTIONS:
        length_scale, sdp_ratio, noise_scale, noise_scale_w = resolve_onnx_emotion_prosody(
            emo, intensity=0.9, enabled=True
        )
        assert 0.75 <= length_scale <= 1.35
        assert 0.0 <= sdp_ratio <= 0.8
        assert 0.3 <= noise_scale <= 0.9
        assert 0.4 <= noise_scale_w <= 1.1


def test_vn_character_api_endpoints_and_fifo_guard(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    db = DatabaseManager(db_path=str(tmp_path / "vn_api.db"))
    monkeypatch.setattr(app_config.settings, "custom_characters_dir", str(tmp_path / "custom"))
    monkeypatch.setattr(app_config.settings, "session_token", "test-vn-token")

    vn_pack = tmp_path / "external_miku_vn"
    _create_vn_pack_with_multi_poses(vn_pack)

    test_app = create_app()
    test_app.state.db_manager = db
    headers = {"X-AIC-Session-Token": "test-vn-token"}

    with TestClient(test_app) as client:
        # Initially static
        list_before = client.get("/api/v1/characters", headers=headers)
        assert list_before.status_code == 200
        miku_before = next(c for c in list_before.json()["characters"] if c["character_id"] == "miku_nakano")
        assert miku_before["render_mode"] == "static"
        assert miku_before["vn_pack_configured"] is False

        # Reject invalid folder
        bad_put = client.put(
            "/api/v1/characters/miku_nakano/vn-pack-path",
            headers=headers,
            json={"path": str(tmp_path / "does_not_exist")},
        )
        assert bad_put.status_code == 400

        # Configure valid external VN pack
        good_put = client.put(
            "/api/v1/characters/miku_nakano/vn-pack-path",
            headers=headers,
            json={"path": str(vn_pack)},
        )
        assert good_put.status_code == 200
        summary = good_put.json()
        assert summary["render_mode"] == "vn_layered"
        assert summary["vn_pack_configured"] is True
        assert summary["vn_outfits"] == [{"outfit_id": "school", "label": "Đồng phục"}]
        # Must not leak absolute pack_root
        assert str(vn_pack) not in json.dumps(summary)

        # GET /vn-rig
        rig_resp = client.get("/api/v1/characters/miku_nakano/vn-rig", headers=headers)
        assert rig_resp.status_code == 200
        assert rig_resp.json()["default_outfit"] == "school"

        # GET /vn-asset valid + private no-cache revalidation header
        asset_resp = client.get(
            "/api/v1/characters/miku_nakano/vn-asset",
            params={"path": "outfits/school/poses/pose_a/body.png"},
            headers=headers,
        )
        assert asset_resp.status_code == 200
        assert asset_resp.headers.get("cache-control") == "private, no-cache"

        # GET /vn-asset path traversal blocked
        trav_resp = client.get(
            "/api/v1/characters/miku_nakano/vn-asset",
            params={"path": "../../secret.txt"},
            headers=headers,
        )
        assert trav_resp.status_code == 400

        # Legacy scraper/FIFO routes decommissioned -> 404/405; static fallback assets stay 200
        boot_resp = client.post(
            "/api/v1/characters/miku_nakano/assets/auto-bootstrap",
            headers=headers,
            json={},
        )
        assert boot_resp.status_code in (404, 405)

        rot_resp = client.post(
            "/api/v1/characters/miku_nakano/assets/rotate-variants",
            headers=headers,
            json={},
        )
        assert rot_resp.status_code in (404, 405)

        sora_asset = client.get(
            "/api/v1/characters/sora_kurosaki/assets/sora_core_idle_neutral",
            headers=headers,
        )
        assert sora_asset.status_code == 200

        # Clear VN pack -> back to static
        clear_put = client.put(
            "/api/v1/characters/miku_nakano/vn-pack-path",
            headers=headers,
            json={"path": None},
        )
        assert clear_put.status_code == 200
        assert clear_put.json()["render_mode"] == "static"


def _create_multi_outfit_vn_pack(pack_root: Path) -> Path:
    for outfit in ("school", "bluedress_day"):
        pose_dir = pack_root / "outfits" / outfit / "poses" / "front"
        _write_png(pose_dir / "body.png")
        _write_png(pose_dir / "eyes" / "open.png")
        _write_png(pose_dir / "mouths" / "closed.png")

    rig = {
        "schema_version": "1.0",
        "character_id": "miku_nakano",
        "render_mode": "vn_layered",
        "default_outfit": "school",
        "idle_decay_seconds": 25,
        "outfit_schedule": {
            "enabled": False,
            "slots": [{"start_hour": 0, "end_hour": 23, "outfit_id": "bluedress_day"}],
        },
        "outfits": {
            "school": {
                "label": "Đồng phục",
                "default_pose": "front",
                "emotion_to_poses": {"neutral": ["front"]},
                "poses": {
                    "front": {
                        "canvas": {"width": 1000, "height": 1500},
                        "body": "outfits/school/poses/front/body.png",
                        "layers": {
                            "eye_rect": {"x": 350, "y": 400, "w": 300, "h": 120},
                            "mouth_rect": {"x": 450, "y": 560, "w": 100, "h": 70},
                        },
                        "expressions": {
                            "neutral": [
                                {
                                    "id": "n_school",
                                    "blink": True,
                                    "eyes": ["eyes/open.png"],
                                    "mouth": ["mouths/closed.png"],
                                }
                            ]
                        },
                    }
                },
            },
            "bluedress_day": {
                "label": "Váy xanh ban ngày",
                "default_pose": "front",
                "emotion_to_poses": {"neutral": ["front"]},
                "poses": {
                    "front": {
                        "canvas": {"width": 1000, "height": 1500},
                        "body": "outfits/bluedress_day/poses/front/body.png",
                        "layers": {
                            "eye_rect": {"x": 350, "y": 400, "w": 300, "h": 120},
                            "mouth_rect": {"x": 450, "y": 560, "w": 100, "h": 70},
                        },
                        "expressions": {
                            "neutral": [
                                {
                                    "id": "n_blue",
                                    "blink": True,
                                    "eyes": ["eyes/open.png"],
                                    "mouth": ["mouths/closed.png"],
                                }
                            ]
                        },
                    }
                },
            },
        },
    }
    (pack_root / "vn_rig.json").write_text(json.dumps(rig), encoding="utf-8")
    return pack_root


class _StubByokStrategy:
    mode = AIAccessMode.BYOK_DIRECT

    async def execute(self, request: AIExecutionRequest) -> AIExecutionResult:
        if request.capability == AICapability.LLM:
            return AIExecutionResult(
                capability=AICapability.LLM,
                success=True,
                route_used=AIAccessMode.BYOK_DIRECT,
                data={
                    "assistant_turn": {
                        "text": "こんにちは。",
                        "output_language": "ja-JP",
                        "subtitle_translations": {"vi-VN": "Xin chào."},
                        "emotion": {"label": "neutral", "intensity": 0.5},
                        "scene": "default",
                        "animation": "speaking",
                        "effects": [],
                    }
                },
            )
        return AIExecutionResult(
            capability=request.capability,
            success=False,
            route_used=AIAccessMode.BYOK_DIRECT,
            error_message="unused",
        )


@pytest.mark.asyncio
async def test_vn_outfit_endpoint_and_orchestrator_integration(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    db = DatabaseManager(db_path=str(tmp_path / "vn_outfit.db"))
    monkeypatch.setattr(app_config.settings, "custom_characters_dir", str(tmp_path / "custom"))
    monkeypatch.setattr(app_config.settings, "session_token", "test-vn-outfit-token")

    vn_pack = _create_multi_outfit_vn_pack(tmp_path / "miku-vn-pack")
    test_app = create_app()
    test_app.state.db_manager = db
    headers = {"X-AIC-Session-Token": "test-vn-outfit-token"}

    with TestClient(test_app) as client:
        # Unconfigured VN character -> 404 vn_rig_not_configured
        unconfigured_resp = client.put(
            "/api/v1/characters/miku_nakano/vn-outfit",
            headers=headers,
            json={"outfit_id": "school", "schedule_enabled": False},
        )
        assert unconfigured_resp.status_code == 404
        assert unconfigured_resp.json()["detail"]["code"] == "vn_rig_not_configured"

        # Configure VN pack
        put_pack = client.put(
            "/api/v1/characters/miku_nakano/vn-pack-path",
            headers=headers,
            json={"path": str(vn_pack)},
        )
        assert put_pack.status_code == 200

        # Invalid outfit -> 400 invalid_vn_outfit
        bad_outfit = client.put(
            "/api/v1/characters/miku_nakano/vn-outfit",
            headers=headers,
            json={"outfit_id": "non_existent_outfit", "schedule_enabled": False},
        )
        assert bad_outfit.status_code == 400
        assert bad_outfit.json()["detail"]["code"] == "invalid_vn_outfit"

        # Valid outfit -> 200 & persisted in SQLite, never leaks full host path
        good_outfit = client.put(
            "/api/v1/characters/miku_nakano/vn-outfit",
            headers=headers,
            json={"outfit_id": "bluedress_day", "schedule_enabled": False},
        )
        assert good_outfit.status_code == 200
        body = good_outfit.json()
        assert body["active_vn_outfit"] == "bluedress_day"
        assert body["vn_schedule_enabled"] is False
        assert body["vn_pack_folder_name"] == "miku-vn-pack"
        assert str(vn_pack) not in json.dumps(body)

        list_resp = client.get("/api/v1/characters", headers=headers)
        assert list_resp.status_code == 200
        miku = next(c for c in list_resp.json()["characters"] if c["character_id"] == "miku_nakano")
        assert miku["active_vn_outfit"] == "bluedress_day"
        assert miku["vn_pack_folder_name"] == "miku-vn-pack"
        assert str(vn_pack) not in json.dumps(list_resp.json())

    # Orchestrator respects persisted active_vn_outfit
    router = AIAccessRouter()
    router.register_strategy(_StubByokStrategy())
    chars_dir = Path(__file__).resolve().parents[1] / "app" / "resources" / "characters"
    orchestrator = ConversationOrchestrator(
        db_manager=db,
        ai_router=router,
        session_hub=SessionHub(),
        characters_dir=chars_dir,
    )
    outcome = await orchestrator.handle_user_text(
        "conv-vn-outfit-1",
        "Chào Miku!",
        character_id="miku_nakano",
    )
    assert outcome.visual_state.vn_state is not None
    assert outcome.visual_state.vn_state["outfit_id"] == "bluedress_day"


def _build_aicpack_bytes(
    *,
    wrapper_dir: str = "",
    extra_entries: dict[str, bytes] | None = None,
    schedule_enabled: bool = False,
) -> bytes:
    buf = BytesIO()
    prefix = f"{wrapper_dir.rstrip('/')}/" if wrapper_dir else ""
    png_buf = BytesIO()
    Image.new("RGBA", (16, 16), (244, 114, 182, 255)).save(png_buf, format="PNG")
    png_bytes = png_buf.getvalue()

    rig = {
        "schema_version": "1.0",
        "character_id": "miku_nakano",
        "render_mode": "vn_layered",
        "default_outfit": "school",
        "idle_decay_seconds": 25,
        "outfit_schedule": {
            "enabled": schedule_enabled,
            "slots": [{"start_hour": 0, "end_hour": 23, "outfit_id": "school"}],
        },
        "outfits": {
            "school": {
                "label": "Đồng phục",
                "default_pose": "front",
                "emotion_to_poses": {"neutral": ["front"]},
                "poses": {
                    "front": {
                        "canvas": {"width": 1000, "height": 1500},
                        "body": "outfits/school/poses/front/body.png",
                        "layers": {
                            "eye_rect": {"x": 350, "y": 400, "w": 300, "h": 120},
                            "mouth_rect": {"x": 450, "y": 560, "w": 100, "h": 70},
                        },
                        "expressions": {
                            "neutral": [
                                {
                                    "id": "n_school",
                                    "blink": True,
                                    "eyes": ["eyes/open.png"],
                                    "mouth": ["mouths/closed.png"],
                                }
                            ]
                        },
                    }
                },
            }
        },
    }

    with zipfile.ZipFile(buf, "w", compression=zipfile.ZIP_DEFLATED) as zf:
        zf.writestr(f"{prefix}vn_rig.json", json.dumps(rig))
        zf.writestr(f"{prefix}outfits/school/poses/front/body.png", png_bytes)
        zf.writestr(f"{prefix}outfits/school/poses/front/eyes/open.png", png_bytes)
        zf.writestr(f"{prefix}outfits/school/poses/front/mouths/closed.png", png_bytes)
        if extra_entries:
            for name, payload in extra_entries.items():
                zf.writestr(name, payload)
    return buf.getvalue()


def test_aicpack_import_security_and_tristate_schedule(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    import app.storage.vn_pack_loader as vn_loader

    custom_dir = tmp_path / "custom"
    db = DatabaseManager(db_path=str(tmp_path / "vn_import.db"))
    monkeypatch.setattr(app_config.settings, "custom_characters_dir", str(custom_dir))
    monkeypatch.setattr(app_config.settings, "session_token", "test-aicpack-token")

    test_app = create_app()
    test_app.state.db_manager = db
    headers = {"X-AIC-Session-Token": "test-aicpack-token"}

    with TestClient(test_app) as client:
        # 1. Valid root-layout .aicpack with schedule_enabled=True in vn_rig.json
        valid_root = _build_aicpack_bytes(schedule_enabled=True)
        resp_root = client.post(
            "/api/v1/characters/miku_nakano/vn-pack-import",
            headers=headers,
            files={"file": ("miku_pack.aicpack", valid_root, "application/zip")},
        )
        assert resp_root.status_code == 200
        body_root = resp_root.json()
        assert body_root["render_mode"] == "vn_layered"
        assert body_root["vn_schedule_enabled"] is True
        assert body_root["vn_pack_folder_name"] == "miku_pack"
        assert str(custom_dir) not in json.dumps(body_root)

        # Tri-state check via GET /characters (no user override yet -> respects rig True)
        list_resp = client.get("/api/v1/characters", headers=headers)
        assert list_resp.status_code == 200
        miku = next(c for c in list_resp.json()["characters"] if c["character_id"] == "miku_nakano")
        assert miku["vn_schedule_enabled"] is True

        # 2. Valid wrapped-folder .aicpack
        valid_wrapped = _build_aicpack_bytes(wrapper_dir="miku-vn-pack", schedule_enabled=False)
        resp_wrapped = client.post(
            "/api/v1/characters/miku_nakano/vn-pack-import",
            headers=headers,
            files={"file": ("wrapped.zip", valid_wrapped, "application/zip")},
        )
        assert resp_wrapped.status_code == 200
        assert resp_wrapped.json()["render_mode"] == "vn_layered"

        # 3. Zip-Slip attack -> 400
        zip_slip = _build_aicpack_bytes(extra_entries={"../evil.png": b"evil"})
        resp_slip = client.post(
            "/api/v1/characters/miku_nakano/vn-pack-import",
            headers=headers,
            files={"file": ("slip.aicpack", zip_slip, "application/zip")},
        )
        assert resp_slip.status_code == 400
        assert resp_slip.json()["detail"]["code"] == "invalid_aicpack"

        # 4. Forbidden extension (.exe) -> 400
        bad_ext = _build_aicpack_bytes(extra_entries={"malware.exe": b"MZ"})
        resp_ext = client.post(
            "/api/v1/characters/miku_nakano/vn-pack-import",
            headers=headers,
            files={"file": ("bad_ext.aicpack", bad_ext, "application/zip")},
        )
        assert resp_ext.status_code == 400

        # 5. Zip Bomb guard (small threshold via monkeypatch) -> 400 & keeps dest_root clean
        monkeypatch.setattr(vn_loader, "MAX_AICPACK_UNCOMPRESSED_BYTES", 100)
        bomb_bytes = _build_aicpack_bytes()
        resp_bomb = client.post(
            "/api/v1/characters/miku_nakano/vn-pack-import",
            headers=headers,
            files={"file": ("bomb.aicpack", bomb_bytes, "application/zip")},
        )
        assert resp_bomb.status_code == 400
        assert resp_bomb.json()["detail"]["code"] == "invalid_aicpack"

        # 6. Missing referenced asset -> 400 without leaking host paths
        monkeypatch.setattr(vn_loader, "MAX_AICPACK_UNCOMPRESSED_BYTES", 350 * 1024 * 1024)
        missing_buf = BytesIO()
        with zipfile.ZipFile(missing_buf, "w", compression=zipfile.ZIP_DEFLATED) as zf:
            zf.writestr(
                "vn_rig.json",
                json.dumps(
                    {
                        "schema_version": "1.0",
                        "character_id": "miku_nakano",
                        "default_outfit": "school",
                        "outfits": {
                            "school": {
                                "label": "School",
                                "default_pose": "front",
                                "poses": {
                                    "front": {
                                        "canvas": {"width": 100, "height": 100},
                                        "body": "missing_body.png",
                                        "layers": {
                                            "eye_rect": {"x": 10, "y": 10, "w": 20, "h": 10},
                                            "mouth_rect": {"x": 10, "y": 30, "w": 20, "h": 10},
                                        },
                                        "expressions": {},
                                    }
                                },
                            }
                        },
                    }
                ),
            )
        resp_missing = client.post(
            "/api/v1/characters/miku_nakano/vn-pack-import",
            headers=headers,
            files={"file": ("missing.aicpack", missing_buf.getvalue(), "application/zip")},
        )
        assert resp_missing.status_code == 400
        assert resp_missing.json()["detail"]["code"] == "invalid_aicpack"
        assert str(custom_dir) not in resp_missing.text

        # 7. Path traversal inside vn_rig.json ("body": "../../../Windows/win.ini") -> 400 without host path leakage
        monkeypatch.chdir(tmp_path)
        rel_custom = Path("rel_custom_chars")
        monkeypatch.setattr(app_config.settings, "custom_characters_dir", str(rel_custom))
        rig_escape_buf = BytesIO()
        with zipfile.ZipFile(rig_escape_buf, "w", compression=zipfile.ZIP_DEFLATED) as zf:
            zf.writestr(
                "vn_rig.json",
                json.dumps(
                    {
                        "schema_version": "1.0",
                        "character_id": "miku_nakano",
                        "default_outfit": "school",
                        "outfits": {
                            "school": {
                                "label": "School",
                                "default_pose": "front",
                                "poses": {
                                    "front": {
                                        "canvas": {"width": 100, "height": 100},
                                        "body": "../../../Windows/win.ini",
                                        "layers": {
                                            "eye_rect": {"x": 10, "y": 10, "w": 20, "h": 10},
                                            "mouth_rect": {"x": 10, "y": 30, "w": 20, "h": 10},
                                        },
                                        "expressions": {},
                                    }
                                },
                            }
                        },
                    }
                ),
            )
        resp_rig_escape = client.post(
            "/api/v1/characters/miku_nakano/vn-pack-import",
            headers=headers,
            files={"file": ("rig_escape.aicpack", rig_escape_buf.getvalue(), "application/zip")},
        )
        assert resp_rig_escape.status_code == 400
        assert resp_rig_escape.json()["detail"]["code"] == "invalid_aicpack"
        assert str(rel_custom.resolve()) not in resp_rig_escape.text
        assert ".vn_pack_staging_" not in resp_rig_escape.text
        assert not re.search(r"[A-Za-z]:\\", resp_rig_escape.text)


def test_detect_explicit_pose_change_request_and_force_pose_bypass(tmp_path: Path) -> None:
    assert detect_explicit_pose_change_request("đổi dáng đứng nào") is True
    assert detect_explicit_pose_change_request("hãy đổi tư thế khác đi") is True
    assert detect_explicit_pose_change_request("change pose please") is True
    assert detect_explicit_pose_change_request("hôm nay mình đi quay video") is False
    assert detect_explicit_pose_change_request("dáng váy này đẹp quá") is False
    assert detect_explicit_pose_change_request("chào buổi tối") is False

    rig = _create_vn_pack_with_multi_poses(tmp_path / "miku_vn_force_pose")
    session_state: dict[str, Any] = {}

    first = resolve_vn_render_state(
        rig,
        emotion="happy",
        intensity=0.8,
        session_state=session_state,
    )
    assert first is not None
    assert first["pose_id"] == "pose_a"

    # Normal turn respects POSE_COOLDOWN_TURNS (stays on pose_a)
    second = resolve_vn_render_state(
        rig,
        emotion="happy",
        intensity=0.8,
        session_state=session_state,
        force_pose_change=False,
    )
    assert second is not None
    assert second["pose_id"] == "pose_a"

    # Explicit pose change request bypasses POSE_COOLDOWN_TURNS immediately
    third = resolve_vn_render_state(
        rig,
        emotion="happy",
        intensity=0.8,
        session_state=session_state,
        force_pose_change=True,
    )
    assert third is not None
    assert third["pose_id"] == "pose_b"
