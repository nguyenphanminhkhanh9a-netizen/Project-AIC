"""Unit & API tests for 9-emotion VisualEngine, TTS prosody, VN endpoints, and FIFO guard."""

from __future__ import annotations

import json
from pathlib import Path

import pytest
from fastapi.testclient import TestClient
from PIL import Image

from app.core import config as app_config
from app.domain.asset_resolver import CharacterAssetResolver
from app.domain.character import AssetDefinition, CharacterManifest, FallbackConfig
from app.domain.vn_rig import VnRigManifest
from app.main import create_app
from app.orchestrator.prompt_composer import CharacterPersona, PromptComposer
from app.orchestrator.visual_engine import KNOWN_EMOTIONS, EmotionVisualEngine, normalize_emotion
from app.providers.gpt_sovits_tts import resolve_emotion_prosody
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
        speed, temp, top_p = resolve_emotion_prosody(emo, intensity=0.9, enabled=True)
        assert 0.80 <= speed <= 1.25
        assert 0.55 <= temp <= 1.05
        assert 0.70 <= top_p <= 0.95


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

        # GET /vn-asset valid + immutable cache header
        asset_resp = client.get(
            "/api/v1/characters/miku_nakano/vn-asset",
            params={"path": "outfits/school/poses/pose_a/body.png"},
            headers=headers,
        )
        assert asset_resp.status_code == 200
        assert asset_resp.headers.get("cache-control") == "public, max-age=31536000, immutable"

        # GET /vn-asset path traversal blocked
        trav_resp = client.get(
            "/api/v1/characters/miku_nakano/vn-asset",
            params={"path": "../../secret.txt"},
            headers=headers,
        )
        assert trav_resp.status_code == 400

        # FIFO Auto-Fallback Guard: skip bootstrap & variant rotation in vn_layered mode
        boot_resp = client.post(
            "/api/v1/characters/miku_nakano/assets/auto-bootstrap",
            headers=headers,
            json={},
        )
        assert boot_resp.status_code == 200
        assert boot_resp.json()["started"] is False
        assert boot_resp.json()["status"] == "already_complete"

        rot_resp = client.post(
            "/api/v1/characters/miku_nakano/assets/rotate-variants",
            headers=headers,
            json={},
        )
        assert rot_resp.status_code == 200
        assert rot_resp.json()["rotated"] is False
        assert rot_resp.json()["reason"] == "vn_layered_mode"

        # Clear VN pack -> back to static
        clear_put = client.put(
            "/api/v1/characters/miku_nakano/vn-pack-path",
            headers=headers,
            json={"path": None},
        )
        assert clear_put.status_code == 200
        assert clear_put.json()["render_mode"] == "static"
