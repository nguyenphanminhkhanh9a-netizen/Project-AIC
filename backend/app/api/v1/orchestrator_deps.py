"""Composition root helpers wiring AIAccessRouter and ConversationOrchestrator."""

from __future__ import annotations

from pathlib import Path
from typing import Any

import httpx

from app.api.v1.characters import resolve_characters_dir
from app.core.audio_store import EphemeralAudioStore
from app.core.credential_store import CredentialStore, OSKeyringCredentialStore
from app.core.session_hub import SessionHub
from app.domain.contracts import AIAccessMode, AIAccessRouter, AICapability
from app.memory.service import MemoryService
from app.orchestrator.conversation_orchestrator import ConversationOrchestrator
from app.orchestrator.songbook_director import SongbookDirector
from app.proactive.service import ProactiveService
from app.providers.byok_strategy import ByokDirectStrategy
from app.providers.llm_routing import resolve_llm_execution_plan
from app.providers.local_strategy import LocalAccessStrategy
from app.providers.silero_vad import SileroVadSpeechGate, get_default_silero_speech_gate
from app.providers.stt_audio_enhancer import enhance_wav_for_stt
from app.providers.stt_noise_filter import is_likely_assistant_self_echo
from app.storage.database import DatabaseManager, db_manager, ensure_db_migrated
from app.storage.repositories import ProviderProfileRepository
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

    existing = getattr(state, "proactive_service", None)
    if isinstance(existing, ProactiveService) and existing._db_manager is resolved_db:
        if resolved_hub is not None and existing._session_hub is not resolved_hub:
            existing.set_session_hub(resolved_hub)
        return existing

    service = ProactiveService(
        db_manager=resolved_db,
        session_hub=resolved_hub,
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
        ai_router.register_strategy(
            ByokDirectStrategy(
                db_manager=resolved_db,
                credential_store=resolved_store,
                http_client=provider_http_client,
                transport=llm_transport,
                stt_transport=stt_transport,
                resolve_dns=resolve_dns,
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
        proactive_service=proactive_service,
        session_initial_outfits=session_initial_outfits,
        audio_enhancer=enhance_wav_for_stt,
        recent_assistant_utterances=recent_assistant_utterances,
        self_echo_checker=is_likely_assistant_self_echo,
        lane_resolver=lambda prov, mid, extra, p_text, ctx: resolve_llm_execution_plan(
            provider=prov,
            model_id=mid,
            extra_config=extra,
            prompt=p_text,
            context=ctx,
        ).lane,
    )
