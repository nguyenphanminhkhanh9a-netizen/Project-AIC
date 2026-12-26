"""Bounded in-memory ephemeral audio store for synthesized TTS clips (M1 Task 1.3).

Prevents shoving large binary audio payloads into 64KB WebSocket frames and avoids
leaving private synthesized voice files on disk.
"""

from __future__ import annotations

import time
from collections import OrderedDict
from dataclasses import dataclass
from uuid import uuid4


@dataclass(frozen=True)
class AudioClip:
    """In-memory synthesized audio clip with MIME type and expiration timestamp."""

    audio_id: str
    data: bytes
    mime_type: str
    created_monotonic: float
    expires_at_monotonic: float


class EphemeralAudioStore:
    """Thread/async-safe bounded LRU in-memory store with TTL eviction."""

    def __init__(
        self,
        *,
        max_items: int = 20,
        max_total_bytes: int = 20 * 1024 * 1024,
        ttl_seconds: float = 300.0,
    ) -> None:
        self._max_items = max(1, max_items)
        self._max_total_bytes = max(1024, max_total_bytes)
        self._ttl_seconds = max(1.0, ttl_seconds)
        self._clips: OrderedDict[str, AudioClip] = OrderedDict()
        self._total_bytes = 0

    def _evict_expired(self, now: float) -> None:
        expired_ids = [
            key for key, clip in self._clips.items() if clip.expires_at_monotonic <= now
        ]
        for key in expired_ids:
            removed = self._clips.pop(key)
            self._total_bytes = max(0, self._total_bytes - len(removed.data))

    def put(self, data: bytes, mime_type: str = "audio/wav") -> str:
        """Store audio bytes in RAM and return an ephemeral `audio_id`."""
        if not data:
            raise ValueError("Audio clip bytes must not be empty.")
        if len(data) > self._max_total_bytes:
            raise ValueError("Audio clip exceeds EphemeralAudioStore max_total_bytes.")

        now = time.monotonic()
        self._evict_expired(now)

        while self._clips and (
            len(self._clips) >= self._max_items
            or self._total_bytes + len(data) > self._max_total_bytes
        ):
            _, oldest = self._clips.popitem(last=False)
            self._total_bytes = max(0, self._total_bytes - len(oldest.data))

        audio_id = str(uuid4())
        clip = AudioClip(
            audio_id=audio_id,
            data=data,
            mime_type=mime_type,
            created_monotonic=now,
            expires_at_monotonic=now + self._ttl_seconds,
        )
        self._clips[audio_id] = clip
        self._total_bytes += len(data)
        return audio_id

    def get(self, audio_id: str) -> AudioClip | None:
        """Fetch an active audio clip by ID, or None if missing/expired."""
        now = time.monotonic()
        self._evict_expired(now)
        clip = self._clips.get(audio_id)
        if clip is None:
            return None
        self._clips.move_to_end(audio_id)
        return clip

    def delete(self, audio_id: str) -> None:
        """Remove a single audio clip by ID immediately if present."""
        removed = self._clips.pop(audio_id, None)
        if removed is not None:
            self._total_bytes = max(0, self._total_bytes - len(removed.data))

    def clear(self) -> None:
        """Zero/drop all stored ephemeral audio clips immediately."""
        self._clips.clear()
        self._total_bytes = 0

    @property
    def item_count(self) -> int:
        self._evict_expired(time.monotonic())
        return len(self._clips)

    @property
    def total_bytes(self) -> int:
        self._evict_expired(time.monotonic())
        return self._total_bytes
