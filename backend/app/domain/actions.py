"""Unified AppAction contract and fail-closed parser (PR #97)."""

from __future__ import annotations

import math
import re
from typing import Any, Literal

from pydantic import BaseModel, Field

from app.domain.addressing import sanitize_addressing_text

AppActionType = Literal[
    "scene.switch",
    "outfit.switch",
    "music.play",
    "music.stop",
    "music.volume",
    "bgm.set",
    "bgm.stop",
    "bgm.volume",
    "profile.update_addressing",
    "reminder.create",
    "reminder.update",
    "reminder.delete",
    "memory.create",
    "memory.update",
    "memory.delete",
]

ALLOWED_APP_ACTION_TYPES: frozenset[str] = frozenset(
    {
        "scene.switch",
        "outfit.switch",
        "music.play",
        "music.stop",
        "music.volume",
        "bgm.set",
        "bgm.stop",
        "bgm.volume",
        "profile.update_addressing",
        "reminder.create",
        "reminder.update",
        "reminder.delete",
        "memory.create",
        "memory.update",
        "memory.delete",
    }
)

_VALID_MEMORY_TYPES: frozenset[str] = frozenset(
    {"preference", "fact", "goal", "routine", "relationship"}
)

_SETTER_ACTION_TYPES: frozenset[str] = frozenset(
    {
        "scene.switch",
        "outfit.switch",
        "music.volume",
        "bgm.set",
        "bgm.stop",
        "bgm.volume",
        "profile.update_addressing",
    }
)

_SAFE_ID_RE = re.compile(r"^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$")
_CONTROL_STRIP_RE = re.compile(r"[\x00-\x1f\x7f]+")


class AppAction(BaseModel):
    """Structured unified app action emitted optionally by the LLM."""

    type: AppActionType
    params: dict[str, Any] = Field(default_factory=dict)


def _merge_action_params(item: dict[str, Any]) -> dict[str, Any]:
    """Accept both nested `params` dicts and flat Gemini `responseSchema` payloads."""
    merged: dict[str, Any] = {}
    for key, val in item.items():
        if key in ("type", "params") or val is None:
            continue
        merged[key] = val
    raw_params = item.get("params")
    if isinstance(raw_params, dict):
        for key, val in raw_params.items():
            if val is not None:
                merged[key] = val
    return merged


def _validate_single_action(item: Any) -> AppAction | None:
    if not isinstance(item, dict):
        return None
    raw_type = item.get("type")
    if not isinstance(raw_type, str):
        return None
    action_type = raw_type.strip()
    if action_type not in ALLOWED_APP_ACTION_TYPES:
        return None

    params = _merge_action_params(item)

    if action_type == "scene.switch":
        raw_scene = params.get("scene_id")
        if not isinstance(raw_scene, str):
            return None
        scene_id = raw_scene.strip()
        if not _SAFE_ID_RE.match(scene_id):
            return None
        return AppAction(type="scene.switch", params={"scene_id": scene_id})

    if action_type == "outfit.switch":
        raw_outfit = params.get("outfit_id")
        if not isinstance(raw_outfit, str):
            return None
        outfit_id = raw_outfit.strip()
        if not _SAFE_ID_RE.match(outfit_id):
            return None
        return AppAction(type="outfit.switch", params={"outfit_id": outfit_id})

    if action_type == "music.play":
        raw_song = params.get("song_id")
        if not isinstance(raw_song, str):
            return None
        song_id = raw_song.strip()
        if not song_id or len(song_id) > 128:
            return None
        raw_trigger = params.get("trigger")
        trigger = (
            "comfort_accepted"
            if isinstance(raw_trigger, str) and raw_trigger.strip() == "comfort_accepted"
            else "user_request"
        )
        return AppAction(
            type="music.play",
            params={"song_id": song_id, "trigger": trigger},
        )

    if action_type == "music.stop":
        return AppAction(type="music.stop", params={})

    if action_type == "music.volume":
        raw_vol = params.get("volume")
        if isinstance(raw_vol, bool) or not isinstance(raw_vol, (int, float)):
            return None
        vol = float(raw_vol)
        if not math.isfinite(vol) or vol < 0.0:
            return None
        if 1.0 < vol <= 100.0:
            vol = vol / 100.0
        if vol > 1.0:
            return None
        return AppAction(type="music.volume", params={"volume": round(vol, 4)})

    if action_type == "bgm.set":
        raw_track = params.get("track_id")
        if not isinstance(raw_track, str):
            return None
        track_id = raw_track.strip()
        if not _SAFE_ID_RE.match(track_id):
            return None
        return AppAction(type="bgm.set", params={"track_id": track_id})

    if action_type == "bgm.stop":
        return AppAction(type="bgm.stop", params={})

    if action_type == "bgm.volume":
        raw_vol = params.get("volume")
        if isinstance(raw_vol, bool) or not isinstance(raw_vol, (int, float)):
            return None
        vol = float(raw_vol)
        if not math.isfinite(vol) or vol < 0.0:
            return None
        if 1.0 < vol <= 100.0:
            vol = vol / 100.0
        if vol > 1.0:
            return None
        return AppAction(type="bgm.volume", params={"volume": round(vol, 4)})

    if action_type == "profile.update_addressing":
        clean_params: dict[str, Any] = {}
        try:
            if "user_name" in params and isinstance(params["user_name"], str):
                name_val = sanitize_addressing_text(params["user_name"], max_len=40)
                if name_val:
                    clean_params["user_name"] = name_val
            if "user_pronoun" in params and isinstance(params["user_pronoun"], str):
                up_val = sanitize_addressing_text(params["user_pronoun"], max_len=24)
                if up_val:
                    clean_params["user_pronoun"] = up_val
            if "assistant_pronoun" in params and isinstance(params["assistant_pronoun"], str):
                ap_val = sanitize_addressing_text(params["assistant_pronoun"], max_len=24)
                if ap_val:
                    clean_params["assistant_pronoun"] = ap_val
        except ValueError:
            return None
        if not clean_params:
            return None
        return AppAction(type="profile.update_addressing", params=clean_params)

    if action_type == "reminder.create":
        raw_title = params.get("title")
        if not isinstance(raw_title, str) or not raw_title.strip():
            for alias in ("message", "text", "content", "label"):
                candidate = params.get(alias)
                if isinstance(candidate, str) and candidate.strip():
                    raw_title = candidate
                    break
        if not isinstance(raw_title, str):
            return None
        title = _CONTROL_STRIP_RE.sub(" ", raw_title).strip()
        if not title or len(title) > 160:
            return None

        clean_reminder: dict[str, Any] = {"title": title}
        has_time = False

        raw_delay_sec = params.get("delay_seconds")
        if not isinstance(raw_delay_sec, bool) and isinstance(raw_delay_sec, (int, float)):
            delay_sec = int(raw_delay_sec)
            if 10 <= delay_sec <= 86400 and float(delay_sec) == float(raw_delay_sec):
                clean_reminder["delay_seconds"] = delay_sec
                has_time = True

        raw_delay = params.get("delay_minutes")
        if not isinstance(raw_delay, bool) and isinstance(raw_delay, (int, float)):
            delay_int = int(raw_delay)
            if 1 <= delay_int <= 10080 and float(delay_int) == float(raw_delay):
                clean_reminder["delay_minutes"] = delay_int
                has_time = True

        raw_due_at = params.get("due_at")
        if isinstance(raw_due_at, str):
            due_str = raw_due_at.strip()
            if due_str and len(due_str) <= 64:
                clean_reminder["due_at"] = due_str
                has_time = True

        raw_repeat = params.get("repeat_rule")
        repeat_rule = (
            "daily"
            if isinstance(raw_repeat, str) and raw_repeat.strip().lower() == "daily"
            else "none"
        )

        if not has_time and repeat_rule != "daily":
            return None

        clean_reminder["repeat_rule"] = repeat_rule
        return AppAction(type="reminder.create", params=clean_reminder)

    if action_type == "reminder.update":
        clean_update: dict[str, Any] = {}
        has_locator = False

        raw_id = params.get("reminder_id")
        if isinstance(raw_id, str):
            clean_id = raw_id.strip()
            if clean_id and len(clean_id) <= 64 and re.fullmatch(r"[a-zA-Z0-9_-]{1,64}", clean_id):
                clean_update["reminder_id"] = clean_id
                has_locator = True

        raw_query = params.get("title_query")
        if not isinstance(raw_query, str) or not raw_query.strip():
            raw_query = params.get("old_title")
        if isinstance(raw_query, str):
            cleaned_q = _CONTROL_STRIP_RE.sub(" ", raw_query).strip()
            if 1 <= len(cleaned_q) <= 160:
                clean_update["title_query"] = cleaned_q
                has_locator = True

        if not has_locator:
            return None

        has_update_field = False
        raw_new_title = params.get("new_title")
        if not isinstance(raw_new_title, str) or not raw_new_title.strip():
            raw_new_title = params.get("title")
        if isinstance(raw_new_title, str):
            cleaned_title = _CONTROL_STRIP_RE.sub(" ", raw_new_title).strip()
            if 1 <= len(cleaned_title) <= 160:
                clean_update["new_title"] = cleaned_title
                has_update_field = True

        raw_due_at = params.get("due_at")
        if isinstance(raw_due_at, str):
            due_str = raw_due_at.strip()
            if due_str and len(due_str) <= 64:
                clean_update["due_at"] = due_str
                has_update_field = True

        raw_delay_sec = params.get("delay_seconds")
        if not isinstance(raw_delay_sec, bool) and isinstance(raw_delay_sec, (int, float)):
            delay_sec = int(raw_delay_sec)
            if 10 <= delay_sec <= 86400 and float(delay_sec) == float(raw_delay_sec):
                clean_update["delay_seconds"] = delay_sec
                has_update_field = True

        raw_delay = params.get("delay_minutes")
        if not isinstance(raw_delay, bool) and isinstance(raw_delay, (int, float)):
            delay_int = int(raw_delay)
            if 1 <= delay_int <= 10080 and float(delay_int) == float(raw_delay):
                clean_update["delay_minutes"] = delay_int
                has_update_field = True

        raw_repeat = params.get("repeat_rule")
        if isinstance(raw_repeat, str):
            repeat_val = raw_repeat.strip().lower()
            if repeat_val in ("none", "daily"):
                clean_update["repeat_rule"] = repeat_val
                has_update_field = True

        if not has_update_field:
            return None
        return AppAction(type="reminder.update", params=clean_update)

    if action_type == "reminder.delete":
        clean_delete: dict[str, Any] = {}

        raw_id = params.get("reminder_id")
        if isinstance(raw_id, str):
            clean_id = raw_id.strip()
            if clean_id and len(clean_id) <= 64 and re.fullmatch(r"[a-zA-Z0-9_-]{1,64}", clean_id):
                clean_delete["reminder_id"] = clean_id

        raw_query = params.get("title_query")
        if not isinstance(raw_query, str) or not raw_query.strip():
            raw_query = params.get("title")
        if isinstance(raw_query, str):
            cleaned_q = _CONTROL_STRIP_RE.sub(" ", raw_query).strip()
            if 1 <= len(cleaned_q) <= 160:
                clean_delete["title_query"] = cleaned_q

        raw_scope = params.get("scope")
        if isinstance(raw_scope, str):
            scope_val = raw_scope.strip().lower()
            if scope_val in ("completed", "all"):
                clean_delete["scope"] = scope_val

        if not clean_delete:
            return None
        return AppAction(type="reminder.delete", params=clean_delete)

    if action_type == "memory.create":
        raw_content = params.get("content")
        if not isinstance(raw_content, str) or not raw_content.strip():
            for alias in ("text", "note"):
                candidate = params.get(alias)
                if isinstance(candidate, str) and candidate.strip():
                    raw_content = candidate
                    break
        if not isinstance(raw_content, str):
            return None
        content = _CONTROL_STRIP_RE.sub(" ", raw_content).strip()
        if not content or len(content) > 240:
            return None

        raw_mtype = params.get("memory_type")
        mem_type = (
            raw_mtype.strip().lower()
            if isinstance(raw_mtype, str) and raw_mtype.strip().lower() in _VALID_MEMORY_TYPES
            else "fact"
        )
        raw_imp = params.get("importance")
        if not isinstance(raw_imp, bool) and isinstance(raw_imp, (int, float)):
            imp_val = float(raw_imp)
            importance = max(0.0, min(1.0, imp_val)) if math.isfinite(imp_val) else 0.85
        else:
            importance = 0.85
        return AppAction(
            type="memory.create",
            params={
                "memory_type": mem_type,
                "content": content,
                "importance": round(importance, 4),
            },
        )

    if action_type == "memory.update":
        clean_mem_upd: dict[str, Any] = {}
        has_locator = False

        raw_id = params.get("memory_id")
        if isinstance(raw_id, str):
            clean_id = raw_id.strip()
            if clean_id and len(clean_id) <= 64 and re.fullmatch(r"[a-zA-Z0-9_-]{1,64}", clean_id):
                clean_mem_upd["memory_id"] = clean_id
                has_locator = True

        raw_query = params.get("query")
        if isinstance(raw_query, str):
            cleaned_q = _CONTROL_STRIP_RE.sub(" ", raw_query).strip()
            if 1 <= len(cleaned_q) <= 160:
                clean_mem_upd["query"] = cleaned_q
                has_locator = True

        if not has_locator:
            return None

        has_update_field = False
        raw_content = params.get("content")
        if isinstance(raw_content, str):
            cleaned_c = _CONTROL_STRIP_RE.sub(" ", raw_content).strip()
            if 1 <= len(cleaned_c) <= 240:
                clean_mem_upd["content"] = cleaned_c
                has_update_field = True

        raw_imp = params.get("importance")
        if not isinstance(raw_imp, bool) and isinstance(raw_imp, (int, float)):
            imp_val = float(raw_imp)
            if math.isfinite(imp_val):
                clean_mem_upd["importance"] = round(max(0.0, min(1.0, imp_val)), 4)
                has_update_field = True

        if not has_update_field:
            return None
        return AppAction(type="memory.update", params=clean_mem_upd)

    if action_type == "memory.delete":
        # Strictly single-target only: reject scope="all" or targetless deletes
        if isinstance(params.get("scope"), str) and params["scope"].strip():
            return None
        clean_mem_del: dict[str, Any] = {}

        raw_id = params.get("memory_id")
        if isinstance(raw_id, str):
            clean_id = raw_id.strip()
            if clean_id and len(clean_id) <= 64 and re.fullmatch(r"[a-zA-Z0-9_-]{1,64}", clean_id):
                clean_mem_del["memory_id"] = clean_id

        raw_query = params.get("query")
        if isinstance(raw_query, str):
            cleaned_q = _CONTROL_STRIP_RE.sub(" ", raw_query).strip()
            if 1 <= len(cleaned_q) <= 160:
                clean_mem_del["query"] = cleaned_q

        if not clean_mem_del:
            return None
        return AppAction(type="memory.delete", params=clean_mem_del)

    return None


def parse_app_actions(raw: Any, *, max_actions: int = 3) -> list[AppAction]:
    """Fail-closed parser accepting `None`, a dict, or a list of dicts."""
    if raw is None or max_actions <= 0:
        return []
    candidates: list[Any]
    if isinstance(raw, dict):
        candidates = [raw]
    elif isinstance(raw, list):
        candidates = raw
    else:
        return []

    validated: list[AppAction] = []
    for item in candidates:
        action = _validate_single_action(item)
        if action is None:
            continue
        if action.type in _SETTER_ACTION_TYPES:
            # Replace any earlier setter of the same type so the last one wins
            validated = [a for a in validated if a.type != action.type]
            validated.append(action)
        else:
            if any(a.type == action.type for a in validated):
                continue
            validated.append(action)

    return validated[:max_actions]
