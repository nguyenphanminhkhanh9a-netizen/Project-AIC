"""6-Tool Native Function Calling Registry & Turn-Scoped Runtime (PR #101).

Strictly free of `app.providers` and `credential_store` imports (ADR-014 compliant).
Never exposes API keys, `credential_ref`, `session_token`, or host filesystem paths.
"""

from __future__ import annotations

import logging
import re
import unicodedata
from collections.abc import Sequence
from dataclasses import dataclass, field
from datetime import datetime
from pathlib import Path
from typing import Any
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

from app.core.tool_runtime import ToolDeclaration, ToolRuntime
from app.domain.actions import parse_app_actions
from app.domain.addressing import get_user_addressing_profile
from app.domain.songbook import SongbookSettings, SongEntry
from app.memory.sensitivity_filter import SensitivityViolationError
from app.memory.service import MemoryService
from app.orchestrator.action_registry import ActionExecutionContext, AppActionRegistry
from app.proactive.service import ProactiveService
from app.storage.character_pack import CharacterPackLoader
from app.storage.database import DatabaseManager, ensure_db_migrated
from app.storage.repositories import (
    AppSettingRepository,
    ProactiveRuleRepository,
    ProviderProfileRepository,
    ReminderRepository,
)
from app.storage.scene_store import CustomSceneEntry, SceneStore
from app.storage.songbook_store import SongbookStore

logger = logging.getLogger("project_aic.tool_registry")

_PRESET_SCENE_LABELS: dict[str, str] = {
    "default": "Đêm xanh",
    "cozy_study": "Phòng học ấm",
    "sunset_warm": "Hoàng hôn",
}
_VALID_MEMORY_TYPES: frozenset[str] = frozenset(
    {"preference", "fact", "goal", "routine", "relationship"}
)


def _normalize_match(text: str) -> str:
    lowered = text.lower().replace("đ", "d").replace("Đ", "d")
    decomposed = unicodedata.normalize("NFKD", lowered)
    stripped = "".join(ch for ch in decomposed if not unicodedata.combining(ch))
    return re.sub(r"\s+", " ", stripped).strip()


def _resolve_tz(tz_name: str) -> ZoneInfo | Any:
    try:
        return ZoneInfo(tz_name)
    except (ZoneInfoNotFoundError, KeyError, ValueError):
        return ZoneInfo("UTC")


COMPANION_TOOL_DECLARATIONS: tuple[ToolDeclaration, ...] = (
    ToolDeclaration(
        name="get_app_state",
        description="Read live app state: 'journey' (companion_days together, total_turns, active_memory_count, preferred_topics), 'scenes' (active background & scene list), 'wardrobe' (current outfit & outfit list), 'addressing' (user_name, user_pronoun, assistant_pronoun), 'settings' (AI model, voice, quiet hours), 'music', 'stage', or 'all'.",
        parameters={
            "type": "object",
            "properties": {
                "section": {
                    "type": "string",
                    "enum": [
                        "all",
                        "stage",
                        "wardrobe",
                        "scenes",
                        "music",
                        "settings",
                        "addressing",
                        "journey",
                    ],
                }
            },
            "required": ["section"],
        },
    ),
    ToolDeclaration(
        name="search_memories",
        description="List or search active user memories (stored in the user's language). For broad questions like 'what do you remember about me?', OMIT 'query' (never pass the user's pronoun or name as query) so all active memories are returned. When filtering, keep 'query' keywords in the user's original language (never translate into Japanese).",
        parameters={
            "type": "object",
            "properties": {
                "query": {"type": "string"},
                "memory_type": {
                    "type": "string",
                    "enum": ["preference", "fact", "goal", "routine", "relationship"],
                },
                "min_importance": {"type": "number"},
                "days_ago": {"type": "integer"},
                "limit": {"type": "integer"},
                "offset": {"type": "integer"},
            },
        },
    ),
    ToolDeclaration(
        name="manage_memory",
        description="Create, update, or delete one specific user memory (stored in the user's language). For update/delete, pass exact 'memory_id' or keywords from the user's message in the user's original language in 'query' (never translate 'query' into Japanese).",
        parameters={
            "type": "object",
            "properties": {
                "operation": {"type": "string", "enum": ["create", "update", "delete"]},
                "memory_id": {"type": "string"},
                "query": {"type": "string"},
                "memory_type": {
                    "type": "string",
                    "enum": ["preference", "fact", "goal", "routine", "relationship"],
                },
                "content": {"type": "string"},
                "importance": {"type": "number"},
            },
            "required": ["operation"],
        },
    ),
    ToolDeclaration(
        name="get_reminders",
        description="Read proactive reminder settings and scheduled reminders.",
        parameters={
            "type": "object",
            "properties": {
                "status": {
                    "type": "string",
                    "enum": ["all", "pending", "snoozed", "completed"],
                }
            },
        },
    ),
    ToolDeclaration(
        name="manage_reminder",
        description="Create, update, or delete user reminder(s).",
        parameters={
            "type": "object",
            "properties": {
                "operation": {"type": "string", "enum": ["create", "update", "delete"]},
                "title": {"type": "string"},
                "new_title": {"type": "string"},
                "due_at": {"type": "string"},
                "delay_seconds": {"type": "integer"},
                "delay_minutes": {"type": "integer"},
                "repeat_rule": {"type": "string", "enum": ["none", "daily"]},
                "reminder_id": {"type": "string"},
                "title_query": {"type": "string"},
                "scope": {"type": "string", "enum": ["completed", "all"]},
            },
            "required": ["operation"],
        },
    ),
    ToolDeclaration(
        name="control_app",
        description="Switch scene or outfit, play/stop music, adjust music volume, or update addressing.",
        parameters={
            "type": "object",
            "properties": {
                "action": {
                    "type": "string",
                    "enum": [
                        "switch_scene",
                        "switch_outfit",
                        "play_music",
                        "stop_music",
                        "set_music_volume",
                        "update_addressing",
                    ],
                },
                "scene_id": {"type": "string"},
                "outfit_id": {"type": "string"},
                "song_id": {"type": "string"},
                "volume": {"type": "number"},
                "user_name": {"type": "string"},
                "user_pronoun": {"type": "string"},
                "assistant_pronoun": {"type": "string"},
            },
            "required": ["action"],
        },
    ),
)


@dataclass
class TurnToolEffects:
    """Side effects collected during native tool execution for one conversation turn."""

    emitted_app_actions: list[dict[str, Any]] = field(default_factory=list)
    executed_action_types: set[str] = field(default_factory=set)
    memory_mutated: bool = False
    memory_created_count: int = 0
    resolved_scene_override: str | None = None
    updated_vn_rig: Any | None = None
    updated_selected_vn_outfit: str | None = None
    outfit_overridden: bool = False
    music_play_song: SongEntry | None = None
    music_stop_requested: bool = False


class CompanionToolRuntime(ToolRuntime):
    """Turn-scoped executor implementing the 6 Project AIC native tools."""

    def __init__(
        self,
        *,
        db_manager: DatabaseManager,
        character_id: str,
        conversation_id: str,
        turn_id: str,
        characters_dir: Path,
        memory_service: MemoryService,
        action_registry: AppActionRegistry,
        songbook_store: SongbookStore | None = None,
        scene_store: SceneStore | None = None,
        proactive_service: ProactiveService | None = None,
        vn_rig: Any | None = None,
        selected_vn_outfit: str | None = None,
        initial_outfit_id: str | None = None,
        timezone_name: str = "Asia/Ho_Chi_Minh",
        user_text: str = "",
        songs: Sequence[SongEntry] = (),
        songbook_settings: SongbookSettings | None = None,
        custom_scenes: Sequence[CustomSceneEntry] = (),
        active_character_name: str = "",
    ) -> None:
        self._db_manager = db_manager
        self._character_id = character_id
        self._conversation_id = conversation_id
        self._turn_id = turn_id
        self._characters_dir = characters_dir
        self._memory_service = memory_service
        self._action_registry = action_registry
        self._songbook_store = songbook_store
        self._scene_store = scene_store
        self._proactive_service = proactive_service
        self._vn_rig = vn_rig
        self._selected_vn_outfit = selected_vn_outfit
        self._initial_outfit_id = initial_outfit_id
        self._timezone_name = timezone_name
        self._user_text = user_text
        self._songs = list(songs)
        self._songbook_settings = (
            songbook_settings if songbook_settings is not None else SongbookSettings()
        )
        self._custom_scenes = list(custom_scenes)
        self._active_character_name = active_character_name or character_id
        self.effects = TurnToolEffects(
            updated_vn_rig=vn_rig,
            updated_selected_vn_outfit=selected_vn_outfit,
        )

    @property
    def declarations(self) -> Sequence[ToolDeclaration]:
        return COMPANION_TOOL_DECLARATIONS

    async def execute(self, name: str, arguments: dict[str, Any]) -> dict[str, Any]:
        args = arguments if isinstance(arguments, dict) else {}
        try:
            if name == "get_app_state":
                return await self._exec_get_app_state(args)
            if name == "search_memories":
                return await self._exec_search_memories(args)
            if name == "manage_memory":
                return await self._exec_manage_memory(args)
            if name == "get_reminders":
                return await self._exec_get_reminders(args)
            if name == "manage_reminder":
                return await self._exec_manage_reminder(args)
            if name == "control_app":
                return await self._exec_control_app(args)
            return {"ok": False, "error": f"unknown_tool:{name}"}
        except Exception as exc:  # noqa: BLE001 - tool failures must return structured errors
            logger.warning("Tool '%s' failed cleanly (%s)", name, type(exc).__name__)
            return {"ok": False, "error": "tool_execution_error"}

    def _build_action_ctx(self) -> ActionExecutionContext:
        return ActionExecutionContext(
            db_manager=self._db_manager,
            character_id=self._character_id,
            conversation_id=self._conversation_id,
            turn_id=self._turn_id,
            scene_store=self._scene_store,
            songbook_store=self._songbook_store,
            proactive_service=self._proactive_service,
            vn_rig=self._vn_rig,
            selected_vn_outfit=self._selected_vn_outfit,
            timezone_name=self._timezone_name,
            user_text=self._user_text,
        )

    async def _exec_get_app_state(self, args: dict[str, Any]) -> dict[str, Any]:
        section = str(args.get("section") or "all").strip().lower()
        want_all = section == "all"
        out: dict[str, Any] = {}

        if want_all or section in ("stage", "wardrobe"):
            installed: list[dict[str, str]] = []
            try:
                discovered = CharacterPackLoader.discover_character_packs(self._characters_dir)
                for cid, pack_dir in discovered.items():
                    manifest = CharacterPackLoader.load_manifest_cached(
                        pack_dir,
                        verify_files=False,
                    )
                    installed.append(
                        {
                            "character_id": cid,
                            "display_name": manifest.display_name,
                        }
                    )
            except Exception:  # noqa: BLE001 - safe fallback when dir empty
                installed = []
            out["stage"] = {
                "active_character_id": self._character_id,
                "active_character_name": self._active_character_name,
                "installed_characters": installed,
            }
            outfits: list[dict[str, str]] = []
            default_outfit = None
            auto_schedule = False
            if self._vn_rig is not None and getattr(self._vn_rig, "outfits", None):
                default_outfit = getattr(self._vn_rig, "default_outfit", None)
                sched = getattr(self._vn_rig, "outfit_schedule", None)
                auto_schedule = bool(getattr(sched, "enabled", False)) if sched is not None else False
                for oid, odef in self._vn_rig.outfits.items():
                    outfits.append(
                        {
                            "id": str(oid),
                            "label": str(getattr(odef, "label", oid)),
                        }
                    )
            out["wardrobe"] = {
                "current_outfit_id": self._selected_vn_outfit or default_outfit,
                "initial_outfit_id": self._initial_outfit_id,
                "default_outfit_id": default_outfit,
                "auto_schedule_enabled": auto_schedule,
                "outfits": outfits,
            }

        if want_all or section == "scenes":
            from app.api.v1.scenes import STAGE_SCENE_PREF_KEY, _parse_stored_scene_pref

            active_scene = "default"
            active_custom_scene_id = None
            live_motion_enabled = True
            async with self._db_manager.get_connection() as conn:
                await ensure_db_migrated(self._db_manager, conn)
                settings_repo = AppSettingRepository(conn)
                raw_pref = await settings_repo.get(STAGE_SCENE_PREF_KEY)
                active_scene, active_custom_scene_id, live_motion_enabled, _ = (
                    _parse_stored_scene_pref(raw_pref)
                )
            if active_custom_scene_id:
                matched_scene = next(
                    (s for s in self._custom_scenes if s.scene_id == active_custom_scene_id),
                    None,
                )
                if matched_scene is not None:
                    active_scene_obj: dict[str, Any] = {
                        "id": matched_scene.scene_id,
                        "label": matched_scene.title,
                        "kind": matched_scene.kind,
                        "is_custom": True,
                    }
                else:
                    active_scene_obj = {
                        "id": active_custom_scene_id,
                        "label": active_custom_scene_id,
                        "kind": "custom",
                        "is_custom": True,
                    }
            else:
                active_scene_obj = {
                    "id": active_scene,
                    "label": _PRESET_SCENE_LABELS.get(active_scene, active_scene),
                    "kind": "preset",
                    "is_custom": False,
                }
            out["scenes"] = {
                "active_scene": active_scene_obj,
                "active_preset_scene": active_scene,
                "active_custom_scene_id": active_custom_scene_id,
                "live_motion_enabled": live_motion_enabled,
                "presets": [
                    {"id": sid, "label": label} for sid, label in _PRESET_SCENE_LABELS.items()
                ],
                "custom_scenes": [
                    {"id": s.scene_id, "title": s.title, "kind": s.kind}
                    for s in self._custom_scenes[:20]
                ],
            }

        if want_all or section == "music":
            out["music"] = {
                "volume": round(float(self._songbook_settings.music_volume), 2),
                "total_tracks": len(self._songs),
                "tracks": [
                    {
                        "id": s.id,
                        "title": s.title,
                        "artist": s.artist,
                        "mood": s.mood,
                    }
                    for s in self._songs[:25]
                ],
            }

        if want_all or section == "addressing":
            async with self._db_manager.get_connection() as conn:
                await ensure_db_migrated(self._db_manager, conn)
                addr = await get_user_addressing_profile(conn)
            out["addressing"] = {
                "user_name": addr.user_name,
                "user_pronoun": addr.user_pronoun,
                "assistant_pronoun": addr.assistant_pronoun,
                "ja_honorific": addr.ja_honorific,
            }

        if want_all or section == "journey":
            profile = await self._memory_service.get_relationship_profile(self._character_id)
            companion_days = await self._memory_service.compute_companion_days(self._character_id)
            mem_summary = await self._memory_service.search_memories(
                self._character_id,
                limit=1,
                offset=0,
            )
            out["journey"] = {
                "companion_days": companion_days,
                "total_turns": profile.total_turns,
                "bond_level": profile.bond_level,
                "active_memory_count": mem_summary.get("total_active", 0),
                "memory_counts_by_type": mem_summary.get("counts_by_type", {}),
                "preferred_topics": list(profile.preferred_topics_json),
                "memory_enabled": profile.memory_enabled,
            }

        if want_all or section == "settings":
            async with self._db_manager.get_connection() as conn:
                await ensure_db_migrated(self._db_manager, conn)
                prof_repo = ProviderProfileRepository(conn)
                llm_profiles = await prof_repo.list_by_capability("llm")
                tts_profiles = await prof_repo.list_by_capability("tts")
                stt_profiles = await prof_repo.list_by_capability("stt")
                pro_rule = await ProactiveRuleRepository(conn).get_or_create_default(
                    self._character_id,
                    commit=False,
                )
            active_llm = next(
                (p for p in llm_profiles if (p.extra_config_json or {}).get("llm_active") is True),
                llm_profiles[0] if llm_profiles else None,
            )
            active_tts = next(
                (p for p in tts_profiles if p.provider == "onnx_sbv2"),
                None,
            )
            active_stt = next(
                (p for p in stt_profiles if (p.extra_config_json or {}).get("stt_active") is True),
                stt_profiles[0] if stt_profiles else None,
            )
            llm_extra = (active_llm.extra_config_json or {}) if active_llm else {}
            tts_extra = (active_tts.extra_config_json or {}) if active_tts else {}
            out["settings"] = {
                "llm_provider": active_llm.provider if active_llm else None,
                "llm_model_id": active_llm.model_id if active_llm else None,
                "response_mode": llm_extra.get("response_mode", "auto"),
                "tts_enabled": bool(tts_extra.get("tts_enabled", True)) if active_tts else False,
                "soul_engine_enabled": (
                    bool(tts_extra.get("soul_engine_enabled", True)) if active_tts else False
                ),
                "stt_provider": active_stt.provider if active_stt else None,
                "stt_access_mode": active_stt.access_mode if active_stt else None,
                "proactive": {
                    "enabled": pro_rule.enabled,
                    "quiet_hours_enabled": pro_rule.quiet_hours_enabled,
                    "quiet_hours_start": pro_rule.quiet_hours_start,
                    "quiet_hours_end": pro_rule.quiet_hours_end,
                    "bedtime_enabled": pro_rule.bedtime_enabled,
                    "bedtime_time": pro_rule.bedtime_time,
                    "inactivity_enabled": pro_rule.inactivity_enabled,
                    "inactivity_minutes": pro_rule.inactivity_minutes,
                    "timezone": pro_rule.timezone,
                },
            }

        return out

    async def _exec_search_memories(self, args: dict[str, Any]) -> dict[str, Any]:
        query = str(args["query"]) if isinstance(args.get("query"), str) else None
        mem_type = (
            str(args["memory_type"]) if isinstance(args.get("memory_type"), str) else None
        )
        raw_min_imp = args.get("min_importance")
        min_importance = (
            float(raw_min_imp)
            if isinstance(raw_min_imp, (int, float)) and not isinstance(raw_min_imp, bool)
            else None
        )
        raw_days = args.get("days_ago")
        days_ago = (
            int(raw_days)
            if isinstance(raw_days, (int, float)) and not isinstance(raw_days, bool)
            else None
        )
        raw_limit = args.get("limit")
        limit = (
            int(raw_limit)
            if isinstance(raw_limit, (int, float)) and not isinstance(raw_limit, bool)
            else 10
        )
        raw_offset = args.get("offset")
        offset = (
            int(raw_offset)
            if isinstance(raw_offset, (int, float)) and not isinstance(raw_offset, bool)
            else 0
        )
        return await self._memory_service.search_memories(
            self._character_id,
            query=query,
            memory_type=mem_type,
            min_importance=min_importance,
            days_ago=days_ago,
            limit=limit,
            offset=offset,
        )

    async def _resolve_memory_target_id(
        self,
        args: dict[str, Any],
    ) -> str | None:
        raw_id = args.get("memory_id")
        if isinstance(raw_id, str) and raw_id.strip():
            target_id = raw_id.strip()
            items = await self._memory_service.list_memories(
                self._character_id,
                status="active",
                limit=200,
            )
            if any(item.id == target_id for item in items):
                return target_id
            return None
        raw_query = args.get("query")
        if isinstance(raw_query, str) and raw_query.strip():
            search_res = await self._memory_service.search_memories(
                self._character_id,
                query=raw_query.strip(),
                limit=1,
            )
            found = search_res.get("items") or []
            if found and isinstance(found[0], dict) and isinstance(found[0].get("id"), str):
                return str(found[0]["id"])
        return None

    async def _not_found_with_active_memories(self) -> dict[str, Any]:
        res = await self._memory_service.search_memories(
            self._character_id,
            limit=15,
            offset=0,
        )
        return {
            "ok": False,
            "error": "not_found",
            "hint": "No memory matched that query. Call manage_memory again with exact memory_id from active_memories below, or tell the user no matching memory exists.",
            "active_memories": [
                {
                    "id": str(item["id"]),
                    "memory_type": str(item["memory_type"]),
                    "content": str(item["content"])[:120],
                }
                for item in (res.get("items") or [])
                if isinstance(item, dict) and item.get("id")
            ],
        }

    async def _exec_manage_memory(self, args: dict[str, Any]) -> dict[str, Any]:
        op = str(args.get("operation") or "").strip().lower()
        if op == "create":
            raw_content = args.get("content")
            content = str(raw_content).strip() if isinstance(raw_content, str) else ""
            if not content:
                return {"ok": False, "error": "empty_content"}
            raw_type = str(args.get("memory_type") or "fact").strip().lower()
            mem_type = raw_type if raw_type in _VALID_MEMORY_TYPES else "fact"
            raw_imp = args.get("importance")
            importance = (
                max(0.0, min(1.0, float(raw_imp)))
                if isinstance(raw_imp, (int, float)) and not isinstance(raw_imp, bool)
                else 0.8
            )
            try:
                created = await self._memory_service.create_manual_memory(
                    character_id=self._character_id,
                    memory_type=mem_type,
                    content=content,
                    importance=importance,
                    reason="chat_tool_create",
                )
            except SensitivityViolationError:
                return {"ok": False, "error": "sensitive_content_blocked"}
            self.effects.memory_mutated = True
            self.effects.memory_created_count += 1
            self.effects.emitted_app_actions.append(
                {
                    "action": "memory.create",
                    "memory": {
                        "id": created.id,
                        "content": created.content[:120],
                        "memory_type": created.memory_type,
                    },
                }
            )
            self.effects.executed_action_types.add("memory.create")
            return {
                "ok": True,
                "memory": {
                    "id": created.id,
                    "memory_type": created.memory_type,
                    "content": created.content,
                },
            }

        if op == "update":
            target_id = await self._resolve_memory_target_id(args)
            if target_id is None:
                return await self._not_found_with_active_memories()
            raw_content = args.get("content")
            content_opt = (
                str(raw_content).strip()
                if isinstance(raw_content, str) and raw_content.strip()
                else None
            )
            raw_imp = args.get("importance")
            imp_opt = (
                max(0.0, min(1.0, float(raw_imp)))
                if isinstance(raw_imp, (int, float)) and not isinstance(raw_imp, bool)
                else None
            )
            if content_opt is None and imp_opt is None:
                return {"ok": False, "error": "empty_update"}
            try:
                updated = await self._memory_service.update_memory(
                    target_id,
                    content=content_opt,
                    importance=imp_opt,
                    reason="chat_tool_update",
                )
            except SensitivityViolationError:
                return {"ok": False, "error": "sensitive_content_blocked"}
            if updated is None:
                return await self._not_found_with_active_memories()
            self.effects.memory_mutated = True
            self.effects.emitted_app_actions.append(
                {
                    "action": "memory.update",
                    "memory": {
                        "id": updated.id,
                        "content": updated.content[:120],
                        "memory_type": updated.memory_type,
                    },
                }
            )
            self.effects.executed_action_types.add("memory.update")
            return {
                "ok": True,
                "memory": {
                    "id": updated.id,
                    "memory_type": updated.memory_type,
                    "content": updated.content,
                },
            }

        if op == "delete":
            # Strictly require a single specific target (never bulk-delete via chat tool)
            target_id = await self._resolve_memory_target_id(args)
            if target_id is None:
                return await self._not_found_with_active_memories()
            deleted = await self._memory_service.delete_memory(
                target_id,
                reason="chat_tool_delete",
            )
            if deleted is None:
                return await self._not_found_with_active_memories()
            self.effects.memory_mutated = True
            self.effects.emitted_app_actions.append(
                {
                    "action": "memory.delete",
                    "memory": {
                        "id": deleted.id,
                        "content": deleted.content[:120],
                        "memory_type": deleted.memory_type,
                    },
                }
            )
            self.effects.executed_action_types.add("memory.delete")
            return {
                "ok": True,
                "deleted_id": deleted.id,
                "content": deleted.content[:120],
            }

        return {"ok": False, "error": "invalid_operation"}

    async def _exec_get_reminders(self, args: dict[str, Any]) -> dict[str, Any]:
        raw_status = str(args.get("status") or "all").strip().lower()
        status_filter = None if raw_status in ("", "all") else raw_status
        async with self._db_manager.get_connection() as conn:
            await ensure_db_migrated(self._db_manager, conn)
            rule = await ProactiveRuleRepository(conn).get_or_create_default(
                self._character_id,
                commit=False,
            )
            rems = await ReminderRepository(conn).list_by_character(
                self._character_id,
                status=status_filter,
                limit=50,
            )
        tz = _resolve_tz(rule.timezone or self._timezone_name)
        sorted_rems = sorted(
            rems,
            key=lambda r: (r.created_at or "", r.updated_at or ""),
            reverse=True,
        )
        items: list[dict[str, Any]] = []
        for rem in sorted_rems[:20]:
            try:
                due_local = datetime.fromisoformat(rem.due_at).astimezone(tz).strftime(
                    "%Y-%m-%d %H:%M"
                )
            except ValueError:
                due_local = rem.due_at
            items.append(
                {
                    "id": rem.id,
                    "title": rem.title,
                    "due_at_local": due_local,
                    "repeat_rule": rem.repeat_rule,
                    "status": rem.status,
                }
            )
        return {
            "proactive_settings": {
                "enabled": rule.enabled,
                "quiet_hours_enabled": rule.quiet_hours_enabled,
                "quiet_hours_start": rule.quiet_hours_start,
                "quiet_hours_end": rule.quiet_hours_end,
                "bedtime_enabled": rule.bedtime_enabled,
                "bedtime_time": rule.bedtime_time,
                "inactivity_enabled": rule.inactivity_enabled,
                "inactivity_minutes": rule.inactivity_minutes,
                "timezone": rule.timezone,
            },
            "reminders": items,
            "total": len(sorted_rems),
        }

    async def _exec_manage_reminder(self, args: dict[str, Any]) -> dict[str, Any]:
        op = str(args.get("operation") or "").strip().lower()
        if op not in ("create", "update", "delete"):
            return {"ok": False, "error": "invalid_operation"}
        params = {k: v for k, v in args.items() if k != "operation" and v is not None}
        action_type = f"reminder.{op}"
        validated = parse_app_actions([{"type": action_type, "params": params}])
        if not validated:
            return {"ok": False, "error": "invalid_arguments"}
        summary = await self._action_registry.execute_actions(validated, self._build_action_ctx())
        if summary.emitted_events:
            self.effects.emitted_app_actions.extend(summary.emitted_events)
            self.effects.executed_action_types.add(action_type)
            return {"ok": True, "events": summary.emitted_events}
        return {"ok": False, "error": "reminder_action_not_applied"}

    async def _exec_control_app(self, args: dict[str, Any]) -> dict[str, Any]:
        act = str(args.get("action") or "").strip().lower()
        if act == "play_music":
            raw_song = str(args.get("song_id") or "").strip()
            if not raw_song:
                return {"ok": False, "error": "song_id_required"}
            matched = next((s for s in self._songs if s.id == raw_song), None)
            if matched is None:
                norm_q = _normalize_match(raw_song)
                matched = next(
                    (s for s in self._songs if norm_q and norm_q in _normalize_match(s.title)),
                    None,
                )
            if matched is None:
                return {"ok": False, "error": "song_not_found"}
            self.effects.music_play_song = matched
            self.effects.music_stop_requested = False
            self.effects.executed_action_types.add("music.play")
            return {
                "ok": True,
                "song": {"id": matched.id, "title": matched.title, "artist": matched.artist},
            }

        if act == "stop_music":
            self.effects.music_stop_requested = True
            self.effects.music_play_song = None
            self.effects.executed_action_types.add("music.stop")
            return {"ok": True}

        action_map = {
            "switch_scene": "scene.switch",
            "switch_outfit": "outfit.switch",
            "set_music_volume": "music.volume",
            "update_addressing": "profile.update_addressing",
        }
        mapped_type = action_map.get(act)
        if mapped_type is None:
            return {"ok": False, "error": "invalid_action"}
        params = {k: v for k, v in args.items() if k != "action" and v is not None}
        validated = parse_app_actions([{"type": mapped_type, "params": params}])
        if not validated:
            return {"ok": False, "error": "invalid_arguments"}
        summary = await self._action_registry.execute_actions(validated, self._build_action_ctx())
        if summary.resolved_scene_override:
            self.effects.resolved_scene_override = summary.resolved_scene_override
        if summary.outfit_overridden:
            self.effects.outfit_overridden = True
            self.effects.updated_vn_rig = summary.updated_vn_rig
            self.effects.updated_selected_vn_outfit = summary.updated_selected_vn_outfit
            self._vn_rig = summary.updated_vn_rig
            self._selected_vn_outfit = summary.updated_selected_vn_outfit
        if summary.emitted_events:
            self.effects.emitted_app_actions.extend(summary.emitted_events)
            self.effects.executed_action_types.add(mapped_type)
            return {"ok": True, "events": summary.emitted_events}
        return {"ok": False, "error": "control_action_not_applied"}
