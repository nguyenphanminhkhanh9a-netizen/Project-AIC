"""Unit tests for SQLite database connection, migrations, and repositories.

Verifies acceptance criteria for Milestone M0 / Task 0.3.
"""

from __future__ import annotations

import sqlite3
import tempfile
from collections.abc import AsyncIterator
from pathlib import Path
from uuid import uuid4

import aiosqlite
import pytest

from app.storage.database import DatabaseManager
from app.storage.migrations import (
    ensure_migrations_table,
    get_applied_versions,
    get_current_version,
    run_migrations,
)
from app.storage.repositories import (
    CharacterRecord,
    CharacterRepository,
    ConversationRecord,
    ConversationRepository,
    MemoryChangeLogRecord,
    MemoryChangeLogRepository,
    MemoryRecord,
    MemoryRepository,
    MessageRecord,
    MessageRepository,
    ProactiveEventRecord,
    ProactiveEventRepository,
    ProactiveRuleRecord,
    ProactiveRuleRepository,
    RelationshipProfileRecord,
    RelationshipProfileRepository,
    ReminderRecord,
    ReminderRepository,
)


@pytest.fixture
async def memory_db() -> DatabaseManager:
    """Fixture providing an isolated in-memory DatabaseManager."""
    return DatabaseManager(db_path=":memory:")


@pytest.fixture
async def migrated_db(memory_db: DatabaseManager) -> AsyncIterator[aiosqlite.Connection]:
    """Fixture providing an active in-memory connection with migrations pre-applied."""
    conn = await memory_db.connect()
    await run_migrations(conn)
    yield conn
    await conn.close()


class TestDatabaseManager:
    """Tests for DatabaseManager connection, pragmas, and transaction semantics."""

    async def test_in_memory_connection_pragmas(self, memory_db: DatabaseManager) -> None:
        assert memory_db.is_memory is True
        async with memory_db.get_connection() as conn:
            cursor = await conn.execute("PRAGMA foreign_keys;")
            row = await cursor.fetchone()
            assert row is not None
            assert row[0] == 1  # foreign keys must be ON

    async def test_filesystem_path_connection(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            db_path = str(Path(tmpdir) / "nested" / "test.db")
            db = DatabaseManager(db_path=db_path)
            assert db.is_memory is False

            async with db.get_connection() as conn:
                cursor = await conn.execute("PRAGMA journal_mode;")
                row = await cursor.fetchone()
                assert row is not None
                assert row[0].lower() == "wal"

            assert Path(db_path).exists()

    async def test_transaction_commit(self, memory_db: DatabaseManager) -> None:
        async with memory_db.get_connection() as conn:
            await conn.execute("CREATE TABLE test_tx (id INT PRIMARY KEY, val TEXT);")
            await conn.commit()

            # Insert inside successful transaction
            await conn.execute("INSERT INTO test_tx (id, val) VALUES (?, ?);", (1, "committed"))
            await conn.commit()

            cursor = await conn.execute("SELECT val FROM test_tx WHERE id = 1;")
            row = await cursor.fetchone()
            assert row is not None
            assert row[0] == "committed"

    async def test_transaction_rollback_on_error(self, memory_db: DatabaseManager) -> None:
        # Pre-create table
        conn = await memory_db.connect()
        await conn.execute("CREATE TABLE test_rollback (id INT PRIMARY KEY, val TEXT);")
        await conn.commit()

        # Attempt to insert, then simulate error inside transaction
        try:
            async with conn:
                await conn.execute("INSERT INTO test_rollback (id, val) VALUES (?, ?);", (1, "temp"))
                raise RuntimeError("Simulated failure to trigger rollback")
        except RuntimeError:
            pass

        cursor = await conn.execute("SELECT COUNT(*) FROM test_rollback;")
        row = await cursor.fetchone()
        assert row is not None
        assert row[0] == 0
        await conn.close()


class TestMigrations:
    """Tests for schema migration execution and idempotency."""

    async def test_migrations_table_created(self, memory_db: DatabaseManager) -> None:
        async with memory_db.get_connection() as conn:
            await ensure_migrations_table(conn)
            cursor = await conn.execute(
                "SELECT name FROM sqlite_master WHERE type='table' AND name='schema_migrations';"
            )
            row = await cursor.fetchone()
            assert row is not None
            assert row[0] == "schema_migrations"

    async def test_run_migrations_creates_tables(self, memory_db: DatabaseManager) -> None:
        async with memory_db.get_connection() as conn:
            version = await run_migrations(conn)
            assert version == 9
            assert await get_current_version(conn) == 9

            cursor = await conn.execute(
                """
                SELECT name FROM sqlite_master
                WHERE type='table' AND name IN (
                    'characters',
                    'conversations',
                    'messages',
                    'provider_profiles',
                    'memories',
                    'memory_change_log',
                    'relationship_profiles',
                    'proactive_rules',
                    'reminders',
                    'proactive_events',
                    'app_settings'
                );
                """
            )
            rows = await cursor.fetchall()
            table_names = {r[0] for r in rows}
            assert table_names == {
                "characters",
                "conversations",
                "messages",
                "provider_profiles",
                "memories",
                "memory_change_log",
                "relationship_profiles",
                "proactive_rules",
                "reminders",
                "proactive_events",
                "app_settings",
            }

    async def test_run_migrations_is_idempotent(self, memory_db: DatabaseManager) -> None:
        async with memory_db.get_connection() as conn:
            v1 = await run_migrations(conn)
            v2 = await run_migrations(conn)
            v3 = await run_migrations(conn)
            assert v1 == 9
            assert v2 == 9
            assert v3 == 9

            versions = await get_applied_versions(conn)
            assert versions == {1, 2, 3, 4, 5, 6, 7, 8, 9}

    async def test_migration_v7_onnx_prosody_auto_mode_and_corrupt_json(
        self, memory_db: DatabaseManager
    ) -> None:
        from app.storage.migrations import MIGRATIONS, ensure_migrations_table

        async with memory_db.get_connection() as conn:
            await ensure_migrations_table(conn)
            for version, name, step in MIGRATIONS:
                if version <= 6:
                    assert isinstance(step, str)
                    await conn.executescript(step)
                    await conn.execute(
                        "INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?);",
                        (version, name, "2026-12-17T00:00:00Z"),
                    )
            await conn.commit()

            # Insert 3 ONNX TTS rows: legacy defaults, custom user numbers, and corrupt JSON
            await conn.execute(
                """
                INSERT INTO provider_profiles (
                    profile_id, capability, provider, model_id, access_mode,
                    credential_ref, base_url, status, disclosure_accepted,
                    extra_config_json, created_at, updated_at
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                """,
                (
                    "tts_onnx_default",
                    "tts",
                    "onnx_sbv2",
                    "style-bert-vits2-onnx",
                    "local",
                    "byok:onnx_sbv2:tts_onnx_default",
                    "local://onnx-sbv2",
                    "configured",
                    1,
                    '{"tts_enabled": true, "length_scale": 1, "sdp_ratio": 0.2, "noise_scale": 0.6, "noise_scale_w": 0.82}',
                    "2026-12-17T00:00:00Z",
                    "2026-12-17T00:00:00Z",
                ),
            )
            await conn.execute(
                """
                INSERT INTO provider_profiles (
                    profile_id, capability, provider, model_id, access_mode,
                    credential_ref, base_url, status, disclosure_accepted,
                    extra_config_json, created_at, updated_at
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                """,
                (
                    "tts_onnx_custom",
                    "tts",
                    "onnx_sbv2",
                    "style-bert-vits2-onnx",
                    "local",
                    "byok:onnx_sbv2:tts_onnx_custom",
                    "local://onnx-sbv2",
                    "configured",
                    1,
                    '{"tts_enabled": true, "length_scale": 1.15, "sdp_ratio": 0.35}',
                    "2026-12-17T00:00:00Z",
                    "2026-12-17T00:00:00Z",
                ),
            )
            await conn.execute(
                """
                INSERT INTO provider_profiles (
                    profile_id, capability, provider, model_id, access_mode,
                    credential_ref, base_url, status, disclosure_accepted,
                    extra_config_json, created_at, updated_at
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                """,
                (
                    "tts_onnx_corrupt",
                    "tts",
                    "onnx_sbv2",
                    "style-bert-vits2-onnx",
                    "local",
                    "byok:onnx_sbv2:tts_onnx_corrupt",
                    "local://onnx-sbv2",
                    "configured",
                    1,
                    "{not-valid-json",
                    "2026-12-17T00:00:00Z",
                    "2026-12-17T00:00:00Z",
                ),
            )
            await conn.commit()

            v = await run_migrations(conn)
            assert v == 9
            # Idempotent re-run
            assert await run_migrations(conn) == 9

            import json as _json

            cur = await conn.execute(
                "SELECT profile_id, extra_config_json FROM provider_profiles ORDER BY profile_id ASC;"
            )
            rows = {r[0]: r[1] for r in await cur.fetchall()}

            auto_extra = _json.loads(rows["tts_onnx_default"])
            assert auto_extra["prosody_mode"] == "auto"
            assert auto_extra["tts_enabled"] is True
            for k in ("length_scale", "sdp_ratio", "noise_scale", "noise_scale_w"):
                assert k not in auto_extra

            custom_extra = _json.loads(rows["tts_onnx_custom"])
            assert custom_extra["prosody_mode"] == "custom"
            assert custom_extra["length_scale"] == pytest.approx(1.15)
            assert custom_extra["sdp_ratio"] == pytest.approx(0.35)

            assert rows["tts_onnx_corrupt"] == "{not-valid-json"

    async def test_migration_v8_removes_legacy_tts_preserves_onnx_llm_stt_and_data(
        self, memory_db: DatabaseManager
    ) -> None:
        from app.storage.migrations import MIGRATIONS, ensure_migrations_table

        async with memory_db.get_connection() as conn:
            await ensure_migrations_table(conn)
            for version, name, step in MIGRATIONS:
                if version <= 7:
                    if isinstance(step, str):
                        await conn.executescript(step)
                    else:
                        await step(conn)
                    await conn.execute(
                        "INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?);",
                        (version, name, "2026-12-18T00:00:00Z"),
                    )
            await conn.commit()

            seed_profiles = [
                (
                    "tts_local_default",
                    "tts",
                    "gpt_sovits",
                    "gpt-sovits-v2",
                    "local",
                    "project-aic:local:gpt_sovits:tts_local_default",
                    "http://127.0.0.1:9880",
                    "configured",
                    1,
                    '{"tts_enabled": true}',
                ),
                (
                    "tts_byok_default",
                    "tts",
                    "openai_tts",
                    "gpt-4o-mini-tts",
                    "byok_direct",
                    "project-aic:byok:openai_tts:tts_byok_default",
                    "https://api.openai.com",
                    "configured",
                    1,
                    '{"tts_enabled": false}',
                ),
                (
                    "tts_fish_legacy",
                    "tts",
                    "fish_audio",
                    "speech-1.5",
                    "byok_direct",
                    "project-aic:byok:fish_audio:tts_fish_legacy",
                    "https://api.fish.audio",
                    "configured",
                    1,
                    "{}",
                ),
                (
                    "tts_gemini_legacy",
                    "tts",
                    "gemini_tts",
                    "gemini-2.5-flash-preview-tts",
                    "byok_direct",
                    "project-aic:byok:gemini_tts:tts_gemini_legacy",
                    "https://generativelanguage.googleapis.com",
                    "configured",
                    1,
                    "{}",
                ),
                (
                    "tts_onnx_default",
                    "tts",
                    "onnx_sbv2",
                    "style-bert-vits2-onnx",
                    "local",
                    "byok:onnx_sbv2:tts_onnx_default",
                    "local://onnx-sbv2",
                    "configured",
                    1,
                    '{"tts_enabled": true, "prosody_mode": "auto"}',
                ),
                (
                    "llm_groq_default",
                    "llm",
                    "groq",
                    "llama-3.3-70b-versatile",
                    "byok_direct",
                    "project-aic:byok:groq:llm_groq_default",
                    "https://api.groq.com/openai/v1",
                    "configured",
                    1,
                    '{"llm_active": true}',
                ),
                (
                    "stt_local_default",
                    "stt",
                    "faster_whisper",
                    "small",
                    "local",
                    "project-aic:local:faster_whisper:stt_local_default",
                    "local://faster-whisper",
                    "configured",
                    1,
                    '{"stt_active": true}',
                ),
            ]
            for row in seed_profiles:
                await conn.execute(
                    """
                    INSERT INTO provider_profiles (
                        profile_id, capability, provider, model_id, access_mode,
                        credential_ref, base_url, status, disclosure_accepted,
                        extra_config_json, created_at, updated_at
                    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, '2026-12-18T00:00:00Z', '2026-12-18T00:00:00Z')
                    """,
                    row,
                )

            # Seed conversation, message, and memory to guarantee non-TTS data is untouched
            await conn.execute(
                """
                INSERT INTO characters (id, display_name, created_at)
                VALUES ('miku_nakano', 'Nakano Miku', '2026-12-18T00:00:00Z')
                """
            )
            await conn.execute(
                """
                INSERT INTO conversations (id, character_id, title, created_at, updated_at)
                VALUES ('conv-v8', 'miku_nakano', 'Test V8', '2026-12-18T00:00:00Z', '2026-12-18T00:00:00Z')
                """
            )
            await conn.execute(
                """
                INSERT INTO messages (id, conversation_id, role, text, created_at)
                VALUES ('msg-v8', 'conv-v8', 'user', 'Xin chào Miku', '2026-12-18T00:00:00Z')
                """
            )
            await conn.execute(
                """
                INSERT INTO memories (
                    id, character_id, memory_type, memory_key, content, confidence,
                    importance, created_at, updated_at
                ) VALUES (
                    'mem-v8', 'miku_nakano', 'preference', 'drink_favorite', 'Thích matcha',
                    0.9, 0.8, '2026-12-18T00:00:00Z', '2026-12-18T00:00:00Z'
                )
                """
            )
            await conn.commit()

            assert await run_migrations(conn) == 9
            assert await run_migrations(conn) == 9

            cur = await conn.execute("SELECT profile_id FROM provider_profiles ORDER BY profile_id ASC;")
            remaining_ids = {r[0] for r in await cur.fetchall()}
            assert remaining_ids == {
                "llm_groq_default",
                "stt_local_default",
                "tts_onnx_default",
            }

            msg_cur = await conn.execute("SELECT COUNT(*) FROM messages WHERE id = 'msg-v8';")
            msg_row = await msg_cur.fetchone()
            assert msg_row is not None and msg_row[0] == 1

            mem_cur = await conn.execute("SELECT COUNT(*) FROM memories WHERE id = 'mem-v8';")
            mem_row = await mem_cur.fetchone()
            assert mem_row is not None and mem_row[0] == 1


class TestRepositoriesCRUD:
    """Tests for Character, Conversation, and Message CRUD operations."""

    async def test_character_crud(self, migrated_db: aiosqlite.Connection) -> None:
        repo = CharacterRepository(migrated_db)

        # Create
        char = CharacterRecord(
            id="char_ayumi",
            display_name="Ayumi",
            pack_version="1.0.0",
            config_path="characters/ayumi/manifest.yaml",
        )
        await repo.create(char)

        # Get
        fetched = await repo.get("char_ayumi")
        assert fetched is not None
        assert fetched.id == "char_ayumi"
        assert fetched.display_name == "Ayumi"
        assert fetched.pack_version == "1.0.0"

        # List
        all_chars = await repo.list_all()
        assert len(all_chars) == 1
        assert all_chars[0].id == "char_ayumi"

        # Delete
        deleted = await repo.delete("char_ayumi")
        assert deleted is True
        assert await repo.get("char_ayumi") is None

    async def test_conversation_crud_and_foreign_key(
        self, migrated_db: aiosqlite.Connection
    ) -> None:
        char_repo = CharacterRepository(migrated_db)
        conv_repo = ConversationRepository(migrated_db)

        # FK violation when character does not exist
        invalid_conv = ConversationRecord(
            id=str(uuid4()),
            character_id="non_existent_char",
            title="Chat without character",
        )
        with pytest.raises(sqlite3.IntegrityError):
            await conv_repo.create(invalid_conv)

        # Create valid character first
        await char_repo.create(CharacterRecord(id="char_01", display_name="Aoi"))

        # Create valid conversation
        conv_id = str(uuid4())
        conv = ConversationRecord(
            id=conv_id,
            character_id="char_01",
            title="Evening Chat",
            status="active",
        )
        await conv_repo.create(conv)

        # Get conversation
        fetched = await conv_repo.get(conv_id)
        assert fetched is not None
        assert fetched.title == "Evening Chat"
        assert fetched.status == "active"

        # Update status
        updated = await conv_repo.update_status(conv_id, "archived")
        assert updated is not None
        assert updated.status == "archived"

        # Update title
        updated_title = await conv_repo.update_title(conv_id, "Study Session")
        assert updated_title is not None
        assert updated_title.title == "Study Session"

        # List conversations
        convs = await conv_repo.list_conversations(character_id="char_01")
        assert len(convs) == 1
        assert convs[0].id == conv_id

        # Delete conversation
        deleted = await conv_repo.delete(conv_id)
        assert deleted is True
        assert await conv_repo.get(conv_id) is None

    async def test_message_crud_with_json_metadata(
        self, migrated_db: aiosqlite.Connection
    ) -> None:
        char_repo = CharacterRepository(migrated_db)
        conv_repo = ConversationRepository(migrated_db)
        msg_repo = MessageRepository(migrated_db)

        # Setup character & conversation
        await char_repo.create(CharacterRecord(id="char_02", display_name="Sakura"))
        conv_id = str(uuid4())
        await conv_repo.create(ConversationRecord(id=conv_id, character_id="char_02"))

        # User message
        msg1_id = str(uuid4())
        msg1 = MessageRecord(
            id=msg1_id,
            conversation_id=conv_id,
            role="user",
            text="こんにちは！元気？",
            locale="ja-JP",
            metadata_json={"source": "keyboard_input"},
        )
        await msg_repo.create(msg1)

        # Assistant message with rich subtitle & emotion metadata
        msg2_id = str(uuid4())
        msg2 = MessageRecord(
            id=msg2_id,
            conversation_id=conv_id,
            role="assistant",
            text="うん、元気だよ！今日もよろしくね。",
            locale="ja-JP",
            metadata_json={
                "turn_id": "turn_123",
                "subtitles": {"vi-VN": "Ừ, mình khỏe lắm! Hôm nay cùng cố gắng nhé."},
                "emotion": {"label": "happy", "intensity": 0.8},
                "tts": {"voice_profile_id": "sakura_ja", "enabled": True},
            },
        )
        await msg_repo.create(msg2)

        # Fetch single message
        fetched_msg2 = await msg_repo.get(msg2_id)
        assert fetched_msg2 is not None
        assert fetched_msg2.text == "うん、元気だよ！今日もよろしくね。"
        assert fetched_msg2.metadata_json["turn_id"] == "turn_123"
        assert fetched_msg2.metadata_json["subtitles"]["vi-VN"] == (
            "Ừ, mình khỏe lắm! Hôm nay cùng cố gắng nhé."
        )
        assert fetched_msg2.metadata_json["emotion"]["label"] == "happy"

        # List conversation messages in order
        messages = await msg_repo.list_by_conversation(conv_id)
        assert len(messages) == 2
        assert messages[0].id == msg1_id
        assert messages[1].id == msg2_id

        # Total count
        total_count = await msg_repo.count_by_conversation(conv_id)
        assert total_count == 2

        # Delete single message
        deleted = await msg_repo.delete(msg1_id)
        assert deleted is True
        assert await msg_repo.get(msg1_id) is None
        assert await msg_repo.count_by_conversation(conv_id) == 1

    async def test_cascade_delete_conversation_removes_messages(
        self, migrated_db: aiosqlite.Connection
    ) -> None:
        char_repo = CharacterRepository(migrated_db)
        conv_repo = ConversationRepository(migrated_db)
        msg_repo = MessageRepository(migrated_db)

        await char_repo.create(CharacterRecord(id="char_cascade", display_name="Cascade"))
        conv_id = str(uuid4())
        await conv_repo.create(ConversationRecord(id=conv_id, character_id="char_cascade"))

        msg_id = str(uuid4())
        await msg_repo.create(
            MessageRecord(id=msg_id, conversation_id=conv_id, role="user", text="Test")
        )

        # Delete conversation
        await conv_repo.delete(conv_id)

        # Verify child message was automatically deleted via CASCADE
        assert await msg_repo.get(msg_id) is None
        assert await msg_repo.count_by_conversation(conv_id) == 0


class TestMemoryAndRelationshipRepositories:
    """Tests for V4 MemoryRepository, MemoryChangeLogRepository, and RelationshipProfileRepository."""

    async def test_memory_record_snapshot_roundtrip(self) -> None:
        record = MemoryRecord(
            id="mem_1",
            character_id="miku_nakano",
            memory_type="preference",
            memory_key="favorite_drink",
            content="Thích uống matcha latte ít đường",
            source_message_ids_json=["msg_1", "msg_2"],
            confidence=0.9,
            importance=0.85,
            status="active",
            sensitivity="non_sensitive",
            version=2,
            updated_by="user",
            change_reason="user_edit",
            created_at="2026-12-01T10:00:00+00:00",
            updated_at="2026-12-01T11:00:00+00:00",
        )
        snapshot = record.to_snapshot_dict()
        # Mutating original list must not affect snapshot
        record.source_message_ids_json.append("msg_3")
        assert snapshot["source_message_ids_json"] == ["msg_1", "msg_2"]

        restored = MemoryRecord.from_snapshot_dict(snapshot)
        assert restored.id == "mem_1"
        assert restored.character_id == "miku_nakano"
        assert restored.memory_type == "preference"
        assert restored.memory_key == "favorite_drink"
        assert restored.content == "Thích uống matcha latte ít đường"
        assert restored.source_message_ids_json == ["msg_1", "msg_2"]
        assert restored.confidence == 0.9
        assert restored.importance == 0.85
        assert restored.status == "active"
        assert restored.sensitivity == "non_sensitive"
        assert restored.version == 2
        assert restored.updated_by == "user"
        assert restored.change_reason == "user_edit"
        assert restored.created_at == "2026-12-01T10:00:00+00:00"
        assert restored.updated_at == "2026-12-01T11:00:00+00:00"

    async def test_memory_crud_filtering_ordering_and_retrieval(
        self, migrated_db: aiosqlite.Connection
    ) -> None:
        repo = MemoryRepository(migrated_db)

        m_low_conf = MemoryRecord(
            id="mem_low_conf",
            character_id="miku_nakano",
            memory_type="preference",
            memory_key="favorite_tea",
            content="Có lẽ thích trà ô long",
            confidence=0.50,
            importance=0.95,
            status="low_confidence",
            updated_at="2026-12-01T10:00:00+00:00",
        )
        m_below_thresh_active = MemoryRecord(
            id="mem_active_low",
            character_id="miku_nakano",
            memory_type="fact",
            memory_key="user_city_guess",
            content="Ở Đà Nẵng",
            confidence=0.60,
            importance=0.99,
            status="active",
            updated_at="2026-12-01T10:01:00+00:00",
        )
        m_high_imp = MemoryRecord(
            id="mem_high_imp",
            character_id="miku_nakano",
            memory_type="fact",
            memory_key="user_name",
            content="Tên là Khánh",
            source_message_ids_json=["msg_10"],
            confidence=0.92,
            importance=0.90,
            status="active",
            updated_at="2026-12-01T10:02:00+00:00",
        )
        m_med_imp = MemoryRecord(
            id="mem_med_imp",
            character_id="miku_nakano",
            memory_type="preference",
            memory_key="favorite_drink",
            content="Thích cà phê đen",
            confidence=0.85,
            importance=0.75,
            status="active",
            updated_at="2026-12-01T10:03:00+00:00",
        )
        m_superseded = MemoryRecord(
            id="mem_sup",
            character_id="miku_nakano",
            memory_type="preference",
            memory_key="favorite_drink",
            content="Thích trà sữa",
            confidence=0.80,
            importance=0.70,
            status="superseded",
            version=1,
            updated_at="2026-12-01T09:00:00+00:00",
        )
        m_other_char = MemoryRecord(
            id="mem_other",
            character_id="other_char",
            memory_type="fact",
            memory_key="user_name",
            content="Other",
            confidence=0.95,
            importance=0.95,
            status="active",
        )

        for rec in (
            m_low_conf,
            m_below_thresh_active,
            m_high_imp,
            m_med_imp,
            m_superseded,
            m_other_char,
        ):
            await repo.create(rec)

        # Get & update
        fetched = await repo.get("mem_high_imp")
        assert fetched is not None
        assert fetched.source_message_ids_json == ["msg_10"]

        fetched.content = "Tên là Minh Khánh"
        fetched.version = 2
        fetched.updated_by = "user"
        fetched.change_reason = "user_edit"
        updated = await repo.update(fetched)
        assert updated is not None
        assert updated.content == "Tên là Minh Khánh"
        assert updated.version == 2
        assert updated.updated_by == "user"

        missing = MemoryRecord(
            id="does_not_exist",
            character_id="miku_nakano",
            memory_type="fact",
            memory_key="k",
            content="c",
        )
        assert await repo.update(missing) is None

        # list_by_character filters + pagination
        all_miku = await repo.list_by_character("miku_nakano")
        assert len(all_miku) == 5
        assert [m.id for m in all_miku] == [
            "mem_active_low",
            "mem_low_conf",
            "mem_high_imp",
            "mem_med_imp",
            "mem_sup",
        ]

        paged = await repo.list_by_character("miku_nakano", limit=2, offset=1)
        assert [m.id for m in paged] == ["mem_low_conf", "mem_high_imp"]

        active_prefs = await repo.list_by_character(
            "miku_nakano", status="active", memory_type="preference"
        )
        assert [m.id for m in active_prefs] == ["mem_med_imp"]

        assert await repo.list_by_character("miku_nakano", limit=0) == []

        # list_by_key ordering (version DESC, updated_at DESC, rowid DESC)
        by_key = await repo.list_by_key("miku_nakano", "favorite_drink")
        assert [m.id for m in by_key] == ["mem_med_imp", "mem_sup"]

        # list_active_for_retrieval strictly enforces active + non_sensitive + confidence >= 0.65
        retrieved = await repo.list_active_for_retrieval("miku_nakano", min_confidence=0.65, limit=6)
        assert [m.id for m in retrieved] == ["mem_high_imp", "mem_med_imp"]
        assert await repo.list_active_for_retrieval("miku_nakano", limit=1) == [retrieved[0]]
        assert await repo.list_active_for_retrieval("miku_nakano", limit=0) == []

    async def test_memories_check_constraints_and_partial_unique_index(
        self, migrated_db: aiosqlite.Connection
    ) -> None:
        repo = MemoryRepository(migrated_db)

        invalid_cases = [
            MemoryRecord(
                id="bad_type",
                character_id="c1",
                memory_type="secret",
                memory_key="k1",
                content="x",
            ),
            MemoryRecord(
                id="bad_conf_high",
                character_id="c1",
                memory_type="fact",
                memory_key="k1",
                content="x",
                confidence=1.1,
            ),
            MemoryRecord(
                id="bad_conf_low",
                character_id="c1",
                memory_type="fact",
                memory_key="k1",
                content="x",
                confidence=-0.01,
            ),
            MemoryRecord(
                id="bad_imp",
                character_id="c1",
                memory_type="fact",
                memory_key="k1",
                content="x",
                importance=1.5,
            ),
            MemoryRecord(
                id="bad_status",
                character_id="c1",
                memory_type="fact",
                memory_key="k1",
                content="x",
                status="archived",
            ),
            MemoryRecord(
                id="bad_sens",
                character_id="c1",
                memory_type="fact",
                memory_key="k1",
                content="x",
                sensitivity="sensitive",
            ),
            MemoryRecord(
                id="bad_ver",
                character_id="c1",
                memory_type="fact",
                memory_key="k1",
                content="x",
                version=0,
            ),
            MemoryRecord(
                id="bad_actor",
                character_id="c1",
                memory_type="fact",
                memory_key="k1",
                content="x",
                updated_by="admin",
            ),
        ]

        for bad in invalid_cases:
            with pytest.raises(sqlite3.IntegrityError):
                await repo.create(bad)

        # Partial unique index: allows multiple non-active rows for same (character_id, memory_key)
        await repo.create(
            MemoryRecord(
                id="hist_1",
                character_id="c1",
                memory_type="preference",
                memory_key="favorite_drink",
                content="Trà đá",
                status="superseded",
            )
        )
        await repo.create(
            MemoryRecord(
                id="hist_2",
                character_id="c1",
                memory_type="preference",
                memory_key="favorite_drink",
                content="Nước cam",
                status="deleted",
            )
        )
        await repo.create(
            MemoryRecord(
                id="active_1",
                character_id="c1",
                memory_type="preference",
                memory_key="favorite_drink",
                content="Matcha",
                status="active",
            )
        )

        # Second active row for same (character_id, memory_key) must fail idx_memories_active_unique
        with pytest.raises(sqlite3.IntegrityError):
            await repo.create(
                MemoryRecord(
                    id="active_2",
                    character_id="c1",
                    memory_type="preference",
                    memory_key="favorite_drink",
                    content="Cà phê",
                    status="active",
                )
            )

    async def test_soft_delete_and_has_user_owned_key(
        self, migrated_db: aiosqlite.Connection
    ) -> None:
        repo = MemoryRepository(migrated_db)

        await repo.create(
            MemoryRecord(
                id="auto_mem",
                character_id="miku_nakano",
                memory_type="fact",
                memory_key="user_job",
                content="Sinh viên",
                updated_by="automation",
                status="active",
            )
        )
        assert await repo.has_user_owned_key("miku_nakano", "user_job") is False

        # Soft delete by user marks status='deleted' and updated_by='user'
        rec = await repo.get("auto_mem")
        assert rec is not None
        rec.status = "deleted"
        rec.updated_by = "user"
        rec.version += 1
        rec.change_reason = "user_deleted"
        await repo.update(rec)

        assert await repo.list_active_for_retrieval("miku_nakano") == []
        # User precedence MUST remain True even when row is soft-deleted
        assert await repo.has_user_owned_key("miku_nakano", "user_job") is True

    async def test_changelog_repository_and_cascade(
        self, migrated_db: aiosqlite.Connection
    ) -> None:
        mem_repo = MemoryRepository(migrated_db)
        log_repo = MemoryChangeLogRepository(migrated_db)

        m1 = MemoryRecord(
            id="m1",
            character_id="miku_nakano",
            memory_type="fact",
            memory_key="user_name",
            content="An",
            created_at="2026-12-01T08:00:00+00:00",
            updated_at="2026-12-01T08:00:00+00:00",
        )
        m2 = MemoryRecord(
            id="m2",
            character_id="miku_nakano",
            memory_type="goal",
            memory_key="user_goal_jlpt",
            content="Thi N2",
            created_at="2026-12-01T08:01:00+00:00",
            updated_at="2026-12-01T08:01:00+00:00",
        )
        m3 = MemoryRecord(
            id="m3",
            character_id="other_char",
            memory_type="fact",
            memory_key="user_name",
            content="Bình",
        )
        await mem_repo.create(m1)
        await mem_repo.create(m2)
        await mem_repo.create(m3)

        log1 = MemoryChangeLogRecord(
            log_id="log_1",
            memory_id="m1",
            action="create",
            actor="automation",
            version=1,
            reason="extracted_from_turn",
            previous_snapshot_json=None,
            new_snapshot_json=m1.to_snapshot_dict(),
            created_at="2026-12-01T08:00:00+00:00",
        )
        log2 = MemoryChangeLogRecord(
            log_id="log_2",
            memory_id="m2",
            action="create",
            actor="user",
            version=1,
            reason="manual_create",
            previous_snapshot_json=None,
            new_snapshot_json=m2.to_snapshot_dict(),
            created_at="2026-12-01T08:01:00+00:00",
        )
        log3 = MemoryChangeLogRecord(
            log_id="log_3",
            memory_id="m3",
            action="create",
            actor="automation",
            version=1,
            reason="extracted_from_turn",
            previous_snapshot_json=None,
            new_snapshot_json=m3.to_snapshot_dict(),
            created_at="2026-12-01T08:02:00+00:00",
        )
        await log_repo.append(log1)
        await log_repo.append(log2)
        await log_repo.append(log3)

        fetched = await log_repo.get("log_1")
        assert fetched is not None
        assert fetched.previous_snapshot_json is None
        assert fetched.new_snapshot_json is not None
        assert fetched.new_snapshot_json["content"] == "An"
        assert await log_repo.get("missing_log") is None

        miku_logs = await log_repo.list_by_character("miku_nakano")
        assert [entry.log_id for entry in miku_logs] == ["log_2", "log_1"]

        m1_filtered = await log_repo.list_by_character("miku_nakano", memory_id="m1")
        assert [entry.log_id for entry in m1_filtered] == ["log_1"]

        by_mem = await log_repo.list_by_memory("m2")
        assert [entry.log_id for entry in by_mem] == ["log_2"]

        # CHECK constraint on invalid action / actor
        with pytest.raises(sqlite3.IntegrityError):
            await log_repo.append(
                MemoryChangeLogRecord(
                    log_id="bad_action",
                    memory_id="m1",
                    action="hard_delete",
                    actor="user",
                    version=1,
                )
            )
        with pytest.raises(sqlite3.IntegrityError):
            await log_repo.append(
                MemoryChangeLogRecord(
                    log_id="bad_actor",
                    memory_id="m1",
                    action="create",
                    actor="system",
                    version=1,
                )
            )

    async def test_relationship_profile_repository_and_constraints(
        self, migrated_db: aiosqlite.Connection
    ) -> None:
        repo = RelationshipProfileRepository(migrated_db)

        assert await repo.get("miku_nakano") is None

        # get_or_create_default is idempotent
        p1 = await repo.get_or_create_default("miku_nakano")
        assert p1.character_id == "miku_nakano"
        assert p1.bond_level == 1
        assert p1.bond_xp == 0
        assert p1.total_turns == 0
        assert p1.preferred_topics_json == []
        assert p1.memory_enabled is True
        assert p1.version == 1

        p2 = await repo.get_or_create_default("miku_nakano")
        assert p2.version == 1
        assert p2.updated_at == p1.updated_at

        # set_memory_enabled updates existing profile & increments version
        toggled_off = await repo.set_memory_enabled("miku_nakano", False)
        assert toggled_off.memory_enabled is False
        assert toggled_off.version == 2

        # set_memory_enabled creates default first if missing
        created_off = await repo.set_memory_enabled("nino_nakano", False)
        assert created_off.character_id == "nino_nakano"
        assert created_off.memory_enabled is False
        assert created_off.version == 2

        # upsert updates bond stats & topics
        toggled_off.bond_level = 3
        toggled_off.bond_xp = 40
        toggled_off.total_turns = 24
        toggled_off.preferred_topics_json = ["sengoku_history", "matcha"]
        toggled_off.version = 3
        saved = await repo.upsert(toggled_off)
        assert saved.bond_level == 3
        assert saved.bond_xp == 40
        assert saved.total_turns == 24
        assert saved.preferred_topics_json == ["sengoku_history", "matcha"]
        assert saved.version == 3

        # CHECK constraint enforcement
        with pytest.raises(sqlite3.IntegrityError):
            await repo.upsert(
                RelationshipProfileRecord(character_id="bad_xp", bond_xp=101)
            )
        with pytest.raises(sqlite3.IntegrityError):
            await repo.upsert(
                RelationshipProfileRecord(character_id="bad_level", bond_level=0)
            )
        with pytest.raises(sqlite3.IntegrityError):
            await repo.upsert(
                RelationshipProfileRecord(character_id="bad_turns", total_turns=-1)
            )

    async def test_commit_false_transaction_atomic_rollback(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            db_path = str(Path(tmpdir) / "tx_test.db")
            db = DatabaseManager(db_path=db_path)

            async with db.get_connection() as conn:
                await run_migrations(conn)

            # Simulated failure mid-transaction must roll back all commit=False writes
            with pytest.raises(RuntimeError, match="boom"):
                async with db.transaction() as conn:
                    mem_repo = MemoryRepository(conn)
                    log_repo = MemoryChangeLogRepository(conn)
                    prof_repo = RelationshipProfileRepository(conn)

                    mem = MemoryRecord(
                        id="tx_mem_1",
                        character_id="miku_nakano",
                        memory_type="fact",
                        memory_key="user_name",
                        content="Khánh",
                    )
                    await mem_repo.create(mem, commit=False)
                    await log_repo.append(
                        MemoryChangeLogRecord(
                            log_id="tx_log_1",
                            memory_id="tx_mem_1",
                            action="create",
                            actor="automation",
                            version=1,
                            new_snapshot_json=mem.to_snapshot_dict(),
                        ),
                        commit=False,
                    )
                    await prof_repo.get_or_create_default("miku_nakano", commit=False)
                    raise RuntimeError("boom")

            async with db.get_connection() as conn:
                assert await MemoryRepository(conn).get("tx_mem_1") is None
                assert await MemoryChangeLogRepository(conn).get("tx_log_1") is None
                assert await RelationshipProfileRepository(conn).get("miku_nakano") is None

            # Successful transaction commits all writes atomically
            async with db.transaction() as conn:
                mem_repo = MemoryRepository(conn)
                log_repo = MemoryChangeLogRepository(conn)
                prof_repo = RelationshipProfileRepository(conn)

                mem = MemoryRecord(
                    id="tx_mem_2",
                    character_id="miku_nakano",
                    memory_type="fact",
                    memory_key="user_name",
                    content="Khánh",
                )
                await mem_repo.create(mem, commit=False)
                await log_repo.append(
                    MemoryChangeLogRecord(
                        log_id="tx_log_2",
                        memory_id="tx_mem_2",
                        action="create",
                        actor="automation",
                        version=1,
                        new_snapshot_json=mem.to_snapshot_dict(),
                    ),
                    commit=False,
                )
                await prof_repo.get_or_create_default("miku_nakano", commit=False)

            async with db.get_connection() as conn:
                assert await MemoryRepository(conn).get("tx_mem_2") is not None
                assert await MemoryChangeLogRepository(conn).get("tx_log_2") is not None
                assert await RelationshipProfileRepository(conn).get("miku_nakano") is not None


class TestProactiveRepositories:
    """Tests for V5 ProactiveRuleRepository, ReminderRepository, and ProactiveEventRepository."""

    async def test_proactive_rule_defaults_upsert_and_constraints(
        self, migrated_db: aiosqlite.Connection
    ) -> None:
        repo = ProactiveRuleRepository(migrated_db)
        assert await repo.get("miku_nakano") is None

        rule = await repo.get_or_create_default("miku_nakano")
        assert rule.enabled is False
        assert rule.timezone == "Asia/Ho_Chi_Minh"
        assert rule.quiet_hours_start == "22:00"
        assert rule.quiet_hours_end == "08:00"
        assert rule.max_messages_per_day == 2
        assert rule.cooldown_minutes == 240
        assert rule.inactivity_enabled is False
        assert rule.inactivity_minutes == 120
        assert rule.reminders_enabled is False
        assert rule.bedtime_enabled is False
        assert rule.bedtime_time == "23:00"

        rule.enabled = True
        rule.reminders_enabled = True
        rule.max_messages_per_day = 5
        saved = await repo.upsert(rule)
        assert saved.enabled is True
        assert saved.reminders_enabled is True
        assert saved.max_messages_per_day == 5

        with pytest.raises(sqlite3.IntegrityError):
            await repo.upsert(ProactiveRuleRecord(character_id="bad_cap", max_messages_per_day=-1))
        with pytest.raises(sqlite3.IntegrityError):
            await repo.upsert(ProactiveRuleRecord(character_id="bad_cd", cooldown_minutes=-1))
        with pytest.raises(sqlite3.IntegrityError):
            await repo.upsert(ProactiveRuleRecord(character_id="bad_inact", inactivity_minutes=0))

    async def test_reminder_crud_list_due_and_constraints(
        self, migrated_db: aiosqlite.Connection
    ) -> None:
        repo = ReminderRepository(migrated_db)
        due = ReminderRecord(
            id="rem_1",
            character_id="miku_nakano",
            title="Uống nước",
            reminder_type="break",
            due_at="2026-12-09T10:00:00+00:00",
            repeat_rule="daily",
            status="pending",
        )
        future = ReminderRecord(
            id="rem_2",
            character_id="miku_nakano",
            title="Học tiếng Nhật",
            reminder_type="scheduled",
            due_at="2026-12-09T12:00:00+00:00",
            status="pending",
        )
        completed = ReminderRecord(
            id="rem_3",
            character_id="miku_nakano",
            title="Đã xong",
            reminder_type="custom",
            due_at="2026-12-09T09:00:00+00:00",
            status="completed",
        )
        for rec in (due, future, completed):
            await repo.create(rec)

        due_list = await repo.list_due("miku_nakano", "2026-12-09T10:30:00+00:00")
        assert [r.id for r in due_list] == ["rem_1"]

        all_rems = await repo.list_by_character("miku_nakano")
        assert [r.id for r in all_rems] == ["rem_3", "rem_1", "rem_2"]

        due.status = "snoozed"
        due.snoozed_until = "2026-12-09T10:45:00+00:00"
        updated = await repo.update(due)
        assert updated is not None
        assert updated.status == "snoozed"
        assert updated.snoozed_until == "2026-12-09T10:45:00+00:00"

        assert await repo.delete("rem_2") is True
        assert await repo.delete("missing") is False

        with pytest.raises(sqlite3.IntegrityError):
            await repo.create(
                ReminderRecord(
                    id="bad_type",
                    character_id="miku_nakano",
                    title="x",
                    reminder_type="invalid",
                )
            )
        with pytest.raises(sqlite3.IntegrityError):
            await repo.create(
                ReminderRecord(
                    id="bad_status",
                    character_id="miku_nakano",
                    title="x",
                    status="invalid",
                )
            )

    async def test_proactive_event_repository_and_commit_false_rollback(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            db_path = str(Path(tmpdir) / "proactive_tx.db")
            db = DatabaseManager(db_path=db_path)

            async with db.get_connection() as conn:
                await run_migrations(conn)

            with pytest.raises(RuntimeError, match="tx_abort"):
                async with db.transaction() as conn:
                    await ProactiveRuleRepository(conn).get_or_create_default(
                        "miku_nakano", commit=False
                    )
                    await ProactiveEventRepository(conn).append(
                        ProactiveEventRecord(
                            id="ev_rollback",
                            character_id="miku_nakano",
                            trigger_type="reminder",
                            dedupe_key="k1",
                            decision="delivered",
                            reason_code="allowed",
                            created_at="2026-12-09T10:00:00+00:00",
                        ),
                        commit=False,
                    )
                    raise RuntimeError("tx_abort")

            async with db.get_connection() as conn:
                assert await ProactiveRuleRepository(conn).get("miku_nakano") is None
                assert await ProactiveEventRepository(conn).get("ev_rollback") is None

            async with db.get_connection() as conn:
                repo = ProactiveEventRepository(conn)
                await repo.append(
                    ProactiveEventRecord(
                        id="ev_1",
                        character_id="miku_nakano",
                        trigger_type="reminder",
                        dedupe_key="k1",
                        decision="delivered",
                        reason_code="allowed",
                        message_ja="テスト",
                        subtitle_vi="Kiểm tra",
                        emotion="happy",
                        created_at="2026-12-09T10:00:00+00:00",
                    )
                )
                await repo.append(
                    ProactiveEventRecord(
                        id="ev_2",
                        character_id="miku_nakano",
                        trigger_type="bedtime",
                        dedupe_key="k2",
                        decision="deferred",
                        reason_code="quiet_hours",
                        created_at="2026-12-09T15:30:00+00:00",
                    )
                )
                assert await repo.has_delivered_dedupe_key("miku_nakano", "k1") is True
                assert await repo.has_delivered_dedupe_key("miku_nakano", "k2") is False
                assert (
                    await repo.has_logged_decision(
                        "miku_nakano", "k2", "deferred", "quiet_hours"
                    )
                    is True
                )
                last = await repo.get_last_delivered("miku_nakano")
                assert last is not None
                assert last.id == "ev_1"
                assert (
                    await repo.count_delivered_between(
                        "miku_nakano",
                        "2026-12-09T00:00:00+00:00",
                        "2026-12-09T17:00:00+00:00",
                    )
                    == 1
                )

                with pytest.raises(sqlite3.IntegrityError):
                    await repo.append(
                        ProactiveEventRecord(
                            id="bad_dec",
                            character_id="miku_nakano",
                            trigger_type="reminder",
                            dedupe_key="k3",
                            decision="sent",
                            reason_code="allowed",
                        )
                    )


