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
from app.core.config import settings
from app.core.session_hub import SessionHub, get_session_hub

logger = logging.getLogger("project_aic.backend")


@asynccontextmanager
async def lifespan(app: FastAPI) -> AsyncIterator[None]:
    """Application lifespan context manager for startup and graceful shutdown."""
    hub = get_session_hub(app)
    await hub.reopen()
    # Startup lifecycle
    port_label = "ephemeral" if settings.port == 0 else str(settings.port)
    logger.info("Project AIC Sidecar starting on %s:%s", settings.host, port_label)
    logger.info("Session token initialized (redacted)")
    yield
    # Shutdown lifecycle
    logger.info("Project AIC Sidecar shutting down gracefully...")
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
