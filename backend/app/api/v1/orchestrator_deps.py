"""Composition root helpers wiring AIAccessRouter and ConversationOrchestrator."""

from __future__ import annotations

import asyncio
import logging
from datetime import UTC, datetime, timedelta
from pathlib import Path
from typing import Any

import httpx

from app.api.v1.characters import resolve_characters_dir
from app.core.audio_store import EphemeralAudioStore
from app.core.credential_store import CredentialStore, OSKeyringCredentialStore
from app.core.session_hub import SessionHub
from app.domain.contracts import AIAccessMode, AIAccessRouter, AICapability
from app.domain.events import EventEnvelope, EventType
from app.memory.salience_extractor import (
    SALIENCE_MAX_AUTO_WRITES_PER_HOUR,
    SelectiveSalienceMemoryExtractor,
)
from app.memory.service import MemoryService
from app.orchestrator.conversation_orchestrator import ConversationOrchestrator
from app.orchestrator.songbook_director import SongbookDirector
from app.proactive.contextual_generator import ContextualProactiveGenerator
from app.proactive.service import ProactiveService
from app.providers.byok_strategy import ByokDirectStrategy
from app.providers.lightweight_llm import FastJsonLlmCaller, invoke_fast_json_llm
from app.providers.llm_routing import resolve_llm_execution_plan
from app.providers.local_strategy import LocalAccessStrategy
from app.providers.model_health import ModelHealthRegistry
from app.providers.onnx_jp_bert import (
    OnnxJapaneseDebertaEngine,
    default_managed_deberta_dir,
)
from app.providers.onnx_sbv2_tts import (
    OnnxStyleBertVits2TTSProvider,
    infer_onnx_prosody_mode,
    inspect_onnx_voice_pack,
    is_japanese_phonemizer_installed,
)
from app.providers.silero_vad import SileroVadSpeechGate, get_default_silero_speech_gate
from app.providers.stt_audio_enhancer import enhance_wav_for_stt
from app.providers.stt_noise_filter import is_likely_assistant_self_echo
from app.storage.ambient_bgm_store import AmbientBgmStore
from app.storage.custom_asset_store import CustomAssetStore
from app.storage.database import DatabaseManager, db_manager, ensure_db_migrated
from app.storage.repositories import (
    MemoryRepository,
    ProviderProfileRepository,
    RelationshipProfileRepository,
)
from app.storage.scene_store import SceneStore
from app.storage.songbook_store import SongbookStore


async def _resolve_llm_route(db: DatabaseManager) -> AIAccessMode | None:
    async with db.get_connection() as conn:
        await ensure_db_migrated(db, conn)
        repo = ProviderProfileRepository(conn)
        profiles = await repo.list_by_capability(AICapability.LLM.value)
        for profile in profiles:
            extra = profile.extra_config_json or {}
            if extra.get("llm_active") is True:
                return AIAccessMode(profile.access_mode)
        return None


async def _resolve_tts_route(db: DatabaseManager) -> AIAccessMode | None:
    async with db.get_connection() as conn:
        await ensure_db_migrated(db, conn)
        repo = ProviderProfileRepository(conn)
        profiles = await repo.list_by_capability(AICapability.TTS.value)
        for profile in profiles:
            extra = profile.extra_config_json or {}
            if profile.provider == "onnx_sbv2" and extra.get("tts_enabled", True):
                return AIAccessMode.LOCAL
        return None


async def _resolve_stt_route(db: DatabaseManager) -> AIAccessMode | None:
    async with db.get_connection() as conn:
        await ensure_db_migrated(db, conn)
        repo = ProviderProfileRepository(conn)
        profiles = await repo.list_by_capability(AICapability.STT.value)
        for profile in profiles:
            extra = profile.extra_config_json or {}
            if extra.get("stt_active", True):
                return AIAccessMode(profile.access_mode)
        return None


def get_memory_service_from_state(
    state: Any,
    resolved_db: DatabaseManager | None = None,
) -> MemoryService:
    """Return or lazily attach a shared `MemoryService` matching `resolved_db`."""
    if resolved_db is None:
        active_db = getattr(state, "db_manager", None)
        resolved_db = active_db if isinstance(active_db, DatabaseManager) else db_manager
    existing = getattr(state, "memory_service", None)
    if isinstance(existing, MemoryService) and existing._db_manager is resolved_db:
        return existing
    service = MemoryService(db_manager=resolved_db)
    state.memory_service = service
    return service


def get_songbook_store_from_state(state: Any) -> SongbookStore:
    """Return or lazily attach a shared `SongbookStore` on `app.state`."""
    existing = getattr(state, "songbook_store", None)
    if isinstance(existing, SongbookStore):
        return existing
    store = SongbookStore()
    state.songbook_store = store
    return store


def get_ambient_bgm_store_from_state(state: Any) -> AmbientBgmStore:
    """Return or lazily attach a shared `AmbientBgmStore` on `app.state`."""
    existing = getattr(state, "ambient_bgm_store", None)
    if isinstance(existing, AmbientBgmStore):
        return existing
    store = AmbientBgmStore()
    state.ambient_bgm_store = store
    return store


def get_songbook_director_from_state(state: Any) -> SongbookDirector:
    """Return or lazily attach a shared `SongbookDirector` on `app.state`."""
    existing = getattr(state, "songbook_director", None)
    if isinstance(existing, SongbookDirector):
        return existing
    director = SongbookDirector()
    state.songbook_director = director
    return director


def get_speech_gate_from_state(state: Any) -> SileroVadSpeechGate:
    """Return or attach the shared thread-safe `SileroVadSpeechGate` on `app.state`."""
    existing = getattr(state, "speech_gate", None)
    if isinstance(existing, SileroVadSpeechGate):
        return existing
    gate = get_default_silero_speech_gate()
    state.speech_gate = gate
    return gate


def get_proactive_service_from_state(
    state: Any,
    resolved_db: DatabaseManager | None = None,
) -> ProactiveService:
    """Return or lazily attach a shared `ProactiveService` matching `resolved_db`."""
    if resolved_db is None:
        active_db = getattr(state, "db_manager", None)
        resolved_db = active_db if isinstance(active_db, DatabaseManager) else db_manager
    active_hub = getattr(state, "session_hub", None)
    resolved_hub = active_hub if isinstance(active_hub, SessionHub) else None

    async def _synthesize_proactive_tts(
        character_id: str,
        text_ja: str,
        emotion: str,
        intensity: float,
    ) -> str | None:
        if getattr(state, "disable_proactive_tts", False):
            return None
        override = getattr(state, "proactive_tts_synthesizer", None)
        if callable(override):
            result = await override(character_id, text_ja, emotion, intensity)
            return str(result) if result else None

        clean_text = text_ja.strip()
        if not clean_text:
            return None

        async with resolved_db.get_connection() as conn:
            await ensure_db_migrated(resolved_db, conn)
            profile = await ProviderProfileRepository(conn).get("tts_onnx_default")
        if (
            profile is None
            or profile.capability != AICapability.TTS.value
            or profile.provider != "onnx_sbv2"
        ):
            return None
        extra = profile.extra_config_json or {}
        if not bool(extra.get("tts_enabled", True)):
            return None

        # Read runtime caches/engines dynamically because boot warmup runs asynchronously.
        audio_store = getattr(state, "audio_store", None)
        if not isinstance(audio_store, EphemeralAudioStore):
            audio_store = EphemeralAudioStore()
            state.audio_store = audio_store

        onnx_tts_cache = getattr(state, "onnx_tts_cache", None)
        if not isinstance(onnx_tts_cache, dict):
            onnx_tts_cache = {}
            state.onnx_tts_cache = onnx_tts_cache

        chars_override = getattr(state, "characters_dir", None)
        characters_dir = (
            Path(chars_override) if chars_override is not None else resolve_characters_dir()
        )
        raw_pack_dir = extra.get("voice_pack_dir")
        effective_ext_dir = (
            str(raw_pack_dir).strip() if isinstance(raw_pack_dir, str) else ""
        ) or None
        imported_voice_dir = CustomAssetStore().root_dir / character_id / "onnx_voice"

        raw_bert_dir = extra.get("bert_model_dir")
        bert_model_dir = (
            str(raw_bert_dir).strip() if isinstance(raw_bert_dir, str) else ""
        ) or None
        soul_engine_enabled = bool(extra.get("soul_engine_enabled", True))
        raw_bert_engine = getattr(state, "onnx_bert_engine", None)
        bert_engine = (
            raw_bert_engine if isinstance(raw_bert_engine, OnnxJapaneseDebertaEngine) else None
        )
        if bert_engine is not None:
            bert_engine.configure_dir(
                external_dir=bert_model_dir,
                managed_dir=default_managed_deberta_dir(),
            )

        provider = onnx_tts_cache.get(character_id)
        if provider is not None and provider.voice_pack_dir != effective_ext_dir:
            provider.unload()
            provider = None
        if provider is None:
            custom_phonemizer = getattr(state, "onnx_phonemizer", None)
            phonemizer_override = (
                True
                if custom_phonemizer is not None
                else getattr(state, "onnx_phonemizer_installed_override", None)
            )
            if (
                custom_phonemizer is None
                and phonemizer_override is None
                and not is_japanese_phonemizer_installed()
            ):
                return None
            inspection = await asyncio.to_thread(
                inspect_onnx_voice_pack,
                characters_dir,
                character_id,
                voice_pack_dir=effective_ext_dir,
                imported_voice_dir=imported_voice_dir,
                phonemizer_installed_override=phonemizer_override,
            )
            if not inspection.ready:
                return None
            provider = OnnxStyleBertVits2TTSProvider(
                characters_dir=characters_dir,
                character_id=character_id,
                voice_pack_dir=effective_ext_dir,
                imported_voice_dir=imported_voice_dir,
                session_factory=getattr(state, "onnx_session_factory", None),
                phonemizer=custom_phonemizer,
                bert_engine=bert_engine,
                soul_engine_enabled=soul_engine_enabled,
                owns_bert_engine=False,
            )
            onnx_tts_cache[character_id] = provider
        elif hasattr(provider, "configure_soul_engine"):
            provider.configure_soul_engine(
                bert_engine=bert_engine,
                soul_engine_enabled=soul_engine_enabled,
            )

        def _read_optional_float(key: str) -> float | None:
            val = extra.get(key)
            return float(val) if isinstance(val, (int, float)) and not isinstance(val, bool) else None

        emotion_prosody_enabled = bool(extra.get("emotion_prosody_enabled", True))
        prosody_mode = infer_onnx_prosody_mode(extra)
        audio_bytes = await provider.synthesize(
            clean_text,
            "miku_ja_default",
            emotion=emotion,
            intensity=intensity,
            prosody_mode=prosody_mode,
            length_scale=_read_optional_float("length_scale") if prosody_mode == "custom" else None,
            sdp_ratio=_read_optional_float("sdp_ratio") if prosody_mode == "custom" else None,
            noise_scale=_read_optional_float("noise_scale") if prosody_mode == "custom" else None,
            noise_scale_w=_read_optional_float("noise_scale_w") if prosody_mode == "custom" else None,
            emotion_prosody_enabled=emotion_prosody_enabled,
        )
        return audio_store.put(audio_bytes, mime_type=provider.mime_type)

    chars_override = getattr(state, "characters_dir", None)
    resolved_chars_dir = (
        Path(chars_override) if chars_override is not None else resolve_characters_dir()
    )
    grace_seconds = float(getattr(state, "proactive_inactivity_startup_grace_seconds", 90.0))

    override_caller = getattr(state, "proactive_llm_caller", None)
    llm_transport: httpx.AsyncBaseTransport | None = getattr(
        state,
        "gemini_llm_transport",
        getattr(state, "gemini_probe_transport", None),
    )
    custom_router = getattr(state, "ai_router", None)
    proactive_llm_caller: FastJsonLlmCaller | None
    if callable(override_caller):
        proactive_llm_caller = override_caller
    elif (custom_router is None and llm_transport is None) or bool(
        getattr(state, "enable_pr100_llm_hooks", False)
    ):
        active_store = getattr(state, "credential_store", None)
        resolved_store: CredentialStore = (
            active_store if active_store is not None else OSKeyringCredentialStore()
        )
        resolve_dns = bool(getattr(state, "resolve_provider_dns", True))

        async def _call_proactive_llm(
            system_prompt: str,
            user_prompt: str,
        ) -> dict[str, Any] | None:
            client = getattr(state, "provider_http_client", None)
            http_client = (
                client if isinstance(client, httpx.AsyncClient) and not client.is_closed else None
            )
            return await invoke_fast_json_llm(
                resolved_db,
                resolved_store,
                system_prompt,
                user_prompt,
                http_client=http_client,
                transport=llm_transport,
                resolve_dns=resolve_dns,
                max_tokens=320,
                timeout_seconds=8.0,
            )

        proactive_llm_caller = _call_proactive_llm
    else:
        proactive_llm_caller = None

    contextual_generator = (
        ContextualProactiveGenerator(llm_caller=proactive_llm_caller)
        if proactive_llm_caller is not None
        else None
    )

    existing = getattr(state, "proactive_service", None)
    if isinstance(existing, ProactiveService) and existing._db_manager is resolved_db:
        if resolved_hub is not None and existing._session_hub is not resolved_hub:
            existing.set_session_hub(resolved_hub)
        if existing._tts_synthesizer is None:
            existing.set_tts_synthesizer(_synthesize_proactive_tts)
        if existing._characters_dir is None:
            existing.set_characters_dir(resolved_chars_dir)
        if hasattr(state, "proactive_inactivity_startup_grace_seconds"):
            existing.set_inactivity_startup_grace_seconds(grace_seconds)
        if callable(override_caller) or (
            existing._contextual_generator is None and contextual_generator is not None
        ):
            existing.set_contextual_generator(contextual_generator)
        return existing

    service = ProactiveService(
        db_manager=resolved_db,
        session_hub=resolved_hub,
        tts_synthesizer=_synthesize_proactive_tts,
        contextual_generator=contextual_generator,
        characters_dir=resolved_chars_dir,
        inactivity_startup_grace_seconds=grace_seconds,
    )
    state.proactive_service = service
    return service


async def build_orchestrator_from_state(
    state: Any,
    session_hub: SessionHub,
) -> ConversationOrchestrator:
    """Construct a `ConversationOrchestrator` wired with `AIAccessRouter` + strategies."""
    active_db = getattr(state, "db_manager", None)
    resolved_db = active_db if isinstance(active_db, DatabaseManager) else db_manager

    active_store = getattr(state, "credential_store", None)
    resolved_store: CredentialStore = (
        active_store if active_store is not None else OSKeyringCredentialStore()
    )

    llm_transport: httpx.AsyncBaseTransport | None = getattr(
        state,
        "gemini_llm_transport",
        getattr(state, "gemini_probe_transport", None),
    )
    stt_transport: httpx.AsyncBaseTransport | None = getattr(state, "stt_transport", None)
    resolve_dns = bool(getattr(state, "resolve_provider_dns", True))

    audio_store = getattr(state, "audio_store", None)
    if not isinstance(audio_store, EphemeralAudioStore):
        audio_store = EphemeralAudioStore()
        state.audio_store = audio_store

    chars_dir_override = getattr(state, "characters_dir", None)
    characters_dir = (
        Path(chars_dir_override)
        if chars_dir_override is not None
        else resolve_characters_dir()
    )

    provider_http_client = getattr(state, "provider_http_client", None)
    if not isinstance(provider_http_client, httpx.AsyncClient) or provider_http_client.is_closed:
        provider_http_client = httpx.AsyncClient(
            follow_redirects=False,
            limits=httpx.Limits(max_keepalive_connections=10, max_connections=20),
        )
        state.provider_http_client = provider_http_client

    custom_router = getattr(state, "ai_router", None)
    if isinstance(custom_router, AIAccessRouter):
        ai_router = custom_router
    else:
        ai_router = AIAccessRouter()
        model_health_registry = getattr(state, "model_health_registry", None)
        if not isinstance(model_health_registry, ModelHealthRegistry):
            model_health_registry = ModelHealthRegistry()
            state.model_health_registry = model_health_registry
        ai_router.register_strategy(
            ByokDirectStrategy(
                db_manager=resolved_db,
                credential_store=resolved_store,
                http_client=provider_http_client,
                transport=llm_transport,
                stt_transport=stt_transport,
                resolve_dns=resolve_dns,
                health_registry=model_health_registry,
            )
        )
        whisper_model_factory = getattr(state, "whisper_model_factory", None)
        whisper_cache = getattr(state, "whisper_provider_cache", None)
        if not isinstance(whisper_cache, dict):
            whisper_cache = {}
            state.whisper_provider_cache = whisper_cache
        onnx_tts_cache = getattr(state, "onnx_tts_cache", None)
        if not isinstance(onnx_tts_cache, dict):
            onnx_tts_cache = {}
            state.onnx_tts_cache = onnx_tts_cache
        onnx_session_factory = getattr(state, "onnx_session_factory", None)
        onnx_phonemizer = getattr(state, "onnx_phonemizer", None)
        onnx_bert_engine = getattr(state, "onnx_bert_engine", None)
        ai_router.register_strategy(
            LocalAccessStrategy(
                db_manager=resolved_db,
                http_client=provider_http_client,
                transport=llm_transport,
                whisper_model_factory=whisper_model_factory,
                whisper_cache=whisper_cache,
                characters_dir=characters_dir,
                onnx_tts_cache=onnx_tts_cache,
                onnx_session_factory=onnx_session_factory,
                onnx_phonemizer=onnx_phonemizer,
                onnx_bert_engine=onnx_bert_engine,
            )
        )
        llm_route = await _resolve_llm_route(resolved_db)
        if llm_route is not None and llm_route != AIAccessMode.MANAGED_GATEWAY:
            ai_router.set_route(AICapability.LLM, llm_route)
        tts_route = await _resolve_tts_route(resolved_db)
        if tts_route is not None and tts_route != AIAccessMode.MANAGED_GATEWAY:
            ai_router.set_route(AICapability.TTS, tts_route)
        stt_route = await _resolve_stt_route(resolved_db)
        if stt_route is not None and stt_route != AIAccessMode.MANAGED_GATEWAY:
            ai_router.set_route(AICapability.STT, stt_route)

    memory_service = get_memory_service_from_state(state, resolved_db=resolved_db)
    visual_rotation_state = getattr(state, "visual_rotation_state", None)
    if not isinstance(visual_rotation_state, dict):
        visual_rotation_state = {}
        state.visual_rotation_state = visual_rotation_state

    vn_visual_state = getattr(state, "vn_visual_state", None)
    if not isinstance(vn_visual_state, dict):
        vn_visual_state = {}
        state.vn_visual_state = vn_visual_state

    songbook_director = get_songbook_director_from_state(state)
    songbook_store = get_songbook_store_from_state(state)
    speech_gate = get_speech_gate_from_state(state)
    proactive_service = get_proactive_service_from_state(state, resolved_db=resolved_db)
    scene_store = getattr(state, "scene_store", None)
    if not isinstance(scene_store, SceneStore):
        scene_store = SceneStore()
        state.scene_store = scene_store
    session_initial_outfits = getattr(state, "session_initial_outfits", None)
    if not isinstance(session_initial_outfits, dict):
        session_initial_outfits = {}
        state.session_initial_outfits = session_initial_outfits

    recent_assistant_utterances = getattr(state, "recent_assistant_utterances", None)
    if not isinstance(recent_assistant_utterances, dict):
        recent_assistant_utterances = {}
        state.recent_assistant_utterances = recent_assistant_utterances

    background_tasks = getattr(state, "background_tasks", None)
    if not isinstance(background_tasks, set):
        background_tasks = set()
        state.background_tasks = background_tasks

    override_salience = getattr(state, "salience_llm_caller", None)
    salience_llm_caller: FastJsonLlmCaller | None
    if callable(override_salience):
        salience_llm_caller = override_salience
    elif (custom_router is None and llm_transport is None) or bool(
        getattr(state, "enable_pr100_llm_hooks", False)
    ):

        async def _call_salience_llm(
            system_prompt: str,
            user_prompt: str,
        ) -> dict[str, Any] | None:
            return await invoke_fast_json_llm(
                resolved_db,
                resolved_store,
                system_prompt,
                user_prompt,
                http_client=provider_http_client,
                transport=llm_transport,
                resolve_dns=resolve_dns,
                max_tokens=320,
                timeout_seconds=8.0,
            )

        salience_llm_caller = _call_salience_llm
    else:
        salience_llm_caller = None

    salience_runner = None
    if salience_llm_caller is not None:
        extractor = SelectiveSalienceMemoryExtractor(llm_caller=salience_llm_caller)

        async def _salience_runner(
            char_id: str,
            user_text: str,
            msg_ids: tuple[str, str],
        ) -> None:
            since_iso = (datetime.now(UTC) - timedelta(hours=1)).isoformat()
            async with resolved_db.get_connection() as conn:
                await ensure_db_migrated(resolved_db, conn)
                rel = await RelationshipProfileRepository(conn).get(char_id)
                if rel is not None and not rel.memory_enabled:
                    return
                mem_repo = MemoryRepository(conn)
                recent_writes = await mem_repo.count_recent_automation_writes(char_id, since_iso)
                if recent_writes >= SALIENCE_MAX_AUTO_WRITES_PER_HOUR:
                    return
                existing_mems = await mem_repo.list_by_character(
                    char_id,
                    status="active",
                    limit=15,
                )

            candidates = await extractor.extract_salient(
                character_id=char_id,
                user_text=user_text,
                existing_memories=existing_mems,
                source_message_ids=msg_ids,
            )
            if candidates:
                store_res = await memory_service.store_salient_candidates(
                    character_id=char_id,
                    user_text=user_text,
                    candidates=candidates,
                )
                mutated = (
                    store_res.created_count
                    + store_res.deduplicated_count
                    + store_res.superseded_count
                    + store_res.conflict_count
                )
                if mutated > 0:
                    try:
                        active_ids = await session_hub.list_active_conversation_ids()
                        if active_ids:
                            placeholders = ", ".join("?" for _ in active_ids)
                            conv_char_map: dict[str, str] = {}
                            async with resolved_db.get_connection() as conn:
                                cursor = await conn.execute(
                                    f"SELECT id, character_id FROM conversations WHERE id IN ({placeholders});",
                                    tuple(active_ids),
                                )
                                rows = await cursor.fetchall()
                                for row in rows:
                                    conv_char_map[str(row["id"])] = str(row["character_id"])
                            for conv_id in active_ids:
                                mapped_char = conv_char_map.get(conv_id)
                                if mapped_char == char_id or (
                                    mapped_char is None and char_id == "miku_nakano"
                                ):
                                    await session_hub.broadcast(
                                        conv_id,
                                        EventEnvelope.create(
                                            event_type=EventType.MEMORY_UPDATED,
                                            conversation_id=conv_id,
                                            payload={
                                                "character_id": char_id,
                                                "created_count": store_res.created_count,
                                            },
                                        ),
                                    )
                    except asyncio.CancelledError:
                        raise
                    except Exception:
                        logging.getLogger("project_aic.orchestrator_deps").debug(
                            "Non-fatal memory.updated broadcast failure",
                            exc_info=True,
                        )

        salience_runner = _salience_runner

    return ConversationOrchestrator(
        db_manager=resolved_db,
        ai_router=ai_router,
        session_hub=session_hub,
        characters_dir=characters_dir,
        audio_store=audio_store,
        memory_service=memory_service,
        visual_rotation_state=visual_rotation_state,
        vn_visual_state=vn_visual_state,
        songbook_director=songbook_director,
        songbook_store=songbook_store,
        speech_gate=speech_gate,
        scene_store=scene_store,
        ambient_bgm_store=get_ambient_bgm_store_from_state(state),
        proactive_service=proactive_service,
        session_initial_outfits=session_initial_outfits,
        audio_enhancer=enhance_wav_for_stt,
        recent_assistant_utterances=recent_assistant_utterances,
        self_echo_checker=is_likely_assistant_self_echo,
        salience_runner=salience_runner,
        background_tasks=background_tasks,
        lane_resolver=lambda prov, mid, extra, p_text, ctx: resolve_llm_execution_plan(
            provider=prov,
            model_id=mid,
            extra_config=extra,
            prompt=p_text,
            context=ctx,
        ).lane,
    )
