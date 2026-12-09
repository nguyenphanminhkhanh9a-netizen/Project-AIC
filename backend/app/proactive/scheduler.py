"""Lightweight asyncio background scheduler for the Proactive Companion Engine."""

from __future__ import annotations

import asyncio
import contextlib
import logging
from collections.abc import Sequence
from datetime import datetime

from app.proactive.service import EvaluateTriggersResult, ProactiveService

logger = logging.getLogger("project_aic.proactive.scheduler")


class ProactiveScheduler:
    """Periodic asyncio background task evaluating due proactive triggers."""

    def __init__(
        self,
        *,
        service: ProactiveService,
        tick_interval_seconds: float = 30.0,
        character_ids: Sequence[str] | None = None,
    ) -> None:
        if tick_interval_seconds <= 0.0:
            raise ValueError("tick_interval_seconds must be > 0.0.")
        self._service = service
        self._tick_interval_seconds = tick_interval_seconds
        self._character_ids = tuple(character_ids) if character_ids is not None else None
        self._task: asyncio.Task[None] | None = None
        self._stop_event: asyncio.Event | None = None

    @property
    def is_running(self) -> bool:
        """Return True if the background scheduler task is currently active."""
        return self._task is not None and not self._task.done()

    @property
    def tick_interval_seconds(self) -> float:
        """Return configured tick interval in seconds."""
        return self._tick_interval_seconds

    async def run_once(
        self,
        *,
        now: datetime | None = None,
    ) -> list[EvaluateTriggersResult]:
        """Run a single fault-isolated evaluation sweep across target characters."""
        results: list[EvaluateTriggersResult] = []
        if self._character_ids is not None:
            targets = list(self._character_ids)
        else:
            try:
                targets = await self._service.list_enabled_character_ids()
            except asyncio.CancelledError:
                raise
            except Exception:
                logger.exception("ProactiveScheduler failed to list enabled characters.")
                return results

        for character_id in targets:
            try:
                res = await self._service.evaluate_due_triggers(character_id, now=now)
                results.append(res)
            except asyncio.CancelledError:
                raise
            except Exception:
                logger.exception(
                    "ProactiveScheduler tick failed for character_id=%s; isolating error.",
                    character_id,
                )
        return results

    async def _loop(self) -> None:
        assert self._stop_event is not None
        while not self._stop_event.is_set():
            try:
                await self.run_once()
            except asyncio.CancelledError:
                raise
            except Exception:
                logger.exception("Unexpected error in ProactiveScheduler loop; continuing.")

            try:
                await asyncio.wait_for(
                    self._stop_event.wait(),
                    timeout=self._tick_interval_seconds,
                )
            except TimeoutError:
                continue

    def start(self) -> None:
        """Start the background scheduler loop if not already running."""
        if self.is_running:
            return
        self._stop_event = asyncio.Event()
        self._task = asyncio.create_task(self._loop(), name="project-aic-proactive-scheduler")

    async def stop(self, *, timeout: float = 5.0) -> None:
        """Signal the background scheduler loop to stop and await clean shutdown."""
        if self._stop_event is not None:
            self._stop_event.set()
        task = self._task
        self._task = None
        if task is None:
            return
        if not task.done():
            try:
                await asyncio.wait_for(asyncio.shield(task), timeout=timeout)
            except TimeoutError:
                task.cancel()
                with contextlib.suppress(asyncio.CancelledError):
                    await task
            except asyncio.CancelledError:
                pass
        self._stop_event = None
