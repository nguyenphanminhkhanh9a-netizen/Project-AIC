"""Domain contracts for the Companion Music Player (Hộp Nhạc Đồng Hành)."""

from __future__ import annotations

from typing import Literal

from pydantic import BaseModel, ConfigDict, Field

MusicMood = Literal["soothing", "melancholy", "chill", "upbeat"]
MusicMoodSource = Literal["auto", "user"]
MusicTrigger = Literal["user_request", "comfort_accepted"]
MusicSource = Literal["uploaded", "local_dir", "vn_pack", "builtin"]

MUSIC_MOODS: tuple[MusicMood, ...] = ("soothing", "melancholy", "chill", "upbeat")


class SongEntry(BaseModel):
    """Metadata for one playable companion music track."""

    id: str
    title: str
    artist: str | None = None
    aliases: list[str] = Field(default_factory=list)
    mood: MusicMood = "chill"
    mood_source: MusicMoodSource = "auto"
    duration_s: float | None = Field(default=None, ge=0.0, le=86400.0, allow_inf_nan=False)
    source: MusicSource = "uploaded"
    file_name: str


class SongEntryUpdate(BaseModel):
    """Partial update payload for editing a music track's metadata/mood."""

    title: str | None = Field(default=None, min_length=1, max_length=120)
    artist: str | None = Field(default=None, max_length=120)
    mood: MusicMood | None = None
    aliases: list[str] | None = None


class SongbookSettings(BaseModel):
    """Per-character settings for the Companion Music Player."""

    model_config = ConfigDict(extra="ignore")

    comfort_offer_enabled: bool = True
    music_volume: float = Field(default=0.75, ge=0.0, le=1.0, allow_inf_nan=False)
    local_music_dir: str | None = Field(default=None, exclude=True)
    has_local_music_dir: bool = False
    local_music_folder_name: str | None = None


class SongbookSettingsUpdate(BaseModel):
    """Partial update payload for companion music settings."""

    comfort_offer_enabled: bool | None = None
    music_volume: float | None = Field(default=None, ge=0.0, le=1.0, allow_inf_nan=False)
    local_music_dir: str | None = None


def _default_mood_counts() -> dict[MusicMood, int]:
    return {
        "soothing": 0,
        "melancholy": 0,
        "chill": 0,
        "upbeat": 0,
    }


class SongbookListResponse(BaseModel):
    """API response listing a character's music tracks and settings."""

    character_id: str
    settings: SongbookSettings
    songs: list[SongEntry] = Field(default_factory=list)
    mood_counts: dict[MusicMood, int] = Field(default_factory=_default_mood_counts)
