"""PR #102 tests: Single-Turn Live App State Snapshot, Memory Actions & 2-Tier Memory Retrieval."""

from __future__ import annotations

import json
from pathlib import Path
from typing import Any

import httpx
import pytest

from app.core.session_hub import SessionHub
from app.domain.actions import parse_app_actions
from app.domain.addressing import UserAddressingProfile
from app.domain.contracts import (
    AIAccessMode,
    AIAccessRouter,
    AICapability,
    AIExecutionRequest,
    AIExecutionResult,
)
from app.domain.events import EventType
from app.memory.service import MemoryService
from app.orchestrator.action_registry import (
    ActionExecutionContext,
    AppActionRegistry,
    LiveAppStateSnapshot,
)
from app.orchestrator.conversation_orchestrator import ConversationOrchestrator
from app.orchestrator.prompt_composer import PromptComposer
from app.providers.gemini_llm import GeminiLLMProvider
from app.providers.openai_compatible_llm import (
    GROQ_DEFAULT_BASE_URL,
    OpenAICompatibleLLMProvider,
    _build_openai_messages,
)
from app.storage.database import DatabaseManager
from app.storage.migrations import run_migrations
from app.storage.repositories import (
    AppSettingRepository,
    CharacterRecord,
    CharacterRepository,
    ConversationRecord,
    ConversationRepository,
    MemoryRecord,
    ProactiveRuleRecord,
    ProactiveRuleRepository,
    ProviderProfileRecord,
    ProviderProfileRepository,
)


def _repo_characters_dir() -> Path:
    return Path(__file__).resolve().parents[1] / "app" / "resources" / "characters"


async def _seed_db(tmp_path: Path) -> tuple[DatabaseManager, MemoryService, str]:
    db_path = tmp_path / "pr102.db"
    db = DatabaseManager(str(db_path))
    async with db.get_connection() as conn:
        await run_migrations(conn)
        await CharacterRepository(conn).create(
            CharacterRecord(
                id="miku_nakano",
                display_name="Nakano Miku",
                pack_version="1.0",
                config_path="miku_nakano",
            )
        )
        conv = await ConversationRepository(conn).create(
            ConversationRecord(
                id="conv-pr102",
                character_id="miku_nakano",
                title="PR102 Chat",
            )
        )
        await ProviderProfileRepository(conn).upsert(
            ProviderProfileRecord(
                profile_id="prof-groq",
                capability="llm",
                access_mode="byok_direct",
                provider="groq",
                model_id="openai/gpt-oss-20b",
                credential_ref="cred-secret-do-not-leak",
                extra_config_json={"llm_active": True, "response_mode": "auto"},
            )
        )
        await ProactiveRuleRepository(conn).upsert(
            ProactiveRuleRecord(
                character_id="miku_nakano",
                enabled=True,
                quiet_hours_enabled=True,
                quiet_hours_start="23:00",
                quiet_hours_end="07:00",
                timezone="Asia/Ho_Chi_Minh",
            )
        )
    return db, MemoryService(db_manager=db), conv.id


def test_parse_app_actions_memory_fail_closed() -> None:
    # Create with alias + clamped importance + invalid memory_type fallback
    created = parse_app_actions(
        [
            {
                "type": "memory.create",
                "params": {"text": "Thích uống matcha", "memory_type": "unknown", "importance": 1.8},
            }
        ]
    )
    assert len(created) == 1
    assert created[0].type == "memory.create"
    assert created[0].params == {
        "memory_type": "fact",
        "content": "Thích uống matcha",
        "importance": 1.0,
    }

    # Update requires locator AND update field
    assert parse_app_actions([{"type": "memory.update", "params": {"content": "x"}}]) == []
    assert parse_app_actions([{"type": "memory.update", "params": {"memory_id": "abc"}}]) == []
    upd = parse_app_actions(
        [{"type": "memory.update", "memory_id": "mem_123", "content": "Cập nhật"}]
    )
    assert len(upd) == 1
    assert upd[0].params == {"memory_id": "mem_123", "content": "Cập nhật"}

    # Delete strictly rejects targetless & scope="all" bulk delete
    assert parse_app_actions([{"type": "memory.delete", "params": {}}]) == []
    assert parse_app_actions([{"type": "memory.delete", "params": {"scope": "all"}}]) == []
    assert parse_app_actions([{"type": "memory.delete", "params": {"scope": "all", "memory_id": "m1"}}]) == []
    d_ok = parse_app_actions([{"type": "memory.delete", "params": {"query": "hành"}}])
    assert len(d_ok) == 1
    assert d_ok[0].params == {"query": "hành"}


@pytest.mark.asyncio
async def test_action_registry_memory_crud_isolation_and_sensitivity(tmp_path: Path) -> None:
    db, memory_service, conv_id = await _seed_db(tmp_path)
    registry = AppActionRegistry()
    ctx = ActionExecutionContext(
        db_manager=db,
        character_id="miku_nakano",
        conversation_id=conv_id,
        turn_id="t-1",
        memory_service=memory_service,
    )

    # Create
    create_actions = parse_app_actions(
        [{"type": "memory.create", "params": {"memory_type": "preference", "content": "Không ăn được hành"}}]
    )
    s1 = await registry.execute_actions(create_actions, ctx)
    assert s1.memory_mutated is True
    assert s1.memory_created_count == 1
    assert s1.emitted_events[0]["action"] == "memory.create"
    mem_id = s1.emitted_events[0]["memory"]["id"]

    # Sensitive content blocked with zero echo
    secret = "sk-1234567890abcdef1234567890abcdef"
    sens_actions = parse_app_actions(
        [{"type": "memory.create", "params": {"content": f"API key là {secret}"}}]
    )
    s_sens = await registry.execute_actions(sens_actions, ctx)
    assert s_sens.memory_mutated is False
    assert s_sens.emitted_events == []

    # Update via memory_id
    upd_actions = parse_app_actions(
        [{"type": "memory.update", "params": {"memory_id": mem_id, "content": "Không ăn được hành lá"}}]
    )
    s2 = await registry.execute_actions(upd_actions, ctx)
    assert s2.memory_mutated is True
    assert s2.emitted_events[0]["action"] == "memory.update"
    assert "hành lá" in s2.emitted_events[0]["memory"]["content"]

    # Character isolation: deleting under a different character_id must NOT succeed
    other_ctx = ActionExecutionContext(
        db_manager=db,
        character_id="sora_kurosaki",
        conversation_id="conv-other",
        turn_id="t-2",
        memory_service=memory_service,
    )
    s_iso = await registry.execute_actions(
        parse_app_actions([{"type": "memory.delete", "params": {"memory_id": mem_id}}]),
        other_ctx,
    )
    assert s_iso.memory_mutated is False
    assert s_iso.emitted_events == []

    # Delete by original character_id succeeds
    s3 = await registry.execute_actions(
        parse_app_actions([{"type": "memory.delete", "params": {"memory_id": mem_id}}]),
        ctx,
    )
    assert s3.memory_mutated is True
    assert s3.emitted_events[0]["action"] == "memory.delete"
    assert await memory_service.list_memories("miku_nakano", status="active") == []


def test_live_state_snapshot_and_prompt_composer_compat() -> None:
    snap = LiveAppStateSnapshot(
        character_name="Nakano Miku",
        installed_character_names=("Nakano Miku", "Sora Kurosaki"),
        active_scene_id="builtin_rainy_highrise",
        active_scene_label="Đêm mưa cao tầng",
        active_scene_kind="video",
        live_motion_enabled=True,
        current_outfit_id="school_uniform",
        current_outfit_label="Đồng phục",
        outfit_auto_schedule=True,
        companion_days=19,
        total_turns=676,
        active_memory_count=4,
        memory_counts_by_type={"fact": 3, "preference": 1},
        memory_enabled=True,
        preferred_topics=("Trà ô long",),
        proactive_enabled=True,
        quiet_hours_enabled=True,
        quiet_hours_start="23:00",
        quiet_hours_end="07:00",
        music_track_count=3,
        music_volume_pct=45,
        llm_provider="groq",
        llm_model_id="openai/gpt-oss-20b",
        response_mode="auto",
        tts_enabled=True,
    )
    lines = AppActionRegistry.build_live_state_lines(snap)
    assert len(lines) == 4
    joined = "\n".join(lines)
    assert "Đêm mưa cao tầng" in joined
    assert "19 days together" in joined
    assert "676 conversation turns" in joined
    assert "quiet_hours=ON (23:00-07:00" in joined
    assert "credential_ref" not in joined
    assert "session_token" not in joined

    persona = PromptComposer.load_persona(_repo_characters_dir() / "miku_nakano")
    addr = UserAddressingProfile(user_name="Khánh", user_pronoun="vua", assistant_pronoun="em")
    mem = MemoryRecord(
        id="mem-abc",
        character_id="miku_nakano",
        memory_type="fact",
        memory_key="k1",
        content="Nuôi mèo mun",
        status="active",
        sensitivity="non_sensitive",
    )

    # Default call stays backward compatible (no internal_id)
    default_prompt = PromptComposer.build_system_instruction(persona, [mem])
    assert "[internal_id:" not in default_prompt

    # Full single-turn call puts [Live App State] before [App Actions Registry] and includes internal_id
    full_prompt = PromptComposer.build_system_instruction(
        persona,
        [mem],
        addressing=addr,
        live_state_lines=lines,
        action_directives=["`memory.create` test"],
        memory_summary_line="Total active memories: 1 (fact: 1); showing 1.",
        max_memories=13,
        include_memory_ids=True,
    )
    assert "[internal_id: mem-abc]" in full_prompt
    assert "NEVER leave ANY Japanese characters" in full_prompt
    assert full_prompt.index("[Live App State]") < full_prompt.index("[App Actions Registry]")


@pytest.mark.asyncio
async def test_openai_dedupe_and_gemini_memory_schema() -> None:
    persona = PromptComposer.load_persona(_repo_characters_dir() / "miku_nakano")
    sys_prompt = PromptComposer.build_system_instruction(persona)
    msgs = _build_openai_messages("hi", None, sys_prompt)
    assert msgs[0]["content"].count("Response Output Contract") == 1
    assert "Output ONLY a valid JSON object" not in msgs[0]["content"]

    seen_oai: list[dict[str, Any]] = []

    async def oai_handler(req: httpx.Request) -> httpx.Response:
        seen_oai.append(json.loads(req.content.decode("utf-8")))
        return httpx.Response(
            200,
            json={
                "choices": [
                    {
                        "message": {
                            "content": json.dumps(
                                {
                                    "emotion": "happy",
                                    "intensity": 0.6,
                                    "reply_ja": "わかったよ。",
                                    "subtitle_vi": "Hiểu rồi.",
                                }
                            )
                        }
                    }
                ]
            },
        )

    async with httpx.AsyncClient(transport=httpx.MockTransport(oai_handler)) as client:
        oai = OpenAICompatibleLLMProvider(
            provider_id="groq",
            api_key="test-key",
            model_id="openai/gpt-oss-20b",
            base_url=GROQ_DEFAULT_BASE_URL,
            client=client,
        )
        turn = await oai.generate_turn("hi", system_instruction=sys_prompt)
    assert turn.text == "わかったよ。"
    assert "tools" not in seen_oai[0]
    assert seen_oai[0].get("response_format") == {"type": "json_object"}

    seen_gem: list[dict[str, Any]] = []

    async def gem_handler(req: httpx.Request) -> httpx.Response:
        seen_gem.append(json.loads(req.content.decode("utf-8")))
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
                                            "emotion": "neutral",
                                            "intensity": 0.5,
                                            "reply_ja": "了解。",
                                            "subtitle_vi": "Rõ rồi.",
                                        }
                                    )
                                }
                            ]
                        }
                    }
                ]
            },
        )

    async with httpx.AsyncClient(transport=httpx.MockTransport(gem_handler)) as client:
        gem = GeminiLLMProvider(api_key="gem-key", model_id="gemini-2.5-flash", client=client)
        await gem.generate_turn("hi", system_instruction="sys")

    item_props = seen_gem[0]["generationConfig"]["responseSchema"]["properties"]["actions"]["items"]["properties"]
    assert "memory.create" in item_props["type"]["enum"]
    assert "memory.update" in item_props["type"]["enum"]
    assert "memory.delete" in item_props["type"]["enum"]
    for field_name in ("memory_id", "query", "memory_type", "content", "importance"):
        assert field_name in item_props


@pytest.mark.asyncio
async def test_orchestrator_single_turn_snapshot_2tier_memory_and_skip_salience(
    tmp_path: Path,
) -> None:
    from app.api.v1.scenes import STAGE_SCENE_PREF_KEY

    db, memory_service, conv_id = await _seed_db(tmp_path)
    async with db.get_connection() as conn:
        await AppSettingRepository(conn).set(
            STAGE_SCENE_PREF_KEY,
            json.dumps(
                {
                    "preset_scene": "cozy_study",
                    "custom_scene_id": None,
                    "live_motion_enabled": False,
                }
            ),
        )

    # Seed 10 memories (8 high-importance + 2 lower-importance; query should pull matching #10 via tier 2!)
    for i in range(8):
        await memory_service.create_manual_memory(
            character_id="miku_nakano",
            memory_type="fact",
            content=f"Thông tin thường gặp số {i}",
            importance=0.9,
        )
    await memory_service.create_manual_memory(
        character_id="miku_nakano",
        memory_type="preference",
        content="Đặc biệt thích bánh crepe dâu tây",
        importance=0.3,
    )

    captured_system: list[str] = []
    salience_called = False

    async def _fake_salience(_cid: str, _txt: str, _pair: tuple[str, str]) -> None:
        nonlocal salience_called
        salience_called = True

    class _SingleTurnStrategy:
        mode = AIAccessMode.BYOK_DIRECT

        async def is_available(self, _capability: AICapability) -> bool:
            return True

        async def execute(self, request: AIExecutionRequest) -> AIExecutionResult:
            if request.capability != AICapability.LLM:
                return AIExecutionResult(
                    capability=request.capability,
                    success=False,
                    route_used=AIAccessMode.BYOK_DIRECT,
                )
            captured_system.append(str(request.payload.get("system_instruction") or ""))
            return AIExecutionResult(
                capability=AICapability.LLM,
                success=True,
                route_used=AIAccessMode.BYOK_DIRECT,
                data={
                    "assistant_turn": {
                        "text": "覚えておくね。",
                        "output_language": "ja-JP",
                        "subtitle_translations": {"vi-VN": "Mình nhớ rồi."},
                        "emotion": {"label": "happy", "intensity": 0.6},
                        "scene": "default",
                        "animation": "speaking",
                        "effects": [],
                        "tts": {"enabled": False},
                        "actions": [
                            {
                                "type": "memory.create",
                                "params": {
                                    "memory_type": "fact",
                                    "content": "Đang nuôi một bé mèo mun rất ngoan",
                                },
                            }
                        ],
                    }
                },
            )

    hub = SessionHub()
    emitted: list[EventType] = []

    async def _capture_broadcast(conversation_id: str, envelope: Any) -> int:
        _ = conversation_id
        emitted.append(envelope.type)
        return 1

    hub.broadcast = _capture_broadcast  # type: ignore[method-assign]
    router = AIAccessRouter()
    router.register_strategy(_SingleTurnStrategy())  # type: ignore[arg-type]

    orchestrator = ConversationOrchestrator(
        db_manager=db,
        session_hub=hub,
        ai_router=router,
        characters_dir=_repo_characters_dir(),
        memory_service=memory_service,
        salience_runner=_fake_salience,
    )
    await orchestrator.handle_user_text(
        conversation_id=conv_id,
        text="Hôm nay ăn bánh crepe dâu tây và nhớ giúp anh là anh nuôi mèo mun nhé",
        character_id="miku_nakano",
    )

    assert len(captured_system) == 1
    sys_txt = captured_system[0]
    assert "[Live App State]" in sys_txt
    assert "Phòng học ấm" in sys_txt
    assert "quiet_hours=ON (23:00-07:00" in sys_txt
    assert "bánh crepe dâu tây" in sys_txt  # 2-tier local memory retrieval hit!
    assert "cred-secret-do-not-leak" not in sys_txt
    assert EventType.APP_ACTION in emitted
    assert EventType.MEMORY_UPDATED in emitted
    assert EventType.TURN_COMPLETED in emitted
    assert emitted.index(EventType.APP_ACTION) < emitted.index(EventType.TURN_COMPLETED)
    assert emitted.index(EventType.MEMORY_UPDATED) < emitted.index(EventType.TURN_COMPLETED)
    assert salience_called is False


@pytest.mark.asyncio
async def test_prompt_budget_under_6500_chars_and_reminder_budgeting(tmp_path: Path) -> None:
    from datetime import UTC, datetime, timedelta

    from app.api.v1.scenes import STAGE_SCENE_PREF_KEY
    from app.storage.repositories import ReminderRecord, ReminderRepository

    db, memory_service, conv_id = await _seed_db(tmp_path)
    base_dt = datetime.now(UTC)
    async with db.get_connection() as conn:
        await AppSettingRepository(conn).set(
            STAGE_SCENE_PREF_KEY,
            json.dumps(
                {
                    "preset_scene": "cozy_study",
                    "custom_scene_id": None,
                    "live_motion_enabled": True,
                }
            ),
        )
        rem_repo = ReminderRepository(conn)
        for i in range(12):
            ts = (base_dt - timedelta(hours=i + 1)).isoformat()
            await rem_repo.create(
                ReminderRecord(
                    id=f"rem-done-{i}",
                    character_id="miku_nakano",
                    title=f"Lời nhắc đã xong số {i}",
                    due_at=ts,
                    status="completed",
                    created_at=ts,
                    updated_at=ts,
                )
            )
        for i in range(2):
            ts = (base_dt + timedelta(hours=i + 1)).isoformat()
            await rem_repo.create(
                ReminderRecord(
                    id=f"rem-pend-{i}",
                    character_id="miku_nakano",
                    title=f"Lời nhắc đang chờ số {i}",
                    due_at=ts,
                    status="pending",
                    created_at=(base_dt - timedelta(minutes=i)).isoformat(),
                    updated_at=(base_dt - timedelta(minutes=i)).isoformat(),
                )
            )

    for i in range(6):
        await memory_service.create_manual_memory(
            character_id="miku_nakano",
            memory_type="fact",
            content=f"Ký ức kiểm thử độ dài prompt số {i}",
            importance=0.85,
        )

    captured_system: list[str] = []

    class _CaptureStrategy:
        mode = AIAccessMode.BYOK_DIRECT

        async def is_available(self, _capability: AICapability) -> bool:
            return True

        async def execute(self, request: AIExecutionRequest) -> AIExecutionResult:
            if request.capability != AICapability.LLM:
                return AIExecutionResult(
                    capability=request.capability,
                    success=False,
                    route_used=AIAccessMode.BYOK_DIRECT,
                )
            captured_system.append(str(request.payload.get("system_instruction") or ""))
            return AIExecutionResult(
                capability=AICapability.LLM,
                success=True,
                route_used=AIAccessMode.BYOK_DIRECT,
                data={
                    "assistant_turn": {
                        "text": "こんにちは！",
                        "output_language": "ja-JP",
                        "subtitle_translations": {"vi-VN": "Chào anh!"},
                        "emotion": {"label": "happy", "intensity": 0.5},
                        "scene": "default",
                        "animation": "speaking",
                        "effects": [],
                        "tts": {"enabled": False},
                    }
                },
            )

    router = AIAccessRouter()
    router.register_strategy(_CaptureStrategy())  # type: ignore[arg-type]
    orchestrator = ConversationOrchestrator(
        db_manager=db,
        session_hub=SessionHub(),
        ai_router=router,
        characters_dir=_repo_characters_dir(),
        memory_service=memory_service,
    )
    await orchestrator.handle_user_text(
        conversation_id=conv_id,
        text="Mình quen nhau bao nhiêu ngày rồi?",
        character_id="miku_nakano",
    )

    sys_txt = captured_system[0]
    assert len(sys_txt) <= 7600, f"system_instruction too long: {len(sys_txt)} chars"
    assert sys_txt.count("Lời nhắc đang chờ số ") == 2
    assert sys_txt.count("Lời nhắc đã xong số ") <= 2
    assert "NEVER drift to 'bạn', 'cậu', or 'ta'" in sys_txt
    assert "ALWAYS address the user as" in sys_txt
    assert "ALWAYS refer to yourself as" in sys_txt
    assert "TIMED/scheduled alarms ONLY" in sys_txt
    assert "NEVER for personal facts/likes/dislikes" in sys_txt
    assert "REMEMBER/save" in sys_txt
    assert "EDIT an existing memory" in sys_txt
    assert "FORGET/delete ONE specific memory" in sys_txt
    assert "never quote raw labels" in sys_txt


@pytest.mark.asyncio
async def test_resolve_memory_target_id_fallback_and_cross_character_isolation(
    tmp_path: Path,
) -> None:
    db, memory_service, conv_id = await _seed_db(tmp_path)
    miku_mem = await memory_service.create_manual_memory(
        character_id="miku_nakano",
        memory_type="preference",
        content="Thích uống trà matcha buổi sáng",
        importance=0.85,
    )
    registry = AppActionRegistry()
    miku_ctx = ActionExecutionContext(
        db_manager=db,
        character_id="miku_nakano",
        conversation_id=conv_id,
        turn_id="t-r2",
        memory_service=memory_service,
    )

    # Mistyped memory_id + valid query falls back to character-scoped match
    s_upd = await registry.execute_actions(
        parse_app_actions(
            [
                {
                    "type": "memory.update",
                    "params": {
                        "memory_id": "wrong_id_999",
                        "query": "tra matcha",
                        "content": "Thích uống trà matcha nóng",
                    },
                }
            ]
        ),
        miku_ctx,
    )
    assert s_upd.memory_mutated is True
    assert s_upd.emitted_events[0]["memory"]["id"] == miku_mem.id

    # Cross-character memory_id only (no query) fails closed
    other_ctx = ActionExecutionContext(
        db_manager=db,
        character_id="sora_kurosaki",
        conversation_id="conv-other",
        turn_id="t-r2-other",
        memory_service=memory_service,
    )
    s_iso = await registry.execute_actions(
        parse_app_actions([{"type": "memory.delete", "params": {"memory_id": miku_mem.id}}]),
        other_ctx,
    )
    assert s_iso.memory_mutated is False
    assert s_iso.emitted_events == []


@pytest.mark.asyncio
async def test_sse_stream_error_frame_raises_quota_exceeded() -> None:
    import httpx

    from app.providers.gemini_llm import LLMProviderError
    from app.providers.openai_compatible_llm import OpenAICompatibleLLMProvider

    async def _rate_limit_handler(_request: httpx.Request) -> httpx.Response:
        sse = (
            'data: {"error": {"message": "Rate limit reached", "code": "rate_limit_exceeded"}}\n\n'
            "data: [DONE]\n\n"
        )
        return httpx.Response(
            200,
            headers={"content-type": "text/event-stream"},
            content=sse.encode("utf-8"),
        )

    provider = OpenAICompatibleLLMProvider(
        provider_id="groq",
        model_id="openai/gpt-oss-20b",
        base_url="https://api.groq.com/openai/v1",
        api_key="gsk_test_secret_123",
        max_retries=0,
        transport=httpx.MockTransport(_rate_limit_handler),
    )

    with pytest.raises(LLMProviderError) as exc_info:
        await provider.generate_turn(
            "Xin chào",
            on_first_clause=lambda _clause: None,
        )
    assert exc_info.value.error_code == "quota_exceeded"
    assert "nội dung rỗng" not in exc_info.value.message.lower()

    async def _generic_err_handler(_request: httpx.Request) -> httpx.Response:
        sse = 'data: {"error": {"message": "bad key gsk_test_secret_123", "type": "server_error"}}\n\n'
        return httpx.Response(
            200,
            headers={"content-type": "text/event-stream"},
            content=sse.encode("utf-8"),
        )

    provider_err = OpenAICompatibleLLMProvider(
        provider_id="groq",
        model_id="openai/gpt-oss-20b",
        base_url="https://api.groq.com/openai/v1",
        api_key="gsk_test_secret_123",
        max_retries=0,
        transport=httpx.MockTransport(_generic_err_handler),
    )
    with pytest.raises(LLMProviderError) as err_info:
        await provider_err.generate_turn(
            "Xin chào",
            on_first_clause=lambda _clause: None,
        )
    assert err_info.value.error_code == "network_error"
    assert "gsk_test_secret_123" not in err_info.value.message


@pytest.mark.asyncio
async def test_sse_stream_reasoning_only_empty_content_retries_once_low_effort() -> None:
    import httpx

    from app.providers.openai_compatible_llm import OpenAICompatibleLLMProvider

    captured_requests: list[dict[str, object]] = []

    async def _handler(request: httpx.Request) -> httpx.Response:
        body = json.loads(request.content.decode("utf-8"))
        captured_requests.append(body)
        if body.get("stream"):
            sse = (
                'data: {"choices":[{"delta":{"reasoning":"thinking deeply..."},"finish_reason":null}]}\n\n'
                'data: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\n'
                "data: [DONE]\n\n"
            )
            return httpx.Response(
                200,
                headers={"content-type": "text/event-stream"},
                content=sse.encode("utf-8"),
            )
        reply_json = json.dumps(
            {
                "reply_ja": "こんにちは！",
                "subtitle_vi": "Chào anh!",
                "emotion": "happy",
                "intensity": 0.5,
            },
            ensure_ascii=False,
        )
        return httpx.Response(
            200,
            json={
                "choices": [
                    {
                        "message": {"content": reply_json},
                        "finish_reason": "stop",
                    }
                ]
            },
        )

    provider = OpenAICompatibleLLMProvider(
        provider_id="groq",
        model_id="openai/gpt-oss-20b",
        base_url="https://api.groq.com/openai/v1",
        api_key="gsk_test_secret_456",
        max_retries=0,
        transport=httpx.MockTransport(_handler),
    )

    turn = await provider.generate_turn(
        "Xin chào",
        on_first_clause=lambda _clause: None,
    )
    assert len(captured_requests) == 2
    assert captured_requests[0].get("stream") is True
    assert captured_requests[1].get("stream") is None
    assert captured_requests[1].get("reasoning_effort") == "low"
    assert turn.text == "こんにちは！"
    assert turn.subtitle_translations["vi-VN"] == "Chào anh!"
