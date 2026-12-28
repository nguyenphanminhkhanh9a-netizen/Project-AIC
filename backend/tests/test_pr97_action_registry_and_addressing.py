"""PR #97 tests for AppActionRegistry, dynamic user addressing API, and LLM action parsing."""

from __future__ import annotations

import json
from datetime import UTC, datetime, timedelta
from pathlib import Path
from typing import Any

import httpx
import pytest
from fastapi.testclient import TestClient

from app.core.config import settings
from app.core.session_hub import SessionHub
from app.domain.actions import parse_app_actions
from app.domain.addressing import (
    USER_ADDRESSING_PREF_KEY,
    UserAddressingProfile,
    UserAddressingUpdateRequest,
    get_user_addressing_profile,
    parse_stored_addressing,
    sanitize_addressing_text,
    save_user_addressing_profile,
)
from app.domain.contracts import (
    AIAccessMode,
    AIAccessRouter,
    AICapability,
    AIExecutionRequest,
    AIExecutionResult,
    AssistantTurn,
)
from app.domain.events import EventType
from app.main import create_app
from app.orchestrator.action_registry import AppActionRegistry
from app.orchestrator.conversation_orchestrator import ConversationOrchestrator
from app.orchestrator.prompt_composer import CharacterPersona, PromptComposer
from app.proactive.service import ProactiveService
from app.providers.gemini_llm import GeminiLLMProvider, _parse_gemini_response_json
from app.providers.openai_compatible_llm import (
    _build_openai_messages,
    _parse_chat_completion_payload,
    parse_openai_compatible_json,
)
from app.storage.database import DatabaseManager, ensure_db_migrated
from app.storage.repositories import AppSettingRepository, ReminderRepository
from app.storage.scene_store import SceneStore
from app.storage.songbook_store import SongbookStore


class _FakeLLMStrategy:
    mode = AIAccessMode.BYOK_DIRECT

    def __init__(self, turn_payload: dict[str, Any]) -> None:
        self._turn_payload = turn_payload
        self.last_system_instruction: str | None = None

    async def execute(self, request: AIExecutionRequest) -> AIExecutionResult:
        if request.capability == AICapability.LLM:
            self.last_system_instruction = str(request.payload.get("system_instruction", ""))
            return AIExecutionResult(
                capability=request.capability,
                success=True,
                route_used=self.mode,
                data={"assistant_turn": self._turn_payload},
            )
        return AIExecutionResult(
            capability=request.capability,
            success=False,
            route_used=self.mode,
            error_message="unused",
        )


def _characters_dir() -> Path:
    return Path(__file__).resolve().parents[1] / "app" / "resources" / "characters"


def test_addressing_api_auth_merge_validation_and_secret_block(tmp_path: Path) -> None:
    app = create_app()
    app.state.db_manager = DatabaseManager(str(tmp_path / "addr.db"))
    app.state.auto_warmup_onnx_on_boot = False
    headers = {"X-AIC-Session-Token": settings.session_token}

    with TestClient(app) as client:
        # Auth required
        assert client.get("/api/v1/profile/addressing").status_code == 401
        assert client.put("/api/v1/profile/addressing", json={"user_name": "Khánh"}).status_code == 401

        # Defaults
        default_res = client.get("/api/v1/profile/addressing", headers=headers)
        assert default_res.status_code == 200
        assert default_res.json() == {
            "user_name": "",
            "user_pronoun": "cậu",
            "assistant_pronoun": "mình",
            "ja_honorific": "auto",
            "has_configured": False,
        }

        # First save
        r1 = client.put(
            "/api/v1/profile/addressing",
            headers=headers,
            json={"user_name": "Khánh", "user_pronoun": "anh", "assistant_pronoun": "em"},
        )
        assert r1.status_code == 200
        assert r1.json() == {
            "user_name": "Khánh",
            "user_pronoun": "anh",
            "assistant_pronoun": "em",
            "ja_honorific": "auto",
            "has_configured": True,
        }

        # Partial merge preserves existing pronouns
        r2 = client.put(
            "/api/v1/profile/addressing",
            headers=headers,
            json={"user_name": "Minh Khánh"},
        )
        assert r2.status_code == 200
        assert r2.json()["user_pronoun"] == "anh"
        assert r2.json()["assistant_pronoun"] == "em"
        assert r2.json()["user_name"] == "Minh Khánh"

        # Empty pronoun rejected
        assert (
            client.put(
                "/api/v1/profile/addressing",
                headers=headers,
                json={"user_pronoun": "   "},
            ).status_code
            == 400
        )

        # Secret / API key rejected
        assert (
            client.put(
                "/api/v1/profile/addressing",
                headers=headers,
                json={"user_name": "AIzaSySecretKey12345"},
            ).status_code
            == 400
        )


def test_parse_stored_addressing_corrupt_json_and_sanitize() -> None:
    assert parse_stored_addressing("{broken-json") == UserAddressingProfile()
    assert parse_stored_addressing("[]") == UserAddressingProfile()
    assert sanitize_addressing_text("  Anh\n<script>{}`\"'  ", max_len=24) == "Anh script"
    with pytest.raises(ValueError):
        sanitize_addressing_text("sk-1234567890", max_len=40)


def test_parse_app_actions_nested_flat_and_fail_closed() -> None:
    parsed = parse_app_actions(
        [
            {"type": "scene.switch", "params": {"scene_id": "cozy_study"}},
            {"type": "scene.switch", "scene_id": "sunset_warm"},  # Last setter wins
            {"type": "outfit.switch", "outfit_id": "auto"},
            {"type": "music.volume", "volume": 65},  # Percentage normalized to 0.65
            {"type": "unknown.action", "foo": "bar"},  # Ignored
            {"type": "profile.update_addressing", "user_name": "sk-leaked"},  # Blocked
            {"type": "reminder.create", "title": "No time"},  # Missing time ignored
        ],
        max_actions=3,
    )
    assert len(parsed) == 3
    assert parsed[0].type == "scene.switch"
    assert parsed[0].params == {"scene_id": "sunset_warm"}
    assert parsed[1].type == "outfit.switch"
    assert parsed[1].params == {"outfit_id": "auto"}
    assert parsed[2].type == "music.volume"
    assert parsed[2].params == {"volume": 0.65}


@pytest.mark.asyncio
async def test_gemini_schema_invariants_and_action_parsing() -> None:
    captured_body: dict[str, Any] = {}

    async def handler(request: httpx.Request) -> httpx.Response:
        nonlocal captured_body
        captured_body = json.loads(request.content.decode("utf-8"))
        return httpx.Response(
            200,
            json={
                "candidates": [
                    {
                        "content": {
                            "parts": [
                                {
                                    "text": json.dumps(
                                        {
                                            "emotion": "happy",
                                            "intensity": 0.8,
                                            "reply_ja": "はい、背景を変えますね。",
                                            "subtitle_vi": "Vâng, em đổi cảnh nền nhé.",
                                            "actions": [
                                                {"type": "scene.switch", "scene_id": "cozy_study"}
                                            ],
                                        }
                                    )
                                }
                            ]
                        }
                    }
                ]
            },
        )

    provider = GeminiLLMProvider(
        api_key="test-key",
        transport=httpx.MockTransport(handler),
    )
    assert provider._max_output_tokens == 1536
    turn = await provider.generate_turn("Đổi sang phòng học ấm đi")
    gen_cfg = captured_body["generationConfig"]
    schema = gen_cfg["responseSchema"]
    assert schema["propertyOrdering"][0] == "emotion"
    assert "actions" in schema["properties"]
    assert "actions" not in schema["required"]
    action_items = schema["properties"]["actions"]["items"]
    assert action_items["type"] == "OBJECT"
    assert "properties" in action_items and "params" not in action_items
    assert len(turn.actions) == 1
    assert turn.actions[0].type == "scene.switch"
    assert turn.actions[0].params == {"scene_id": "cozy_study"}

    parsed_direct = _parse_gemini_response_json(
        {
            "candidates": [
                {
                    "content": {
                        "parts": [
                            {
                                "text": json.dumps(
                                    {
                                        "emotion": "happy",
                                        "intensity": 0.7,
                                        "reply_ja": "こんにちは",
                                        "subtitle_vi": "Chào anh",
                                    }
                                )
                            }
                        ]
                    }
                }
            ]
        }
    )
    assert parsed_direct.actions == []


def test_openai_compatible_actions_contract_and_parser() -> None:
    msgs = _build_openai_messages("Chào em", [], "Persona")
    assert "music_action" in msgs[0]["content"]
    assert "actions" in msgs[0]["content"]

    raw_json = json.dumps(
        {
            "emotion": "happy",
            "intensity": 0.7,
            "reply_ja": "音量を下げますね。",
            "subtitle_vi": "Em hạ nhỏ nhạc nhé.",
            "music_action": None,
            "actions": [{"type": "music.volume", "params": {"volume": 0.35}}],
        }
    )
    norm = parse_openai_compatible_json(raw_json)
    assert len(norm["actions"]) == 1
    assert norm["actions"][0].params == {"volume": 0.35}

    turn = _parse_chat_completion_payload(
        {"choices": [{"message": {"content": raw_json}, "finish_reason": "stop"}]}
    )
    assert len(turn.actions) == 1
    assert turn.actions[0].type == "music.volume"


def test_prompt_composer_injects_addressing_and_actions() -> None:
    persona = CharacterPersona(
        character_id="miku_nakano",
        display_name="Nakano Miku",
        locale="ja-JP",
        system_prompt_intro="You are Miku.",
        default_tone="calm_gentle",
        favorite_topics=("matcha",),
    )
    addr = UserAddressingProfile(
        user_name="Khánh",
        user_pronoun="anh",
        assistant_pronoun="em",
        has_configured=True,
    )
    out = PromptComposer.build_system_instruction(
        persona,
        extra_directives=["Track: Rain"],
        addressing=addr,
        action_directives=["`scene.switch` — available scene_id values: default, cozy_study."],
    )
    assert "[Companion Music Context]" in out
    assert "[User Addressing & Pronouns]" in out
    assert "[App Actions Registry]" in out
    assert "Khánh" in out
    assert "'anh'" in out and "'em'" in out


@pytest.mark.asyncio
async def test_orchestrator_executes_actions_and_skips_app_action_when_empty(
    tmp_path: Path,
) -> None:
    db = DatabaseManager(str(tmp_path / "orch.db"))
    hub = SessionHub()
    scene_store = SceneStore(tmp_path / "scenes", disable_ffmpeg_probe=True)
    songbook_store = SongbookStore(custom_characters_dir=tmp_path / "custom_chars")
    proactive_service = ProactiveService(db_manager=db, session_hub=hub)

    captured_events: list[tuple[str, dict[str, Any]]] = []
    orig_broadcast = hub.broadcast

    async def spy_broadcast(conversation_id: str, envelope: Any) -> int:
        ev_type = envelope.type.value if hasattr(envelope.type, "value") else str(envelope.type)
        captured_events.append((ev_type, envelope.payload))
        return await orig_broadcast(conversation_id, envelope)

    hub.broadcast = spy_broadcast  # type: ignore[method-assign]

    # 1. Normal turn emits ZERO app.action events
    normal_strategy = _FakeLLMStrategy(
        {
            "text": "こんにちは。",
            "output_language": "ja-JP",
            "subtitle_translations": {"vi-VN": "Chào anh."},
            "emotion": {"label": "happy", "intensity": 0.6},
            "actions": [],
        }
    )
    normal_router = AIAccessRouter()
    normal_router.register_strategy(normal_strategy)
    normal_router.set_route(AICapability.LLM, AIAccessMode.BYOK_DIRECT)

    orch_normal = ConversationOrchestrator(
        db_manager=db,
        ai_router=normal_router,
        session_hub=hub,
        characters_dir=_characters_dir(),
        scene_store=scene_store,
        songbook_store=songbook_store,
        proactive_service=proactive_service,
    )
    await orch_normal.handle_user_text("conv-normal", "Xin chào")
    assert all(ev_type != EventType.APP_ACTION.value for ev_type, _ in captured_events)

    # 2. Action turn executes scene.switch, music.volume, profile.update_addressing, reminder.create
    captured_events.clear()
    future_iso = (datetime.now(UTC) + timedelta(minutes=30)).isoformat()
    action_strategy = _FakeLLMStrategy(
        {
            "text": "はい、全部準備しました。",
            "output_language": "ja-JP",
            "subtitle_translations": {"vi-VN": "Vâng, em chuẩn bị xong rồi."},
            "emotion": {"label": "happy", "intensity": 0.8},
            "actions": [
                {"type": "scene.switch", "params": {"scene_id": "cozy_study"}},
                {"type": "music.volume", "params": {"volume": 0.42}},
                {
                    "type": "profile.update_addressing",
                    "params": {"user_name": "Khánh", "user_pronoun": "anh", "assistant_pronoun": "em"},
                },
                {
                    "type": "reminder.create",
                    "params": {"title": "Uống nước", "due_at": future_iso, "repeat_rule": "none"},
                },
            ],
        }
    )
    action_router = AIAccessRouter()
    action_router.register_strategy(action_strategy)
    action_router.set_route(AICapability.LLM, AIAccessMode.BYOK_DIRECT)

    orch_action = ConversationOrchestrator(
        db_manager=db,
        ai_router=action_router,
        session_hub=hub,
        characters_dir=_characters_dir(),
        scene_store=scene_store,
        songbook_store=songbook_store,
        proactive_service=proactive_service,
    )
    outcome = await orch_action.handle_user_text("conv-action", "Đổi cảnh, chỉnh nhạc, đổi xưng hô, nhắc uống nước")
    assert outcome.visual_state.scene == "cozy_study"

    app_action_events = [p for t, p in captured_events if t == EventType.APP_ACTION.value]
    assert [e["action"] for e in app_action_events] == [
        "scene.switch",
        "music.volume",
        "profile.update_addressing",
        "reminder.create",
    ]
    event_types = [t for t, _ in captured_events]
    assert event_types[-1] == EventType.TURN_COMPLETED.value

    async with db.get_connection() as conn:
        await ensure_db_migrated(db, conn)
        addr = await get_user_addressing_profile(conn)
        assert addr.user_name == "Khánh"
        assert addr.user_pronoun == "anh"
        assert addr.assistant_pronoun == "em"
        reminders = await ReminderRepository(conn).list_by_character("miku_nakano")
        assert len(reminders) == 1
        assert reminders[0].title == "Uống nước"

    # 3. Sensitive reminder blocked fail-closed
    registry = AppActionRegistry()
    sensitive_actions = parse_app_actions(
        [{"type": "reminder.create", "params": {"title": "Lưu key AIzaSySecretToken1234567890", "delay_minutes": 10}}]
    )
    summary = await registry.execute_actions(
        sensitive_actions,
        ctx=__import__("app.orchestrator.action_registry", fromlist=["ActionExecutionContext"]).ActionExecutionContext(
            db_manager=db,
            character_id="miku_nakano",
            conversation_id="conv-sec",
            turn_id="turn-sec",
            scene_store=scene_store,
            songbook_store=songbook_store,
            proactive_service=proactive_service,
        ),
    )
    assert summary.emitted_events == []

    # 4. Bridge music action helper
    music_turn = AssistantTurn(
        text="はい。",
        actions=parse_app_actions([{"type": "music.play", "params": {"song_id": "song_1"}}]),
    )
    registry.bridge_music_action_from_actions(music_turn)
    assert music_turn.music_action is not None
    assert music_turn.music_action.type == "play"
    assert music_turn.music_action.song_id == "song_1"

    # 5. Save helper updates app_settings cleanly
    async with db.get_connection() as conn:
        await save_user_addressing_profile(
            conn,
            UserAddressingUpdateRequest(user_name="Test"),
        )
        raw_pref = await AppSettingRepository(conn).get(USER_ADDRESSING_PREF_KEY)
        assert raw_pref is not None and "Test" in raw_pref


def test_reminder_alias_and_prompt_directives_clarity() -> None:
    # Alias message / text normalized into title
    parsed = parse_app_actions(
        [
            {"type": "reminder.create", "params": {"message": "Nghỉ mắt", "delay_minutes": 10}},
            {"type": "reminder.create", "params": {"text": "Uống thuốc", "delay_minutes": 20}},
        ],
        max_actions=3,
    )
    assert len(parsed) == 1
    assert parsed[0].params["title"] == "Nghỉ mắt"

    parsed_text = parse_app_actions(
        [{"type": "reminder.create", "params": {"text": "Uống thuốc", "delay_minutes": 20}}],
    )
    assert parsed_text[0].params["title"] == "Uống thuốc"

    # Prompt directives contain explicit format, split rule, initial & default outfit markers
    class _FakeOutfit:
        def __init__(self, label: str) -> None:
            self.label = label

    class _FakeRig:
        default_outfit = "school_day"

        def __init__(self) -> None:
            self.outfits = {
                "school_day": _FakeOutfit("Đồng phục ngày"),
                "school_night": _FakeOutfit("Đồng phục đêm"),
            }

    directives = AppActionRegistry.build_prompt_directives(
        vn_rig=_FakeRig(),
        initial_outfit_id="school_day",
    )
    joined = "\n".join(directives)
    assert '"title":' in joined and "Format:" in joined
    assert "Always split pronoun and proper name cleanly" in joined
    assert "school_day (Đồng phục ngày — mặc định)" in joined
    assert "The outfit worn when the app opened is `school_day`" in joined
    assert "Choose `auto` ONLY" in joined


@pytest.mark.asyncio
async def test_reminder_create_auto_enables_only_reminders_flag(tmp_path: Path) -> None:
    db = DatabaseManager(str(tmp_path / "rem_auto.db"))
    hub = SessionHub()
    proactive_service = ProactiveService(db_manager=db, session_hub=hub)
    # Seed rule with everything disabled
    await proactive_service.update_settings(
        "miku_nakano",
        enabled=False,
        reminders_enabled=False,
        inactivity_enabled=False,
        bedtime_enabled=False,
    )

    registry = AppActionRegistry()
    actions = parse_app_actions(
        [{"type": "reminder.create", "params": {"message": "Uống nước", "delay_minutes": 15}}]
    )
    summary = await registry.execute_actions(
        actions,
        ctx=__import__(
            "app.orchestrator.action_registry",
            fromlist=["ActionExecutionContext"],
        ).ActionExecutionContext(
            db_manager=db,
            character_id="miku_nakano",
            conversation_id="conv-rem",
            turn_id="turn-rem",
            proactive_service=proactive_service,
        ),
    )
    assert len(summary.emitted_events) == 1
    assert summary.emitted_events[0]["action"] == "reminder.create"

    updated_rule = await proactive_service.get_settings("miku_nakano")
    assert updated_rule.enabled is True
    assert updated_rule.reminders_enabled is True
    assert updated_rule.inactivity_enabled is False
    assert updated_rule.bedtime_enabled is False


@pytest.mark.asyncio
async def test_session_initial_outfit_is_recorded_before_switch(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from types import SimpleNamespace

    db = DatabaseManager(str(tmp_path / "init_outfit.db"))
    hub = SessionHub()
    fake_pose = SimpleNamespace(
        pose_id="idle",
        body_path="body.png",
        expressions={},
        eyes=SimpleNamespace(open_path="e_open.png", closed_path="e_closed.png"),
        mouth=SimpleNamespace(closed_path="m_closed.png", open_path="m_open.png"),
        brow_paths={},
        mouth_paths={},
        blush_path=None,
        effect_paths={},
        eye_box=None,
        mouth_box=None,
    )
    fake_outfit_day = SimpleNamespace(
        label="Đồng phục ngày",
        default_pose="idle",
        poses={"idle": fake_pose},
        emotion_to_poses={"happy": ["idle"], "neutral": ["idle"]},
        emotion_to_face={},
    )
    fake_outfit_night = SimpleNamespace(
        label="Đồng phục đêm",
        default_pose="idle",
        poses={"idle": fake_pose},
        emotion_to_poses={"happy": ["idle"], "neutral": ["idle"]},
        emotion_to_face={},
    )
    fake_rig: Any = SimpleNamespace(
        default_outfit="school_day",
        outfits={
            "school_day": fake_outfit_day,
            "school_night": fake_outfit_night,
        },
        outfit_schedule=SimpleNamespace(
            enabled=False,
            slots=[],
            model_copy=lambda update: SimpleNamespace(enabled=update.get("enabled", False), slots=[]),
        ),
        canvas_width=1024,
        canvas_height=1536,
        model_copy=lambda update: fake_rig,
    )

    async def _fake_try_load(*_args: Any, **_kwargs: Any) -> tuple[Path, Any]:
        return tmp_path, fake_rig

    async def _fake_get_outfit_pref(*_args: Any, **_kwargs: Any) -> tuple[str | None, bool | None]:
        return "school_day", False

    monkeypatch.setattr(
        "app.orchestrator.conversation_orchestrator.try_load_character_vn_rig",
        _fake_try_load,
    )
    monkeypatch.setattr(
        "app.orchestrator.conversation_orchestrator.get_vn_outfit_pref",
        _fake_get_outfit_pref,
    )
    monkeypatch.setattr(
        "app.orchestrator.action_registry.set_vn_outfit_pref",
        lambda *_a, **_kw: __import__("asyncio").sleep(0),
    )

    session_initial: dict[str, str] = {}
    strategy = _FakeLLMStrategy(
        {
            "text": "はい。",
            "output_language": "ja-JP",
            "subtitle_translations": {"vi-VN": "Vâng."},
            "emotion": {"label": "happy", "intensity": 0.6},
            "actions": [{"type": "outfit.switch", "params": {"outfit_id": "school_night"}}],
        }
    )
    router = AIAccessRouter()
    router.register_strategy(strategy)
    router.set_route(AICapability.LLM, AIAccessMode.BYOK_DIRECT)

    orch = ConversationOrchestrator(
        db_manager=db,
        ai_router=router,
        session_hub=hub,
        characters_dir=_characters_dir(),
        session_initial_outfits=session_initial,
    )
    await orch.handle_user_text("conv-init", "Đổi sang đồ đêm")
    assert session_initial.get("miku_nakano") == "school_day"
    assert strategy.last_system_instruction is not None
    assert "The outfit worn when the app opened is `school_day`" in strategy.last_system_instruction
