"""Offline tests for M1 Task 1.2:
- GeminiLLMProvider (`x-goog-api-key`, structured JSON, defensive parsing, retries, error mapping)
- ByokDirectStrategy + AIAccessRouter (ADR-014 isolation, zero silent fallback)
- PromptComposer (persona.yaml loading, bounded history window)
- ConversationOrchestrator (SQLite persistence, CharacterAssetResolver, SessionHub fan-out)
- WebSocket `user.text.submit` (non-blocking concurrency with `client.ping`, dual-window sync)
- REST `/api/v1/conversations/*` (auth, create/list/messages/turns, zero secret leakage)
"""

from __future__ import annotations

import ast
import asyncio
import json
from pathlib import Path
from typing import Any

import httpx
import pytest
from fastapi.testclient import TestClient

from app.core.config import settings
from app.core.credential_store import InMemoryCredentialStore, build_byok_credential_ref
from app.core.session_hub import SessionHub
from app.domain.contracts import AIAccessRouter, AICapability, AIExecutionRequest
from app.domain.events import EventType
from app.main import create_app
from app.orchestrator.conversation_orchestrator import ConversationOrchestrator
from app.orchestrator.prompt_composer import PromptComposer
from app.providers.byok_strategy import ByokDirectStrategy
from app.providers.gemini import DEFAULT_GEMINI_BASE_URL
from app.providers.gemini_llm import GeminiLLMProvider, LLMProviderError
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

TEST_FAKE_KEY = "AIzaSyTask12FakeKeyForOfflineTestsOnly12345"
CHARACTERS_DIR = Path(__file__).resolve().parents[1] / "app" / "resources" / "characters"


def _gemini_ok_response(
    *,
    reply_ja: str = "「…うん、今日も一緒に頑張ろうね。」",
    subtitle_vi: str = "“…Ừm, hôm nay tụi mình cùng cố gắng nhé.”",
    emotion: str = "happy",
    intensity: float = 0.75,
) -> httpx.Response:
    body = {
        "candidates": [
            {
                "content": {
                    "parts": [
                        {
                            "text": json.dumps(
                                {
                                    "reply_ja": reply_ja,
                                    "subtitle_vi": subtitle_vi,
                                    "emotion": emotion,
                                    "intensity": intensity,
                                }
                            )
                        }
                    ]
                }
            }
        ]
    }
    return httpx.Response(200, json=body)


class TestGeminiLLMProvider:
    """Unit tests for `GeminiLLMProvider`."""

    async def test_sends_header_never_query_param_and_parses_structured_json(self) -> None:
        captured_url: list[str] = []
        captured_headers: dict[str, str] = {}

        def handler(request: httpx.Request) -> httpx.Response:
            captured_url.append(str(request.url))
            captured_headers.update(dict(request.headers))
            return _gemini_ok_response()

        provider = GeminiLLMProvider(
            api_key=TEST_FAKE_KEY,
            model_id="gemini-2.5-flash",
            transport=httpx.MockTransport(handler),
        )
        turn = await provider.generate_turn("Chào Miku!", system_instruction="Be Miku.")

        assert turn.output_language == "ja-JP"
        assert "頑張ろうね" in turn.text
        assert "cùng cố gắng" in turn.subtitle_translations["vi-VN"]
        assert turn.emotion.label == "happy"
        assert turn.emotion.intensity == 0.75
        assert captured_headers.get("x-goog-api-key") == TEST_FAKE_KEY
        assert "?key=" not in captured_url[0]
        assert TEST_FAKE_KEY not in captured_url[0]

    async def test_defensive_parser_normalizes_unknown_emotion_and_fences(self) -> None:
        def handler(_request: httpx.Request) -> httpx.Response:
            fenced = '```json\n{"reply_ja": "はい。", "subtitle_vi": "Vâng.", "emotion": "assets/evil.png", "intensity": 9.9}\n```'
            return httpx.Response(
                200,
                json={"candidates": [{"content": {"parts": [{"text": fenced}]}}]},
            )

        provider = GeminiLLMProvider(
            api_key=TEST_FAKE_KEY,
            transport=httpx.MockTransport(handler),
        )
        turn = await provider.generate_turn("Xin chào")
        assert turn.emotion.label == "neutral"
        assert turn.emotion.intensity == 1.0

    async def test_retries_transient_503_then_succeeds(self) -> None:
        attempts = 0

        def handler(_request: httpx.Request) -> httpx.Response:
            nonlocal attempts
            attempts += 1
            if attempts == 1:
                return httpx.Response(503, json={"error": {"message": "overloaded"}})
            return _gemini_ok_response(emotion="shy")

        provider = GeminiLLMProvider(
            api_key=TEST_FAKE_KEY,
            max_retries=2,
            transport=httpx.MockTransport(handler),
        )
        turn = await provider.generate_turn("Thử lại nhé")
        assert attempts == 2
        assert turn.emotion.label == "shy"

    @pytest.mark.parametrize(
        ("status_code", "expected_code"),
        [
            (401, "invalid_api_key"),
            (403, "invalid_api_key"),
            (404, "model_not_found"),
            (429, "quota_exceeded"),
            (500, "network_error"),
        ],
    )
    async def test_maps_http_errors_without_leaking_key(
        self,
        status_code: int,
        expected_code: str,
    ) -> None:
        def handler(_request: httpx.Request) -> httpx.Response:
            return httpx.Response(status_code, json={"error": {"message": "fail"}})

        provider = GeminiLLMProvider(
            api_key=TEST_FAKE_KEY,
            model_id="gemini-2.5-flash-test",
            max_retries=0,
            transport=httpx.MockTransport(handler),
        )
        with pytest.raises(LLMProviderError) as exc_info:
            await provider.generate_turn("Hello")
        assert exc_info.value.error_code == expected_code
        assert TEST_FAKE_KEY not in exc_info.value.message
        if status_code == 404:
            assert "gemini-2.5-flash-test" in exc_info.value.message
            assert "HTTP 404" in exc_info.value.message


class TestPromptComposerAndBoundary:
    """Verify persona.yaml loading, bounded window, and ADR-014 import isolation."""

    def test_loads_miku_persona_yaml_and_bounds_context(self) -> None:
        composer = PromptComposer(max_history_messages=2)
        persona = composer.load_persona(CHARACTERS_DIR / "miku_nakano")
        assert persona.character_id == "miku_nakano"
        assert "Nakano Miku" in persona.system_prompt_intro

        sys_inst = composer.build_system_instruction(persona)
        assert "Sengoku" in persona.system_prompt_intro
        assert "reply_ja" in sys_inst
        assert "subtitle_vi" in sys_inst

        messages = [
            MessageRecord(id="1", conversation_id="c1", role="user", text="m1"),
            MessageRecord(id="2", conversation_id="c1", role="assistant", text="m2"),
            MessageRecord(id="3", conversation_id="c1", role="user", text="m3"),
        ]
        window = composer.build_context_window(messages)
        assert window == [
            {"role": "assistant", "text": "m2"},
            {"role": "user", "text": "m3"},
        ]

    def test_orchestrator_has_zero_direct_credential_or_gemini_imports(self) -> None:
        orch_dir = Path(__file__).resolve().parents[1] / "app" / "orchestrator"
        for py_file in orch_dir.glob("*.py"):
            tree = ast.parse(py_file.read_text(encoding="utf-8"))
            for node in ast.walk(tree):
                if isinstance(node, ast.ImportFrom) and node.module:
                    assert "credential_store" not in node.module
                    assert "app.providers" not in node.module
                elif isinstance(node, ast.Import):
                    for alias in node.names:
                        assert "credential_store" not in alias.name
                        assert "app.providers" not in alias.name


class TestByokStrategyAndOrchestrator:
    """Verify AIAccessRouter + ByokDirectStrategy + ConversationOrchestrator."""

    async def _seed_profile_and_key(
        self,
        db: DatabaseManager,
        store: InMemoryCredentialStore,
    ) -> None:
        ref = build_byok_credential_ref("gemini", "llm_gemini_default")
        store.set(ref, TEST_FAKE_KEY)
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
                    credential_ref=ref,
                    base_url=DEFAULT_GEMINI_BASE_URL,
                    status="configured",
                    disclosure_accepted=True,
                )
            )

    async def test_router_fails_closed_when_not_configured_or_deleted(self, tmp_path: Path) -> None:
        db = DatabaseManager(db_path=str(tmp_path / "orch_missing.db"))
        store = InMemoryCredentialStore()
        router = AIAccessRouter()
        router.register_strategy(
            ByokDirectStrategy(
                db_manager=db,
                credential_store=store,
                resolve_dns=False,
            )
        )
        res1 = await router.execute(
            AIExecutionRequest(
                capability=AICapability.LLM,
                action="generate_turn",
                payload={"prompt": "Xin chào"},
            )
        )
        assert res1.success is False
        assert res1.data["error_code"] == "provider_not_configured"

        await self._seed_profile_and_key(db, store)
        store.delete(build_byok_credential_ref("gemini", "llm_gemini_default"))

        res2 = await router.execute(
            AIExecutionRequest(
                capability=AICapability.LLM,
                action="generate_turn",
                payload={"prompt": "Xin chào"},
            )
        )
        assert res2.success is False
        assert res2.data["error_code"] == "missing_credential"

    async def test_orchestrator_persists_sqlite_and_broadcasts_events(self, tmp_path: Path) -> None:
        db = DatabaseManager(db_path=str(tmp_path / "orch_ok.db"))
        store = InMemoryCredentialStore()
        await self._seed_profile_and_key(db, store)

        def handler(_request: httpx.Request) -> httpx.Response:
            return _gemini_ok_response(
                reply_ja="「抹茶ソーダ、好きだよ。」",
                subtitle_vi="“Mình thích soda matcha lắm.”",
                emotion="shy",
                intensity=0.8,
            )

        router = AIAccessRouter()
        router.register_strategy(
            ByokDirectStrategy(
                db_manager=db,
                credential_store=store,
                transport=httpx.MockTransport(handler),
                resolve_dns=False,
            )
        )

        class _FakeWs:
            def __init__(self) -> None:
                self.frames: list[dict[str, Any]] = []

            async def send_json(self, data: dict[str, Any]) -> None:
                self.frames.append(data)

        hub = SessionHub()
        ws_main = _FakeWs()
        ws_overlay = _FakeWs()
        await hub.connect("conv-1", ws_main)  # type: ignore[arg-type]
        await hub.connect("conv-1", ws_overlay)  # type: ignore[arg-type]

        orchestrator = ConversationOrchestrator(
            db_manager=db,
            ai_router=router,
            session_hub=hub,
            characters_dir=CHARACTERS_DIR,
        )
        outcome = await orchestrator.handle_user_text("conv-1", "Miku thích uống gì?")
        assert outcome.visual_state.asset_id == "miku_core_blush_shy"

        main_types = [f["type"] for f in ws_main.frames]
        overlay_types = [f["type"] for f in ws_overlay.frames]
        expected = [
            EventType.ASSISTANT_THINKING.value,
            EventType.ASSISTANT_RESPONSE.value,
            EventType.SUBTITLE_SEGMENT.value,
            EventType.VISUAL_STATE.value,
            EventType.TURN_COMPLETED.value,
        ]
        assert main_types == expected
        assert overlay_types == expected
        assert ws_overlay.frames[2]["payload"]["text"] == "“Mình thích soda matcha lắm.”"

        raw_bytes = Path(db.db_path).read_bytes()
        assert TEST_FAKE_KEY.encode("utf-8") not in raw_bytes

    async def test_orchestrator_uses_most_recent_context_after_50_messages(
        self, tmp_path: Path
    ) -> None:
        db = DatabaseManager(db_path=str(tmp_path / "orch_55.db"))
        store = InMemoryCredentialStore()
        await self._seed_profile_and_key(db, store)

        async with db.get_connection() as conn:
            await run_migrations(conn)
            await CharacterRepository(conn).create(
                CharacterRecord(id="miku_nakano", display_name="Nakano Miku")
            )
            await ConversationRepository(conn).create(
                ConversationRecord(id="conv-long", character_id="miku_nakano")
            )
            msg_repo = MessageRepository(conn)
            for idx in range(55):
                await msg_repo.create(
                    MessageRecord(
                        id=f"m-{idx:02d}",
                        conversation_id="conv-long",
                        role="user" if idx % 2 == 0 else "assistant",
                        text=f"msg-{idx:02d}",
                        created_at=f"2026-12-08T00:{idx // 60:02d}:{idx % 60:02d}+00:00",
                    )
                )

        captured_contents: list[dict[str, Any]] = []

        def handler(request: httpx.Request) -> httpx.Response:
            body = json.loads(request.content.decode("utf-8"))
            captured_contents.extend(body.get("contents", []))
            return _gemini_ok_response()

        router = AIAccessRouter()
        router.register_strategy(
            ByokDirectStrategy(
                db_manager=db,
                credential_store=store,
                transport=httpx.MockTransport(handler),
                resolve_dns=False,
            )
        )
        orchestrator = ConversationOrchestrator(
            db_manager=db,
            ai_router=router,
            session_hub=SessionHub(),
            characters_dir=CHARACTERS_DIR,
            prompt_composer=PromptComposer(max_history_messages=12),
        )
        await orchestrator.handle_user_text("conv-long", "msg-55")

        sent_texts = [item["parts"][0]["text"] for item in captured_contents]
        assert sent_texts == [f"msg-{idx:02d}" for idx in range(43, 56)]


class TestWebSocketAndConversationsAPI:
    """Integration tests for WS `user.text.submit` and `/api/v1/conversations/*`."""

    def _create_test_client(
        self,
        tmp_path: Path,
        *,
        seed_key: bool = True,
        slow_delay: float = 0.0,
    ) -> tuple[TestClient, DatabaseManager]:
        test_app = create_app()
        db = DatabaseManager(db_path=str(tmp_path / "chat_api.db"))
        store = InMemoryCredentialStore()

        def handler(_request: httpx.Request) -> httpx.Response:
            if slow_delay > 0:
                import time

                time.sleep(slow_delay)
            return _gemini_ok_response(
                reply_ja="「はい、戦国時代のお話ですね。」",
                subtitle_vi="“Vâng, nói về thời Chiến Quốc nhé.”",
                emotion="happy",
            )

        test_app.state.db_manager = db
        test_app.state.credential_store = store
        test_app.state.gemini_llm_transport = httpx.MockTransport(handler)
        test_app.state.gemini_probe_transport = httpx.MockTransport(handler)
        test_app.state.resolve_provider_dns = False

        if seed_key:
            ref = build_byok_credential_ref("gemini", "llm_gemini_default")
            store.set(ref, TEST_FAKE_KEY)

            async def _init_profile() -> None:
                async with db.get_connection() as conn:
                    await run_migrations(conn)
                    await ProviderProfileRepository(conn).upsert(
                        ProviderProfileRecord(
                            profile_id="llm_gemini_default",
                            capability="llm",
                            provider="gemini",
                            model_id="gemini-2.5-flash",
                            access_mode="byok_direct",
                            credential_ref=ref,
                            base_url=DEFAULT_GEMINI_BASE_URL,
                            status="configured",
                            disclosure_accepted=True,
                        )
                    )

            asyncio.run(_init_profile())

        return TestClient(test_app), db

    def test_conversations_rest_requires_auth_and_persists_turns(self, tmp_path: Path) -> None:
        client, db = self._create_test_client(tmp_path, seed_key=True)
        headers = {"X-AIC-Session-Token": settings.session_token}
        with client:
            assert client.get("/api/v1/conversations").status_code == 401

            created = client.post(
                "/api/v1/conversations",
                headers=headers,
                json={"character_id": "miku_nakano", "title": "Lịch sử Nhật Bản"},
            )
            assert created.status_code == 200
            conv_id = created.json()["id"]

            turn_res = client.post(
                f"/api/v1/conversations/{conv_id}/turns",
                headers=headers,
                json={"text": "Kể về Oda Nobunaga đi Miku", "character_id": "miku_nakano"},
            )
            assert turn_res.status_code == 200
            turn_body = turn_res.json()
            assert turn_body["emotion"] == "happy"
            assert turn_body["asset_id"] == "miku_core_happy"
            assert TEST_FAKE_KEY not in turn_res.text

            msgs_res = client.get(
                f"/api/v1/conversations/{conv_id}/messages",
                headers=headers,
            )
            assert msgs_res.status_code == 200
            msgs = msgs_res.json()["messages"]
            assert len(msgs) == 2
            assert msgs[0]["role"] == "user"
            assert msgs[1]["role"] == "assistant"
            assert msgs[1]["metadata_json"]["subtitle_vi"] == "“Vâng, nói về thời Chiến Quốc nhé.”"

        assert TEST_FAKE_KEY.encode("utf-8") not in Path(db.db_path).read_bytes()

    def test_ws_user_text_submit_broadcasts_dual_window_and_does_not_block_ping(
        self, tmp_path: Path
    ) -> None:
        client, _ = self._create_test_client(tmp_path, seed_key=True)
        headers = {"X-AIC-Session-Token": settings.session_token}
        with (
            client,
            client.websocket_connect("/api/v1/ws/conversations/ws-chat-1", headers=headers) as ws_main,
            client.websocket_connect("/api/v1/ws/conversations/ws-chat-1", headers=headers) as ws_overlay,
        ):
                assert ws_main.receive_json()["type"] == "session.ready"
                assert ws_overlay.receive_json()["type"] == "session.ready"

                ws_main.send_json(
                    {
                        "type": "user.text.submit",
                        "conversation_id": "ws-chat-1",
                        "turn_id": "turn-ws-1",
                        "payload": {"text": "Chào Miku!", "character_id": "miku_nakano"},
                    }
                )
                ws_main.send_json(
                    {
                        "type": "client.ping",
                        "conversation_id": "ws-chat-1",
                        "payload": {"seq": 1},
                    }
                )

                main_types: list[str] = []
                while "turn.completed" not in main_types:
                    frame = ws_main.receive_json()
                    main_types.append(frame["type"])

                assert "server.pong" in main_types
                assert "assistant.thinking" in main_types
                assert "assistant.response" in main_types
                assert "subtitle.segment" in main_types
                assert "visual.state" in main_types

                overlay_types: list[str] = []
                while "turn.completed" not in overlay_types:
                    frame = ws_overlay.receive_json()
                    overlay_types.append(frame["type"])
                assert "subtitle.segment" in overlay_types
                assert "visual.state" in overlay_types

    def test_ws_user_text_submit_returns_structured_error_when_missing_key(
        self, tmp_path: Path
    ) -> None:
        client, _ = self._create_test_client(tmp_path, seed_key=False)
        headers = {"X-AIC-Session-Token": settings.session_token}
        with client, client.websocket_connect(
            "/api/v1/ws/conversations/ws-no-key", headers=headers
        ) as ws:
            assert ws.receive_json()["type"] == "session.ready"
            ws.send_json(
                {
                    "type": "user.text.submit",
                    "conversation_id": "ws-no-key",
                    "payload": {"text": "Xin chào"},
                }
            )
            thinking = ws.receive_json()
            assert thinking["type"] == "assistant.thinking"
            err = ws.receive_json()
            assert err["type"] == "error"
            assert err["payload"]["code"] == "provider_not_configured"
