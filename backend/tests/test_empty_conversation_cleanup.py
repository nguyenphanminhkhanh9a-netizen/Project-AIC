"""Tests for DELETE /api/v1/conversations/empty and zero-message cleanup."""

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
async def test_delete_empty_conversations_preserves_non_empty_and_excluded(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    db_path = tmp_path / "empty_cleanup.db"
    monkeypatch.setattr(app_config.settings, "database_path", str(db_path))
    monkeypatch.setattr(app_config.settings, "custom_characters_dir", str(tmp_path / "custom"))
    monkeypatch.setattr(app_config.settings, "session_token", "test-cleanup-token")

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
            ConversationRecord(id="miku-empty-1", character_id="miku_nakano", title="Nháp 1")
        )
        await conv_repo.create(
            ConversationRecord(id="miku-empty-excluded", character_id="miku_nakano", title="Đang mở")
        )
        await conv_repo.create(
            ConversationRecord(id="miku-has-msg", character_id="miku_nakano", title="Có tin nhắn")
        )
        await conv_repo.create(
            ConversationRecord(id="sora-empty-1", character_id="sora_kurosaki", title="Sora nháp")
        )

        msg_repo = MessageRepository(conn)
        await msg_repo.create(
            MessageRecord(
                id="msg-1",
                conversation_id="miku-has-msg",
                role="user",
                text="Xin chào Miku",
                locale="vi-VN",
            )
        )

    app = create_app()
    app.state.db_manager = db
    headers = {"X-AIC-Session-Token": "test-cleanup-token"}
    with TestClient(app) as client:
        # 1. Requires session token
        unauth_res = client.delete("/api/v1/conversations/empty")
        assert unauth_res.status_code == 401

        # 2. Invalid character_id rejected
        bad_res = client.delete(
            "/api/v1/conversations/empty?character_id=../bad",
            headers=headers,
        )
        assert bad_res.status_code == 400

        # 3. Cleanup only miku_nakano empty conversations, excluding miku-empty-excluded
        res = client.delete(
            "/api/v1/conversations/empty?character_id=miku_nakano&exclude_conversation_id=miku-empty-excluded",
            headers=headers,
        )
        assert res.status_code == 200
        assert res.json() == {"deleted_count": 1}

        # Verify miku-empty-1 is deleted, while excluded, non-empty, and Sora's empty remain
        miku_list = client.get("/api/v1/conversations?character_id=miku_nakano", headers=headers)
        assert miku_list.status_code == 200
        miku_ids = {item["id"] for item in miku_list.json()["conversations"]}
        assert miku_ids == {"miku-empty-excluded", "miku-has-msg"}

        sora_list = client.get("/api/v1/conversations?character_id=sora_kurosaki", headers=headers)
        assert sora_list.status_code == 200
        sora_ids = {item["id"] for item in sora_list.json()["conversations"]}
        assert sora_ids == {"sora-empty-1"}
