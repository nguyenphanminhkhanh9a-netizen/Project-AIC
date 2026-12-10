"""Tests for DELETE /api/v1/conversations/{conversation_id} and persistent auto-title."""

from __future__ import annotations

import json
from pathlib import Path

import httpx
import pytest
from fastapi.testclient import TestClient

from app.core import config as app_config
from app.core.audio_store import EphemeralAudioStore
from app.core.credential_store import InMemoryCredentialStore, build_byok_credential_ref
from app.core.session_hub import SessionHub
from app.domain.contracts import AIAccessMode, AIAccessRouter, AICapability
from app.main import create_app
from app.orchestrator.conversation_orchestrator import ConversationOrchestrator
from app.providers.byok_strategy import ByokDirectStrategy
from app.providers.gemini import DEFAULT_GEMINI_BASE_URL
from app.storage.database import DatabaseManager
from app.storage.migrations import run_migrations
from app.storage.repositories import (
    CharacterRecord,
    CharacterRepository,
    ConversationRecord,
    ConversationRepository,
    MessageRecord,
    MessageRepository,
    ProviderProfileRecord,
    ProviderProfileRepository,
)

CHARACTERS_DIR = Path(__file__).resolve().parents[1] / "app" / "resources" / "characters"


@pytest.mark.asyncio
async def test_delete_single_conversation_auth_isolation_and_cascade(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    db_path = tmp_path / "delete_single.db"
    monkeypatch.setattr(app_config.settings, "database_path", str(db_path))
    monkeypatch.setattr(app_config.settings, "custom_characters_dir", str(tmp_path / "custom"))
    monkeypatch.setattr(app_config.settings, "session_token", "test-delete-token")

    db = DatabaseManager(str(db_path))
    async with db.get_connection() as conn:
        await run_migrations(conn)
        char_repo = CharacterRepository(conn)
        await char_repo.create(
            CharacterRecord(
                id="miku_nakano",
                display_name="Nakano Miku",
                pack_version="1.0",
                config_path="characters/miku_nakano",
            )
        )
        await char_repo.create(
            CharacterRecord(
                id="sora_kurosaki",
                display_name="Sora Kurosaki",
                pack_version="1.0",
                config_path="characters/sora_kurosaki",
            )
        )

        conv_repo = ConversationRepository(conn)
        await conv_repo.create(
            ConversationRecord(id="miku-conv-1", character_id="miku_nakano", title="Miku 1")
        )
        await conv_repo.create(
            ConversationRecord(id="miku-conv-2", character_id="miku_nakano", title="Miku 2")
        )
        await conv_repo.create(
            ConversationRecord(id="sora-conv-1", character_id="sora_kurosaki", title="Sora 1")
        )

        msg_repo = MessageRepository(conn)
        await msg_repo.create(
            MessageRecord(
                id="m1",
                conversation_id="miku-conv-1",
                role="user",
                text="Chào Miku phiên 1",
                locale="vi-VN",
            )
        )
        await msg_repo.create(
            MessageRecord(
                id="m2",
                conversation_id="miku-conv-2",
                role="user",
                text="Chào Miku phiên 2",
                locale="vi-VN",
            )
        )

    app = create_app()
    app.state.db_manager = db
    headers = {"X-AIC-Session-Token": "test-delete-token"}

    with TestClient(app) as client:
        # 1. Requires session token
        assert client.delete("/api/v1/conversations/miku-conv-1").status_code == 401

        # 2. Missing conversation -> 404
        missing_res = client.delete("/api/v1/conversations/does-not-exist", headers=headers)
        assert missing_res.status_code == 404
        assert missing_res.json()["detail"]["error"] == "conversation_not_found"

        # 3. Cross-character delete -> 409 Conflict
        mismatch_res = client.delete(
            "/api/v1/conversations/sora-conv-1?character_id=miku_nakano",
            headers=headers,
        )
        assert mismatch_res.status_code == 409
        assert mismatch_res.json()["detail"]["error"] == "character_conversation_mismatch"

        # 4. Valid delete cascades messages in miku-conv-1 without touching miku-conv-2 or sora-conv-1
        del_res = client.delete(
            "/api/v1/conversations/miku-conv-1?character_id=miku_nakano",
            headers=headers,
        )
        assert del_res.status_code == 200
        assert del_res.json() == {"deleted": True, "conversation_id": "miku-conv-1"}

        assert client.get("/api/v1/conversations/miku-conv-1/messages", headers=headers).status_code == 404
        miku2_msgs = client.get("/api/v1/conversations/miku-conv-2/messages", headers=headers)
        assert miku2_msgs.status_code == 200
        assert len(miku2_msgs.json()["messages"]) == 1

        sora_list = client.get("/api/v1/conversations?character_id=sora_kurosaki", headers=headers)
        assert len(sora_list.json()["conversations"]) == 1


@pytest.mark.asyncio
async def test_auto_title_persists_on_first_turn_and_does_not_overwrite_later(
    tmp_path: Path,
) -> None:
    db = DatabaseManager(str(tmp_path / "auto_title.db"))
    store = InMemoryCredentialStore()
    llm_ref = build_byok_credential_ref("gemini", "llm_gemini_default")
    store.set(llm_ref, "AIzaFakeAutoTitleKey")

    async with db.get_connection() as conn:
        await run_migrations(conn)
        repo = ProviderProfileRepository(conn)
        await repo.upsert(
            ProviderProfileRecord(
                profile_id="llm_gemini_default",
                capability="llm",
                provider="gemini",
                model_id="gemini-2.5-flash",
                access_mode="byok_direct",
                credential_ref=llm_ref,
                base_url=DEFAULT_GEMINI_BASE_URL,
                status="configured",
                disclosure_accepted=True,
                extra_config_json={"llm_active": True},
            )
        )
        char_repo = CharacterRepository(conn)
        await char_repo.create(
            CharacterRecord(
                id="miku_nakano",
                display_name="Nakano Miku",
                pack_version="1.0",
                config_path="miku_nakano/manifest.json",
            )
        )
        conv_repo = ConversationRepository(conn)
        await conv_repo.create(
            ConversationRecord(
                id="conv-generic-title",
                character_id="miku_nakano",
                title="Cuộc trò chuyện mới",
                status="active",
            )
        )

    def gemini_handler(_request: httpx.Request) -> httpx.Response:
        return httpx.Response(
            200,
            json={
                "candidates": [
                    {
                        "content": {
                            "parts": [
                                {
                                    "text": json.dumps(
                                        {
                                            "reply_ja": "うん、わかったよ。",
                                            "subtitle_vi": "Ừ, mình hiểu rồi.",
                                            "emotion": "happy",
                                            "intensity": 0.6,
                                        }
                                    )
                                }
                            ]
                        }
                    }
                ]
            },
        )

    router = AIAccessRouter()
    router.register_strategy(
        ByokDirectStrategy(
            db_manager=db,
            credential_store=store,
            transport=httpx.MockTransport(gemini_handler),
            resolve_dns=False,
        )
    )
    router.set_route(AICapability.LLM, AIAccessMode.BYOK_DIRECT)

    orchestrator = ConversationOrchestrator(
        db_manager=db,
        ai_router=router,
        session_hub=SessionHub(),
        audio_store=EphemeralAudioStore(),
        characters_dir=CHARACTERS_DIR,
    )

    # 1. New conversation: multiline long text -> normalized <= 60 chars with ellipsis
    long_first_prompt = (
        "  Hôm nay   trời mưa quá,\n"
        "Miku có thể gợi ý cho mình vài bản nhạc nhẹ để học bài không nhỉ?  "
    )
    await orchestrator.handle_user_text("conv-brand-new", long_first_prompt, character_id="miku_nakano")
    await orchestrator.handle_user_text("conv-brand-new", "Tin nhắn thứ hai không được ghi đè", character_id="miku_nakano")

    # 2. Existing conversation with generic title -> updated on first turn, preserved on turn 2
    await orchestrator.handle_user_text("conv-generic-title", "Chào Miku\nbuổi tối!", character_id="miku_nakano")
    await orchestrator.handle_user_text("conv-generic-title", "Lượt thứ hai", character_id="miku_nakano")

    async with db.get_connection() as conn:
        conv_repo = ConversationRepository(conn)
        conv_new = await conv_repo.get("conv-brand-new")
        conv_generic = await conv_repo.get("conv-generic-title")

    assert conv_new is not None and conv_new.title is not None
    assert "\n" not in conv_new.title
    assert len(conv_new.title) <= 60
    assert conv_new.title.endswith("…")
    assert conv_new.title.startswith("Hôm nay trời mưa quá,")

    assert conv_generic is not None
    assert conv_generic.title == "Chào Miku buổi tối!"
