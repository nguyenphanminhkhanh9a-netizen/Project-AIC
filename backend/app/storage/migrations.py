"""Versioned SQLite schema migrations for Project AIC.

Corresponds to Section 9.1 of docs/AIC_ARCHITECTURE_v0.5.md and Section 3.5 of Milestone M0.
Tracks applied versions in `schema_migrations` and guarantees idempotency.
"""

from __future__ import annotations

import json
import logging
from collections.abc import Awaitable, Callable
from datetime import UTC, datetime

import aiosqlite

logger = logging.getLogger("project_aic.storage.migrations")

# Migration definition tuple: (version, name, sql_or_callable)
MIGRATION_V1_SQL = """
-- Core character definition table
CREATE TABLE IF NOT EXISTS characters (
    id TEXT PRIMARY KEY,
    display_name TEXT NOT NULL,
    pack_version TEXT NOT NULL DEFAULT '1.0',
    config_path TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL
);

-- Conversation sessions table
CREATE TABLE IF NOT EXISTS conversations (
    id TEXT PRIMARY KEY,
    character_id TEXT NOT NULL,
    title TEXT,
    status TEXT NOT NULL DEFAULT 'active',
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    FOREIGN KEY (character_id) REFERENCES characters (id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_conversations_character_id ON conversations (character_id);
CREATE INDEX IF NOT EXISTS idx_conversations_updated_at ON conversations (updated_at);

-- Messages per conversation table
CREATE TABLE IF NOT EXISTS messages (
    id TEXT PRIMARY KEY,
    conversation_id TEXT NOT NULL,
    role TEXT NOT NULL,
    text TEXT NOT NULL,
    locale TEXT NOT NULL DEFAULT 'ja-JP',
    metadata_json TEXT NOT NULL DEFAULT '{}',
    created_at TEXT NOT NULL,
    FOREIGN KEY (conversation_id) REFERENCES conversations (id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_messages_conversation_id ON messages (conversation_id);
CREATE INDEX IF NOT EXISTS idx_messages_created_at ON messages (created_at);
"""

MIGRATION_V2_SQL = """
-- Non-secret AI provider profile metadata per capability (ADR-014 / M1 Task 1.1)
-- Raw API keys and secrets are NEVER stored in SQLite; they live strictly in OS Credential Vault.
CREATE TABLE IF NOT EXISTS provider_profiles (
    profile_id TEXT PRIMARY KEY,
    capability TEXT NOT NULL CHECK (capability IN ('llm', 'stt', 'tts', 'embedding')),
    provider TEXT NOT NULL DEFAULT 'gemini',
    model_id TEXT NOT NULL DEFAULT 'gemini-2.5-flash',
    access_mode TEXT NOT NULL DEFAULT 'byok_direct'
        CHECK (access_mode IN ('byok_direct', 'local', 'managed_gateway')),
    credential_ref TEXT NOT NULL,
    base_url TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'missing'
        CHECK (status IN ('missing', 'configured', 'connection_failed', 'needs_reauth')),
    disclosure_accepted INTEGER NOT NULL DEFAULT 0
        CHECK (disclosure_accepted IN (0, 1)),
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_provider_profiles_capability
    ON provider_profiles (capability);
CREATE INDEX IF NOT EXISTS idx_provider_profiles_capability_provider
    ON provider_profiles (capability, provider);
"""

MIGRATION_V3_SQL = """
-- Non-secret capability metadata (e.g. GPT-SoVITS ref_audio_path, prompt_text, tts_enabled)
ALTER TABLE provider_profiles ADD COLUMN extra_config_json TEXT NOT NULL DEFAULT '{}';
"""

MIGRATION_V4_SQL = """
-- M4 Task 4.1: Automatic long-term memories (never stores secrets or credentials)
CREATE TABLE IF NOT EXISTS memories (
    id TEXT PRIMARY KEY,
    character_id TEXT NOT NULL,
    memory_type TEXT NOT NULL
        CHECK (memory_type IN ('preference', 'fact', 'goal', 'routine', 'relationship')),
    memory_key TEXT NOT NULL,
    content TEXT NOT NULL,
    source_message_ids_json TEXT NOT NULL DEFAULT '[]',
    confidence REAL NOT NULL
        CHECK (confidence >= 0.0 AND confidence <= 1.0),
    importance REAL NOT NULL DEFAULT 0.5
        CHECK (importance >= 0.0 AND importance <= 1.0),
    status TEXT NOT NULL DEFAULT 'active'
        CHECK (status IN ('active', 'low_confidence', 'conflict', 'superseded', 'deleted')),
    sensitivity TEXT NOT NULL DEFAULT 'non_sensitive'
        CHECK (sensitivity IN ('non_sensitive')),
    version INTEGER NOT NULL DEFAULT 1
        CHECK (version >= 1),
    updated_by TEXT NOT NULL DEFAULT 'automation'
        CHECK (updated_by IN ('automation', 'user')),
    change_reason TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_memories_character_status
    ON memories (character_id, status);
CREATE INDEX IF NOT EXISTS idx_memories_character_key
    ON memories (character_id, memory_key);
CREATE INDEX IF NOT EXISTS idx_memories_retrieval
    ON memories (character_id, status, sensitivity, importance DESC, updated_at DESC);
CREATE UNIQUE INDEX IF NOT EXISTS idx_memories_active_unique
    ON memories (character_id, memory_key)
    WHERE status = 'active';

-- Append-only audit log for every memory mutation and undo
CREATE TABLE IF NOT EXISTS memory_change_log (
    log_id TEXT PRIMARY KEY,
    memory_id TEXT NOT NULL,
    action TEXT NOT NULL
        CHECK (action IN ('create', 'update', 'supersede', 'delete', 'undo')),
    actor TEXT NOT NULL
        CHECK (actor IN ('automation', 'user')),
    version INTEGER NOT NULL
        CHECK (version >= 1),
    reason TEXT NOT NULL DEFAULT '',
    previous_snapshot_json TEXT,
    new_snapshot_json TEXT,
    created_at TEXT NOT NULL,
    FOREIGN KEY (memory_id) REFERENCES memories (id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_memory_change_log_memory_id
    ON memory_change_log (memory_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_memory_change_log_created_at
    ON memory_change_log (created_at DESC);

-- Adaptive relationship profile per character (strictly separate from immutable persona.yaml)
CREATE TABLE IF NOT EXISTS relationship_profiles (
    character_id TEXT PRIMARY KEY,
    bond_level INTEGER NOT NULL DEFAULT 1
        CHECK (bond_level >= 1),
    bond_xp INTEGER NOT NULL DEFAULT 0
        CHECK (bond_xp >= 0 AND bond_xp <= 100),
    total_turns INTEGER NOT NULL DEFAULT 0
        CHECK (total_turns >= 0),
    preferred_topics_json TEXT NOT NULL DEFAULT '[]',
    memory_enabled INTEGER NOT NULL DEFAULT 1
        CHECK (memory_enabled IN (0, 1)),
    version INTEGER NOT NULL DEFAULT 1
        CHECK (version >= 1),
    updated_at TEXT NOT NULL
);
"""

MIGRATION_V5_SQL = """
-- M5 Task 5.1: Proactive companion rules, reminders, and policy decision audit events
CREATE TABLE IF NOT EXISTS proactive_rules (
    character_id TEXT PRIMARY KEY,
    enabled INTEGER NOT NULL DEFAULT 0
        CHECK (enabled IN (0, 1)),
    timezone TEXT NOT NULL DEFAULT 'Asia/Ho_Chi_Minh',
    quiet_hours_start TEXT NOT NULL DEFAULT '22:00',
    quiet_hours_end TEXT NOT NULL DEFAULT '08:00',
    max_messages_per_day INTEGER NOT NULL DEFAULT 2
        CHECK (max_messages_per_day >= 0),
    cooldown_minutes INTEGER NOT NULL DEFAULT 240
        CHECK (cooldown_minutes >= 0),
    inactivity_enabled INTEGER NOT NULL DEFAULT 0
        CHECK (inactivity_enabled IN (0, 1)),
    inactivity_minutes INTEGER NOT NULL DEFAULT 120
        CHECK (inactivity_minutes >= 1),
    reminders_enabled INTEGER NOT NULL DEFAULT 0
        CHECK (reminders_enabled IN (0, 1)),
    bedtime_enabled INTEGER NOT NULL DEFAULT 0
        CHECK (bedtime_enabled IN (0, 1)),
    bedtime_time TEXT NOT NULL DEFAULT '23:00',
    updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS reminders (
    id TEXT PRIMARY KEY,
    character_id TEXT NOT NULL,
    title TEXT NOT NULL,
    reminder_type TEXT NOT NULL
        CHECK (reminder_type IN ('scheduled', 'bedtime', 'break', 'custom')),
    due_at TEXT NOT NULL,
    repeat_rule TEXT NOT NULL DEFAULT 'none'
        CHECK (repeat_rule IN ('none', 'daily')),
    status TEXT NOT NULL DEFAULT 'pending'
        CHECK (status IN ('pending', 'snoozed', 'completed', 'dismissed')),
    snoozed_until TEXT,
    last_triggered_at TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_reminders_character_status_due
    ON reminders (character_id, status, due_at);

CREATE TABLE IF NOT EXISTS proactive_events (
    id TEXT PRIMARY KEY,
    character_id TEXT NOT NULL,
    trigger_type TEXT NOT NULL
        CHECK (trigger_type IN ('inactivity', 'reminder', 'bedtime')),
    dedupe_key TEXT NOT NULL,
    decision TEXT NOT NULL
        CHECK (decision IN ('delivered', 'deferred', 'dropped')),
    reason_code TEXT NOT NULL,
    reminder_id TEXT,
    message_ja TEXT NOT NULL DEFAULT '',
    subtitle_vi TEXT NOT NULL DEFAULT '',
    emotion TEXT NOT NULL DEFAULT 'neutral',
    created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_proactive_events_character_created
    ON proactive_events (character_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_proactive_events_character_dedupe
    ON proactive_events (character_id, dedupe_key);
"""

MIGRATION_V6_SQL = """
-- M6 Task 6.1: Non-secret runtime application settings (e.g. active_character_id)
CREATE TABLE IF NOT EXISTS app_settings (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL,
    updated_at TEXT NOT NULL
);
"""


async def _migrate_v7_onnx_voice_prosody_auto_mode(conn: aiosqlite.Connection) -> None:
    """Migrate legacy ONNX TTS profiles to explicit `prosody_mode` (`auto` vs `custom`)."""
    from app.providers.onnx_sbv2_tts import infer_onnx_prosody_mode

    cursor = await conn.execute(
        "SELECT profile_id, extra_config_json FROM provider_profiles "
        "WHERE capability = 'tts' AND provider = 'onnx_sbv2';"
    )
    rows = await cursor.fetchall()
    now_iso = datetime.now(UTC).isoformat()

    for row in rows:
        profile_id = str(row[0])
        raw_json = row[1]
        if not isinstance(raw_json, str) or not raw_json.strip():
            extra: dict[str, object] = {}
        else:
            try:
                parsed = json.loads(raw_json)
            except ValueError:
                logger.warning(
                    "Skipping Migration V7 for profile '%s': invalid extra_config_json.",
                    profile_id,
                )
                continue
            if not isinstance(parsed, dict):
                logger.warning(
                    "Skipping Migration V7 for profile '%s': extra_config_json is not a dict.",
                    profile_id,
                )
                continue
            extra = dict(parsed)

        if extra.get("prosody_mode") in ("auto", "custom"):
            continue

        mode = infer_onnx_prosody_mode(extra)
        if mode == "auto":
            extra["prosody_mode"] = "auto"
            for legacy_key in ("length_scale", "sdp_ratio", "noise_scale", "noise_scale_w"):
                extra.pop(legacy_key, None)
        else:
            extra["prosody_mode"] = "custom"

        await conn.execute(
            "UPDATE provider_profiles SET extra_config_json = ?, updated_at = ? "
            "WHERE profile_id = ?;",
            (json.dumps(extra, ensure_ascii=False), now_iso, profile_id),
        )


MIGRATION_V8_SQL = """
-- PR #69: Remove legacy GPT-SoVITS and Cloud TTS provider profiles (ONNX SBV2 sole TTS engine)
DELETE FROM provider_profiles
WHERE capability = 'tts'
  AND provider IN ('gpt_sovits', 'openai_tts', 'fish_audio', 'gemini_tts');
"""


async def _migrate_v9_proactive_quiet_hours_enabled(conn: aiosqlite.Connection) -> None:
    """PR #99: Idempotently add `quiet_hours_enabled` column to `proactive_rules`."""
    cursor = await conn.execute("PRAGMA table_info(proactive_rules);")
    rows = await cursor.fetchall()
    existing_cols = {str(row[1]) for row in rows}
    if "quiet_hours_enabled" not in existing_cols:
        await conn.execute(
            "ALTER TABLE proactive_rules "
            "ADD COLUMN quiet_hours_enabled INTEGER NOT NULL DEFAULT 1 "
            "CHECK (quiet_hours_enabled IN (0, 1));"
        )


MigrationStep = str | Callable[[aiosqlite.Connection], Awaitable[None]]

MIGRATIONS: list[tuple[int, str, MigrationStep]] = [
    (1, "001_initial_schema", MIGRATION_V1_SQL),
    (2, "002_provider_profiles", MIGRATION_V2_SQL),
    (3, "003_provider_profile_extra_config", MIGRATION_V3_SQL),
    (4, "004_automatic_memory_and_relationship_profiles", MIGRATION_V4_SQL),
    (5, "005_proactive_companion_tables", MIGRATION_V5_SQL),
    (6, "006_app_settings", MIGRATION_V6_SQL),
    (7, "007_onnx_voice_prosody_auto_mode", _migrate_v7_onnx_voice_prosody_auto_mode),
    (8, "008_remove_legacy_gpt_sovits_and_cloud_tts_profiles", MIGRATION_V8_SQL),
    (9, "009_proactive_quiet_hours_enabled", _migrate_v9_proactive_quiet_hours_enabled),
]


async def ensure_migrations_table(conn: aiosqlite.Connection) -> None:
    """Ensure the schema_migrations ledger table exists."""
    await conn.execute(
        """
        CREATE TABLE IF NOT EXISTS schema_migrations (
            version INTEGER PRIMARY KEY,
            name TEXT NOT NULL,
            applied_at TEXT NOT NULL
        );
        """
    )
    await conn.commit()


async def get_applied_versions(conn: aiosqlite.Connection) -> set[int]:
    """Retrieve all migration version numbers that have already been applied."""
    await ensure_migrations_table(conn)
    cursor = await conn.execute("SELECT version FROM schema_migrations ORDER BY version ASC;")
    rows = await cursor.fetchall()
    return {int(row[0]) for row in rows}


async def get_current_version(conn: aiosqlite.Connection) -> int:
    """Retrieve the highest migration version applied, or 0 if none."""
    applied = await get_applied_versions(conn)
    return max(applied) if applied else 0


async def run_migrations(conn: aiosqlite.Connection) -> int:
    """Apply all pending migrations in ascending order idempotently.

    Returns the latest applied schema version.
    """
    await ensure_migrations_table(conn)
    applied = await get_applied_versions(conn)

    for version, name, step in MIGRATIONS:
        if version not in applied:
            logger.info("Applying database migration V%d: %s", version, name)
            if isinstance(step, str):
                await conn.executescript(step)
            else:
                await step(conn)

            # Record migration in ledger
            now_iso = datetime.now(UTC).isoformat()
            await conn.execute(
                "INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?);",
                (version, name, now_iso),
            )
            await conn.commit()
            applied.add(version)
            logger.info("Migration V%d applied successfully.", version)
        else:
            logger.debug("Migration V%d (%s) already applied, skipping.", version, name)

    return max(applied) if applied else 0
