"""Character Songbook domain contracts (PR #61 / ADR-008 / ADR-009 / ADR-015)."""

from __future__ import annotations

from typing import Literal

from pydantic import BaseModel, Field

SongKind = Literal["humming", "full_song"]
SongTrigger = Literal["idle_humming", "user_request", "comfort_accepted"]
SongSource = Literal["uploaded", "vn_pack", "builtin"]


class SongLyricLine(BaseModel):
    """Single timestamped lyric line (strictly optional, never contains host paths)."""

    time_s: float = Field(ge=0.0)
    text_ja: str = ""
    text_vi: str = ""


class SongEntry(BaseModel):
    """Public character songbook entry (zero host filesystem paths)."""

    id: str
    title: str
    aliases: list[str] = Field(default_factory=list)
    kind: SongKind
    moods: list[str] = Field(default_factory=list)
    source: SongSource
    mime_type: str
    file_size_bytes: int = Field(ge=0)
    lyrics: list[SongLyricLine] = Field(default_factory=list)


class SongbookSettings(BaseModel):
    """Per-character songbook & idle humming easter egg preferences."""

    humming_easter_egg_enabled: bool = True
    humming_probability: float = Field(default=0.25, ge=0.0, le=1.0)
    humming_volume: float = Field(default=0.65, ge=0.05, le=1.0)
    song_volume: float = Field(default=0.85, ge=0.05, le=1.0)


class SongbookSettingsUpdate(BaseModel):
    """Partial update payload for per-character songbook settings."""

    humming_easter_egg_enabled: bool | None = None
    humming_probability: float | None = Field(default=None, ge=0.0, le=1.0)
    humming_volume: float | None = Field(default=None, ge=0.05, le=1.0)
    song_volume: float | None = Field(default=None, ge=0.05, le=1.0)


class SongbookListResponse(BaseModel):
    """Response payload for `GET /api/v1/characters/{character_id}/songs`."""

    character_id: str
    songs: list[SongEntry] = Field(default_factory=list)
    humming_count: int = 0
    full_song_count: int = 0
    settings: SongbookSettings = Field(default_factory=SongbookSettings)
