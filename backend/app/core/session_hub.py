"""Async-safe WebSocket session hub for multi-window conversation synchronization.

Implements ADR-008 & Section 8.2 of AIC_ARCHITECTURE_v0.5.md:
Manages connected client windows (Main Window + Character Overlay) per
`conversation_id` on a single sidecar instance without spawning duplicate sessions.
"""

from __future__ import annotations

import asyncio
import logging
from collections import deque
from typing import Any, Protocol

from fastapi import FastAPI, WebSocketDisconnect
from websockets.exceptions import WebSocketException

from app.domain.events import EventEnvelope

logger = logging.getLogger(__name__)

_WS_TRANSPORT_ERRORS = (WebSocketDisconnect, WebSocketException, RuntimeError, OSError)


class WebSocketTransport(Protocol):
    """Minimal async WebSocket transport interface required by SessionHub."""

    async def send_json(self, data: Any, mode: str = "text") -> None:
        """Send a JSON-serializable payload to the connected client."""
        ...

    async def close(self, code: int = 1000, reason: str | None = None) -> None:
        """Close the WebSocket connection with status code and optional reason."""
        ...


class SessionHubClosingError(RuntimeError):
    """Raised when attempting to register a WebSocket while SessionHub is closing."""


class SessionHub:
    """In-memory async-safe registry of active WebSocket windows per conversation."""

    def __init__(self) -> None:
        self._lock = asyncio.Lock()
        self._conversations: dict[str, set[WebSocketTransport]] = {}
        self._active_turn_tasks: dict[str, list[tuple[str | None, asyncio.Task[Any]]]] = {}
        self._cancelled_turns: dict[str, deque[str]] = {}
        self._closing: bool = False

    @property
    def is_closing(self) -> bool:
        """Whether the hub is shutting down and rejecting new connections."""
        return self._closing

    @property
    def active_connections_count(self) -> int:
        """Total number of active WebSocket client windows across all conversations."""
        return sum(len(clients) for clients in self._conversations.values())

    @property
    def active_conversations_count(self) -> int:
        """Total number of conversations with at least one connected window."""
        return len(self._conversations)

    def get_connection_count(self, conversation_id: str) -> int:
        """Return number of connected windows for a specific conversation."""
        clients = self._conversations.get(conversation_id)
        return len(clients) if clients is not None else 0

    async def list_active_conversation_ids(self) -> list[str]:
        """Return a snapshot of conversation IDs with active WebSocket windows."""
        async with self._lock:
            return list(self._conversations.keys())

    async def reopen(self) -> None:
        """Mark the hub open for accepting connections (e.g. during lifespan startup)."""
        async with self._lock:
            self._closing = False

    async def connect(self, conversation_id: str, websocket: WebSocketTransport) -> int:
        """Register an accepted WebSocket under `conversation_id` and return window count."""
        async with self._lock:
            if self._closing:
                raise SessionHubClosingError(
                    "SessionHub is shutting down and cannot accept new connections."
                )
            clients = self._conversations.setdefault(conversation_id, set())
            clients.add(websocket)
            return len(clients)

    async def disconnect(self, conversation_id: str, websocket: WebSocketTransport) -> None:
        """Remove a WebSocket from `conversation_id` and prune empty buckets."""
        async with self._lock:
            clients = self._conversations.get(conversation_id)
            if clients is None:
                return
            clients.discard(websocket)
            if not clients:
                del self._conversations[conversation_id]

    async def send_personal(
        self, websocket: WebSocketTransport, envelope: EventEnvelope
    ) -> bool:
        """Send an EventEnvelope to a single WebSocket client."""
        payload = envelope.model_dump(mode="json")
        try:
            await websocket.send_json(payload)
            return True
        except _WS_TRANSPORT_ERRORS as exc:
            logger.debug("Failed sending personal WebSocket event: %s", exc)
            return False

    async def broadcast(self, conversation_id: str, envelope: EventEnvelope) -> int:
        """Broadcast an EventEnvelope to all windows connected to `conversation_id`.

        Snapshots target sockets under `_lock`, releases `_lock` prior to async
        network I/O, and prunes any broken sockets under `_lock` afterward.
        """
        async with self._lock:
            clients = self._conversations.get(conversation_id)
            if not clients:
                return 0
            targets = list(clients)

        payload = envelope.model_dump(mode="json")
        delivered = 0
        dead_sockets: list[WebSocketTransport] = []

        for ws in targets:
            try:
                await ws.send_json(payload)
                delivered += 1
            except _WS_TRANSPORT_ERRORS as exc:
                logger.debug("Pruning disconnected WebSocket during broadcast: %s", exc)
                dead_sockets.append(ws)

        if dead_sockets:
            async with self._lock:
                current_clients = self._conversations.get(conversation_id)
                if current_clients is not None:
                    for dead_ws in dead_sockets:
                        current_clients.discard(dead_ws)
                    if not current_clients:
                        del self._conversations[conversation_id]

        return delivered

    def register_turn_task(
        self,
        conversation_id: str,
        task: asyncio.Task[Any],
        turn_id: str | None = None,
    ) -> None:
        """Track an active turn asyncio.Task so barge-in (`user.turn.cancel`) can cancel it."""
        entries = self._active_turn_tasks.setdefault(conversation_id, [])
        entries.append((turn_id, task))

        def _cleanup(done_task: asyncio.Task[Any]) -> None:
            bucket = self._active_turn_tasks.get(conversation_id)
            if not bucket:
                return
            self._active_turn_tasks[conversation_id] = [
                (tid, t) for tid, t in bucket if t is not done_task
            ]
            if not self._active_turn_tasks[conversation_id]:
                del self._active_turn_tasks[conversation_id]

        task.add_done_callback(_cleanup)

    def mark_turn_cancelled(self, conversation_id: str, turn_id: str | None) -> None:
        """Record a cancelled `turn_id` so streaming loops can abort between awaits."""
        if not turn_id:
            return
        history = self._cancelled_turns.get(conversation_id)
        if history is None:
            history = deque(maxlen=64)
            self._cancelled_turns[conversation_id] = history
        if turn_id not in history:
            history.append(turn_id)

    def is_turn_cancelled(self, conversation_id: str, turn_id: str | None) -> bool:
        """Return whether `turn_id` was cancelled by barge-in (`user.turn.cancel`)."""
        if not turn_id:
            return False
        history = self._cancelled_turns.get(conversation_id)
        return history is not None and turn_id in history

    def cancel_active_turns(
        self,
        conversation_id: str,
        turn_id: str | None = None,
        exclude_turn_id: str | None = None,
    ) -> int:
        """Cancel active turn tasks for `conversation_id` (optionally filtering by `turn_id`)."""
        if turn_id is not None and turn_id != exclude_turn_id:
            self.mark_turn_cancelled(conversation_id, turn_id)
        bucket = list(self._active_turn_tasks.get(conversation_id, []))
        cancelled = 0
        for entry_turn_id, task in bucket:
            if exclude_turn_id is not None and entry_turn_id == exclude_turn_id:
                continue
            if turn_id is not None and entry_turn_id is not None and entry_turn_id != turn_id:
                continue
            if entry_turn_id is not None:
                self.mark_turn_cancelled(conversation_id, entry_turn_id)
            if not task.done():
                task.cancel()
                cancelled += 1
        return cancelled

    async def close_all(
        self,
        code: int = 1001,
        reason: str = "Server shutting down",
    ) -> int:
        """Gracefully close all active WebSocket connections across all conversations."""
        async with self._lock:
            self._closing = True
            sockets: list[WebSocketTransport] = []
            seen_ids: set[int] = set()
            for clients in self._conversations.values():
                for ws in clients:
                    ws_id = id(ws)
                    if ws_id not in seen_ids:
                        seen_ids.add(ws_id)
                        sockets.append(ws)
            self._conversations.clear()
            for bucket in self._active_turn_tasks.values():
                for _, task in bucket:
                    if not task.done():
                        task.cancel()
            self._active_turn_tasks.clear()
            self._cancelled_turns.clear()

        closed_count = 0
        for ws in sockets:
            try:
                await ws.close(code=code, reason=reason)
            except _WS_TRANSPORT_ERRORS as exc:
                logger.debug("WebSocket already closed during shutdown drain: %s", exc)
            closed_count += 1

        return closed_count


def get_session_hub(app: FastAPI) -> SessionHub:
    """Retrieve the SessionHub attached to FastAPI application state."""
    hub = getattr(app.state, "session_hub", None)
    if hub is None:
        raise RuntimeError("SessionHub is not initialized on FastAPI application state.")
    if not isinstance(hub, SessionHub):
        raise TypeError("app.state.session_hub must be an instance of SessionHub.")
    return hub
