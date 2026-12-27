"""PR #101 tests: Native Tool Calling, Smart Tiered Memory & Full Menu Awareness."""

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
from app.core.tool_runtime import MAX_TOOL_ROUNDS, ToolDeclaration, active_tool_runtime
from app.domain.contracts import (
    AIAccessMode,
    AIAccessRouter,
    AICapability,
    AIExecutionRequest,
    AIExecutionResult,
)
from app.domain.events import EventType
from app.domain.songbook import SongEntry
from app.main import create_app
from app.memory.extractor import ExtractedMemory
from app.memory.service import MemoryService
from app.orchestrator.action_registry import AppActionRegistry
from app.orchestrator.conversation_orchestrator import ConversationOrchestrator
from app.orchestrator.prompt_composer import PromptComposer
from app.orchestrator.tool_registry import CompanionToolRuntime
from app.proactive.service import ProactiveService
from app.providers.gemini_llm import GeminiLLMProvider
from app.providers.openai_compatible_llm import (
    GROQ_DEFAULT_BASE_URL,
    OpenAICompatibleLLMProvider,
)
from app.storage.database import DatabaseManager
from app.storage.migrations import run_migrations
from app.storage.repositories import (
    CharacterRecord,
    CharacterRepository,
    ConversationRecord,
    ConversationRepository,
    MessageRecord,
    MessageRepository,
    ProviderProfileRecord,
    ProviderProfileRepository,
    ReminderRepository,
)
from app.storage.songbook_store import SongbookStore


def _repo_characters_dir() -> Path:
    return Path(__file__).resolve().parents[1] / "app" / "resources" / "characters"


async def _seed_db(tmp_path: Path) -> tuple[DatabaseManager, MemoryService, str]:
    db_path = tmp_path / "pr101.db"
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
                id="conv-pr101",
                character_id="miku_nakano",
                title="PR101 Chat",
            )
        )
        await ProviderProfileRepository(conn).upsert(
            ProviderProfileRecord(
                profile_id="prof-groq-llm",
                capability="llm",
                access_mode="byok_direct",
                provider="groq",
                model_id="llama-3.3-70b-versatile",
                credential_ref="cred-secret-ref-do-not-leak",
                extra_config_json={"llm_active": True, "response_mode": "auto"},
            )
        )
    memory_service = MemoryService(db_manager=db)
    return db, memory_service, conv.id


def _build_runtime(
    db: DatabaseManager,
    memory_service: MemoryService,
    conv_id: str,
    *,
    songs: list[SongEntry] | None = None,
    songbook_store: SongbookStore | None = None,
) -> CompanionToolRuntime:
    return CompanionToolRuntime(
        db_manager=db,
        character_id="miku_nakano",
        conversation_id=conv_id,
        turn_id="turn-pr101",
        characters_dir=_repo_characters_dir(),
        memory_service=memory_service,
        action_registry=AppActionRegistry(),
        songbook_store=songbook_store,
        proactive_service=ProactiveService(db_manager=db),
        songs=songs or [],
        active_character_name="Nakano Miku",
    )


async def _async_val(val: dict[str, Any]) -> dict[str, Any]:
    return val


# ---------------------------------------------------------------------------
# 1. CompanionToolRuntime: get_app_state (all sections, zero secret/path leak)
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_get_app_state_all_sections_no_secret_or_path_leak(tmp_path: Path) -> None:
    db, memory_service, conv_id = await _seed_db(tmp_path)
    song = SongEntry(
        id="song-rain",
        title="Rainy Night",
        artist="LoFi",
        file_name="rainy_night.mp3",
        mood="soothing",
    )
    runtime = _build_runtime(
        db,
        memory_service,
        conv_id,
        songs=[song],
        songbook_store=SongbookStore(custom_root=tmp_path / "custom"),
    )

    for section in (
        "stage",
        "wardrobe",
        "scenes",
        "music",
        "addressing",
        "journey",
        "settings",
        "all",
    ):
        res = await runtime.execute("get_app_state", {"section": section})
        dumped = json.dumps(res, ensure_ascii=False)
        assert "cred-secret-ref-do-not-leak" not in dumped
        assert "credential_ref" not in dumped
        assert "session_token" not in dumped
        assert "api_key" not in dumped.lower()
        assert str(tmp_path) not in dumped
        assert "D:\\" not in dumped
        assert "C:\\" not in dumped

    all_res = await runtime.execute("get_app_state", {"section": "all"})
    assert set(all_res.keys()) >= {
        "stage",
        "wardrobe",
        "scenes",
        "music",
        "addressing",
        "journey",
        "settings",
    }
    assert all_res["stage"]["active_character_id"] == "miku_nakano"
    assert len(all_res["stage"]["installed_characters"]) >= 1
    assert all_res["music"]["total_tracks"] == 1
    assert all_res["settings"]["llm_provider"] == "groq"
    assert all_res["settings"]["response_mode"] == "auto"


# ---------------------------------------------------------------------------
# 2. search_memories & manage_memory
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_search_memories_vietnamese_filters_and_pagination(tmp_path: Path) -> None:
    db, memory_service, conv_id = await _seed_db(tmp_path)
    await memory_service.create_manual_memory(
        character_id="miku_nakano",
        memory_type="preference",
        content="Thích uống trà matcha nóng buổi sáng",
        importance=0.9,
    )
    await memory_service.create_manual_memory(
        character_id="miku_nakano",
        memory_type="goal",
        content="Ôn thi chứng chỉ AWS tháng tới",
        importance=0.8,
    )
    m3 = await memory_service.create_manual_memory(
        character_id="miku_nakano",
        memory_type="routine",
        content="Thường đi chạy bộ lúc 6 giờ",
        importance=0.4,
    )
    old_iso = (datetime.now(UTC) - timedelta(days=40)).isoformat()
    async with db.get_connection() as conn:
        await conn.execute(
            "UPDATE memories SET created_at = ?, updated_at = ? WHERE id = ?",
            (old_iso, old_iso, m3.id),
        )
        await conn.commit()

    runtime = _build_runtime(db, memory_service, conv_id)

    # Diacritic-insensitive search
    r_query = await runtime.execute("search_memories", {"query": "tra matcha nong"})
    assert r_query["total_matching"] == 1
    assert "matcha" in r_query["items"][0]["content"].lower()

    # Type + importance filter
    r_goal = await runtime.execute(
        "search_memories",
        {"memory_type": "goal", "min_importance": 0.75},
    )
    assert r_goal["total_matching"] == 1
    assert "AWS" in r_goal["items"][0]["content"]

    # days_ago filter excludes 40-day-old memory
    r_recent = await runtime.execute("search_memories", {"days_ago": 7})
    assert r_recent["total_matching"] == 2
    assert r_recent["total_active"] == 3
    assert r_recent["counts_by_type"]["preference"] == 1
    assert r_recent["counts_by_type"]["goal"] == 1
    assert r_recent["counts_by_type"]["routine"] == 1

    # Pagination
    r_page = await runtime.execute("search_memories", {"limit": 1, "offset": 0})
    assert len(r_page["items"]) == 1
    assert r_page["has_more"] is True
    assert r_page["remaining_count"] == 2

    # memory_enabled=False hides results safely
    await memory_service.set_memory_enabled("miku_nakano", False)
    r_disabled = await runtime.execute("search_memories", {"query": "matcha"})
    assert r_disabled["items"] == []
    assert r_disabled.get("memory_enabled") is False


@pytest.mark.asyncio
async def test_manage_memory_crud_sensitivity_and_no_bulk_delete(tmp_path: Path) -> None:
    db, memory_service, conv_id = await _seed_db(tmp_path)
    runtime = _build_runtime(db, memory_service, conv_id)

    created = await runtime.execute(
        "manage_memory",
        {
            "operation": "create",
            "memory_type": "preference",
            "content": "Thích nghe nhạc piano khi code",
            "importance": 0.85,
        },
    )
    assert created["ok"] is True
    mem_id = created["memory"]["id"]
    assert runtime.effects.memory_mutated is True
    assert "memory.create" in runtime.effects.executed_action_types

    # Sensitivity filter blocks without echoing secret
    secret = "sk-1234567890abcdef1234567890abcdef"
    blocked = await runtime.execute(
        "manage_memory",
        {"operation": "create", "content": f"API key là {secret}"},
    )
    assert blocked == {"ok": False, "error": "sensitive_content_blocked"}
    assert secret not in json.dumps(blocked)

    # Targetless delete rejected (no bulk delete)
    no_target = await runtime.execute("manage_memory", {"operation": "delete"})
    assert no_target["ok"] is False
    assert no_target["error"] == "not_found"

    # Update
    updated = await runtime.execute(
        "manage_memory",
        {
            "operation": "update",
            "memory_id": mem_id,
            "content": "Thích nghe nhạc lo-fi piano khi code đêm",
            "importance": 0.9,
        },
    )
    assert updated["ok"] is True
    assert "lo-fi" in updated["memory"]["content"]
    assert "memory.update" in runtime.effects.executed_action_types

    # Delete specific target
    deleted = await runtime.execute(
        "manage_memory",
        {"operation": "delete", "memory_id": mem_id},
    )
    assert deleted["ok"] is True
    assert deleted["deleted_id"] == mem_id
    assert "memory.delete" in runtime.effects.executed_action_types


# ---------------------------------------------------------------------------
# 3. get_reminders, manage_reminder & control_app
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_reminders_and_control_app_tools(tmp_path: Path) -> None:
    db, memory_service, conv_id = await _seed_db(tmp_path)
    song = SongEntry(
        id="song-lofi-1",
        title="Midnight Coffee",
        artist="Study Beats",
        file_name="midnight.mp3",
        mood="chill",
    )
    runtime = _build_runtime(
        db,
        memory_service,
        conv_id,
        songs=[song],
        songbook_store=SongbookStore(custom_root=tmp_path / "custom"),
    )

    r_create = await runtime.execute(
        "manage_reminder",
        {"operation": "create", "title": "Uống nước", "delay_minutes": 15},
    )
    assert r_create["ok"] is True
    assert "reminder.create" in runtime.effects.executed_action_types

    r_list = await runtime.execute("get_reminders", {"status": "all"})
    assert "quiet_hours_enabled" in r_list["proactive_settings"]
    assert r_list["total"] == 1
    assert r_list["reminders"][0]["title"] == "Uống nước"

    rem_id = r_list["reminders"][0]["id"]
    r_upd = await runtime.execute(
        "manage_reminder",
        {"operation": "update", "reminder_id": rem_id, "new_title": "Uống nước ấm"},
    )
    assert r_upd["ok"] is True

    r_del = await runtime.execute(
        "manage_reminder",
        {"operation": "delete", "reminder_id": rem_id},
    )
    assert r_del["ok"] is True
    async with db.get_connection() as conn:
        remaining = await ReminderRepository(conn).list_by_character("miku_nakano")
        assert remaining == []

    c_scene = await runtime.execute(
        "control_app",
        {"action": "switch_scene", "scene_id": "cozy_study"},
    )
    assert c_scene["ok"] is True
    assert runtime.effects.resolved_scene_override == "cozy_study"

    c_vol = await runtime.execute(
        "control_app",
        {"action": "set_music_volume", "volume": 0.45},
    )
    assert c_vol["ok"] is True

    c_addr = await runtime.execute(
        "control_app",
        {
            "action": "update_addressing",
            "user_name": "Khánh",
            "user_pronoun": "anh",
            "assistant_pronoun": "em",
        },
    )
    assert c_addr["ok"] is True

    c_play = await runtime.execute(
        "control_app",
        {"action": "play_music", "song_id": "Midnight Coffee"},
    )
    assert c_play["ok"] is True
    assert runtime.effects.music_play_song is not None
    assert runtime.effects.music_play_song.id == "song-lofi-1"

    c_stop = await runtime.execute("control_app", {"action": "stop_music"})
    assert c_stop["ok"] is True
    assert runtime.effects.music_stop_requested is True
    assert runtime.effects.music_play_song is None


# ---------------------------------------------------------------------------
# 4. Unified companion_days parity & salience topic -> preferred_topics
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_companion_days_parity_and_salience_topics(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    db_path = tmp_path / "parity.db"
    monkeypatch.setattr(settings, "database_path", str(db_path))
    monkeypatch.setattr(settings, "custom_characters_dir", tmp_path / "custom")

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
            ConversationRecord(id="conv-day", character_id="miku_nakano", title="Day test")
        )
        old_ts = (datetime.now(UTC) - timedelta(days=9)).isoformat()
        await MessageRepository(conn).create(
            MessageRecord(
                id="msg-old-1",
                conversation_id=conv.id,
                role="user",
                text="Xin chào",
                created_at=old_ts,
            )
        )

    mem_service = MemoryService(db_manager=db)
    await mem_service.store_salient_candidates(
        character_id="miku_nakano",
        user_text="Anh thích uống trà ô long mỗi sáng và đang học lịch sử Nhật Bản.",
        candidates=[
            ExtractedMemory(
                memory_type="preference",
                memory_key="drink_oolong",
                content="Thích trà ô long",
                importance=0.85,
                confidence=0.9,
                topic="Trà ô long",
            ),
            ExtractedMemory(
                memory_type="fact",
                memory_key="jp_history",
                content="Học lịch sử Nhật Bản",
                importance=0.85,
                confidence=0.9,
                topic="sk-1234567890abcdef1234567890abcdef",
            ),
        ],
    )

    runtime = _build_runtime(db, mem_service, conv.id)
    journey = (await runtime.execute("get_app_state", {"section": "journey"}))["journey"]
    assert journey["companion_days"] >= 10

    app = create_app()
    app.state.db_manager = db
    app.state.memory_service = mem_service
    with TestClient(app) as client:
        resp = client.get(
            "/api/v1/memories",
            params={"character_id": "miku_nakano"},
            headers={"X-AIC-Session-Token": settings.session_token},
        )
        assert resp.status_code == 200
        body = resp.json()
        assert body["relationship_profile"]["companion_days"] == journey["companion_days"]
        assert "Trà ô long" in body["relationship_profile"]["preferred_topics"]
        assert not any("sk-" in t for t in body["relationship_profile"]["preferred_topics"])


# ---------------------------------------------------------------------------
# 5. OpenAI-compatible & Gemini native tool calling (SSE, fallback, cap)
# ---------------------------------------------------------------------------


class _FakeToolRuntime:
    def __init__(self, handler: Any) -> None:
        self._handler = handler
        self.calls: list[tuple[str, dict[str, Any]]] = []

    @property
    def declarations(self) -> tuple[ToolDeclaration, ...]:
        return (
            ToolDeclaration(
                name="ping_tool",
                description="Ping test tool.",
                parameters={
                    "type": "object",
                    "properties": {"q": {"type": "string"}},
                    "required": ["q"],
                },
            ),
        )

    async def execute(self, name: str, arguments: dict[str, Any]) -> dict[str, Any]:
        self.calls.append((name, arguments))
        result: dict[str, Any] = await self._handler(name, arguments)
        return result


@pytest.mark.asyncio
async def test_openai_compatible_tool_calling_sse_fallback_and_cap() -> None:
    calls_seen: list[dict[str, Any]] = []

    async def normal_handler(req: httpx.Request) -> httpx.Response:
        calls_seen.append(json.loads(req.content.decode("utf-8")))
        sse = (
            'data: {"choices":[{"delta":{"content":"{\\"emotion\\":\\"happy\\",\\"intensity\\":0.7,"}}]}\n\n'
            'data: {"choices":[{"delta":{"content":"\\"reply_ja\\":\\"こんにちは、元気にしてた？\\",\\"subtitle_vi\\":\\"Chào bạn!\\"}"}}]}\n\n'
            "data: [DONE]\n\n"
        )
        return httpx.Response(200, headers={"content-type": "text/event-stream"}, text=sse)

    rt = _FakeToolRuntime(lambda _n, _a: _async_val({"ok": True}))
    clauses: list[tuple[str, str, float]] = []
    async with httpx.AsyncClient(transport=httpx.MockTransport(normal_handler)) as client:
        provider = OpenAICompatibleLLMProvider(
            provider_id="groq",
            api_key="test-key",
            model_id="llama-3.3-70b-versatile",
            base_url=GROQ_DEFAULT_BASE_URL,
            client=client,
        )
        turn = await provider.generate_turn(
            prompt="hi",
            system_instruction="sys",
            on_first_clause=lambda c, e, i: clauses.append((c, e, i)),
            tool_runtime=rt,
        )
    assert len(calls_seen) == 1
    assert "tools" in calls_seen[0]
    assert turn.text == "こんにちは、元気にしてた？"
    assert len(clauses) == 1

    # Tool round SSE: does NOT fire on_first_clause in round 1; fires once in round 2
    round_idx = 0

    async def tool_sse_handler(_req: httpx.Request) -> httpx.Response:
        nonlocal round_idx
        round_idx += 1
        if round_idx == 1:
            sse = (
                'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"call_1","function":{"name":"ping_tool","arguments":"{\\"q\\":\\"x\\"}"}}]}}]}\n\n'
                "data: [DONE]\n\n"
            )
            return httpx.Response(200, headers={"content-type": "text/event-stream"}, text=sse)
        sse = (
            'data: {"choices":[{"delta":{"content":"{\\"emotion\\":\\"neutral\\",\\"intensity\\":0.5,\\"reply_ja\\":\\"ちゃんと確認できたよ！\\",\\"subtitle_vi\\":\\"Mình kiểm tra rồi.\\"}"}}]}\n\n'
            "data: [DONE]\n\n"
        )
        return httpx.Response(200, headers={"content-type": "text/event-stream"}, text=sse)

    clauses.clear()
    rt2 = _FakeToolRuntime(lambda _n, _a: _async_val({"ok": True, "val": 42}))
    async with httpx.AsyncClient(transport=httpx.MockTransport(tool_sse_handler)) as client:
        provider = OpenAICompatibleLLMProvider(
            provider_id="groq",
            api_key="test-key",
            model_id="llama-3.3-70b-versatile",
            base_url=GROQ_DEFAULT_BASE_URL,
            client=client,
        )
        turn2 = await provider.generate_turn(
            prompt="check",
            system_instruction="sys",
            on_first_clause=lambda c, e, i: clauses.append((c, e, i)),
            tool_runtime=rt2,
        )
    assert round_idx == 2
    assert rt2.calls == [("ping_tool", {"q": "x"})]
    assert turn2.text == "ちゃんと確認できたよ！"
    assert len(clauses) == 1

    # HTTP 400 with tools -> retries cleanly without tools
    fallback_bodies: list[dict[str, Any]] = []

    async def fallback_handler(req: httpx.Request) -> httpx.Response:
        body = json.loads(req.content.decode("utf-8"))
        fallback_bodies.append(body)
        if "tools" in body:
            return httpx.Response(400, json={"error": {"message": "tools not supported"}})
        return httpx.Response(
            200,
            json={
                "choices": [
                    {
                        "message": {
                            "content": json.dumps(
                                {
                                    "reply_ja": "了解。",
                                    "subtitle_vi": "Rõ rồi.",
                                    "emotion": "neutral",
                                    "intensity": 0.4,
                                }
                            )
                        }
                    }
                ]
            },
        )

    async with httpx.AsyncClient(transport=httpx.MockTransport(fallback_handler)) as client:
        provider = OpenAICompatibleLLMProvider(
            provider_id="groq",
            api_key="test-key",
            model_id="llama-3.3-70b-versatile",
            base_url=GROQ_DEFAULT_BASE_URL,
            client=client,
        )
        turn3 = await provider.generate_turn(
            prompt="hi",
            system_instruction="sys",
            tool_runtime=rt,
        )
    assert len(fallback_bodies) == 2
    assert "tools" in fallback_bodies[0]
    assert "tools" not in fallback_bodies[1]
    assert turn3.text == "了解。"

    # MAX_TOOL_ROUNDS hard cap prevents infinite tool loop and keeps tools with tool_choice="none"
    cap_hits = 0
    cap_bodies: list[dict[str, Any]] = []

    async def loop_handler(req: httpx.Request) -> httpx.Response:
        nonlocal cap_hits
        cap_hits += 1
        body = json.loads(req.content.decode("utf-8"))
        cap_bodies.append(body)
        if "tools" in body and body.get("tool_choice") != "none":
            return httpx.Response(
                200,
                json={
                    "choices": [
                        {
                            "message": {
                                "role": "assistant",
                                "content": "",
                                "tool_calls": [
                                    {
                                        "id": f"c_{cap_hits}",
                                        "type": "function",
                                        "function": {
                                            "name": "ping_tool",
                                            "arguments": '{"q":"loop"}',
                                        },
                                    }
                                ],
                            }
                        }
                    ]
                },
            )
        return httpx.Response(
            200,
            json={
                "choices": [
                    {
                        "message": {
                            "content": json.dumps(
                                {
                                    "reply_ja": "おしまい。",
                                    "subtitle_vi": "Xong rồi.",
                                    "emotion": "neutral",
                                    "intensity": 0.5,
                                }
                            )
                        }
                    }
                ]
            },
        )

    async with httpx.AsyncClient(transport=httpx.MockTransport(loop_handler)) as client:
        provider = OpenAICompatibleLLMProvider(
            provider_id="groq",
            api_key="test-key",
            model_id="llama-3.3-70b-versatile",
            base_url=GROQ_DEFAULT_BASE_URL,
            client=client,
        )
        turn4 = await provider.generate_turn(
            prompt="loop",
            system_instruction="sys",
            tool_runtime=rt,
        )
    assert cap_hits == MAX_TOOL_ROUNDS + 1
    assert "tools" in cap_bodies[-1]
    assert cap_bodies[-1]["tool_choice"] == "none"
    assert turn4.text == "おしまい。"


@pytest.mark.asyncio
async def test_gemini_tool_calling_sse_and_http400_fallback() -> None:
    round_idx = 0
    seen_payloads: list[dict[str, Any]] = []

    async def gemini_tool_handler(req: httpx.Request) -> httpx.Response:
        nonlocal round_idx
        round_idx += 1
        body = json.loads(req.content.decode("utf-8"))
        seen_payloads.append(body)
        if round_idx == 1:
            sse = (
                'data: {"candidates":[{"content":{"parts":[{"functionCall":{"name":"ping_tool","args":{"q":"g1"}}}]}}]}\n\n'
            )
            return httpx.Response(200, headers={"content-type": "text/event-stream"}, text=sse)
        sse = (
            'data: {"candidates":[{"content":{"parts":[{"text":"{\\"emotion\\":\\"happy\\",\\"intensity\\":0.7,\\"reply_ja\\":\\"ちゃんと見つけたよ！\\",\\"subtitle_vi\\":\\"Tìm thấy rồi.\\"}"}]}}]}\n\n'
        )
        return httpx.Response(200, headers={"content-type": "text/event-stream"}, text=sse)

    clauses: list[tuple[str, str, float]] = []
    rt = _FakeToolRuntime(lambda _n, _a: _async_val({"ok": True}))
    async with httpx.AsyncClient(transport=httpx.MockTransport(gemini_tool_handler)) as client:
        provider = GeminiLLMProvider(
            api_key="gem-key",
            model_id="gemini-2.5-flash",
            client=client,
        )
        turn = await provider.generate_turn(
            prompt="find",
            system_instruction="sys",
            on_first_clause=lambda c, e, i: clauses.append((c, e, i)),
            tool_runtime=rt,
        )
    assert round_idx == 2
    assert "tools" in seen_payloads[0]
    assert "responseSchema" not in seen_payloads[0].get("generationConfig", {})
    assert turn.text == "ちゃんと見つけたよ！"
    assert len(clauses) == 1

    fb_payloads: list[dict[str, Any]] = []

    async def gemini_400_handler(req: httpx.Request) -> httpx.Response:
        body = json.loads(req.content.decode("utf-8"))
        fb_payloads.append(body)
        if "tools" in body:
            return httpx.Response(400, json={"error": {"message": "tools unsupported"}})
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
                                            "reply_ja": "わかった。",
                                            "subtitle_vi": "Hiểu rồi.",
                                            "emotion": "neutral",
                                            "intensity": 0.4,
                                        }
                                    )
                                }
                            ]
                        }
                    }
                ]
            },
        )

    async with httpx.AsyncClient(transport=httpx.MockTransport(gemini_400_handler)) as client:
        provider = GeminiLLMProvider(
            api_key="gem-key",
            model_id="gemini-2.5-flash",
            client=client,
        )
        turn_fb = await provider.generate_turn(
            prompt="hi",
            system_instruction="sys",
            tool_runtime=rt,
        )
    assert len(fb_payloads) >= 2
    assert "tools" in fb_payloads[0]
    assert "tools" not in fb_payloads[-1]
    assert "responseSchema" in fb_payloads[-1].get("generationConfig", {})
    assert turn_fb.text == "わかった。"


# ---------------------------------------------------------------------------
# 6. PromptComposer bilingual context window & Orchestrator event ordering
# ---------------------------------------------------------------------------


def test_build_context_window_bilingual_assistant_only() -> None:
    composer = PromptComposer(max_history_messages=6)
    msgs = [
        MessageRecord(
            id="m1",
            conversation_id="c1",
            role="user",
            text="Xin chào Miku",
            metadata_json={"subtitle_vi": "Should ignore on user"},
        ),
        MessageRecord(
            id="m2",
            conversation_id="c1",
            role="assistant",
            text="こんにちは！",
            metadata_json={"subtitle_vi": "Chào bạn!"},
        ),
        MessageRecord(
            id="m3",
            conversation_id="c1",
            role="assistant",
            text="そのまま",
            metadata_json={},
        ),
    ]
    ctx = composer.build_context_window(msgs)
    assert ctx[0]["text"] == "Xin chào Miku"
    assert ctx[1]["text"] == "こんにちは！ (vi: Chào bạn!)"
    assert ctx[2]["text"] == "そのまま"


@pytest.mark.asyncio
async def test_orchestrator_native_tool_events_before_turn_completed(tmp_path: Path) -> None:
    db, memory_service, conv_id = await _seed_db(tmp_path)
    hub = SessionHub()
    emitted: list[EventType] = []

    async def _capture_broadcast(conversation_id: str, envelope: Any) -> int:
        _ = conversation_id
        emitted.append(envelope.type)
        return 1

    orig_broadcast = hub.broadcast
    hub.broadcast = _capture_broadcast  # type: ignore[method-assign]

    class _ToolUsingStrategy:
        mode = AIAccessMode.BYOK_DIRECT
        supports_native_tools = True

        async def is_available(self, _capability: AICapability) -> bool:
            return True

        async def execute(self, request: AIExecutionRequest) -> AIExecutionResult:
            if request.capability != AICapability.LLM:
                return AIExecutionResult(
                    capability=request.capability,
                    success=False,
                    route_used=AIAccessMode.BYOK_DIRECT,
                )
            rt = active_tool_runtime.get()
            assert rt is not None
            await rt.execute(
                "manage_memory",
                {"operation": "create", "memory_type": "fact", "content": "Nuôi mèo mun"},
            )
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
                    }
                },
            )

    router = AIAccessRouter()
    router.register_strategy(_ToolUsingStrategy())  # type: ignore[arg-type]

    orchestrator = ConversationOrchestrator(
        db_manager=db,
        session_hub=hub,
        ai_router=router,
        characters_dir=_repo_characters_dir(),
        memory_service=memory_service,
        native_tools_enabled=True,
    )
    await orchestrator.handle_user_text(
        conversation_id=conv_id,
        text="Nhớ giúp mình là mình nuôi mèo mun nhé",
        character_id="miku_nakano",
    )

    hub.broadcast = orig_broadcast  # type: ignore[method-assign]
    assert EventType.APP_ACTION in emitted
    assert EventType.MEMORY_UPDATED in emitted
    assert EventType.TURN_COMPLETED in emitted
    assert emitted.index(EventType.APP_ACTION) < emitted.index(EventType.TURN_COMPLETED)
    assert emitted.index(EventType.MEMORY_UPDATED) < emitted.index(EventType.TURN_COMPLETED)


# ---------------------------------------------------------------------------
# 7. PR #101 Round 2 regression tests (Fixes 1–5)
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_get_app_state_scenes_reads_stage_scene_pref_json(tmp_path: Path) -> None:
    from app.api.v1.scenes import STAGE_SCENE_PREF_KEY
    from app.storage.repositories import AppSettingRepository

    db, memory_service, conv_id = await _seed_db(tmp_path)
    async with db.get_connection() as conn:
        await AppSettingRepository(conn).set(
            STAGE_SCENE_PREF_KEY,
            json.dumps(
                {
                    "preset_scene": "cozy_study",
                    "custom_scene_id": "builtin_rainy_highrise",
                    "live_motion_enabled": False,
                },
                ensure_ascii=False,
            ),
        )
    runtime = _build_runtime(db, memory_service, conv_id)
    res = await runtime.execute("get_app_state", {"section": "scenes"})
    scenes = res["scenes"]
    assert scenes["active_preset_scene"] == "cozy_study"
    assert scenes["active_custom_scene_id"] == "builtin_rainy_highrise"
    assert scenes["live_motion_enabled"] is False


@pytest.mark.asyncio
async def test_openai_tool_truncation_valid_json_and_post_tool_fallback() -> None:
    from app.core.tool_runtime import MAX_TOOL_RESULT_CHARS

    seen: list[dict[str, Any]] = []
    call_idx = 0

    async def handler(req: httpx.Request) -> httpx.Response:
        nonlocal call_idx
        call_idx += 1
        body = json.loads(req.content.decode("utf-8"))
        seen.append(body)
        if call_idx == 1:
            return httpx.Response(
                200,
                json={
                    "choices": [
                        {
                            "message": {
                                "role": "assistant",
                                "content": "",
                                "tool_calls": [
                                    {
                                        "id": "call_big",
                                        "type": "function",
                                        "function": {"name": "ping_tool", "arguments": '{"q":"big"}'},
                                    }
                                ],
                            }
                        }
                    ]
                },
            )
        if call_idx == 2:
            # Return HTTP 400 to trigger post-tool fallback with round_tools=None
            return httpx.Response(400, json={"error": {"message": "tools rejected"}})
        return httpx.Response(
            200,
            json={
                "choices": [
                    {
                        "message": {
                            "content": json.dumps(
                                {
                                    "reply_ja": "わかったよ。",
                                    "subtitle_vi": "Hiểu rồi.",
                                    "emotion": "neutral",
                                    "intensity": 0.5,
                                }
                            )
                        }
                    }
                ]
            },
        )

    huge_payload = {"ok": True, "blob": "A" * (MAX_TOOL_RESULT_CHARS + 500)}
    rt = _FakeToolRuntime(lambda _n, _a: _async_val(huge_payload))
    async with httpx.AsyncClient(transport=httpx.MockTransport(handler)) as client:
        provider = OpenAICompatibleLLMProvider(
            provider_id="groq",
            api_key="test-key",
            model_id="llama-3.3-70b-versatile",
            base_url=GROQ_DEFAULT_BASE_URL,
            client=client,
        )
        turn = await provider.generate_turn(
            prompt="big",
            system_instruction="sys",
            tool_runtime=rt,
        )

    assert turn.text == "わかったよ。"
    # Round 2 tool message must be valid JSON marked truncated
    tool_msgs = [m for m in seen[1]["messages"] if m.get("role") == "tool"]
    assert len(tool_msgs) == 1
    parsed_tool = json.loads(tool_msgs[0]["content"])
    assert parsed_tool["truncated"] is True
    assert isinstance(parsed_tool["preview"], str)
    # Round 3 fallback drops tools AND strips tool_calls / role="tool"
    assert "tools" not in seen[2]
    assert all(m.get("role") != "tool" for m in seen[2]["messages"])
    assert all(not m.get("tool_calls") for m in seen[2]["messages"])


@pytest.mark.asyncio
async def test_gemini_capped_round_none_mode_and_post_tool_fallback() -> None:
    # A) Final capped round keeps tools with mode="NONE"
    cap_bodies: list[dict[str, Any]] = []
    cap_hits = 0

    async def cap_handler(req: httpx.Request) -> httpx.Response:
        nonlocal cap_hits
        cap_hits += 1
        body = json.loads(req.content.decode("utf-8"))
        cap_bodies.append(body)
        mode = body.get("toolConfig", {}).get("functionCallingConfig", {}).get("mode")
        if "tools" in body and mode != "NONE":
            return httpx.Response(
                200,
                json={
                    "candidates": [
                        {
                            "content": {
                                "parts": [
                                    {"functionCall": {"name": "ping_tool", "args": {"q": "l"}}}
                                ]
                            }
                        }
                    ]
                },
            )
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
                                            "reply_ja": "終わり。",
                                            "subtitle_vi": "Hết rồi.",
                                            "emotion": "neutral",
                                            "intensity": 0.5,
                                        }
                                    )
                                }
                            ]
                        }
                    }
                ]
            },
        )

    rt = _FakeToolRuntime(lambda _n, _a: _async_val({"ok": True}))
    async with httpx.AsyncClient(transport=httpx.MockTransport(cap_handler)) as client:
        provider = GeminiLLMProvider(api_key="gem-key", model_id="gemini-2.5-flash", client=client)
        turn = await provider.generate_turn(prompt="loop", system_instruction="sys", tool_runtime=rt)
    assert cap_hits == MAX_TOOL_ROUNDS + 1
    assert "tools" in cap_bodies[-1]
    assert cap_bodies[-1]["toolConfig"]["functionCallingConfig"]["mode"] == "NONE"
    assert turn.text == "終わり。"

    # B) Post-tool fallback without tools strips functionCall / functionResponse parts
    fb_bodies: list[dict[str, Any]] = []
    fb_idx = 0

    async def fb_handler(req: httpx.Request) -> httpx.Response:
        nonlocal fb_idx
        fb_idx += 1
        body = json.loads(req.content.decode("utf-8"))
        fb_bodies.append(body)
        if fb_idx == 1:
            return httpx.Response(
                200,
                json={
                    "candidates": [
                        {
                            "content": {
                                "parts": [
                                    {"functionCall": {"name": "ping_tool", "args": {"q": "f"}}}
                                ]
                            }
                        }
                    ]
                },
            )
        if fb_idx == 2:
            return httpx.Response(
                200,
                json={"candidates": [{"content": {"parts": [{"text": "not json"}]}}]},
            )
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
                                            "reply_ja": "了解だよ。",
                                            "subtitle_vi": "Rõ rồi.",
                                            "emotion": "neutral",
                                            "intensity": 0.4,
                                        }
                                    )
                                }
                            ]
                        }
                    }
                ]
            },
        )

    async with httpx.AsyncClient(transport=httpx.MockTransport(fb_handler)) as client:
        provider = GeminiLLMProvider(api_key="gem-key", model_id="gemini-2.5-flash", client=client)
        turn_fb = await provider.generate_turn(prompt="fb", system_instruction="sys", tool_runtime=rt)
    assert turn_fb.text == "了解だよ。"
    assert "tools" not in fb_bodies[-1]
    assert "responseSchema" in fb_bodies[-1].get("generationConfig", {})
    for c in fb_bodies[-1]["contents"]:
        for part in c.get("parts", []):
            assert "functionCall" not in part
            assert "functionResponse" not in part


@pytest.mark.asyncio
async def test_control_app_rejects_invalid_args_fail_closed(tmp_path: Path) -> None:
    db, memory_service, conv_id = await _seed_db(tmp_path)
    runtime = _build_runtime(db, memory_service, conv_id)

    bad_scene = await runtime.execute(
        "control_app",
        {"action": "switch_scene", "scene_id": "../bad"},
    )
    assert bad_scene == {"ok": False, "error": "invalid_arguments"}

    bad_addr = await runtime.execute(
        "control_app",
        {"action": "update_addressing", "user_name": "sk-1234567890abcdef1234567890"},
    )
    assert bad_addr == {"ok": False, "error": "invalid_arguments"}


@pytest.mark.asyncio
async def test_search_memories_tie_break_newest_first(tmp_path: Path) -> None:
    db, memory_service, conv_id = await _seed_db(tmp_path)
    older = await memory_service.create_manual_memory(
        character_id="miku_nakano",
        memory_type="preference",
        content="Thích trà matcha kiểu cũ",
        importance=0.85,
    )
    newer = await memory_service.create_manual_memory(
        character_id="miku_nakano",
        memory_type="preference",
        content="Thích trà matcha kiểu mới",
        importance=0.85,
    )
    older_ts = (datetime.now(UTC) - timedelta(days=5)).isoformat()
    newer_ts = (datetime.now(UTC) - timedelta(hours=1)).isoformat()
    async with db.get_connection() as conn:
        await conn.execute(
            "UPDATE memories SET updated_at = ? WHERE id = ?",
            (older_ts, older.id),
        )
        await conn.execute(
            "UPDATE memories SET updated_at = ? WHERE id = ?",
            (newer_ts, newer.id),
        )
        await conn.commit()

    runtime = _build_runtime(db, memory_service, conv_id)
    res = await runtime.execute("search_memories", {"query": "tra matcha"})
    assert len(res["items"]) == 2
    assert res["items"][0]["id"] == newer.id
    assert res["items"][1]["id"] == older.id


# ---------------------------------------------------------------------------
# 8. PR #101 Round 3 regression tests (Zero-Hack Hardening)
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_openai_streaming_400_with_tools_no_double_request_and_no_json_token() -> None:
    persona = PromptComposer.load_persona(_repo_characters_dir() / "miku_nakano")
    sys_prompt = PromptComposer.build_system_instruction(persona, tools_enabled=True)
    assert "json" not in sys_prompt.lower()

    seen: list[dict[str, Any]] = []

    async def handler(req: httpx.Request) -> httpx.Response:
        body = json.loads(req.content.decode("utf-8"))
        seen.append(body)
        if len(seen) == 1:
            return httpx.Response(
                400,
                json={"error": {"message": "tool_use_failed"}},
            )
        return httpx.Response(
            200,
            json={
                "choices": [
                    {
                        "message": {
                            "content": json.dumps(
                                {
                                    "emotion": "neutral",
                                    "intensity": 0.5,
                                    "reply_ja": "ちゃんと答えるよ。",
                                    "subtitle_vi": "Mình trả lời đàng hoàng đây.",
                                }
                            )
                        }
                    }
                ]
            },
        )

    rt = _FakeToolRuntime(lambda _n, _a: _async_val({"ok": True}))
    clauses: list[tuple[str, str, float]] = []
    async with httpx.AsyncClient(transport=httpx.MockTransport(handler)) as client:
        provider = OpenAICompatibleLLMProvider(
            provider_id="groq",
            api_key="test-key",
            model_id="openai/gpt-oss-20b",
            base_url=GROQ_DEFAULT_BASE_URL,
            client=client,
        )
        turn = await provider.generate_turn(
            prompt="Chào em",
            system_instruction=sys_prompt,
            on_first_clause=lambda c, e, i: clauses.append((c, e, i)),
            tool_runtime=rt,
        )

    assert len(seen) == 2
    assert seen[0].get("stream") is True
    assert "tools" in seen[0]
    assert "json" not in seen[0]["messages"][0]["content"].lower()
    assert "Output ONLY a valid JSON object" not in seen[0]["messages"][0]["content"]
    assert "tools" not in seen[1]
    assert seen[1].get("response_format") == {"type": "json_object"}
    assert turn.text == "ちゃんと答えるよ。"


@pytest.mark.asyncio
async def test_openai_post_tool_round2_streaming_400_falls_back_in_one_call() -> None:
    seen: list[dict[str, Any]] = []

    async def handler(req: httpx.Request) -> httpx.Response:
        body = json.loads(req.content.decode("utf-8"))
        seen.append(body)
        if len(seen) == 1:
            sse = (
                'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"c1","function":{"name":"ping_tool","arguments":"{\\"q\\":\\"ok\\"}"}}]}}]}\n\n'
                "data: [DONE]\n\n"
            )
            return httpx.Response(200, headers={"content-type": "text/event-stream"}, text=sse)
        if len(seen) == 2:
            return httpx.Response(400, json={"error": {"message": "tool_use_failed"}})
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
                                    "reply_ja": "確認できたよ。",
                                    "subtitle_vi": "Mình xác nhận rồi.",
                                }
                            )
                        }
                    }
                ]
            },
        )

    rt = _FakeToolRuntime(lambda _n, _a: _async_val({"ok": True, "state": "on"}))
    clauses: list[tuple[str, str, float]] = []
    async with httpx.AsyncClient(transport=httpx.MockTransport(handler)) as client:
        provider = OpenAICompatibleLLMProvider(
            provider_id="groq",
            api_key="test-key",
            model_id="openai/gpt-oss-20b",
            base_url=GROQ_DEFAULT_BASE_URL,
            client=client,
        )
        turn = await provider.generate_turn(
            prompt="Check state",
            system_instruction="Simple system",
            on_first_clause=lambda c, e, i: clauses.append((c, e, i)),
            tool_runtime=rt,
        )

    assert len(seen) == 3
    assert seen[1].get("stream") is True
    assert "tools" in seen[1]
    assert "tools" not in seen[2]
    assert seen[2].get("response_format") == {"type": "json_object"}
    assert all(m.get("role") != "tool" for m in seen[2]["messages"])
    assert all(not m.get("tool_calls") for m in seen[2]["messages"])
    assert any("[Tool Results]" in str(m.get("content") or "") for m in seen[2]["messages"])
    assert turn.text == "確認できたよ。"


@pytest.mark.asyncio
async def test_gemini_streaming_and_non_streaming_400_with_tools_no_duplicate_call() -> None:
    rt = _FakeToolRuntime(lambda _n, _a: _async_val({"ok": True}))

    # Case A: streaming + thinkingConfig -> exact 2 calls
    stream_calls: list[dict[str, Any]] = []

    async def stream_handler(req: httpx.Request) -> httpx.Response:
        body = json.loads(req.content.decode("utf-8"))
        stream_calls.append(body)
        if len(stream_calls) == 1:
            return httpx.Response(400, json={"error": {"message": "tools rejected"}})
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
                                            "intensity": 0.4,
                                            "reply_ja": "わかった。",
                                            "subtitle_vi": "Hiểu rồi.",
                                        }
                                    )
                                }
                            ]
                        }
                    }
                ]
            },
        )

    clauses: list[tuple[str, str, float]] = []
    async with httpx.AsyncClient(transport=httpx.MockTransport(stream_handler)) as client:
        provider = GeminiLLMProvider(api_key="gem-key", model_id="gemini-2.5-flash", client=client)
        turn_a = await provider.generate_turn(
            prompt="hi",
            system_instruction="sys",
            on_first_clause=lambda c, e, i: clauses.append((c, e, i)),
            tool_runtime=rt,
        )
    assert len(stream_calls) == 2
    assert "tools" in stream_calls[0]
    assert "tools" not in stream_calls[1]
    assert "responseSchema" in stream_calls[1].get("generationConfig", {})
    assert turn_a.text == "わかった。"

    # Case B: non-streaming + thinkingConfig -> exact 2 calls (no allow_thinking=False retry with tools)
    non_stream_calls: list[dict[str, Any]] = []

    async def non_stream_handler(req: httpx.Request) -> httpx.Response:
        body = json.loads(req.content.decode("utf-8"))
        non_stream_calls.append(body)
        if len(non_stream_calls) == 1:
            return httpx.Response(400, json={"error": {"message": "tools rejected"}})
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
                                            "intensity": 0.4,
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

    async with httpx.AsyncClient(transport=httpx.MockTransport(non_stream_handler)) as client:
        provider = GeminiLLMProvider(api_key="gem-key", model_id="gemini-2.5-flash", client=client)
        turn_b = await provider.generate_turn(
            prompt="hi",
            system_instruction="sys",
            tool_runtime=rt,
        )
    assert len(non_stream_calls) == 2
    assert "tools" in non_stream_calls[0]
    assert "tools" not in non_stream_calls[1]
    assert "responseSchema" in non_stream_calls[1].get("generationConfig", {})
    assert turn_b.text == "了解。"


@pytest.mark.asyncio
async def test_get_app_state_scenes_resolves_active_scene_and_compact_wardrobe(
    tmp_path: Path,
) -> None:
    from types import SimpleNamespace

    from app.api.v1.scenes import STAGE_SCENE_PREF_KEY
    from app.storage.repositories import AppSettingRepository
    from app.storage.scene_store import CustomSceneEntry

    db, memory_service, conv_id = await _seed_db(tmp_path)
    custom_scene = CustomSceneEntry(
        scene_id="builtin_rainy_highrise",
        title="Đêm mưa cao tầng",
        kind="video",
        mime_type="video/mp4",
        file_name="rain.mp4",
        luminance=0.25,
        file_size_bytes=1024,
        created_at="2026-12-27T00:00:00Z",
    )
    fake_rig = SimpleNamespace(
        default_outfit="school_uniform",
        outfit_schedule=SimpleNamespace(enabled=True),
        outfits={
            "school_uniform": SimpleNamespace(label="Đồng phục"),
            "casual_night": SimpleNamespace(label="Đồ ngủ đêm"),
        },
    )

    async with db.get_connection() as conn:
        await AppSettingRepository(conn).set(
            STAGE_SCENE_PREF_KEY,
            json.dumps(
                {
                    "preset_scene": "cozy_study",
                    "custom_scene_id": "builtin_rainy_highrise",
                    "live_motion_enabled": True,
                },
                ensure_ascii=False,
            ),
        )

    runtime = CompanionToolRuntime(
        db_manager=db,
        character_id="miku_nakano",
        conversation_id=conv_id,
        turn_id="turn-r3",
        characters_dir=_repo_characters_dir(),
        memory_service=memory_service,
        action_registry=AppActionRegistry(),
        custom_scenes=[custom_scene],
        vn_rig=fake_rig,
        selected_vn_outfit="casual_night",
        initial_outfit_id="school_uniform",
    )
    res_custom = await runtime.execute("get_app_state", {"section": "all"})
    assert res_custom["scenes"]["active_scene"] == {
        "id": "builtin_rainy_highrise",
        "label": "Đêm mưa cao tầng",
        "kind": "video",
        "is_custom": True,
    }
    assert res_custom["scenes"]["active_preset_scene"] == "cozy_study"
    assert res_custom["scenes"]["active_custom_scene_id"] == "builtin_rainy_highrise"

    wardrobe = res_custom["wardrobe"]
    assert wardrobe["initial_outfit_id"] == "school_uniform"
    assert wardrobe["default_outfit_id"] == "school_uniform"
    assert wardrobe["outfits"] == [
        {"id": "school_uniform", "label": "Đồng phục"},
        {"id": "casual_night", "label": "Đồ ngủ đêm"},
    ]
    for item in wardrobe["outfits"]:
        assert set(item.keys()) == {"id", "label"}

    async with db.get_connection() as conn:
        await AppSettingRepository(conn).set(
            STAGE_SCENE_PREF_KEY,
            json.dumps(
                {
                    "preset_scene": "cozy_study",
                    "custom_scene_id": None,
                    "live_motion_enabled": True,
                },
                ensure_ascii=False,
            ),
        )
    res_preset = await runtime.execute("get_app_state", {"section": "scenes"})
    assert res_preset["scenes"]["active_scene"] == {
        "id": "cozy_study",
        "label": "Phòng học ấm",
        "kind": "preset",
        "is_custom": False,
    }


def test_post_tool_fallback_preserves_full_tool_result_up_to_limit() -> None:
    from app.core.tool_runtime import MAX_TOOL_RESULT_CHARS
    from app.providers.gemini_llm import _flatten_gemini_tool_history
    from app.providers.openai_compatible_llm import (
        _flatten_tool_history_for_non_tool_fallback,
    )

    medium_payload = {
        "wardrobe": {"padding": "x" * 1700},
        "tail_marker": "active_scene_preserved",
    }
    medium_json = json.dumps(medium_payload, ensure_ascii=False)
    assert 1700 < len(medium_json) < MAX_TOOL_RESULT_CHARS

    # OpenAI-compatible flatten preserves full ~1.8k result (not cut at 800)
    oai_msgs: list[dict[str, Any]] = [
        {"role": "system", "content": "sys"},
        {"role": "user", "content": "Check state"},
        {"role": "assistant", "content": None, "tool_calls": [{"id": "c1", "type": "function"}]},
        {"role": "tool", "tool_call_id": "c1", "content": medium_json},
    ]
    oai_flat = _flatten_tool_history_for_non_tool_fallback(oai_msgs)
    oai_user_content = str(oai_flat[-1]["content"])
    assert "active_scene_preserved" in oai_user_content
    oai_results_section = oai_user_content.split("[Tool Results]\n", 1)[1].split("\n\nReply", 1)[0]
    assert len(oai_results_section) <= MAX_TOOL_RESULT_CHARS

    # Gemini flatten preserves full ~1.8k result (not cut at 800)
    gem_contents: list[dict[str, Any]] = [
        {"role": "user", "parts": [{"text": "Check state"}]},
        {"role": "model", "parts": [{"functionCall": {"name": "get_app_state", "args": {"section": "all"}}}]},
        {"role": "user", "parts": [{"functionResponse": {"name": "get_app_state", "response": medium_payload}}]},
    ]
    gem_flat = _flatten_gemini_tool_history(gem_contents)
    gem_text = "\n".join(str(p.get("text") or "") for p in gem_flat[-1]["parts"])
    assert "active_scene_preserved" in gem_text
    gem_results_section = gem_text.split("[Tool Results]\n", 1)[1]
    assert len(gem_results_section) <= MAX_TOOL_RESULT_CHARS

    # Oversized payload (> MAX_TOOL_RESULT_CHARS) is still strictly capped
    huge_payload = {"blob": "y" * (MAX_TOOL_RESULT_CHARS + 1000)}
    huge_json = json.dumps(huge_payload, ensure_ascii=False)
    oai_huge_flat = _flatten_tool_history_for_non_tool_fallback(
        [
            {"role": "user", "content": "big"},
            {"role": "tool", "tool_call_id": "c2", "content": huge_json},
        ]
    )
    oai_huge_section = str(oai_huge_flat[-1]["content"]).split("[Tool Results]\n", 1)[1].split("\n\nReply", 1)[0]
    assert len(oai_huge_section) <= MAX_TOOL_RESULT_CHARS


# ---------------------------------------------------------------------------
# 9. PR #101 Round 5 regression tests (Tooling clarity, recovery, topic & meta-addressing)
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_manage_memory_not_found_returns_active_memories_and_respects_pause(
    tmp_path: Path,
) -> None:
    db, memory_service, conv_id = await _seed_db(tmp_path)
    m_onion = await memory_service.create_manual_memory(
        character_id="miku_nakano",
        memory_type="preference",
        content="Anh không ăn được hành",
        importance=0.85,
    )
    await memory_service.create_manual_memory(
        character_id="miku_nakano",
        memory_type="goal",
        content="Ôn thi AWS",
        importance=0.9,
    )
    runtime = _build_runtime(db, memory_service, conv_id)

    # Translated Japanese query misses, returns active_memories + hint for retry
    miss = await runtime.execute("manage_memory", {"operation": "delete", "query": "negi"})
    assert miss["ok"] is False
    assert miss["error"] == "not_found"
    assert isinstance(miss.get("hint"), str) and miss["hint"]
    active_ids = {item["id"] for item in miss["active_memories"]}
    assert m_onion.id in active_ids
    assert len(miss["active_memories"]) == 2

    # Retry with exact memory_id deletes it for real
    deleted = await runtime.execute("manage_memory", {"operation": "delete", "memory_id": m_onion.id})
    assert deleted["ok"] is True
    assert deleted["deleted_id"] == m_onion.id
    remaining = await memory_service.list_memories("miku_nakano", status="active")
    assert all(r.id != m_onion.id for r in remaining)

    # Paused memory must NOT leak active_memories on not_found
    await memory_service.set_memory_enabled("miku_nakano", False)
    paused_miss = await runtime.execute("manage_memory", {"operation": "delete", "query": "missing"})
    assert paused_miss["ok"] is False
    assert paused_miss["error"] == "not_found"
    assert paused_miss["active_memories"] == []


def test_prompt_composer_tools_and_addressing_meta_rules_no_json_token() -> None:
    from app.domain.addressing import UserAddressingProfile

    persona = PromptComposer.load_persona(_repo_characters_dir() / "miku_nakano")
    addr = UserAddressingProfile(
        user_name="Khánh",
        user_pronoun="vua",
        assistant_pronoun="em",
        ja_honorific="auto",
    )
    prompt = PromptComposer.build_system_instruction(
        persona,
        addressing=addr,
        tools_enabled=True,
    )
    assert "json" not in prompt.lower()
    assert "get_app_state(section='journey')" in prompt
    assert "search_memories()" in prompt
    assert "manage_memory" in prompt
    assert "vua" in prompt
    assert "em" in prompt
    assert "あなた" in prompt
    assert "君" in prompt


@pytest.mark.asyncio
async def test_salience_extractor_rejects_two_char_bare_topic() -> None:
    from app.memory.salience_extractor import SelectiveSalienceMemoryExtractor

    async def fake_caller(_sys: str, _usr: str) -> dict[str, Any]:
        return {
            "memories": [
                {
                    "memory_type": "preference",
                    "memory_key": "food_onion",
                    "content": "Không ăn được hành",
                    "topic": "ăn",
                    "importance": 0.9,
                    "confidence": 0.9,
                },
                {
                    "memory_type": "goal",
                    "memory_key": "aws_exam",
                    "content": "Đang ôn thi chứng chỉ AWS",
                    "topic": "AWS",
                    "importance": 0.9,
                    "confidence": 0.9,
                },
            ]
        }

    extractor = SelectiveSalienceMemoryExtractor(llm_caller=fake_caller)
    results = await extractor.extract_salient(
        character_id="miku_nakano",
        user_text="Mình không ăn được hành và đang ôn thi chứng chỉ AWS.",
    )
    by_key = {r.memory_key: r for r in results}
    assert by_key["food_onion"].topic is None
    assert by_key["aws_exam"].topic == "AWS"
