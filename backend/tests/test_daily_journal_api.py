"""Tests for GET /api/v1/conversations/journal (Daily Journal merged across sessions)."""

from __future__ import annotations

from pathlib import Path

import pytest
from fastapi.testclient import TestClient

from app.core import config as app_config
from app.main import create_app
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


@pytest.mark.asyncio
async def test_journal_merges_multiple_sessions_and_isolates_characters(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    db_path = tmp_path / "journal_test.db"
    monkeypatch.setattr(app_config.settings, "database_path", str(db_path))
    monkeypatch.setattr(app_config.settings, "custom_characters_dir", str(tmp_path / "custom"))
    monkeypatch.setattr(app_config.settings, "session_token", "test-journal-token")

    db = DatabaseManager(str(db_path))
    async with db.get_connection() as conn:
        await run_migrations(conn)
        char_repo = CharacterRepository(conn)
        await char_repo.create(
            CharacterRecord(
                id="miku_nakano",
                display_name="Nakano Miku",
                pack_version="1.0",
                config_path="characters/miku_nakano",
            )
        )
        await char_repo.create(
            CharacterRecord(
                id="sora_kurosaki",
                display_name="Sora Kurosaki",
                pack_version="1.0",
                config_path="characters/sora_kurosaki",
            )
        )

        conv_repo = ConversationRepository(conn)
        await conv_repo.create(
            ConversationRecord(id="miku-conv-1", character_id="miku_nakano", title="Sáng")
        )
        await conv_repo.create(
            ConversationRecord(id="miku-conv-2", character_id="miku_nakano", title="Tối")
        )
        await conv_repo.create(
            ConversationRecord(id="sora-conv-1", character_id="sora_kurosaki", title="Sora")
        )

        msg_repo = MessageRepository(conn)
        await msg_repo.create(
            MessageRecord(
                id="m1",
                conversation_id="miku-conv-1",
                role="user",
                text="Chào Miku buổi sáng!",
                locale="vi-VN",
                created_at="2026-12-09T08:00:00+00:00",
            )
        )
        await msg_repo.create(
            MessageRecord(
                id="m2",
                conversation_id="miku-conv-2",
                role="assistant",
                text="こんばんは！",
                locale="ja-JP",
                metadata_json={"subtitle_vi": "Chào buổi tối!", "emotion": "happy"},
                created_at="2026-12-10T12:00:00+00:00",
            )
        )
        await msg_repo.create(
            MessageRecord(
                id="s1",
                conversation_id="sora-conv-1",
                role="assistant",
                text="こんにちは、蒼です。",
                locale="ja-JP",
                metadata_json={"subtitle_vi": "Chào bạn, mình là Sora.", "emotion": "neutral"},
                created_at="2026-12-10T09:00:00+00:00",
            )
        )

    app = create_app()
    app.state.db_manager = db
    with TestClient(app) as client:
        unauth = client.get("/api/v1/conversations/journal?character_id=miku_nakano")
        assert unauth.status_code == 401

        bad_id = client.get(
            "/api/v1/conversations/journal?character_id=..bad",
            headers={"X-AIC-Session-Token": "test-journal-token"},
        )
        assert bad_id.status_code == 400

        miku_res = client.get(
            "/api/v1/conversations/journal?character_id=miku_nakano",
            headers={"X-AIC-Session-Token": "test-journal-token"},
        )
        assert miku_res.status_code == 200
        miku_body = miku_res.json()
        assert miku_body["character_id"] == "miku_nakano"
        assert miku_body["total"] == 2
        assert miku_body["conversation_count"] == 2
        assert [m["id"] for m in miku_body["messages"]] == ["m1", "m2"]

        sora_res = client.get(
            "/api/v1/conversations/journal?character_id=sora_kurosaki",
            headers={"X-AIC-Session-Token": "test-journal-token"},
        )
        assert sora_res.status_code == 200
        sora_body = sora_res.json()
        assert sora_body["character_id"] == "sora_kurosaki"
        assert sora_body["total"] == 1
        assert sora_body["conversation_count"] == 1
        assert [m["id"] for m in sora_body["messages"]] == ["s1"]
