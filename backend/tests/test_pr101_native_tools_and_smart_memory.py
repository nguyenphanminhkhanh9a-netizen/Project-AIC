"""PR #101 retained tests: Smart Memory search/pagination/tie-break, companion_days, salience topic & bilingual context."""

from __future__ import annotations

from datetime import UTC, datetime, timedelta
from pathlib import Path
from typing import Any

import pytest
from fastapi.testclient import TestClient

from app.core.config import settings
from app.main import create_app
from app.memory.extractor import ExtractedMemory
from app.memory.salience_extractor import SelectiveSalienceMemoryExtractor
from app.memory.service import MemoryService
from app.orchestrator.prompt_composer import PromptComposer
from app.storage.database import DatabaseManager
from app.storage.migrations import run_migrations
from app.storage.repositories import (
    CharacterRecord,
    CharacterRepository,
    ConversationRecord,
    ConversationRepository,
    MessageRecord,
    MessageRepository,
)


async def _seed_db(tmp_path: Path) -> tuple[DatabaseManager, MemoryService, str]:
    db_path = tmp_path / "pr101_retained.db"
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
                title="PR101 Retained",
            )
        )
    return db, MemoryService(db_manager=db), conv.id


@pytest.mark.asyncio
async def test_search_memories_vietnamese_filters_pagination_and_tie_break(
    tmp_path: Path,
) -> None:
    db, memory_service, _conv_id = await _seed_db(tmp_path)
    older = await memory_service.create_manual_memory(
        character_id="miku_nakano",
        memory_type="preference",
        content="Thích uống trà matcha nóng buổi sáng (cũ)",
        importance=0.9,
    )
    newer = await memory_service.create_manual_memory(
        character_id="miku_nakano",
        memory_type="preference",
        content="Thích uống trà matcha nóng buổi sáng (mới)",
        importance=0.9,
    )
    await memory_service.create_manual_memory(
        character_id="miku_nakano",
        memory_type="goal",
        content="Ôn thi chứng chỉ AWS tháng tới",
        importance=0.8,
    )
    m_old = await memory_service.create_manual_memory(
        character_id="miku_nakano",
        memory_type="routine",
        content="Thường đi chạy bộ lúc 6 giờ",
        importance=0.4,
    )
    old_5d = (datetime.now(UTC) - timedelta(days=5)).isoformat()
    new_1h = (datetime.now(UTC) - timedelta(hours=1)).isoformat()
    old_40d = (datetime.now(UTC) - timedelta(days=40)).isoformat()
    async with db.get_connection() as conn:
        await conn.execute(
            "UPDATE memories SET updated_at = ? WHERE id = ?",
            (old_5d, older.id),
        )
        await conn.execute(
            "UPDATE memories SET updated_at = ? WHERE id = ?",
            (new_1h, newer.id),
        )
        await conn.execute(
            "UPDATE memories SET created_at = ?, updated_at = ? WHERE id = ?",
            (old_40d, old_40d, m_old.id),
        )
        await conn.commit()

    # Diacritic-insensitive search + newest-first tie-break
    r_query = await memory_service.search_memories("miku_nakano", query="tra matcha nong")
    assert r_query["total_matching"] == 2
    assert r_query["items"][0]["id"] == newer.id
    assert r_query["items"][1]["id"] == older.id

    # Type + importance filter
    r_goal = await memory_service.search_memories(
        "miku_nakano",
        memory_type="goal",
        min_importance=0.75,
    )
    assert r_goal["total_matching"] == 1
    assert "AWS" in r_goal["items"][0]["content"]

    # days_ago filter excludes 40-day-old memory
    r_recent = await memory_service.search_memories("miku_nakano", days_ago=7)
    assert r_recent["total_matching"] == 3
    assert r_recent["total_active"] == 4
    assert r_recent["counts_by_type"]["preference"] == 2
    assert r_recent["counts_by_type"]["goal"] == 1
    assert r_recent["counts_by_type"]["routine"] == 1

    # Pagination
    r_page = await memory_service.search_memories("miku_nakano", limit=1, offset=0)
    assert len(r_page["items"]) == 1
    assert r_page["has_more"] is True
    assert r_page["remaining_count"] == 3

    # Paused memory hides results
    await memory_service.set_memory_enabled("miku_nakano", False)
    r_disabled = await memory_service.search_memories("miku_nakano", query="matcha")
    assert r_disabled["items"] == []
    assert r_disabled["memory_enabled"] is False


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

    days = await mem_service.compute_companion_days("miku_nakano")
    assert days >= 10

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
        assert body["relationship_profile"]["companion_days"] == days
        assert "Trà ô long" in body["relationship_profile"]["preferred_topics"]
        assert not any("sk-" in t for t in body["relationship_profile"]["preferred_topics"])


@pytest.mark.asyncio
async def test_salience_extractor_rejects_two_char_bare_topic() -> None:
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
