"""SQLite database connection and session management for Project AIC.

Implements ADR-007 and Section 3.5 of Milestone M0:
- Asynchronous SQLite connections using aiosqlite.
- Enforces PRAGMA foreign_keys = ON and WAL journal mode.
- Resolves safe runtime paths and ensures parent directories exist.
- Supports in-memory databases for fast, isolated unit testing.
"""

from __future__ import annotations

import logging
from collections.abc import AsyncIterator
from contextlib import asynccontextmanager
from pathlib import Path
from typing import Any

import aiosqlite

from app.core.config import settings
from app.storage.migrations import run_migrations

logger = logging.getLogger("project_aic.storage")


async def ensure_db_migrated(db_mgr: Any, conn: aiosqlite.Connection) -> None:
    """Run migrations once per file-backed DatabaseManager, with fallback for test doubles."""
    ensure_fn = getattr(db_mgr, "ensure_migrated", None)
    if callable(ensure_fn):
        await ensure_fn(conn)
    else:
        await run_migrations(conn)


class DatabaseManager:
    """Manages asynchronous SQLite connections, pragmas, and transaction lifecycles."""

    def __init__(self, db_path: str | None = None) -> None:
        raw_path = db_path if db_path is not None else settings.database_path
        self._raw_path = raw_path
        self._is_memory = raw_path == ":memory:"

        if self._is_memory:
            self._resolved_path = ":memory:"
        else:
            path = Path(raw_path).resolve()
            # Ensure runtime storage directory exists
            path.parent.mkdir(parents=True, exist_ok=True)
            self._resolved_path = str(path)
        self._migrated_file_identity: tuple[str, int, int, int] | None = None

    async def ensure_migrated(self, conn: aiosqlite.Connection) -> int:
        """Run schema migrations once per file identity; always migrate `:memory:`."""
        if self._is_memory:
            return await run_migrations(conn)
        path = Path(self._resolved_path)
        try:
            st = path.stat()
            identity = (
                self._resolved_path,
                st.st_dev,
                st.st_ino,
                int(getattr(st, "st_birthtime_ns", 0)),
            )
            if st.st_size > 0 and self._migrated_file_identity == identity:
                return 0
        except OSError:
            pass
        applied = await run_migrations(conn)
        try:
            st_after = path.stat()
            if st_after.st_size > 0:
                self._migrated_file_identity = (
                    self._resolved_path,
                    st_after.st_dev,
                    st_after.st_ino,
                    int(getattr(st_after, "st_birthtime_ns", 0)),
                )
            else:
                self._migrated_file_identity = None
        except OSError:
            self._migrated_file_identity = None
        return applied

    @property
    def db_path(self) -> str:
        """Return the resolved database path or ':memory:'."""
        return self._resolved_path

    @property
    def is_memory(self) -> bool:
        """Return True if using an in-memory SQLite database."""
        return self._is_memory

    async def connect(self) -> aiosqlite.Connection:
        """Create and configure a new aiosqlite connection with enforced pragmas."""
        conn = await aiosqlite.connect(self._resolved_path)
        conn.row_factory = aiosqlite.Row

        # Enforce foreign key constraints
        await conn.execute("PRAGMA foreign_keys = ON;")

        # Enable Write-Ahead Logging (WAL) for disk-backed databases for concurrency
        if not self._is_memory:
            await conn.execute("PRAGMA journal_mode = WAL;")
            await conn.execute("PRAGMA synchronous = NORMAL;")

        return conn

    @asynccontextmanager
    async def get_connection(self) -> AsyncIterator[aiosqlite.Connection]:
        """Context manager yielding a managed connection, closed upon exit."""
        conn = await self.connect()
        try:
            yield conn
        finally:
            await conn.close()

    @asynccontextmanager
    async def transaction(self) -> AsyncIterator[aiosqlite.Connection]:
        """Context manager executing inside an automatic commit/rollback transaction."""
        async with self.get_connection() as conn:
            try:
                yield conn
                await conn.commit()
            except Exception as exc:
                logger.warning("Transaction rolled back due to error: %s", exc)
                await conn.rollback()
                raise


# Default singleton instance using application settings
db_manager = DatabaseManager()
