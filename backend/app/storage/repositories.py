"""Data access repositories for SQLite storage.

Corresponds to Section 9.1 of docs/AIC_ARCHITECTURE_v0.5.md and Section 3.5 of Milestone M0:
- CharacterRepository: Manages character definition entries.
- ConversationRepository: Manages session metadata, timestamps, and status.
- MessageRepository: Manages turn-by-turn text, role, locale, and subtitle/emotion metadata JSON.
"""

from __future__ import annotations

import json
from collections.abc import Sequence
from dataclasses import dataclass, field
from datetime import UTC, datetime
from typing import Any

import aiosqlite


@dataclass
class CharacterRecord:
    """Database representation of an installed or bundled character pack."""

    id: str
    display_name: str
    pack_version: str = "1.0"
    config_path: str = ""
    created_at: str = field(default_factory=lambda: datetime.now(UTC).isoformat())


@dataclass
class ConversationRecord:
    """Database representation of an active or archived conversation session."""

    id: str
    character_id: str
    title: str | None = None
    status: str = "active"
    created_at: str = field(default_factory=lambda: datetime.now(UTC).isoformat())
    updated_at: str = field(default_factory=lambda: datetime.now(UTC).isoformat())


@dataclass
class MessageRecord:
    """Database representation of a turn message (user or assistant)."""

    id: str
    conversation_id: str
    role: str
    text: str
    locale: str = "ja-JP"
    metadata_json: dict[str, Any] = field(default_factory=dict)
    created_at: str = field(default_factory=lambda: datetime.now(UTC).isoformat())


class CharacterRepository:
    """CRUD repository for characters table."""

    def __init__(self, conn: aiosqlite.Connection) -> None:
        self.conn = conn

    async def create(self, character: CharacterRecord) -> CharacterRecord:
        """Insert a new character record."""
        await self.conn.execute(
            """
            INSERT INTO characters (id, display_name, pack_version, config_path, created_at)
            VALUES (?, ?, ?, ?, ?);
            """,
            (
                character.id,
                character.display_name,
                character.pack_version,
                character.config_path,
                character.created_at,
            ),
        )
        await self.conn.commit()
        return character

    async def get(self, character_id: str) -> CharacterRecord | None:
        """Fetch a character by ID."""
        cursor = await self.conn.execute(
            "SELECT id, display_name, pack_version, config_path, created_at FROM characters WHERE id = ?;",
            (character_id,),
        )
        row = await cursor.fetchone()
        if not row:
            return None
        return CharacterRecord(
            id=row["id"],
            display_name=row["display_name"],
            pack_version=row["pack_version"],
            config_path=row["config_path"],
            created_at=row["created_at"],
        )

    async def list_all(self) -> list[CharacterRecord]:
        """List all characters."""
        cursor = await self.conn.execute(
            "SELECT id, display_name, pack_version, config_path, created_at FROM characters ORDER BY created_at ASC;"
        )
        rows = await cursor.fetchall()
        return [
            CharacterRecord(
                id=r["id"],
                display_name=r["display_name"],
                pack_version=r["pack_version"],
                config_path=r["config_path"],
                created_at=r["created_at"],
            )
            for r in rows
        ]

    async def delete(self, character_id: str) -> bool:
        """Delete a character by ID (cascades to conversations/messages)."""
        cursor = await self.conn.execute(
            "DELETE FROM characters WHERE id = ?;",
            (character_id,),
        )
        await self.conn.commit()
        return cursor.rowcount > 0


class ConversationRepository:
    """CRUD repository for conversations table."""

    def __init__(self, conn: aiosqlite.Connection) -> None:
        self.conn = conn

    async def create(self, conversation: ConversationRecord) -> ConversationRecord:
        """Insert a new conversation record."""
        await self.conn.execute(
            """
            INSERT INTO conversations (id, character_id, title, status, created_at, updated_at)
            VALUES (?, ?, ?, ?, ?, ?);
            """,
            (
                conversation.id,
                conversation.character_id,
                conversation.title,
                conversation.status,
                conversation.created_at,
                conversation.updated_at,
            ),
        )
        await self.conn.commit()
        return conversation

    async def get(self, conversation_id: str) -> ConversationRecord | None:
        """Fetch a conversation by ID."""
        cursor = await self.conn.execute(
            """
            SELECT id, character_id, title, status, created_at, updated_at
            FROM conversations WHERE id = ?;
            """,
            (conversation_id,),
        )
        row = await cursor.fetchone()
        if not row:
            return None
        return ConversationRecord(
            id=row["id"],
            character_id=row["character_id"],
            title=row["title"],
            status=row["status"],
            created_at=row["created_at"],
            updated_at=row["updated_at"],
        )

    async def list_conversations(
        self,
        character_id: str | None = None,
        limit: int = 50,
        offset: int = 0,
    ) -> list[ConversationRecord]:
        """List conversations with optional character filter and pagination."""
        if character_id:
            cursor = await self.conn.execute(
                """
                SELECT id, character_id, title, status, created_at, updated_at
                FROM conversations
                WHERE character_id = ?
                ORDER BY updated_at DESC
                LIMIT ? OFFSET ?;
                """,
                (character_id, limit, offset),
            )
        else:
            cursor = await self.conn.execute(
                """
                SELECT id, character_id, title, status, created_at, updated_at
                FROM conversations
                ORDER BY updated_at DESC
                LIMIT ? OFFSET ?;
                """,
                (limit, offset),
            )
        rows = await cursor.fetchall()
        return [
            ConversationRecord(
                id=r["id"],
                character_id=r["character_id"],
                title=r["title"],
                status=r["status"],
                created_at=r["created_at"],
                updated_at=r["updated_at"],
            )
            for r in rows
        ]

    async def update_status(self, conversation_id: str, status: str) -> ConversationRecord | None:
        """Update conversation status (e.g. 'archived', 'active') and refreshed timestamp."""
        now_iso = datetime.now(UTC).isoformat()
        cursor = await self.conn.execute(
            """
            UPDATE conversations
            SET status = ?, updated_at = ?
            WHERE id = ?;
            """,
            (status, now_iso, conversation_id),
        )
        await self.conn.commit()
        if cursor.rowcount == 0:
            return None
        return await self.get(conversation_id)

    async def update_title(self, conversation_id: str, title: str) -> ConversationRecord | None:
        """Update conversation title."""
        now_iso = datetime.now(UTC).isoformat()
        cursor = await self.conn.execute(
            """
            UPDATE conversations
            SET title = ?, updated_at = ?
            WHERE id = ?;
            """,
            (title, now_iso, conversation_id),
        )
        await self.conn.commit()
        if cursor.rowcount == 0:
            return None
        return await self.get(conversation_id)

    async def delete(self, conversation_id: str) -> bool:
        """Delete a conversation and all cascading child messages."""
        cursor = await self.conn.execute(
            "DELETE FROM conversations WHERE id = ?;",
            (conversation_id,),
        )
        await self.conn.commit()
        return cursor.rowcount > 0

    async def delete_empty_conversations(
        self,
        character_id: str | None = None,
        exclude_ids: list[str] | None = None,
    ) -> int:
        """Delete conversations with zero persisted messages safely."""
        clauses = [
            "NOT EXISTS (SELECT 1 FROM messages m WHERE m.conversation_id = conversations.id)"
        ]
        params: list[Any] = []

        if character_id:
            clauses.append("character_id = ?")
            params.append(character_id)

        cleaned_excludes = [item.strip() for item in (exclude_ids or []) if item and item.strip()]
        if cleaned_excludes:
            placeholders = ", ".join("?" for _ in cleaned_excludes)
            clauses.append(f"id NOT IN ({placeholders})")
            params.extend(cleaned_excludes)

        sql = f"DELETE FROM conversations WHERE {' AND '.join(clauses)};"
        cursor = await self.conn.execute(sql, tuple(params))
        await self.conn.commit()
        return max(0, int(cursor.rowcount or 0))


class MessageRepository:
    """CRUD repository for messages table."""

    def __init__(self, conn: aiosqlite.Connection) -> None:
        self.conn = conn

    async def create(self, message: MessageRecord) -> MessageRecord:
        """Insert a message record with metadata serialized to JSON."""
        metadata_str = json.dumps(message.metadata_json, ensure_ascii=False)
        await self.conn.execute(
            """
            INSERT INTO messages (id, conversation_id, role, text, locale, metadata_json, created_at)
            VALUES (?, ?, ?, ?, ?, ?, ?);
            """,
            (
                message.id,
                message.conversation_id,
                message.role,
                message.text,
                message.locale,
                metadata_str,
                message.created_at,
            ),
        )
        # Touch parent conversation's updated_at timestamp
        await self.conn.execute(
            "UPDATE conversations SET updated_at = ? WHERE id = ?;",
            (message.created_at, message.conversation_id),
        )
        await self.conn.commit()
        return message

    async def get(self, message_id: str) -> MessageRecord | None:
        """Fetch a single message by ID."""
        cursor = await self.conn.execute(
            """
            SELECT id, conversation_id, role, text, locale, metadata_json, created_at
            FROM messages WHERE id = ?;
            """,
            (message_id,),
        )
        row = await cursor.fetchone()
        if not row:
            return None
        try:
            meta = json.loads(row["metadata_json"])
        except (json.JSONDecodeError, TypeError):
            meta = {}

        return MessageRecord(
            id=row["id"],
            conversation_id=row["conversation_id"],
            role=row["role"],
            text=row["text"],
            locale=row["locale"],
            metadata_json=meta,
            created_at=row["created_at"],
        )

    async def list_by_conversation(
        self,
        conversation_id: str,
        limit: int = 100,
        offset: int = 0,
    ) -> list[MessageRecord]:
        """Fetch ordered chronological messages in a conversation."""
        cursor = await self.conn.execute(
            """
            SELECT id, conversation_id, role, text, locale, metadata_json, created_at
            FROM messages
            WHERE conversation_id = ?
            ORDER BY created_at ASC
            LIMIT ? OFFSET ?;
            """,
            (conversation_id, limit, offset),
        )
        rows = await cursor.fetchall()
        result: list[MessageRecord] = []
        for r in rows:
            try:
                meta = json.loads(r["metadata_json"])
            except (json.JSONDecodeError, TypeError):
                meta = {}
            result.append(
                MessageRecord(
                    id=r["id"],
                    conversation_id=r["conversation_id"],
                    role=r["role"],
                    text=r["text"],
                    locale=r["locale"],
                    metadata_json=meta,
                    created_at=r["created_at"],
                )
            )
        return result

    async def list_recent_by_conversation(
        self,
        conversation_id: str,
        limit: int = 12,
    ) -> list[MessageRecord]:
        """Fetch the most recent `limit` messages in chronological order."""
        if limit <= 0:
            return []
        cursor = await self.conn.execute(
            """
            SELECT id, conversation_id, role, text, locale, metadata_json, created_at
            FROM messages
            WHERE conversation_id = ?
            ORDER BY created_at DESC, rowid DESC
            LIMIT ?;
            """,
            (conversation_id, limit),
        )
        rows = list(await cursor.fetchall())
        result: list[MessageRecord] = []
        for r in reversed(rows):
            try:
                meta = json.loads(r["metadata_json"])
            except (json.JSONDecodeError, TypeError):
                meta = {}
            result.append(
                MessageRecord(
                    id=r["id"],
                    conversation_id=r["conversation_id"],
                    role=r["role"],
                    text=r["text"],
                    locale=r["locale"],
                    metadata_json=meta,
                    created_at=r["created_at"],
                )
            )
        return result

    async def list_by_character(
        self,
        character_id: str,
        limit: int = 300,
    ) -> list[MessageRecord]:
        """Fetch up to `limit` most recent messages across all conversations of `character_id` in chronological order."""
        if limit <= 0:
            return []
        cursor = await self.conn.execute(
            """
            SELECT m.id, m.conversation_id, m.role, m.text, m.locale, m.metadata_json, m.created_at
            FROM messages m
            INNER JOIN conversations c ON c.id = m.conversation_id
            WHERE c.character_id = ?
            ORDER BY m.created_at DESC, m.rowid DESC
            LIMIT ?;
            """,
            (character_id, limit),
        )
        rows = list(await cursor.fetchall())
        result: list[MessageRecord] = []
        for r in reversed(rows):
            try:
                meta = json.loads(r["metadata_json"])
            except (json.JSONDecodeError, TypeError):
                meta = {}
            result.append(
                MessageRecord(
                    id=r["id"],
                    conversation_id=r["conversation_id"],
                    role=r["role"],
                    text=r["text"],
                    locale=r["locale"],
                    metadata_json=meta,
                    created_at=r["created_at"],
                )
            )
        return result

    async def count_by_conversation(self, conversation_id: str) -> int:
        """Count total messages belonging to a conversation."""
        cursor = await self.conn.execute(
            "SELECT COUNT(*) FROM messages WHERE conversation_id = ?;",
            (conversation_id,),
        )
        row = await cursor.fetchone()
        return int(row[0]) if row else 0

    async def delete(self, message_id: str) -> bool:
        """Delete an individual message by ID."""
        cursor = await self.conn.execute(
            "DELETE FROM messages WHERE id = ?;",
            (message_id,),
        )
        await self.conn.commit()
        return cursor.rowcount > 0


@dataclass
class ProviderProfileRecord:
    """Non-secret database representation of a capability AI provider profile."""

    profile_id: str
    capability: str
    provider: str = "gemini"
    model_id: str = "gemini-2.5-flash"
    access_mode: str = "byok_direct"
    credential_ref: str = ""
    base_url: str = "https://generativelanguage.googleapis.com"
    status: str = "missing"
    disclosure_accepted: bool = False
    extra_config_json: dict[str, Any] = field(default_factory=dict)
    created_at: str = field(default_factory=lambda: datetime.now(UTC).isoformat())
    updated_at: str = field(default_factory=lambda: datetime.now(UTC).isoformat())


class ProviderProfileRepository:
    """CRUD repository for non-secret `provider_profiles` metadata table."""

    def __init__(self, conn: aiosqlite.Connection) -> None:
        self.conn = conn

    @staticmethod
    def _row_to_record(row: aiosqlite.Row) -> ProviderProfileRecord:
        try:
            raw_extra = row["extra_config_json"]
            extra = json.loads(raw_extra) if isinstance(raw_extra, str) else {}
            if not isinstance(extra, dict):
                extra = {}
        except (KeyError, IndexError, json.JSONDecodeError, TypeError):
            extra = {}

        return ProviderProfileRecord(
            profile_id=row["profile_id"],
            capability=row["capability"],
            provider=row["provider"],
            model_id=row["model_id"],
            access_mode=row["access_mode"],
            credential_ref=row["credential_ref"],
            base_url=row["base_url"],
            status=row["status"],
            disclosure_accepted=bool(row["disclosure_accepted"]),
            extra_config_json=extra,
            created_at=row["created_at"],
            updated_at=row["updated_at"],
        )

    async def upsert(self, profile: ProviderProfileRecord) -> ProviderProfileRecord:
        """Insert or update a non-secret provider profile record."""
        existing = await self.get(profile.profile_id)
        now_iso = datetime.now(UTC).isoformat()
        created_at = existing.created_at if existing is not None else profile.created_at
        updated_at = now_iso if existing is not None else profile.updated_at

        await self.conn.execute(
            """
            INSERT INTO provider_profiles (
                profile_id,
                capability,
                provider,
                model_id,
                access_mode,
                credential_ref,
                base_url,
                status,
                disclosure_accepted,
                extra_config_json,
                created_at,
                updated_at
            )
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(profile_id) DO UPDATE SET
                capability = excluded.capability,
                provider = excluded.provider,
                model_id = excluded.model_id,
                access_mode = excluded.access_mode,
                credential_ref = excluded.credential_ref,
                base_url = excluded.base_url,
                status = excluded.status,
                disclosure_accepted = excluded.disclosure_accepted,
                extra_config_json = excluded.extra_config_json,
                updated_at = excluded.updated_at;
            """,
            (
                profile.profile_id,
                profile.capability,
                profile.provider,
                profile.model_id,
                profile.access_mode,
                profile.credential_ref,
                profile.base_url,
                profile.status,
                1 if profile.disclosure_accepted else 0,
                json.dumps(profile.extra_config_json),
                created_at,
                updated_at,
            ),
        )
        await self.conn.commit()
        saved = await self.get(profile.profile_id)
        assert saved is not None
        return saved

    async def get(self, profile_id: str) -> ProviderProfileRecord | None:
        """Fetch a provider profile by `profile_id`."""
        cursor = await self.conn.execute(
            """
            SELECT
                profile_id, capability, provider, model_id, access_mode,
                credential_ref, base_url, status, disclosure_accepted,
                extra_config_json, created_at, updated_at
            FROM provider_profiles
            WHERE profile_id = ?;
            """,
            (profile_id,),
        )
        row = await cursor.fetchone()
        return self._row_to_record(row) if row is not None else None

    async def list_all(self) -> list[ProviderProfileRecord]:
        """List all provider profiles ordered by capability then profile_id."""
        cursor = await self.conn.execute(
            """
            SELECT
                profile_id, capability, provider, model_id, access_mode,
                credential_ref, base_url, status, disclosure_accepted,
                extra_config_json, created_at, updated_at
            FROM provider_profiles
            ORDER BY capability ASC, profile_id ASC;
            """
        )
        rows = await cursor.fetchall()
        return [self._row_to_record(r) for r in rows]

    async def list_by_capability(self, capability: str) -> list[ProviderProfileRecord]:
        """List provider profiles filtered by capability."""
        cursor = await self.conn.execute(
            """
            SELECT
                profile_id, capability, provider, model_id, access_mode,
                credential_ref, base_url, status, disclosure_accepted,
                extra_config_json, created_at, updated_at
            FROM provider_profiles
            WHERE capability = ?
            ORDER BY profile_id ASC;
            """,
            (capability,),
        )
        rows = await cursor.fetchall()
        return [self._row_to_record(r) for r in rows]

    async def update_status(self, profile_id: str, status: str) -> ProviderProfileRecord | None:
        """Update connection status and `updated_at` timestamp for `profile_id`."""
        now_iso = datetime.now(UTC).isoformat()
        cursor = await self.conn.execute(
            """
            UPDATE provider_profiles
            SET status = ?, updated_at = ?
            WHERE profile_id = ?;
            """,
            (status, now_iso, profile_id),
        )
        await self.conn.commit()
        if cursor.rowcount == 0:
            return None
        return await self.get(profile_id)

    async def delete(self, profile_id: str) -> bool:
        """Delete a provider profile by `profile_id`."""
        cursor = await self.conn.execute(
            "DELETE FROM provider_profiles WHERE profile_id = ?;",
            (profile_id,),
        )
        await self.conn.commit()
        return cursor.rowcount > 0


def _parse_str_list(raw: Any) -> list[str]:
    if not isinstance(raw, str):
        return []
    try:
        loaded = json.loads(raw)
    except (json.JSONDecodeError, TypeError):
        return []
    if not isinstance(loaded, list):
        return []
    return [str(item) for item in loaded]


def _parse_optional_dict(raw: Any) -> dict[str, Any] | None:
    if raw is None or not isinstance(raw, str):
        return None
    try:
        loaded = json.loads(raw)
    except (json.JSONDecodeError, TypeError):
        return None
    if isinstance(loaded, dict):
        return {str(k): v for k, v in loaded.items()}
    return None


@dataclass
class MemoryRecord:
    """Database representation of an automatic or manual long-term user memory."""

    id: str
    character_id: str
    memory_type: str
    memory_key: str
    content: str
    source_message_ids_json: list[str] = field(default_factory=list)
    confidence: float = 0.8
    importance: float = 0.5
    status: str = "active"
    sensitivity: str = "non_sensitive"
    version: int = 1
    updated_by: str = "automation"
    change_reason: str = ""
    created_at: str = field(default_factory=lambda: datetime.now(UTC).isoformat())
    updated_at: str = field(default_factory=lambda: datetime.now(UTC).isoformat())

    def to_snapshot_dict(self) -> dict[str, Any]:
        """Serialize this memory record to an audit/undo snapshot dictionary."""
        return {
            "id": self.id,
            "character_id": self.character_id,
            "memory_type": self.memory_type,
            "memory_key": self.memory_key,
            "content": self.content,
            "source_message_ids_json": list(self.source_message_ids_json),
            "confidence": float(self.confidence),
            "importance": float(self.importance),
            "status": self.status,
            "sensitivity": self.sensitivity,
            "version": int(self.version),
            "updated_by": self.updated_by,
            "change_reason": self.change_reason,
            "created_at": self.created_at,
            "updated_at": self.updated_at,
        }

    @classmethod
    def from_snapshot_dict(cls, data: dict[str, Any]) -> MemoryRecord:
        """Reconstruct a MemoryRecord from a serialized snapshot dictionary."""
        raw_sources = data.get("source_message_ids_json", [])
        sources = [str(item) for item in raw_sources] if isinstance(raw_sources, list) else []
        now_iso = datetime.now(UTC).isoformat()
        return cls(
            id=str(data["id"]),
            character_id=str(data["character_id"]),
            memory_type=str(data["memory_type"]),
            memory_key=str(data["memory_key"]),
            content=str(data["content"]),
            source_message_ids_json=sources,
            confidence=float(data.get("confidence", 0.8)),
            importance=float(data.get("importance", 0.5)),
            status=str(data.get("status", "active")),
            sensitivity=str(data.get("sensitivity", "non_sensitive")),
            version=int(data.get("version", 1)),
            updated_by=str(data.get("updated_by", "automation")),
            change_reason=str(data.get("change_reason", "")),
            created_at=str(data.get("created_at", now_iso)),
            updated_at=str(data.get("updated_at", now_iso)),
        )


@dataclass
class MemoryChangeLogRecord:
    """Append-only audit log entry for memory mutations and undo operations."""

    log_id: str
    memory_id: str
    action: str
    actor: str
    version: int
    reason: str = ""
    previous_snapshot_json: dict[str, Any] | None = None
    new_snapshot_json: dict[str, Any] | None = None
    created_at: str = field(default_factory=lambda: datetime.now(UTC).isoformat())


@dataclass
class RelationshipProfileRecord:
    """Adaptive relationship profile per character (strictly separate from persona.yaml)."""

    character_id: str
    bond_level: int = 1
    bond_xp: int = 0
    total_turns: int = 0
    preferred_topics_json: list[str] = field(default_factory=list)
    memory_enabled: bool = True
    version: int = 1
    updated_at: str = field(default_factory=lambda: datetime.now(UTC).isoformat())


class MemoryRepository:
    """Repository for `memories` table with explicit transaction commit control."""

    def __init__(self, conn: aiosqlite.Connection) -> None:
        self.conn = conn

    @staticmethod
    def _row_to_record(row: aiosqlite.Row) -> MemoryRecord:
        return MemoryRecord(
            id=str(row["id"]),
            character_id=str(row["character_id"]),
            memory_type=str(row["memory_type"]),
            memory_key=str(row["memory_key"]),
            content=str(row["content"]),
            source_message_ids_json=_parse_str_list(row["source_message_ids_json"]),
            confidence=float(row["confidence"]),
            importance=float(row["importance"]),
            status=str(row["status"]),
            sensitivity=str(row["sensitivity"]),
            version=int(row["version"]),
            updated_by=str(row["updated_by"]),
            change_reason=str(row["change_reason"]),
            created_at=str(row["created_at"]),
            updated_at=str(row["updated_at"]),
        )

    async def create(self, record: MemoryRecord, *, commit: bool = True) -> MemoryRecord:
        """Insert a new memory record."""
        await self.conn.execute(
            """
            INSERT INTO memories (
                id,
                character_id,
                memory_type,
                memory_key,
                content,
                source_message_ids_json,
                confidence,
                importance,
                status,
                sensitivity,
                version,
                updated_by,
                change_reason,
                created_at,
                updated_at
            )
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?);
            """,
            (
                record.id,
                record.character_id,
                record.memory_type,
                record.memory_key,
                record.content,
                json.dumps(record.source_message_ids_json, ensure_ascii=False),
                record.confidence,
                record.importance,
                record.status,
                record.sensitivity,
                record.version,
                record.updated_by,
                record.change_reason,
                record.created_at,
                record.updated_at,
            ),
        )
        if commit:
            await self.conn.commit()
        return record

    async def get(self, memory_id: str) -> MemoryRecord | None:
        """Fetch a memory record by ID."""
        cursor = await self.conn.execute(
            """
            SELECT
                id, character_id, memory_type, memory_key, content,
                source_message_ids_json, confidence, importance, status,
                sensitivity, version, updated_by, change_reason,
                created_at, updated_at
            FROM memories
            WHERE id = ?;
            """,
            (memory_id,),
        )
        row = await cursor.fetchone()
        return self._row_to_record(row) if row is not None else None

    async def update(self, record: MemoryRecord, *, commit: bool = True) -> MemoryRecord | None:
        """Update an existing memory record by ID. Returns None if not found."""
        cursor = await self.conn.execute(
            """
            UPDATE memories
            SET
                character_id = ?,
                memory_type = ?,
                memory_key = ?,
                content = ?,
                source_message_ids_json = ?,
                confidence = ?,
                importance = ?,
                status = ?,
                sensitivity = ?,
                version = ?,
                updated_by = ?,
                change_reason = ?,
                updated_at = ?
            WHERE id = ?;
            """,
            (
                record.character_id,
                record.memory_type,
                record.memory_key,
                record.content,
                json.dumps(record.source_message_ids_json, ensure_ascii=False),
                record.confidence,
                record.importance,
                record.status,
                record.sensitivity,
                record.version,
                record.updated_by,
                record.change_reason,
                record.updated_at,
                record.id,
            ),
        )
        if cursor.rowcount == 0:
            return None
        if commit:
            await self.conn.commit()
        return await self.get(record.id)

    async def list_by_character(
        self,
        character_id: str,
        *,
        status: str | None = None,
        memory_type: str | None = None,
        limit: int = 200,
        offset: int = 0,
    ) -> list[MemoryRecord]:
        """List memories for a character with optional status/type filters and pagination."""
        if limit <= 0:
            return []

        conditions = ["character_id = ?"]
        params: list[Any] = [character_id]
        if status is not None:
            conditions.append("status = ?")
            params.append(status)
        if memory_type is not None:
            conditions.append("memory_type = ?")
            params.append(memory_type)

        where_clause = " AND ".join(conditions)
        params.extend([limit, offset])

        cursor = await self.conn.execute(
            f"""
            SELECT
                id, character_id, memory_type, memory_key, content,
                source_message_ids_json, confidence, importance, status,
                sensitivity, version, updated_by, change_reason,
                created_at, updated_at
            FROM memories
            WHERE {where_clause}
            ORDER BY importance DESC, updated_at DESC, rowid DESC
            LIMIT ? OFFSET ?;
            """,
            tuple(params),
        )
        rows = await cursor.fetchall()
        return [self._row_to_record(r) for r in rows]

    async def list_by_key(self, character_id: str, memory_key: str) -> list[MemoryRecord]:
        """List all memory records (across statuses/versions) for a `(character_id, memory_key)`."""
        cursor = await self.conn.execute(
            """
            SELECT
                id, character_id, memory_type, memory_key, content,
                source_message_ids_json, confidence, importance, status,
                sensitivity, version, updated_by, change_reason,
                created_at, updated_at
            FROM memories
            WHERE character_id = ? AND memory_key = ?
            ORDER BY version DESC, updated_at DESC, rowid DESC;
            """,
            (character_id, memory_key),
        )
        rows = await cursor.fetchall()
        return [self._row_to_record(r) for r in rows]

    async def list_active_for_retrieval(
        self,
        character_id: str,
        *,
        min_confidence: float = 0.65,
        limit: int = 6,
    ) -> list[MemoryRecord]:
        """Fetch top active non-sensitive memories meeting minimum confidence."""
        if limit <= 0:
            return []
        cursor = await self.conn.execute(
            """
            SELECT
                id, character_id, memory_type, memory_key, content,
                source_message_ids_json, confidence, importance, status,
                sensitivity, version, updated_by, change_reason,
                created_at, updated_at
            FROM memories
            WHERE character_id = ?
              AND status = 'active'
              AND sensitivity = 'non_sensitive'
              AND confidence >= ?
            ORDER BY importance DESC, updated_at DESC, rowid DESC
            LIMIT ?;
            """,
            (character_id, min_confidence, limit),
        )
        rows = await cursor.fetchall()
        return [self._row_to_record(r) for r in rows]

    async def has_user_owned_key(self, character_id: str, memory_key: str) -> bool:
        """Return True if any row for `(character_id, memory_key)` has `updated_by = 'user'`."""
        cursor = await self.conn.execute(
            """
            SELECT 1
            FROM memories
            WHERE character_id = ?
              AND memory_key = ?
              AND updated_by = 'user'
            LIMIT 1;
            """,
            (character_id, memory_key),
        )
        row = await cursor.fetchone()
        return row is not None

    async def count_recent_automation_writes(
        self,
        character_id: str,
        since_iso: str,
    ) -> int:
        """Count memories automatically created for `character_id` at or after `since_iso`."""
        cursor = await self.conn.execute(
            """
            SELECT COUNT(*) AS cnt
            FROM memories
            WHERE character_id = ?
              AND updated_by = 'automation'
              AND created_at >= ?;
            """,
            (character_id, since_iso),
        )
        row = await cursor.fetchone()
        return int(row["cnt"]) if row is not None else 0

    async def get_earliest_activity_timestamp(self, character_id: str) -> str | None:
        """Return earliest UTC ISO timestamp across `messages` and `memories` for `character_id`."""
        candidates: list[tuple[datetime, str]] = []
        msg_cursor = await self.conn.execute(
            """
            SELECT MIN(m.created_at) AS min_ts
            FROM messages m
            JOIN conversations c ON c.id = m.conversation_id
            WHERE c.character_id = ?;
            """,
            (character_id,),
        )
        msg_row = await msg_cursor.fetchone()
        if msg_row is not None and msg_row["min_ts"]:
            raw_msg_ts = str(msg_row["min_ts"])
            try:
                candidates.append((_parse_utc_iso(raw_msg_ts), raw_msg_ts))
            except ValueError:
                pass

        mem_cursor = await self.conn.execute(
            """
            SELECT MIN(created_at) AS min_ts
            FROM memories
            WHERE character_id = ?;
            """,
            (character_id,),
        )
        mem_row = await mem_cursor.fetchone()
        if mem_row is not None and mem_row["min_ts"]:
            raw_mem_ts = str(mem_row["min_ts"])
            try:
                candidates.append((_parse_utc_iso(raw_mem_ts), raw_mem_ts))
            except ValueError:
                pass

        if not candidates:
            return None
        candidates.sort(key=lambda item: item[0])
        return candidates[0][1]


class MemoryChangeLogRepository:
    """Append-only repository for `memory_change_log` audit entries."""

    def __init__(self, conn: aiosqlite.Connection) -> None:
        self.conn = conn

    @staticmethod
    def _row_to_record(row: aiosqlite.Row) -> MemoryChangeLogRecord:
        return MemoryChangeLogRecord(
            log_id=str(row["log_id"]),
            memory_id=str(row["memory_id"]),
            action=str(row["action"]),
            actor=str(row["actor"]),
            version=int(row["version"]),
            reason=str(row["reason"]),
            previous_snapshot_json=_parse_optional_dict(row["previous_snapshot_json"]),
            new_snapshot_json=_parse_optional_dict(row["new_snapshot_json"]),
            created_at=str(row["created_at"]),
        )

    async def append(
        self,
        record: MemoryChangeLogRecord,
        *,
        commit: bool = True,
    ) -> MemoryChangeLogRecord:
        """Append a new immutable change log entry."""
        prev_json = (
            json.dumps(record.previous_snapshot_json, ensure_ascii=False)
            if record.previous_snapshot_json is not None
            else None
        )
        new_json = (
            json.dumps(record.new_snapshot_json, ensure_ascii=False)
            if record.new_snapshot_json is not None
            else None
        )
        await self.conn.execute(
            """
            INSERT INTO memory_change_log (
                log_id,
                memory_id,
                action,
                actor,
                version,
                reason,
                previous_snapshot_json,
                new_snapshot_json,
                created_at
            )
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?);
            """,
            (
                record.log_id,
                record.memory_id,
                record.action,
                record.actor,
                record.version,
                record.reason,
                prev_json,
                new_json,
                record.created_at,
            ),
        )
        if commit:
            await self.conn.commit()
        return record

    async def get(self, log_id: str) -> MemoryChangeLogRecord | None:
        """Fetch a single change log entry by `log_id`."""
        cursor = await self.conn.execute(
            """
            SELECT
                log_id, memory_id, action, actor, version, reason,
                previous_snapshot_json, new_snapshot_json, created_at
            FROM memory_change_log
            WHERE log_id = ?;
            """,
            (log_id,),
        )
        row = await cursor.fetchone()
        return self._row_to_record(row) if row is not None else None

    async def list_by_character(
        self,
        character_id: str,
        *,
        memory_id: str | None = None,
        limit: int = 100,
        offset: int = 0,
    ) -> list[MemoryChangeLogRecord]:
        """List change log entries for a character, optionally filtered by `memory_id`."""
        if limit <= 0:
            return []

        if memory_id is not None:
            cursor = await self.conn.execute(
                """
                SELECT
                    l.log_id, l.memory_id, l.action, l.actor, l.version, l.reason,
                    l.previous_snapshot_json, l.new_snapshot_json, l.created_at
                FROM memory_change_log l
                JOIN memories m ON m.id = l.memory_id
                WHERE m.character_id = ? AND l.memory_id = ?
                ORDER BY l.created_at DESC, l.rowid DESC
                LIMIT ? OFFSET ?;
                """,
                (character_id, memory_id, limit, offset),
            )
        else:
            cursor = await self.conn.execute(
                """
                SELECT
                    l.log_id, l.memory_id, l.action, l.actor, l.version, l.reason,
                    l.previous_snapshot_json, l.new_snapshot_json, l.created_at
                FROM memory_change_log l
                JOIN memories m ON m.id = l.memory_id
                WHERE m.character_id = ?
                ORDER BY l.created_at DESC, l.rowid DESC
                LIMIT ? OFFSET ?;
                """,
                (character_id, limit, offset),
            )
        rows = await cursor.fetchall()
        return [self._row_to_record(r) for r in rows]

    async def list_by_memory(
        self,
        memory_id: str,
        *,
        limit: int = 100,
    ) -> list[MemoryChangeLogRecord]:
        """List change log entries for a specific `memory_id`."""
        if limit <= 0:
            return []
        cursor = await self.conn.execute(
            """
            SELECT
                log_id, memory_id, action, actor, version, reason,
                previous_snapshot_json, new_snapshot_json, created_at
            FROM memory_change_log
            WHERE memory_id = ?
            ORDER BY created_at DESC, rowid DESC
            LIMIT ?;
            """,
            (memory_id, limit),
        )
        rows = await cursor.fetchall()
        return [self._row_to_record(r) for r in rows]


class RelationshipProfileRepository:
    """Repository for `relationship_profiles` table."""

    def __init__(self, conn: aiosqlite.Connection) -> None:
        self.conn = conn

    @staticmethod
    def _row_to_record(row: aiosqlite.Row) -> RelationshipProfileRecord:
        return RelationshipProfileRecord(
            character_id=str(row["character_id"]),
            bond_level=int(row["bond_level"]),
            bond_xp=int(row["bond_xp"]),
            total_turns=int(row["total_turns"]),
            preferred_topics_json=_parse_str_list(row["preferred_topics_json"]),
            memory_enabled=bool(row["memory_enabled"]),
            version=int(row["version"]),
            updated_at=str(row["updated_at"]),
        )

    async def get(self, character_id: str) -> RelationshipProfileRecord | None:
        """Fetch relationship profile for a character."""
        cursor = await self.conn.execute(
            """
            SELECT
                character_id, bond_level, bond_xp, total_turns,
                preferred_topics_json, memory_enabled, version, updated_at
            FROM relationship_profiles
            WHERE character_id = ?;
            """,
            (character_id,),
        )
        row = await cursor.fetchone()
        return self._row_to_record(row) if row is not None else None

    async def get_or_create_default(
        self,
        character_id: str,
        *,
        commit: bool = True,
    ) -> RelationshipProfileRecord:
        """Fetch existing profile or idempotently insert and return default profile."""
        now_iso = datetime.now(UTC).isoformat()
        await self.conn.execute(
            """
            INSERT OR IGNORE INTO relationship_profiles (
                character_id,
                bond_level,
                bond_xp,
                total_turns,
                preferred_topics_json,
                memory_enabled,
                version,
                updated_at
            )
            VALUES (?, 1, 0, 0, '[]', 1, 1, ?);
            """,
            (character_id, now_iso),
        )
        if commit:
            await self.conn.commit()
        profile = await self.get(character_id)
        assert profile is not None
        return profile

    async def upsert(
        self,
        profile: RelationshipProfileRecord,
        *,
        commit: bool = True,
    ) -> RelationshipProfileRecord:
        """Insert or update a relationship profile record."""
        await self.conn.execute(
            """
            INSERT INTO relationship_profiles (
                character_id,
                bond_level,
                bond_xp,
                total_turns,
                preferred_topics_json,
                memory_enabled,
                version,
                updated_at
            )
            VALUES (?, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(character_id) DO UPDATE SET
                bond_level = excluded.bond_level,
                bond_xp = excluded.bond_xp,
                total_turns = excluded.total_turns,
                preferred_topics_json = excluded.preferred_topics_json,
                memory_enabled = excluded.memory_enabled,
                version = excluded.version,
                updated_at = excluded.updated_at;
            """,
            (
                profile.character_id,
                profile.bond_level,
                profile.bond_xp,
                profile.total_turns,
                json.dumps(profile.preferred_topics_json, ensure_ascii=False),
                1 if profile.memory_enabled else 0,
                profile.version,
                profile.updated_at,
            ),
        )
        if commit:
            await self.conn.commit()
        saved = await self.get(profile.character_id)
        assert saved is not None
        return saved

    async def set_memory_enabled(
        self,
        character_id: str,
        enabled: bool,
        *,
        commit: bool = True,
    ) -> RelationshipProfileRecord:
        """Toggle `memory_enabled`, increment `version`, and refresh `updated_at`."""
        profile = await self.get_or_create_default(character_id, commit=False)
        profile.memory_enabled = enabled
        profile.version += 1
        profile.updated_at = datetime.now(UTC).isoformat()
        return await self.upsert(profile, commit=commit)


def _parse_utc_iso(value: str) -> datetime:
    """Parse an ISO-8601 timestamp string into a timezone-aware UTC datetime."""
    normalized = value.strip()
    if normalized.endswith(("Z", "z")):
        normalized = normalized[:-1] + "+00:00"
    parsed = datetime.fromisoformat(normalized)
    if parsed.tzinfo is None:
        return parsed.replace(tzinfo=UTC)
    return parsed.astimezone(UTC)


@dataclass
class ProactiveRuleRecord:
    """Per-character proactive companion policy rules and toggles (`proactive_rules`)."""

    character_id: str
    enabled: bool = False
    timezone: str = "Asia/Ho_Chi_Minh"
    quiet_hours_enabled: bool = True
    quiet_hours_start: str = "22:00"
    quiet_hours_end: str = "08:00"
    max_messages_per_day: int = 2
    cooldown_minutes: int = 240
    inactivity_enabled: bool = False
    inactivity_minutes: int = 120
    reminders_enabled: bool = False
    bedtime_enabled: bool = False
    bedtime_time: str = "23:00"
    updated_at: str = field(default_factory=lambda: datetime.now(UTC).isoformat())


@dataclass
class ReminderRecord:
    """Persisted user/companion reminder record (`reminders`)."""

    id: str
    character_id: str
    title: str
    reminder_type: str = "scheduled"
    due_at: str = field(default_factory=lambda: datetime.now(UTC).isoformat())
    repeat_rule: str = "none"
    status: str = "pending"
    snoozed_until: str | None = None
    last_triggered_at: str | None = None
    created_at: str = field(default_factory=lambda: datetime.now(UTC).isoformat())
    updated_at: str = field(default_factory=lambda: datetime.now(UTC).isoformat())


@dataclass
class ProactiveEventRecord:
    """Audit log entry for a proactive policy evaluation and delivery (`proactive_events`)."""

    id: str
    character_id: str
    trigger_type: str
    dedupe_key: str
    decision: str
    reason_code: str
    reminder_id: str | None = None
    message_ja: str = ""
    subtitle_vi: str = ""
    emotion: str = "neutral"
    created_at: str = field(default_factory=lambda: datetime.now(UTC).isoformat())


class ProactiveRuleRepository:
    """Repository for `proactive_rules` table."""

    def __init__(self, conn: aiosqlite.Connection) -> None:
        self.conn = conn

    @staticmethod
    def _row_to_record(row: aiosqlite.Row) -> ProactiveRuleRecord:
        return ProactiveRuleRecord(
            character_id=str(row["character_id"]),
            enabled=bool(row["enabled"]),
            timezone=str(row["timezone"]),
            quiet_hours_enabled=bool(row["quiet_hours_enabled"]),
            quiet_hours_start=str(row["quiet_hours_start"]),
            quiet_hours_end=str(row["quiet_hours_end"]),
            max_messages_per_day=int(row["max_messages_per_day"]),
            cooldown_minutes=int(row["cooldown_minutes"]),
            inactivity_enabled=bool(row["inactivity_enabled"]),
            inactivity_minutes=int(row["inactivity_minutes"]),
            reminders_enabled=bool(row["reminders_enabled"]),
            bedtime_enabled=bool(row["bedtime_enabled"]),
            bedtime_time=str(row["bedtime_time"]),
            updated_at=str(row["updated_at"]),
        )

    async def get(self, character_id: str) -> ProactiveRuleRecord | None:
        """Fetch proactive rules for `character_id`, or None if not created yet."""
        cursor = await self.conn.execute(
            """
            SELECT
                character_id, enabled, timezone, quiet_hours_enabled,
                quiet_hours_start, quiet_hours_end,
                max_messages_per_day, cooldown_minutes, inactivity_enabled, inactivity_minutes,
                reminders_enabled, bedtime_enabled, bedtime_time, updated_at
            FROM proactive_rules
            WHERE character_id = ?;
            """,
            (character_id,),
        )
        row = await cursor.fetchone()
        return self._row_to_record(row) if row is not None else None

    async def get_or_create_default(
        self,
        character_id: str,
        *,
        commit: bool = True,
    ) -> ProactiveRuleRecord:
        """Fetch existing rule or idempotently insert safe opt-in defaults."""
        now_iso = datetime.now(UTC).isoformat()
        await self.conn.execute(
            """
            INSERT OR IGNORE INTO proactive_rules (
                character_id,
                enabled,
                timezone,
                quiet_hours_enabled,
                quiet_hours_start,
                quiet_hours_end,
                max_messages_per_day,
                cooldown_minutes,
                inactivity_enabled,
                inactivity_minutes,
                reminders_enabled,
                bedtime_enabled,
                bedtime_time,
                updated_at
            )
            VALUES (?, 0, 'Asia/Ho_Chi_Minh', 1, '22:00', '08:00', 2, 240, 0, 120, 0, 0, '23:00', ?);
            """,
            (character_id, now_iso),
        )
        if commit:
            await self.conn.commit()
        record = await self.get(character_id)
        assert record is not None
        return record

    async def upsert(
        self,
        rule: ProactiveRuleRecord,
        *,
        commit: bool = True,
    ) -> ProactiveRuleRecord:
        """Insert or update proactive rules for `rule.character_id`."""
        await self.conn.execute(
            """
            INSERT INTO proactive_rules (
                character_id,
                enabled,
                timezone,
                quiet_hours_enabled,
                quiet_hours_start,
                quiet_hours_end,
                max_messages_per_day,
                cooldown_minutes,
                inactivity_enabled,
                inactivity_minutes,
                reminders_enabled,
                bedtime_enabled,
                bedtime_time,
                updated_at
            )
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(character_id) DO UPDATE SET
                enabled = excluded.enabled,
                timezone = excluded.timezone,
                quiet_hours_enabled = excluded.quiet_hours_enabled,
                quiet_hours_start = excluded.quiet_hours_start,
                quiet_hours_end = excluded.quiet_hours_end,
                max_messages_per_day = excluded.max_messages_per_day,
                cooldown_minutes = excluded.cooldown_minutes,
                inactivity_enabled = excluded.inactivity_enabled,
                inactivity_minutes = excluded.inactivity_minutes,
                reminders_enabled = excluded.reminders_enabled,
                bedtime_enabled = excluded.bedtime_enabled,
                bedtime_time = excluded.bedtime_time,
                updated_at = excluded.updated_at;
            """,
            (
                rule.character_id,
                1 if rule.enabled else 0,
                rule.timezone,
                1 if rule.quiet_hours_enabled else 0,
                rule.quiet_hours_start,
                rule.quiet_hours_end,
                rule.max_messages_per_day,
                rule.cooldown_minutes,
                1 if rule.inactivity_enabled else 0,
                rule.inactivity_minutes,
                1 if rule.reminders_enabled else 0,
                1 if rule.bedtime_enabled else 0,
                rule.bedtime_time,
                rule.updated_at,
            ),
        )
        if commit:
            await self.conn.commit()
        saved = await self.get(rule.character_id)
        assert saved is not None
        return saved


class ReminderRepository:
    """Repository for `reminders` table."""

    def __init__(self, conn: aiosqlite.Connection) -> None:
        self.conn = conn

    @staticmethod
    def _row_to_record(row: aiosqlite.Row) -> ReminderRecord:
        return ReminderRecord(
            id=str(row["id"]),
            character_id=str(row["character_id"]),
            title=str(row["title"]),
            reminder_type=str(row["reminder_type"]),
            due_at=str(row["due_at"]),
            repeat_rule=str(row["repeat_rule"]),
            status=str(row["status"]),
            snoozed_until=str(row["snoozed_until"]) if row["snoozed_until"] is not None else None,
            last_triggered_at=(
                str(row["last_triggered_at"]) if row["last_triggered_at"] is not None else None
            ),
            created_at=str(row["created_at"]),
            updated_at=str(row["updated_at"]),
        )

    async def create(
        self,
        record: ReminderRecord,
        *,
        commit: bool = True,
    ) -> ReminderRecord:
        """Insert a new reminder record."""
        await self.conn.execute(
            """
            INSERT INTO reminders (
                id,
                character_id,
                title,
                reminder_type,
                due_at,
                repeat_rule,
                status,
                snoozed_until,
                last_triggered_at,
                created_at,
                updated_at
            )
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?);
            """,
            (
                record.id,
                record.character_id,
                record.title,
                record.reminder_type,
                record.due_at,
                record.repeat_rule,
                record.status,
                record.snoozed_until,
                record.last_triggered_at,
                record.created_at,
                record.updated_at,
            ),
        )
        if commit:
            await self.conn.commit()
        return record

    async def get(self, reminder_id: str) -> ReminderRecord | None:
        """Fetch a single reminder by ID."""
        cursor = await self.conn.execute(
            """
            SELECT
                id, character_id, title, reminder_type, due_at, repeat_rule,
                status, snoozed_until, last_triggered_at, created_at, updated_at
            FROM reminders
            WHERE id = ?;
            """,
            (reminder_id,),
        )
        row = await cursor.fetchone()
        return self._row_to_record(row) if row is not None else None

    async def update(
        self,
        record: ReminderRecord,
        *,
        commit: bool = True,
    ) -> ReminderRecord | None:
        """Update an existing reminder record by ID. Returns None if not found."""
        cursor = await self.conn.execute(
            """
            UPDATE reminders
            SET
                character_id = ?,
                title = ?,
                reminder_type = ?,
                due_at = ?,
                repeat_rule = ?,
                status = ?,
                snoozed_until = ?,
                last_triggered_at = ?,
                updated_at = ?
            WHERE id = ?;
            """,
            (
                record.character_id,
                record.title,
                record.reminder_type,
                record.due_at,
                record.repeat_rule,
                record.status,
                record.snoozed_until,
                record.last_triggered_at,
                record.updated_at,
                record.id,
            ),
        )
        if cursor.rowcount == 0:
            return None
        if commit:
            await self.conn.commit()
        return await self.get(record.id)

    async def delete(
        self,
        reminder_id: str,
        *,
        commit: bool = True,
    ) -> bool:
        """Delete a reminder by ID."""
        cursor = await self.conn.execute(
            "DELETE FROM reminders WHERE id = ?;",
            (reminder_id,),
        )
        if commit:
            await self.conn.commit()
        return cursor.rowcount > 0

    async def list_by_character(
        self,
        character_id: str,
        *,
        status: str | None = None,
        limit: int = 200,
        offset: int = 0,
    ) -> list[ReminderRecord]:
        """List reminders for `character_id` ordered by due_at ASC."""
        if limit <= 0:
            return []

        if status is not None:
            cursor = await self.conn.execute(
                """
                SELECT
                    id, character_id, title, reminder_type, due_at, repeat_rule,
                    status, snoozed_until, last_triggered_at, created_at, updated_at
                FROM reminders
                WHERE character_id = ? AND status = ?
                ORDER BY due_at ASC, rowid ASC
                LIMIT ? OFFSET ?;
                """,
                (character_id, status, limit, offset),
            )
        else:
            cursor = await self.conn.execute(
                """
                SELECT
                    id, character_id, title, reminder_type, due_at, repeat_rule,
                    status, snoozed_until, last_triggered_at, created_at, updated_at
                FROM reminders
                WHERE character_id = ?
                ORDER BY due_at ASC, rowid ASC
                LIMIT ? OFFSET ?;
                """,
                (character_id, limit, offset),
            )
        rows = await cursor.fetchall()
        return [self._row_to_record(r) for r in rows]

    async def list_due(
        self,
        character_id: str,
        now_iso: str,
    ) -> list[ReminderRecord]:
        """List pending/snoozed reminders whose `due_at <= now_iso`, ordered by `due_at` ASC."""
        now_dt = _parse_utc_iso(now_iso)
        cursor = await self.conn.execute(
            """
            SELECT
                id, character_id, title, reminder_type, due_at, repeat_rule,
                status, snoozed_until, last_triggered_at, created_at, updated_at
            FROM reminders
            WHERE character_id = ?
              AND status IN ('pending', 'snoozed')
            ORDER BY due_at ASC, rowid ASC;
            """,
            (character_id,),
        )
        rows = await cursor.fetchall()
        due_items: list[tuple[datetime, ReminderRecord]] = []
        for row in rows:
            record = self._row_to_record(row)
            try:
                due_dt = _parse_utc_iso(record.due_at)
            except ValueError:
                continue
            if due_dt <= now_dt:
                due_items.append((due_dt, record))
        due_items.sort(key=lambda item: item[0])
        return [item[1] for item in due_items]


class ProactiveEventRepository:
    """Repository for `proactive_events` audit & decision log table."""

    def __init__(self, conn: aiosqlite.Connection) -> None:
        self.conn = conn

    @staticmethod
    def _row_to_record(row: aiosqlite.Row) -> ProactiveEventRecord:
        return ProactiveEventRecord(
            id=str(row["id"]),
            character_id=str(row["character_id"]),
            trigger_type=str(row["trigger_type"]),
            dedupe_key=str(row["dedupe_key"]),
            decision=str(row["decision"]),
            reason_code=str(row["reason_code"]),
            reminder_id=str(row["reminder_id"]) if row["reminder_id"] is not None else None,
            message_ja=str(row["message_ja"]),
            subtitle_vi=str(row["subtitle_vi"]),
            emotion=str(row["emotion"]),
            created_at=str(row["created_at"]),
        )

    async def append(
        self,
        record: ProactiveEventRecord,
        *,
        commit: bool = True,
    ) -> ProactiveEventRecord:
        """Append a proactive policy evaluation / delivery event."""
        await self.conn.execute(
            """
            INSERT INTO proactive_events (
                id,
                character_id,
                trigger_type,
                dedupe_key,
                decision,
                reason_code,
                reminder_id,
                message_ja,
                subtitle_vi,
                emotion,
                created_at
            )
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?);
            """,
            (
                record.id,
                record.character_id,
                record.trigger_type,
                record.dedupe_key,
                record.decision,
                record.reason_code,
                record.reminder_id,
                record.message_ja,
                record.subtitle_vi,
                record.emotion,
                record.created_at,
            ),
        )
        if commit:
            await self.conn.commit()
        return record

    async def get(self, event_id: str) -> ProactiveEventRecord | None:
        """Fetch a single proactive event by ID."""
        cursor = await self.conn.execute(
            """
            SELECT
                id, character_id, trigger_type, dedupe_key, decision, reason_code,
                reminder_id, message_ja, subtitle_vi, emotion, created_at
            FROM proactive_events
            WHERE id = ?;
            """,
            (event_id,),
        )
        row = await cursor.fetchone()
        return self._row_to_record(row) if row is not None else None

    async def list_by_character(
        self,
        character_id: str,
        *,
        decision: str | None = None,
        trigger_type: str | None = None,
        limit: int = 100,
        offset: int = 0,
    ) -> list[ProactiveEventRecord]:
        """List proactive events for a character newest-first with optional filters."""
        if limit <= 0:
            return []

        conditions = ["character_id = ?"]
        params: list[Any] = [character_id]
        if decision is not None:
            conditions.append("decision = ?")
            params.append(decision)
        if trigger_type is not None:
            conditions.append("trigger_type = ?")
            params.append(trigger_type)

        where_clause = " AND ".join(conditions)
        params.extend([limit, offset])

        cursor = await self.conn.execute(
            f"""
            SELECT
                id, character_id, trigger_type, dedupe_key, decision, reason_code,
                reminder_id, message_ja, subtitle_vi, emotion, created_at
            FROM proactive_events
            WHERE {where_clause}
            ORDER BY created_at DESC, rowid DESC
            LIMIT ? OFFSET ?;
            """,
            tuple(params),
        )
        rows = await cursor.fetchall()
        return [self._row_to_record(r) for r in rows]

    async def has_delivered_dedupe_key(
        self,
        character_id: str,
        dedupe_key: str,
    ) -> bool:
        """Return True if a proactive event with `(character_id, dedupe_key)` was delivered."""
        cursor = await self.conn.execute(
            """
            SELECT 1
            FROM proactive_events
            WHERE character_id = ?
              AND dedupe_key = ?
              AND decision = 'delivered'
            LIMIT 1;
            """,
            (character_id, dedupe_key),
        )
        row = await cursor.fetchone()
        return row is not None

    async def has_logged_decision(
        self,
        character_id: str,
        dedupe_key: str,
        decision: str,
        reason_code: str,
    ) -> bool:
        """Return True if the exact `(dedupe_key, decision, reason_code)` was already logged."""
        cursor = await self.conn.execute(
            """
            SELECT 1
            FROM proactive_events
            WHERE character_id = ?
              AND dedupe_key = ?
              AND decision = ?
              AND reason_code = ?
            LIMIT 1;
            """,
            (character_id, dedupe_key, decision, reason_code),
        )
        row = await cursor.fetchone()
        return row is not None

    async def get_last_delivered(
        self,
        character_id: str,
        *,
        trigger_types: Sequence[str] | None = None,
    ) -> ProactiveEventRecord | None:
        """Fetch the most recent delivered proactive event for `character_id`."""
        clean_types = [t for t in (trigger_types or ()) if t]
        if clean_types:
            placeholders = ", ".join("?" for _ in clean_types)
            cursor = await self.conn.execute(
                f"""
                SELECT
                    id, character_id, trigger_type, dedupe_key, decision, reason_code,
                    reminder_id, message_ja, subtitle_vi, emotion, created_at
                FROM proactive_events
                WHERE character_id = ?
                  AND decision = 'delivered'
                  AND trigger_type IN ({placeholders})
                ORDER BY created_at DESC, rowid DESC
                LIMIT 1;
                """,
                (character_id, *clean_types),
            )
        else:
            cursor = await self.conn.execute(
                """
                SELECT
                    id, character_id, trigger_type, dedupe_key, decision, reason_code,
                    reminder_id, message_ja, subtitle_vi, emotion, created_at
                FROM proactive_events
                WHERE character_id = ?
                  AND decision = 'delivered'
                ORDER BY created_at DESC, rowid DESC
                LIMIT 1;
                """,
                (character_id,),
            )
        row = await cursor.fetchone()
        return self._row_to_record(row) if row is not None else None

    async def count_delivered_between(
        self,
        character_id: str,
        start_iso: str,
        end_iso: str,
        *,
        trigger_types: Sequence[str] | None = None,
    ) -> int:
        """Count delivered events for `character_id` in `[start_iso, end_iso)`."""
        start_dt = _parse_utc_iso(start_iso)
        end_dt = _parse_utc_iso(end_iso)
        clean_types = [t for t in (trigger_types or ()) if t]
        if clean_types:
            placeholders = ", ".join("?" for _ in clean_types)
            cursor = await self.conn.execute(
                f"""
                SELECT created_at
                FROM proactive_events
                WHERE character_id = ?
                  AND decision = 'delivered'
                  AND trigger_type IN ({placeholders});
                """,
                (character_id, *clean_types),
            )
        else:
            cursor = await self.conn.execute(
                """
                SELECT created_at
                FROM proactive_events
                WHERE character_id = ?
                  AND decision = 'delivered';
                """,
                (character_id,),
            )
        rows = await cursor.fetchall()
        count = 0
        for row in rows:
            try:
                created_dt = _parse_utc_iso(str(row["created_at"]))
            except ValueError:
                continue
            if start_dt <= created_dt < end_dt:
                count += 1
        return count


class AppSettingRepository:
    """Repository for non-secret `app_settings` key-value configuration table."""

    def __init__(self, conn: aiosqlite.Connection) -> None:
        self.conn = conn

    async def get(self, key: str) -> str | None:
        """Fetch a persisted setting value by `key`, or None if unset."""
        cursor = await self.conn.execute(
            "SELECT value FROM app_settings WHERE key = ?;",
            (key,),
        )
        row = await cursor.fetchone()
        return str(row["value"]) if row is not None else None

    async def set(
        self,
        key: str,
        value: str,
        *,
        commit: bool = True,
    ) -> str:
        """Insert or update a setting value for `key`."""
        now_iso = datetime.now(UTC).isoformat()
        await self.conn.execute(
            """
            INSERT INTO app_settings (key, value, updated_at)
            VALUES (?, ?, ?)
            ON CONFLICT(key) DO UPDATE SET
                value = excluded.value,
                updated_at = excluded.updated_at;
            """,
            (key, value, now_iso),
        )
        if commit:
            await self.conn.commit()
        return value
