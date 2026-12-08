"""Composition root helpers wiring AIAccessRouter and ConversationOrchestrator."""

from __future__ import annotations

from pathlib import Path
from typing import Any

import httpx

from app.api.v1.characters import resolve_characters_dir
from app.core.credential_store import CredentialStore, OSKeyringCredentialStore
from app.core.session_hub import SessionHub
from app.domain.contracts import AIAccessRouter
from app.orchestrator.conversation_orchestrator import ConversationOrchestrator
from app.providers.byok_strategy import ByokDirectStrategy
from app.storage.database import DatabaseManager, db_manager


def build_orchestrator_from_state(
    state: Any,
    session_hub: SessionHub,
) -> ConversationOrchestrator:
    """Construct a `ConversationOrchestrator` wired with `AIAccessRouter` + `ByokDirectStrategy`."""
    active_db = getattr(state, "db_manager", None)
    resolved_db = active_db if isinstance(active_db, DatabaseManager) else db_manager

    active_store = getattr(state, "credential_store", None)
    resolved_store: CredentialStore = (
        active_store if active_store is not None else OSKeyringCredentialStore()
    )

    transport: httpx.AsyncBaseTransport | None = getattr(
        state,
        "gemini_llm_transport",
        getattr(state, "gemini_probe_transport", None),
    )
    resolve_dns = bool(getattr(state, "resolve_provider_dns", True))

    custom_router = getattr(state, "ai_router", None)
    if isinstance(custom_router, AIAccessRouter):
        ai_router = custom_router
    else:
        ai_router = AIAccessRouter()
        ai_router.register_strategy(
            ByokDirectStrategy(
                db_manager=resolved_db,
                credential_store=resolved_store,
                transport=transport,
                resolve_dns=resolve_dns,
            )
        )

    chars_dir_override = getattr(state, "characters_dir", None)
    characters_dir = (
        Path(chars_dir_override)
        if chars_dir_override is not None
        else resolve_characters_dir()
    )

    return ConversationOrchestrator(
        db_manager=resolved_db,
        ai_router=ai_router,
        session_hub=session_hub,
        characters_dir=characters_dir,
    )
