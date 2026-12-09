"""Comprehensive tests for M6 Task 6.1: Multi-Character Pack & Isolation."""

from __future__ import annotations

import io
import shutil
from datetime import UTC, datetime, timedelta
from pathlib import Path
from typing import Any

import pytest
import yaml
from fastapi.testclient import TestClient
from PIL import Image

from app.core import config as app_config
from app.core.session_hub import SessionHub
from app.domain.contracts import (
    AIAccessMode,
    AIAccessRouter,
    AICapability,
    AIExecutionRequest,
    AIExecutionResult,
)
from app.domain.events import EventType
from app.main import create_app
from app.memory.service import MemoryService
from app.orchestrator.conversation_orchestrator import (
    ConversationOrchestrator,
    OrchestratorTurnError,
)
from app.orchestrator.prompt_composer import PromptComposer
from app.proactive.scheduler import ProactiveScheduler
from app.proactive.service import (
    CharacterTemplateMessageGenerator,
    MikuTemplateMessageGenerator,
    ProactiveService,
)
from app.storage.character_pack import CharacterPackLoader
from app.storage.custom_asset_store import CustomAssetStore
from app.storage.database import DatabaseManager
from app.storage.repositories import AppSettingRepository, ReminderRecord

CHARACTERS_DIR = Path(__file__).resolve().parents[1] / "app" / "resources" / "characters"
MIKU_DIR = CHARACTERS_DIR / "miku_nakano"
SORA_DIR = CHARACTERS_DIR / "sora_kurosaki"


class _FakeLLMStrategy:
    """Minimal offline AIAccessStrategy capturing system instructions per character."""

    mode = AIAccessMode.BYOK_DIRECT

    def __init__(self) -> None:
        self.calls: list[AIExecutionRequest] = []

    async def execute(self, request: AIExecutionRequest) -> AIExecutionResult:
        self.calls.append(request)
        sys_inst = str(request.payload.get("system_instruction", ""))
        is_sora = "Sora Kurosaki" in sys_inst
        return AIExecutionResult(
            capability=AICapability.LLM,
            success=True,
            data={
                "assistant_turn": {
                    "text": "星が綺麗だね。" if is_sora else "…うん、そうだね。",
                    "output_language": "ja-JP",
                    "subtitle_translations": {
                        "vi-VN": "Bầu trời sao hôm nay đẹp thật đấy."
                        if is_sora
                        else "…Ừm, đúng vậy đó."
                    },
                    "emotion": {"label": "happy" if is_sora else "neutral", "intensity": 0.7},
                    "scene": "default",
                    "animation": "speaking",
                    "effects": [],
                    "tts": {"voice_profile_id": "sora_ja_default" if is_sora else "miku_ja_default"},
                }
            },
            route_used=AIAccessMode.BYOK_DIRECT,
        )


def _auth_headers() -> dict[str, str]:
    return {"X-AIC-Session-Token": app_config.settings.session_token}


def _make_valid_webp_bytes(color: tuple[int, int, int, int] = (40, 80, 140, 255)) -> bytes:
    img = Image.new("RGBA", (64, 64), (0, 0, 0, 0))
    for y in range(16, 48):
        for x in range(16, 48):
            img.putpixel((x, y), color)
    buf = io.BytesIO()
    img.save(buf, format="WEBP")
    return buf.getvalue()


def _create_isolated_app(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    *,
    characters_dir: Path | None = None,
) -> tuple[Any, DatabaseManager]:
    db_path = tmp_path / "m6_isolation.db"
    db = DatabaseManager(db_path=str(db_path))
    custom_dir = tmp_path / "custom_characters"
    monkeypatch.setattr(app_config.settings, "custom_characters_dir", str(custom_dir))
    monkeypatch.setattr(
        app_config.settings,
        "characters_dir",
        str(characters_dir) if characters_dir is not None else None,
    )
    app = create_app()
    app.state.db_manager = db
    return app, db


class TestSecondCharacterPackAndChecksums:
    """Verify Sora Kurosaki pack discovery, alpha sprites, YAML configs, and SHA-256 checks."""

    def test_sora_pack_files_sprites_and_sha256_valid(self) -> None:
        manifest = CharacterPackLoader.load_manifest(SORA_DIR, verify_files=True)
        assert manifest.schema_version == "1.0"
        assert manifest.character_id == "sora_kurosaki"
        assert manifest.display_name == "Sora Kurosaki"
        assert manifest.default_outfit == "autumn_coat"
        assert manifest.fallbacks.default_asset_id == "sora_core_idle_neutral"
        assert len(manifest.assets) == 5

        for asset in manifest.assets:
            assert asset.sha256 is not None and len(asset.sha256) == 64
            asset_path = SORA_DIR / asset.path
            assert asset_path.is_file()
            assert asset.sha256 == CharacterPackLoader.compute_file_sha256(asset_path)
            with Image.open(asset_path) as img:
                assert img.format == "WEBP"
                assert img.mode == "RGBA"
                assert img.size == (1024, 1536)
                extrema = img.getchannel("A").getextrema()
                assert isinstance(extrema, tuple)
                min_a, max_a = extrema
                assert isinstance(min_a, (int, float)) and min_a == 0
                assert isinstance(max_a, (int, float)) and max_a > 0

        voice_cfg = yaml.safe_load((SORA_DIR / "config" / "voice.yaml").read_text(encoding="utf-8"))
        assert voice_cfg["character_id"] == "sora_kurosaki"
        assert voice_cfg["voice_profile_id"] == "sora_ja_default"
        assert voice_cfg["locale"] == "ja-JP"
        assert voice_cfg["engine"] == "onnx_sbv2"
        assert voice_cfg["onnx_model_path"] == "voice/voice.onnx"
        assert voice_cfg["speaker_id"] == 0
        assert voice_cfg["default_style"] == "Neutral"

        persona = PromptComposer.load_persona(SORA_DIR)
        assert persona.character_id == "sora_kurosaki"
        assert "Sora Kurosaki" in persona.display_name
        assert persona.locale == "ja-JP"
        assert "Astronomy" in " ".join(persona.favorite_topics)

    def test_tampered_sora_sprite_fails_sha256_validation_and_is_skipped(
        self,
        tmp_path: Path,
        monkeypatch: pytest.MonkeyPatch,
    ) -> None:
        chars_copy = tmp_path / "characters"
        shutil.copytree(MIKU_DIR, chars_copy / "miku_nakano")
        shutil.copytree(SORA_DIR, chars_copy / "sora_kurosaki")

        # Replace idle_neutral.webp with a different valid WebP (magic bytes OK, SHA-256 mismatch)
        tampered_sprite = chars_copy / "sora_kurosaki" / "assets" / "core" / "idle_neutral.webp"
        tampered_sprite.write_bytes(_make_valid_webp_bytes((10, 20, 30, 255)))

        with pytest.raises(ValueError, match="SHA-256"):
            CharacterPackLoader.load_manifest(chars_copy / "sora_kurosaki", verify_files=True)

        app, _db = _create_isolated_app(tmp_path, monkeypatch, characters_dir=chars_copy)
        with TestClient(app) as client:
            resp = client.get("/api/v1/characters", headers=_auth_headers())
            assert resp.status_code == 200
            data = resp.json()
            ids = [c["character_id"] for c in data["characters"]]
            assert ids == ["miku_nakano"]

    def test_get_characters_returns_miku_first_then_sora_and_preserves_schema(
        self,
        tmp_path: Path,
        monkeypatch: pytest.MonkeyPatch,
    ) -> None:
        app, _db = _create_isolated_app(tmp_path, monkeypatch)
        with TestClient(app) as client:
            resp = client.get("/api/v1/characters", headers=_auth_headers())
            assert resp.status_code == 200
            data = resp.json()
            assert set(data.keys()) == {"characters", "total"}
            assert data["total"] >= 2
            ids = [c["character_id"] for c in data["characters"]]
            assert ids[0] == "miku_nakano"
            assert "sora_kurosaki" in ids

            cfg_resp = client.get("/api/v1/config", headers=_auth_headers())
            assert cfg_resp.status_code == 200
            assert set(cfg_resp.json().keys()) == {
                "version",
                "environment",
                "default_output_language",
                "default_subtitle_languages",
                "ai_access_mode",
            }


class TestActiveCharacterEndpointsAndWsSync:
    """Verify GET / POST /api/v1/characters/active auth, validation, persistence, and WS broadcast."""

    def test_active_endpoints_require_auth_and_validate_identifiers(
        self,
        tmp_path: Path,
        monkeypatch: pytest.MonkeyPatch,
    ) -> None:
        app, _db = _create_isolated_app(tmp_path, monkeypatch)
        with TestClient(app) as client:
            assert client.get("/api/v1/characters/active").status_code == 401
            assert (
                client.post(
                    "/api/v1/characters/active",
                    json={"character_id": "sora_kurosaki"},
                ).status_code
                == 401
            )
            assert (
                client.get(
                    "/api/v1/characters/active",
                    headers={"X-AIC-Session-Token": "wrong-token"},
                ).status_code
                == 401
            )

            # Default active character is miku_nakano
            get_default = client.get("/api/v1/characters/active", headers=_auth_headers())
            assert get_default.status_code == 200
            assert get_default.json() == {
                "character_id": "miku_nakano",
                "display_name": "Nakano Miku",
                "default_asset_id": "miku_core_idle_neutral",
            }

            # Invalid / traversal identifiers -> 400
            for bad_id in ("../miku_nakano", "..", "bad$id", "a/b"):
                bad_resp = client.post(
                    "/api/v1/characters/active",
                    headers=_auth_headers(),
                    json={"character_id": bad_id},
                )
                assert bad_resp.status_code == 400
                assert bad_resp.json()["detail"]["code"] == "invalid_character_id"

            # Asset endpoint also rejects invalid/traversal identifiers with 400
            bad_asset_char = client.get(
                "/api/v1/characters/bad$id/assets/miku_core_idle_neutral",
                headers=_auth_headers(),
            )
            assert bad_asset_char.status_code == 400
            bad_asset_id = client.get(
                "/api/v1/characters/miku_nakano/assets/..bad",
                headers=_auth_headers(),
            )
            assert bad_asset_id.status_code == 400

            # Nonexistent character -> 404
            missing_resp = client.post(
                "/api/v1/characters/active",
                headers=_auth_headers(),
                json={"character_id": "nonexistent_char"},
            )
            assert missing_resp.status_code == 404
            assert missing_resp.json()["detail"]["code"] == "character_not_found"

    @pytest.mark.asyncio
    async def test_active_character_persists_across_requests_and_broadcasts_visual_state(
        self,
        tmp_path: Path,
        monkeypatch: pytest.MonkeyPatch,
    ) -> None:
        app, db = _create_isolated_app(tmp_path, monkeypatch)
        with TestClient(app) as client:
            with client.websocket_connect(
                "/api/v1/ws/conversations/conv-sync-test",
                headers=_auth_headers(),
            ) as ws:
                ready = ws.receive_json()
                assert ready["type"] == EventType.SESSION_READY.value

                switch_resp = client.post(
                    "/api/v1/characters/active",
                    headers=_auth_headers(),
                    json={"character_id": "sora_kurosaki"},
                )
                assert switch_resp.status_code == 200
                assert switch_resp.json() == {
                    "character_id": "sora_kurosaki",
                    "display_name": "Sora Kurosaki",
                    "default_asset_id": "sora_core_idle_neutral",
                }

                ws_event = ws.receive_json()
                assert ws_event["type"] == EventType.VISUAL_STATE.value
                assert ws_event["payload"]["character_id"] == "sora_kurosaki"
                assert ws_event["payload"]["asset_id"] == "sora_core_idle_neutral"

            # Verify persisted across subsequent GET
            get_after = client.get("/api/v1/characters/active", headers=_auth_headers())
            assert get_after.status_code == 200
            assert get_after.json()["character_id"] == "sora_kurosaki"

        async with db.get_connection() as conn:
            assert await AppSettingRepository(conn).get("active_character_id") == "sora_kurosaki"

        # New FastAPI instance pointing at the same SQLite DB retains sora_kurosaki
        app2 = create_app()
        app2.state.db_manager = db
        with TestClient(app2) as client2:
            get_reloaded = client2.get("/api/v1/characters/active", headers=_auth_headers())
            assert get_reloaded.status_code == 200
            assert get_reloaded.json()["character_id"] == "sora_kurosaki"

    @pytest.mark.asyncio
    async def test_set_active_character_broadcasts_to_all_active_conversations_even_when_conversation_id_passed(
        self,
        tmp_path: Path,
        monkeypatch: pytest.MonkeyPatch,
    ) -> None:
        app, _db = _create_isolated_app(tmp_path, monkeypatch)
        with (
            TestClient(app) as client,
            client.websocket_connect(
                "/api/v1/ws/conversations/conv-main-window",
                headers=_auth_headers(),
            ) as ws_main,
            client.websocket_connect(
                "/api/v1/ws/conversations/m0-main-stage-session",
                headers=_auth_headers(),
            ) as ws_overlay,
        ):
            assert ws_main.receive_json()["type"] == EventType.SESSION_READY.value
            assert ws_overlay.receive_json()["type"] == EventType.SESSION_READY.value

            switch_resp = client.post(
                "/api/v1/characters/active",
                headers=_auth_headers(),
                json={
                    "character_id": "sora_kurosaki",
                    "conversation_id": "conv-main-window",
                },
            )
            assert switch_resp.status_code == 200

            main_evt = ws_main.receive_json()
            overlay_evt = ws_overlay.receive_json()
            assert main_evt["type"] == EventType.VISUAL_STATE.value
            assert main_evt["payload"]["character_id"] == "sora_kurosaki"
            assert main_evt["payload"]["asset_id"] == "sora_core_idle_neutral"
            assert overlay_evt["type"] == EventType.VISUAL_STATE.value
            assert overlay_evt["payload"]["character_id"] == "sora_kurosaki"
            assert overlay_evt["payload"]["asset_id"] == "sora_core_idle_neutral"


class TestFullMultiCharacterIsolation:
    """Verify strict per-character isolation across PromptComposer, Orchestrator, Memory, Proactive, CustomAssets."""

    @pytest.mark.asyncio
    async def test_prompt_composer_and_conversation_mismatch_isolation(
        self,
        tmp_path: Path,
        monkeypatch: pytest.MonkeyPatch,
    ) -> None:
        db = DatabaseManager(db_path=str(tmp_path / "orch.db"))
        custom_dir = tmp_path / "custom"
        monkeypatch.setattr(app_config.settings, "custom_characters_dir", str(custom_dir))

        fake_llm = _FakeLLMStrategy()
        router = AIAccessRouter()
        router.register_strategy(fake_llm)
        hub = SessionHub()
        orchestrator = ConversationOrchestrator(
            db_manager=db,
            ai_router=router,
            session_hub=hub,
            characters_dir=CHARACTERS_DIR,
        )

        miku_turn = await orchestrator.handle_user_text(
            "conv-miku-1",
            "Chào Miku!",
            character_id="miku_nakano",
        )
        assert miku_turn.character_id == "miku_nakano"
        assert "Nakano Miku" in fake_llm.calls[0].payload["system_instruction"]
        assert "Sengoku" in fake_llm.calls[0].payload["system_instruction"]

        sora_turn = await orchestrator.handle_user_text(
            "conv-sora-1",
            "Chào Sora!",
            character_id="sora_kurosaki",
        )
        assert sora_turn.character_id == "sora_kurosaki"
        assert "Sora Kurosaki" in fake_llm.calls[1].payload["system_instruction"]
        assert "Astronomy" in fake_llm.calls[1].payload["system_instruction"]
        assert "Sengoku" not in fake_llm.calls[1].payload["system_instruction"]

        # Reusing Miku's conversation_id with Sora must fail with character_conversation_mismatch
        with pytest.raises(OrchestratorTurnError) as exc_info:
            await orchestrator.handle_user_text(
                "conv-miku-1",
                "Sora ơi",
                character_id="sora_kurosaki",
            )
        assert exc_info.value.error_code == "character_conversation_mismatch"

        # REST endpoints enforce 409 on mismatch, 400 on invalid filter, and 404 on missing pack
        app, _ = _create_isolated_app(tmp_path, monkeypatch)
        app.state.db_manager = db
        app.state.ai_router = router
        with TestClient(app) as client:
            bad_list = client.get(
                "/api/v1/conversations?character_id=../bad",
                headers=_auth_headers(),
            )
            assert bad_list.status_code == 400

            miku_list = client.get(
                "/api/v1/conversations?character_id=miku_nakano",
                headers=_auth_headers(),
            )
            assert miku_list.status_code == 200
            assert [c["id"] for c in miku_list.json()["conversations"]] == ["conv-miku-1"]

            mismatch_create = client.post(
                "/api/v1/conversations",
                headers=_auth_headers(),
                json={"conversation_id": "conv-miku-1", "character_id": "sora_kurosaki"},
            )
            assert mismatch_create.status_code == 409
            assert mismatch_create.json()["detail"]["error"] == "character_conversation_mismatch"

            mismatch_turn = client.post(
                "/api/v1/conversations/conv-miku-1/turns",
                headers=_auth_headers(),
                json={"text": "Xin chào", "character_id": "sora_kurosaki"},
            )
            assert mismatch_turn.status_code == 409
            assert mismatch_turn.json()["detail"]["error"] == "character_conversation_mismatch"

            missing_char_turn = client.post(
                "/api/v1/conversations/conv-missing/turns",
                headers=_auth_headers(),
                json={"text": "Xin chào", "character_id": "unknown_char"},
            )
            assert missing_char_turn.status_code == 404

            # WebSocket turn with mismatched character broadcasts structured error event
            with client.websocket_connect(
                "/api/v1/ws/conversations/conv-miku-1",
                headers=_auth_headers(),
            ) as ws:
                assert ws.receive_json()["type"] == EventType.SESSION_READY.value
                ws.send_json(
                    {
                        "type": EventType.USER_TEXT_SUBMIT.value,
                        "payload": {"text": "Test mismatch", "character_id": "sora_kurosaki"},
                    }
                )
                err_evt = ws.receive_json()
                assert err_evt["type"] == EventType.ERROR.value
                assert err_evt["payload"]["code"] == "character_conversation_mismatch"

    @pytest.mark.asyncio
    async def test_memory_and_relationship_profile_strictly_isolated(
        self,
        tmp_path: Path,
        monkeypatch: pytest.MonkeyPatch,
    ) -> None:
        app, db = _create_isolated_app(tmp_path, monkeypatch)
        mem_service = MemoryService(db_manager=db)

        # Populate Miku memories & bond XP
        await mem_service.create_manual_memory(
            character_id="miku_nakano",
            memory_type="preference",
            content="User loves matcha soda with Miku",
            importance=0.9,
        )
        for idx in range(12):
            await mem_service.process_turn(
                character_id="miku_nakano",
                user_text=f"Miku ơi mình thích trà xanh lần {idx}",
                assistant_text="Ừm!",
                source_message_ids=(f"u-{idx}", f"a-{idx}"),
            )

        # Populate Sora memory separately
        await mem_service.create_manual_memory(
            character_id="sora_kurosaki",
            memory_type="preference",
            content="User enjoys pour-over coffee while stargazing",
            importance=0.8,
        )
        await mem_service.process_turn(
            character_id="sora_kurosaki",
            user_text="Mình thích ngắm sao cùng Sora",
            assistant_text="Bầu trời đêm nay đẹp lắm.",
            source_message_ids=("su-1", "sa-1"),
        )

        miku_export = await mem_service.export_character_data("miku_nakano")
        sora_export = await mem_service.export_character_data("sora_kurosaki")

        assert miku_export["relationship_profile"]["bond_level"] == 2
        assert miku_export["relationship_profile"]["total_turns"] == 12
        assert sora_export["relationship_profile"]["bond_level"] == 1
        assert sora_export["relationship_profile"]["total_turns"] == 1

        miku_contents = [m["content"] for m in miku_export["memories"]]
        sora_contents = [m["content"] for m in sora_export["memories"]]
        assert all("stargazing" not in c for c in miku_contents)
        assert all("matcha" not in c for c in sora_contents)

        # REST API check
        with TestClient(app) as client:
            sora_resp = client.get(
                "/api/v1/memories?character_id=sora_kurosaki",
                headers=_auth_headers(),
            )
            assert sora_resp.status_code == 200
            sora_data = sora_resp.json()
            assert sora_data["relationship_profile"]["bond_level"] == 1
            assert sora_data["relationship_profile"]["total_turns"] == 1
            assert all("matcha" not in m["content"].lower() for m in sora_data["memories"])

            sora_log = client.get(
                "/api/v1/memories/changelog?character_id=sora_kurosaki",
                headers=_auth_headers(),
            )
            assert sora_log.status_code == 200
            sora_mem_ids = {m["id"] for m in sora_data["memories"]}
            assert all(entry["memory_id"] in sora_mem_ids for entry in sora_log.json()["entries"])

    @pytest.mark.asyncio
    async def test_proactive_rules_reminders_events_and_scheduler_isolated(
        self,
        tmp_path: Path,
    ) -> None:
        db = DatabaseManager(db_path=str(tmp_path / "proactive.db"))
        service = ProactiveService(db_manager=db)

        # Verify distinct offline templates for Sora vs Miku
        gen = CharacterTemplateMessageGenerator()
        miku_gen = MikuTemplateMessageGenerator()
        sample_rem = ReminderRecord(id="r1", character_id="sora_kurosaki", title="Pha cà phê")
        assert (
            miku_gen.generate(character_id="miku_nakano", trigger_type="bedtime")
            == gen.generate(character_id="miku_nakano", trigger_type="bedtime")
        )
        sora_bed = gen.generate(character_id="sora_kurosaki", trigger_type="bedtime")
        miku_bed = gen.generate(character_id="miku_nakano", trigger_type="bedtime")
        assert sora_bed.reply_ja != miku_bed.reply_ja
        assert sora_bed.subtitle_vi != miku_bed.subtitle_vi
        sora_rem = gen.generate(
            character_id="sora_kurosaki",
            trigger_type="reminder",
            reminder=sample_rem,
        )
        assert "Pha cà phê" in sora_rem.subtitle_vi

        # Configure distinct rules and reminders per character
        await service.update_settings(
            "miku_nakano",
            enabled=True,
            reminders_enabled=True,
            quiet_hours_start="23:00",
            quiet_hours_end="07:00",
        )
        await service.update_settings(
            "sora_kurosaki",
            enabled=True,
            reminders_enabled=True,
            quiet_hours_start="21:00",
            quiet_hours_end="06:00",
        )

        due_time = datetime(2026, 12, 9, 5, 0, tzinfo=UTC)  # 12:00 Asia/Ho_Chi_Minh (awake for both)
        await service.create_reminder(
            character_id="miku_nakano",
            title="Ôn lịch sử Sengoku",
            reminder_type="scheduled",
            due_at=(due_time - timedelta(minutes=5)).isoformat(),
        )
        await service.create_reminder(
            character_id="sora_kurosaki",
            title="Ngắm chòm sao Orion",
            reminder_type="scheduled",
            due_at=(due_time - timedelta(minutes=5)).isoformat(),
        )

        miku_rules = await service.get_settings("miku_nakano")
        sora_rules = await service.get_settings("sora_kurosaki")
        assert miku_rules.quiet_hours_start == "23:00"
        assert sora_rules.quiet_hours_start == "21:00"

        scheduler = ProactiveScheduler(service=service)
        results = await scheduler.run_once(now=due_time)
        assert {res.character_id for res in results} == {"miku_nakano", "sora_kurosaki"}
        assert all(res.delivered_count == 1 for res in results)

        miku_events = await service.list_events("miku_nakano")
        sora_events = await service.list_events("sora_kurosaki")
        assert len(miku_events) == 1
        assert len(sora_events) == 1
        assert "Sengoku" in miku_events[0].subtitle_vi
        assert "Orion" in sora_events[0].subtitle_vi
        assert "Orion" not in miku_events[0].subtitle_vi
        assert "Sengoku" not in sora_events[0].subtitle_vi

        miku_rems = await service.list_reminders("miku_nakano")
        sora_rems = await service.list_reminders("sora_kurosaki")
        assert [r.title for r in miku_rems] == ["Ôn lịch sử Sengoku"]
        assert [r.title for r in sora_rems] == ["Ngắm chòm sao Orion"]

    def test_custom_asset_store_and_endpoints_isolated_per_character(
        self,
        tmp_path: Path,
        monkeypatch: pytest.MonkeyPatch,
    ) -> None:
        app, _db = _create_isolated_app(tmp_path, monkeypatch)
        store = CustomAssetStore()
        store.save_custom_asset(
            "miku_nakano",
            "happy",
            _make_valid_webp_bytes((220, 90, 130, 255)),
        )

        miku_base = CharacterPackLoader.load_manifest(MIKU_DIR, verify_files=True)
        sora_base = CharacterPackLoader.load_manifest(SORA_DIR, verify_files=True)
        miku_overlay = store.overlay_manifest(miku_base)
        sora_overlay = store.overlay_manifest(sora_base)

        assert any(a.asset_id == "custom_happy" for a in miku_overlay.assets)
        assert not any(a.asset_id == "custom_happy" for a in sora_overlay.assets)

        with TestClient(app) as client:
            chars_resp = client.get("/api/v1/characters", headers=_auth_headers())
            assert chars_resp.status_code == 200
            by_id = {c["character_id"]: c for c in chars_resp.json()["characters"]}
            miku_asset_ids = {a["asset_id"] for a in by_id["miku_nakano"]["assets"]}
            sora_asset_ids = {a["asset_id"] for a in by_id["sora_kurosaki"]["assets"]}
            assert "custom_happy" in miku_asset_ids
            assert "custom_happy" not in sora_asset_ids

            # Sora cannot fetch Miku's custom asset
            sora_fetch = client.get(
                "/api/v1/characters/sora_kurosaki/assets/custom_happy",
                headers=_auth_headers(),
            )
            assert sora_fetch.status_code == 404

            miku_fetch = client.get(
                "/api/v1/characters/miku_nakano/assets/custom_happy",
                headers=_auth_headers(),
            )
            assert miku_fetch.status_code == 200
            assert miku_fetch.headers["content-type"] == "image/webp"

        # Cleanup check: deleting custom asset for Miku doesn't affect Sora
        store.save_custom_asset(
            "sora_kurosaki",
            "shy",
            _make_valid_webp_bytes((60, 120, 200, 255)),
        )
        assert store.delete_custom_asset("miku_nakano", "custom_happy") is True
        assert len(store.load_custom_assets("sora_kurosaki")) == 1
