"""Main FastAPI application entrypoint for Project AIC Sidecar.

Implements ADR-007: Managed sidecar lifecycle, loopback networking, and REST routing.
"""

from __future__ import annotations

import asyncio
import contextlib
import logging
from collections.abc import AsyncIterator
from contextlib import asynccontextmanager
from pathlib import Path
from typing import Literal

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
from app.providers.gpt_sovits_manager import GPTSoVitsServerManager, extract_loopback_port
from app.providers.gpt_sovits_tts import DEFAULT_GPT_SOVITS_BASE_URL, LocalGPTSoVitsTTSProvider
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
from app.storage.custom_asset_store import CustomAssetStore
from app.storage.database import db_manager
from app.storage.migrations import run_migrations
from app.storage.repositories import ProviderProfileRepository

logger = logging.getLogger("project_aic.backend")


@asynccontextmanager
async def lifespan(app: FastAPI) -> AsyncIterator[None]:
    """Application lifespan context manager for startup and graceful shutdown."""
    hub = get_session_hub(app)
    await hub.reopen()
    active_db = getattr(app.state, "db_manager", db_manager)
    tts_local_profile = None
    tts_onnx_profile = None
    async with active_db.get_connection() as conn:
        await run_migrations(conn)
        repo = ProviderProfileRepository(conn)
        if getattr(app.state, "auto_start_gpt_sovits_on_boot", True):
            tts_local_profile = await repo.get("tts_local_default")
        if getattr(app.state, "auto_warmup_onnx_on_boot", True):
            tts_onnx_profile = await repo.get("tts_onnx_default")

    gpt_sovits_manager = getattr(app.state, "gpt_sovits_manager", None)
    if (
        getattr(app.state, "auto_start_gpt_sovits_on_boot", True)
        and isinstance(gpt_sovits_manager, GPTSoVitsServerManager)
        and tts_local_profile is not None
        and tts_local_profile.capability == "tts"
        and tts_local_profile.provider == "gpt_sovits"
        and tts_local_profile.access_mode == "local"
    ):
        extra = tts_local_profile.extra_config_json or {}
        pack_dir = str(extra.get("pack_dir", "")).strip()
        if (
            bool(extra.get("tts_enabled", True))
            and bool(extra.get("auto_start_server", True))
            and pack_dir
            and Path(pack_dir).is_dir()
        ):
            raw_variant = extra.get("variant")
            variant = str(raw_variant).strip() if isinstance(raw_variant, str) and raw_variant.strip() else None
            precision: Literal["fp32", "fp16"] = "fp16" if extra.get("precision") == "fp16" else "fp32"
            ref_audio_path = str(extra.get("ref_audio_path", "")).strip()
            prompt_text = str(extra.get("prompt_text", "")).strip()
            tts_transport = getattr(app.state, "tts_transport", None)
            http_client = getattr(app.state, "provider_http_client", None)
            active_manager: GPTSoVitsServerManager = gpt_sovits_manager
            active_profile_url = tts_local_profile.base_url or DEFAULT_GPT_SOVITS_BASE_URL

            async def _autostart_and_warmup() -> None:
                try:
                    safe_base_url, port = extract_loopback_port(active_profile_url)
                    status = await active_manager.start_server(
                        pack_dir=pack_dir,
                        variant=variant,
                        precision=precision,
                        device="cuda",
                        port=port,
                    )
                    if (
                        status.state == "running"
                        and ref_audio_path
                        and Path(ref_audio_path).is_file()
                    ):
                        with contextlib.suppress(Exception):
                            warmup_provider = LocalGPTSoVitsTTSProvider(
                                base_url=safe_base_url,
                                ref_audio_path=ref_audio_path,
                                prompt_text=prompt_text,
                                client=http_client
                                if tts_transport is None and isinstance(http_client, httpx.AsyncClient)
                                else None,
                                transport=tts_transport,
                            )
                            await warmup_provider.synthesize("はい。", "warmup")
                except asyncio.CancelledError:
                    raise
                except Exception as exc:  # noqa: BLE001 - boot auto-start must never crash app
                    logger.warning("GPT-SoVITS boot auto-start failed: %s", exc)
                    active_manager.record_boot_error(str(exc))

            app.state.gpt_sovits_autostart_task = asyncio.create_task(_autostart_and_warmup())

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
    tick_interval = float(getattr(app.state, "proactive_tick_interval_seconds", 30.0))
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
        onnx_bert_downloader = getattr(app.state, "onnx_bert_downloader", None)
        if isinstance(onnx_bert_downloader, OnnxDebertaDownloader):
            await onnx_bert_downloader.shutdown()
        onnx_bert_engine = getattr(app.state, "onnx_bert_engine", None)
        if isinstance(onnx_bert_engine, OnnxJapaneseDebertaEngine):
            with contextlib.suppress(Exception):
                onnx_bert_engine.unload()
        autostart_task = getattr(app.state, "gpt_sovits_autostart_task", None)
        if isinstance(autostart_task, asyncio.Task):
            if not autostart_task.done():
                autostart_task.cancel()
            with contextlib.suppress(asyncio.CancelledError, Exception):
                await autostart_task
            app.state.gpt_sovits_autostart_task = None
        gpt_sovits_manager = getattr(app.state, "gpt_sovits_manager", None)
        if isinstance(gpt_sovits_manager, GPTSoVitsServerManager):
            await gpt_sovits_manager.shutdown()
        audio_store = getattr(app.state, "audio_store", None)
        if isinstance(audio_store, EphemeralAudioStore):
            audio_store.clear()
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
    application.state.tts_transport = None
    application.state.audio_store = EphemeralAudioStore()
    application.state.gpt_sovits_manager = GPTSoVitsServerManager()
    application.state.auto_start_gpt_sovits_on_boot = True
    application.state.gpt_sovits_autostart_task = None
    application.state.auto_warmup_onnx_on_boot = True
    application.state.onnx_warmup_task = None
    application.state.onnx_tts_cache = {}
    application.state.onnx_bert_engine = OnnxJapaneseDebertaEngine()
    application.state.onnx_bert_downloader = None
    application.state.resolve_provider_dns = True
    application.state.proactive_tick_interval_seconds = 30.0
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
