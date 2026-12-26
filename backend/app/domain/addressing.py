"""Dynamic user addressing & pronoun preferences stored in SQLite `app_settings`."""

from __future__ import annotations

import json
import re
from typing import Literal

import aiosqlite
from pydantic import BaseModel, Field

from app.storage.repositories import AppSettingRepository

USER_ADDRESSING_PREF_KEY = "user_addressing_pref"
JaHonorific = Literal["auto", "none", "san", "kun", "chan"]
_VALID_HONORIFICS = frozenset({"auto", "none", "san", "kun", "chan"})

_CONTROL_AND_DANGEROUS_RE = re.compile(r"[\x00-\x1f\x7f{}\[\]<>|`\"']+")
_WHITESPACE_RE = re.compile(r"\s+")
_SECRET_INDICATOR_RE = re.compile(
    r"(?:sk-|aiza|ghp_|github_pat_|bearer\s+|api_key=|password=)",
    re.IGNORECASE,
)


def sanitize_addressing_text(raw: str | None, *, max_len: int) -> str:
    """Sanitize user-supplied name or pronoun against prompt injection and secret leaks."""
    if raw is None:
        return ""
    if not isinstance(raw, str):
        raise TypeError("Nội dung xưng hô không hợp lệ.")
    if _SECRET_INDICATOR_RE.search(raw):
        raise ValueError("Nội dung xưng hô không hợp lệ.")
    cleaned = _CONTROL_AND_DANGEROUS_RE.sub(" ", raw)
    cleaned = _WHITESPACE_RE.sub(" ", cleaned).strip()
    if len(cleaned) > max_len:
        cleaned = cleaned[:max_len].strip()
    if _SECRET_INDICATOR_RE.search(cleaned):
        raise ValueError("Nội dung xưng hô không hợp lệ.")
    return cleaned


class UserAddressingProfile(BaseModel):
    """Persisted user name and pronoun pair used by PromptComposer and dynamic greetings."""

    user_name: str = Field(default="", max_length=40)
    user_pronoun: str = Field(default="cậu", min_length=1, max_length=24)
    assistant_pronoun: str = Field(default="mình", min_length=1, max_length=24)
    ja_honorific: JaHonorific = "auto"
    has_configured: bool = False


class UserAddressingUpdateRequest(BaseModel):
    """Partial update payload merged strictly over `model_fields_set`."""

    user_name: str | None = None
    user_pronoun: str | None = None
    assistant_pronoun: str | None = None
    ja_honorific: JaHonorific | None = None
    has_configured: bool | None = None


def parse_stored_addressing(raw: str | None) -> UserAddressingProfile:
    """Safely parse persisted JSON from `app_settings`, falling back to defaults on error."""
    if not raw:
        return UserAddressingProfile()
    try:
        parsed = json.loads(raw)
    except (json.JSONDecodeError, ValueError, TypeError):
        return UserAddressingProfile()
    if not isinstance(parsed, dict):
        return UserAddressingProfile()

    try:
        user_name = sanitize_addressing_text(
            parsed.get("user_name") if isinstance(parsed.get("user_name"), str) else "",
            max_len=40,
        )
    except ValueError:
        user_name = ""

    try:
        raw_user_pronoun = parsed.get("user_pronoun")
        user_pronoun = (
            sanitize_addressing_text(raw_user_pronoun, max_len=24)
            if isinstance(raw_user_pronoun, str)
            else ""
        )
    except ValueError:
        user_pronoun = ""
    if not user_pronoun:
        user_pronoun = "cậu"

    try:
        raw_assistant_pronoun = parsed.get("assistant_pronoun")
        assistant_pronoun = (
            sanitize_addressing_text(raw_assistant_pronoun, max_len=24)
            if isinstance(raw_assistant_pronoun, str)
            else ""
        )
    except ValueError:
        assistant_pronoun = ""
    if not assistant_pronoun:
        assistant_pronoun = "mình"

    raw_hon = parsed.get("ja_honorific")
    ja_honorific: JaHonorific
    if raw_hon == "none":
        ja_honorific = "none"
    elif raw_hon == "san":
        ja_honorific = "san"
    elif raw_hon == "kun":
        ja_honorific = "kun"
    elif raw_hon == "chan":
        ja_honorific = "chan"
    else:
        ja_honorific = "auto"

    raw_configured = parsed.get("has_configured")
    has_configured = raw_configured if isinstance(raw_configured, bool) else False

    return UserAddressingProfile(
        user_name=user_name,
        user_pronoun=user_pronoun,
        assistant_pronoun=assistant_pronoun,
        ja_honorific=ja_honorific,
        has_configured=has_configured,
    )


async def get_user_addressing_profile(conn: aiosqlite.Connection) -> UserAddressingProfile:
    """Read `user_addressing_pref` from SQLite `app_settings`."""
    raw = await AppSettingRepository(conn).get(USER_ADDRESSING_PREF_KEY)
    return parse_stored_addressing(raw)


async def save_user_addressing_profile(
    conn: aiosqlite.Connection,
    update: UserAddressingUpdateRequest,
    *,
    mark_configured: bool = True,
) -> UserAddressingProfile:
    """Merge and persist `user_addressing_pref` into SQLite `app_settings`."""
    repo = AppSettingRepository(conn)
    current = parse_stored_addressing(await repo.get(USER_ADDRESSING_PREF_KEY))

    user_name = current.user_name
    user_pronoun = current.user_pronoun
    assistant_pronoun = current.assistant_pronoun
    ja_honorific: JaHonorific = current.ja_honorific
    has_configured = current.has_configured

    fields_set = update.model_fields_set

    if "user_name" in fields_set:
        if update.user_name is None:
            user_name = ""
        else:
            user_name = sanitize_addressing_text(update.user_name, max_len=40)

    if "user_pronoun" in fields_set:
        cleaned_user_pronoun = sanitize_addressing_text(update.user_pronoun, max_len=24)
        if not cleaned_user_pronoun:
            raise ValueError("Cách gọi bạn không được để trống.")
        user_pronoun = cleaned_user_pronoun

    if "assistant_pronoun" in fields_set:
        cleaned_assistant_pronoun = sanitize_addressing_text(update.assistant_pronoun, max_len=24)
        if not cleaned_assistant_pronoun:
            raise ValueError("Cách nhân vật tự xưng không được để trống.")
        assistant_pronoun = cleaned_assistant_pronoun

    if "ja_honorific" in fields_set and update.ja_honorific in _VALID_HONORIFICS:
        ja_honorific = update.ja_honorific

    if "has_configured" in fields_set and isinstance(update.has_configured, bool):
        has_configured = update.has_configured
    elif mark_configured:
        has_configured = True

    updated = UserAddressingProfile(
        user_name=user_name,
        user_pronoun=user_pronoun,
        assistant_pronoun=assistant_pronoun,
        ja_honorific=ja_honorific,
        has_configured=has_configured,
    )
    await repo.set(
        USER_ADDRESSING_PREF_KEY,
        json.dumps(updated.model_dump(mode="json"), ensure_ascii=False),
    )
    return updated
