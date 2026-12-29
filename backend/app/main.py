"""Main FastAPI application entrypoint for Project AIC Sidecar.

Implements ADR-007: Managed sidecar lifecycle, loopback networking, and REST routing.
"""

from __future__ import annotations

import asyncio
import contextlib
import logging
from collections import OrderedDict
from collections.abc import AsyncIterator
from contextlib import asynccontextmanager
from pathlib import Path

import httpx
from fastapi import FastAPI
from fastapi.middleware.cors import CORSMiddleware

from app.api.v1 import api_v1_router
from app.api.v1.characters import resolve_characters_dir
from app.api.v1.orchestrator_deps import get_proactive_service_from_state
from app.core.audio_store import EphemeralAudioStore
from app.core.config import settings
from app.core.credential_store import OSKeyringCredentialStore
from app.core.session_hub import SessionHub, get_session_hub
from app.proactive.scheduler import ProactiveScheduler
from app.providers.model_health import ModelHealthRegistry
from app.providers.onnx_jp_bert import (
    OnnxDebertaDownloader,
    OnnxJapaneseDebertaEngine,
    default_managed_deberta_dir,
)
from app.providers.onnx_sbv2_tts import (
    OnnxStyleBertVits2TTSProvider,
    inspect_onnx_voice_pack,
    is_japanese_phonemizer_installed,
)
from app.storage.ambient_bgm_store import AmbientBgmStore
from app.storage.custom_asset_store import CustomAssetStore
from app.storage.database import db_manager
from app.storage.migrations import run_migrations
from app.storage.repositories import ProviderProfileRepository
from app.storage.scene_store import SceneStore

logger = logging.getLogger("project_aic.backend")


@asynccontextmanager
async def lifespan(app: FastAPI) -> AsyncIterator[None]:
    """Application lifespan context manager for startup and graceful shutdown."""
    hub = get_session_hub(app)
    await hub.reopen()
    active_db = getattr(app.state, "db_manager", db_manager)
    tts_onnx_profile = None
    async with active_db.get_connection() as conn:
        await run_migrations(conn)
        repo = ProviderProfileRepository(conn)
        if getattr(app.state, "auto_warmup_onnx_on_boot", True):
            tts_onnx_profile = await repo.get("tts_onnx_default")

    if (
        getattr(app.state, "auto_warmup_onnx_on_boot", True)
        and tts_onnx_profile is not None
        and tts_onnx_profile.capability == "tts"
        and tts_onnx_profile.provider == "onnx_sbv2"
        and tts_onnx_profile.access_mode == "local"
    ):
        onnx_extra = tts_onnx_profile.extra_config_json or {}
        if bool(onnx_extra.get("tts_enabled", True)):
            onnx_char_id = str(onnx_extra.get("character_id") or "miku_nakano")
            raw_vpd = str(onnx_extra.get("voice_pack_dir") or "").strip()
            onnx_voice_pack_dir = raw_vpd or None
            chars_override = getattr(app.state, "characters_dir", None)
            onnx_chars_dir = (
                Path(chars_override) if chars_override is not None else resolve_characters_dir()
            )
            onnx_imported_dir = CustomAssetStore().root_dir / onnx_char_id / "onnx_voice"

            async def _warmup_onnx_on_boot() -> None:
                try:
                    custom_phonemizer = getattr(app.state, "onnx_phonemizer", None)
                    phonemizer_override = (
                        True
                        if custom_phonemizer is not None
                        else getattr(app.state, "onnx_phonemizer_installed_override", None)
                    )
                    if custom_phonemizer is None and not is_japanese_phonemizer_installed():
                        logger.info("ONNX boot warm-up skipped: Japanese G2P not installed.")
                        return

                    inspection = await asyncio.to_thread(
                        inspect_onnx_voice_pack,
                        onnx_chars_dir,
                        onnx_char_id,
                        voice_pack_dir=onnx_voice_pack_dir,
                        imported_voice_dir=onnx_imported_dir,
                        phonemizer_installed_override=phonemizer_override,
                    )
                    if not inspection.ready:
                        logger.info("ONNX boot warm-up skipped: %s", inspection.message)
                        return

                    cache = getattr(app.state, "onnx_tts_cache", None)
                    if not isinstance(cache, dict):
                        cache = {}
                        app.state.onnx_tts_cache = cache

                    raw_bert_dir = str(onnx_extra.get("bert_model_dir") or "").strip() or None
                    soul_engine_enabled = bool(onnx_extra.get("soul_engine_enabled", True))
                    bert_engine = getattr(app.state, "onnx_bert_engine", None)
                    if isinstance(bert_engine, OnnxJapaneseDebertaEngine):
                        bert_engine.configure_dir(
                            external_dir=raw_bert_dir,
                            managed_dir=default_managed_deberta_dir(),
                        )

                    provider = OnnxStyleBertVits2TTSProvider(
                        characters_dir=onnx_chars_dir,
                        character_id=onnx_char_id,
                        voice_pack_dir=onnx_voice_pack_dir,
                        imported_voice_dir=onnx_imported_dir,
                        session_factory=getattr(app.state, "onnx_session_factory", None),
                        phonemizer=custom_phonemizer,
                        bert_engine=bert_engine if isinstance(bert_engine, OnnxJapaneseDebertaEngine) else None,
                        soul_engine_enabled=soul_engine_enabled,
                        owns_bert_engine=False,
                    )
                    cache[onnx_char_id] = provider
                    await provider.synthesize("はい。", emotion="neutral", intensity=0.5)
                    logger.info("ONNX TTS boot warm-up ready for '%s'.", onnx_char_id)
                except asyncio.CancelledError:
                    raise
                except Exception as exc:  # noqa: BLE001 - boot warm-up must never crash app
                    logger.warning("ONNX TTS boot warm-up failed: %s", exc)

            app.state.onnx_warmup_task = asyncio.create_task(_warmup_onnx_on_boot())

    proactive_service = get_proactive_service_from_state(app.state, resolved_db=active_db)
    tick_interval = float(getattr(app.state, "proactive_tick_interval_seconds", 10.0))
    existing_scheduler = getattr(app.state, "proactive_scheduler", None)
    if (
        isinstance(existing_scheduler, ProactiveScheduler)
        and existing_scheduler._service is proactive_service
        and existing_scheduler.tick_interval_seconds == tick_interval
    ):
        proactive_scheduler = existing_scheduler
    else:
        proactive_scheduler = ProactiveScheduler(
            service=proactive_service,
            tick_interval_seconds=tick_interval,
        )
        app.state.proactive_scheduler = proactive_scheduler
    proactive_scheduler.start()

    # Startup lifecycle
    port_label = "ephemeral" if settings.port == 0 else str(settings.port)
    logger.info("Project AIC Sidecar starting on %s:%s", settings.host, port_label)
    logger.info("Session token initialized (redacted)")
    try:
        yield
    finally:
        # Shutdown lifecycle
        logger.info("Project AIC Sidecar shutting down gracefully...")
        await proactive_scheduler.stop()
        onnx_warmup_task = getattr(app.state, "onnx_warmup_task", None)
        if isinstance(onnx_warmup_task, asyncio.Task):
            if not onnx_warmup_task.done():
                onnx_warmup_task.cancel()
            with contextlib.suppress(asyncio.CancelledError, TimeoutError, Exception):
                await asyncio.wait_for(onnx_warmup_task, timeout=1.0)
            app.state.onnx_warmup_task = None
        onnx_cache = getattr(app.state, "onnx_tts_cache", None)
        if isinstance(onnx_cache, dict):
            for cached_provider in list(onnx_cache.values()):
                if hasattr(cached_provider, "unload"):
                    with contextlib.suppress(Exception):
                        cached_provider.unload()
            onnx_cache.clear()
        onnx_preview_cache = getattr(app.state, "onnx_preview_provider_cache", None)
        if isinstance(onnx_preview_cache, dict):
            for cached_provider in list(onnx_preview_cache.values()):
                if hasattr(cached_provider, "unload"):
                    with contextlib.suppress(Exception):
                        cached_provider.unload()
            onnx_preview_cache.clear()
        onnx_preview_wav_cache = getattr(app.state, "onnx_preview_wav_cache", None)
        if isinstance(onnx_preview_wav_cache, OrderedDict):
            onnx_preview_wav_cache.clear()
        onnx_bert_downloader = getattr(app.state, "onnx_bert_downloader", None)
        if isinstance(onnx_bert_downloader, OnnxDebertaDownloader):
            await onnx_bert_downloader.shutdown()
        onnx_bert_engine = getattr(app.state, "onnx_bert_engine", None)
        if isinstance(onnx_bert_engine, OnnxJapaneseDebertaEngine):
            with contextlib.suppress(Exception):
                onnx_bert_engine.unload()
        onnx_preview_bert_engine = getattr(app.state, "onnx_preview_bert_engine", None)
        if isinstance(onnx_preview_bert_engine, OnnxJapaneseDebertaEngine):
            with contextlib.suppress(Exception):
                onnx_preview_bert_engine.unload()
            app.state.onnx_preview_bert_engine = None
        audio_store = getattr(app.state, "audio_store", None)
        if isinstance(audio_store, EphemeralAudioStore):
            audio_store.clear()
        bg_tasks = getattr(app.state, "background_tasks", None)
        if isinstance(bg_tasks, set) and bg_tasks:
            pending = [task for task in list(bg_tasks) if isinstance(task, asyncio.Task)]
            for task in pending:
                if not task.done():
                    task.cancel()
            if pending:
                with contextlib.suppress(TimeoutError, Exception):
                    await asyncio.wait_for(
                        asyncio.gather(*pending, return_exceptions=True),
                        timeout=1.0,
                    )
            bg_tasks.clear()
        provider_http_client = getattr(app.state, "provider_http_client", None)
        if isinstance(provider_http_client, httpx.AsyncClient) and not provider_http_client.is_closed:
            await provider_http_client.aclose()
        closed_count = await hub.close_all(
            code=1001,
            reason="Server shutting down",
        )
        logger.info("Drained %d active WebSocket connection(s) with close code 1001.", closed_count)


def create_app() -> FastAPI:
    """FastAPI application factory."""
    application = FastAPI(
        title=settings.app_name,
        version=settings.version,
        description="Local FastAPI managed sidecar backend for Project AIC",
        lifespan=lifespan,
    )
    application.state.session_hub = SessionHub()
    application.state.db_manager = db_manager
    application.state.credential_store = OSKeyringCredentialStore()
    application.state.gemini_probe_transport = None
    application.state.gemini_llm_transport = None
    application.state.model_health_registry = ModelHealthRegistry()
    application.state.audio_store = EphemeralAudioStore()
    application.state.background_tasks = set()
    application.state.scene_store = SceneStore()
    application.state.ambient_bgm_store = AmbientBgmStore()
    application.state.auto_warmup_onnx_on_boot = True
    application.state.onnx_warmup_task = None
    application.state.onnx_tts_cache = {}
    application.state.onnx_preview_provider_cache = {}
    application.state.onnx_preview_wav_cache = OrderedDict()
    application.state.onnx_bert_engine = OnnxJapaneseDebertaEngine()
    application.state.onnx_preview_bert_engine = None
    application.state.onnx_bert_downloader = None
    application.state.resolve_provider_dns = True
    application.state.proactive_tick_interval_seconds = 10.0
    proactive_service = get_proactive_service_from_state(
        application.state,
        resolved_db=application.state.db_manager,
    )
    application.state.proactive_scheduler = ProactiveScheduler(
        service=proactive_service,
        tick_interval_seconds=application.state.proactive_tick_interval_seconds,
    )

    # CORS configuration: Restricted strictly to local Tauri origins
    application.add_middleware(
        CORSMiddleware,
        allow_origins=settings.cors_origins,
        allow_credentials=True,
        allow_methods=["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
        allow_headers=["*"],
    )

    # Register API v1 router
    application.include_router(api_v1_router)

    return application


app = create_app()
