"""Main FastAPI application entrypoint for Project AIC Sidecar.

Implements ADR-007: Managed sidecar lifecycle, loopback networking, and REST routing.
"""

from __future__ import annotations

import logging
from collections.abc import AsyncIterator
from contextlib import asynccontextmanager

from fastapi import FastAPI
from fastapi.middleware.cors import CORSMiddleware

from app.api.v1 import api_v1_router
from app.core.audio_store import EphemeralAudioStore
from app.core.config import settings
from app.core.credential_store import OSKeyringCredentialStore
from app.core.session_hub import SessionHub, get_session_hub
from app.storage.database import db_manager
from app.storage.migrations import run_migrations

logger = logging.getLogger("project_aic.backend")


@asynccontextmanager
async def lifespan(app: FastAPI) -> AsyncIterator[None]:
    """Application lifespan context manager for startup and graceful shutdown."""
    hub = get_session_hub(app)
    await hub.reopen()
    active_db = getattr(app.state, "db_manager", db_manager)
    async with active_db.get_connection() as conn:
        await run_migrations(conn)
    # Startup lifecycle
    port_label = "ephemeral" if settings.port == 0 else str(settings.port)
    logger.info("Project AIC Sidecar starting on %s:%s", settings.host, port_label)
    logger.info("Session token initialized (redacted)")
    yield
    # Shutdown lifecycle
    logger.info("Project AIC Sidecar shutting down gracefully...")
    audio_store = getattr(app.state, "audio_store", None)
    if isinstance(audio_store, EphemeralAudioStore):
        audio_store.clear()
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
    application.state.resolve_provider_dns = True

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
