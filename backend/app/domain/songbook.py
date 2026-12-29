"""Domain contracts for the Companion Music Player (Hộp Nhạc Đồng Hành)."""

from __future__ import annotations

from typing import Any, Literal

from pydantic import BaseModel, ConfigDict, Field

MusicMood = Literal["soothing", "melancholy", "chill", "upbeat"]
MusicMoodSource = Literal["auto", "user"]
MusicTrigger = Literal["user_request", "comfort_accepted"]
MusicSource = Literal["uploaded", "local_dir", "vn_pack", "builtin"]

MUSIC_MOODS: tuple[MusicMood, ...] = ("soothing", "melancholy", "chill", "upbeat")


class MusicAction(BaseModel):
    """Structured music control action emitted by the LLM and validated by policy guards."""

    type: Literal["play", "stop"]
    song_id: str | None = None
    trigger: MusicTrigger | None = None


def parse_music_action(raw: Any) -> MusicAction | None:
    """Fail-closed parser for optional LLM `music_action` JSON payloads."""
    if not isinstance(raw, dict):
        return None
    raw_type = raw.get("type")
    if not isinstance(raw_type, str):
        return None
    action_type = raw_type.strip().lower()
    if action_type in ("stop", "music.stop"):
        return MusicAction(type="stop", song_id=None, trigger=None)
    if action_type in ("play", "music.play"):
        raw_params = raw.get("params")
        params: dict[str, Any] = raw_params if isinstance(raw_params, dict) else {}
        raw_song_id = raw.get("song_id")
        if not isinstance(raw_song_id, str) or not raw_song_id.strip():
            raw_song_id = params.get("song_id")
        if not isinstance(raw_song_id, str) or not raw_song_id.strip():
            return None
        raw_trigger = raw.get("trigger")
        if not isinstance(raw_trigger, str) or not raw_trigger.strip():
            raw_trigger = params.get("trigger")
        trigger: MusicTrigger = (
            "comfort_accepted"
            if isinstance(raw_trigger, str) and raw_trigger.strip().lower() == "comfort_accepted"
            else "user_request"
        )
        return MusicAction(type="play", song_id=raw_song_id.strip(), trigger=trigger)
    return None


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
