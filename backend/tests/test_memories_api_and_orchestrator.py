"""Unit & integration tests for M4 Milestone 3:
- `PromptComposer.build_system_instruction` memory injection, cap (<= 6), filtering & sanitization
- `ConversationOrchestrator` pre-LLM memory retrieval, post-turn non-fatal learning, `memory_enabled=False`,
  and zero direct `credential_store` / `app.providers` imports
- Shared `MemoryService` attachment via `orchestrator_deps.get_memory_service_from_state`
- All 8 `/api/v1/memories` REST endpoints (auth 401, validation 422/400, CRUD, undo with/without body,
  changelog, settings toggle, `/export` fail-closed zero-secret validation, static-before-dynamic routing)
"""

from __future__ import annotations

import ast
import json
import logging
from pathlib import Path
from types import SimpleNamespace
from typing import Any

import httpx
import pytest
from fastapi.testclient import TestClient

from app.api.v1.orchestrator_deps import (
    build_orchestrator_from_state,
    get_memory_service_from_state,
)
from app.core.config import settings
from app.core.credential_store import InMemoryCredentialStore, build_byok_credential_ref
from app.core.session_hub import SessionHub
from app.domain.contracts import AIAccessRouter
from app.main import create_app
from app.memory.sensitivity_filter import SensitivityFilter
from app.memory.service import MemoryService
from app.orchestrator.conversation_orchestrator import ConversationOrchestrator
from app.orchestrator.prompt_composer import CharacterPersona, PromptComposer
from app.providers.byok_strategy import ByokDirectStrategy
from app.providers.gemini import DEFAULT_GEMINI_BASE_URL
from app.storage.database import DatabaseManager
from app.storage.migrations import run_migrations
from app.storage.repositories import (
    MemoryRecord,
    MemoryRepository,
    ProviderProfileRecord,
    ProviderProfileRepository,
)

TEST_FAKE_KEY = "AIzaSyM4M3FakeKeyForOfflineTestsOnly12345"
CHARACTERS_DIR = Path(__file__).resolve().parents[1] / "app" / "resources" / "characters"


def _make_persona() -> CharacterPersona:
    return CharacterPersona(
        character_id="miku_nakano",
        display_name="Nakano Miku",
        locale="ja-JP",
        system_prompt_intro="You are Nakano Miku.",
        default_tone="calm_gentle",
        favorite_topics=("Sengoku history", "matcha"),
    )


def _gemini_ok_response(
    *,
    reply_ja: str = "「…うん、覚えておくね。」",
    subtitle_vi: str = "“…Ừm, mình sẽ nhớ mà.”",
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


class TestPromptComposerMemoryInjection:
    """Verify PromptComposer memory cap, defensive filtering, and prompt-injection sanitization."""

    def test_none_or_empty_memories_preserves_exact_instruction(self) -> None:
        persona = _make_persona()
        base_none = PromptComposer.build_system_instruction(persona)
        base_explicit = PromptComposer.build_system_instruction(persona, memories=None)
        base_empty = PromptComposer.build_system_instruction(persona, memories=[])
        assert base_none == base_explicit == base_empty
        assert "[Long-Term User Memories]" not in base_none

    def test_caps_at_six_filters_defensively_and_sanitizes_newlines_and_length(self) -> None:
        persona = _make_persona()
        long_text = "Line1\r\nLine2\t\tLine3 " + ("x" * 300)
        memories = [
            MemoryRecord(
                id=f"mem-{idx}",
                character_id="miku_nakano",
                memory_type="preference" if idx % 2 == 0 else "fact",
                memory_key=f"key_{idx}",
                content=long_text if idx == 0 else f"Safe memory {idx}",
                status="active",
                sensitivity="non_sensitive",
            )
            for idx in range(10)
        ]

        instruction = PromptComposer.build_system_instruction(persona, memories=memories)
        assert "[Long-Term User Memories]" in instruction
        memory_section = instruction.split("[Long-Term User Memories]\n", 1)[1]
        lines = memory_section.splitlines()
        assert len(lines) == 6
        assert "\r" not in memory_section
        assert "\t" not in memory_section
        assert lines[0].startswith("- [preference] Line1 Line2 Line3 ")
        # Content part capped at 240 chars
        content_part = lines[0].split("] ", 1)[1]
        assert len(content_part) == 240

        # Non-active / sensitive records defensively dropped
        dirty = [
            MemoryRecord(
                id="m-del",
                character_id="miku_nakano",
                memory_type="fact",
                memory_key="k1",
                content="Should not appear deleted",
                status="deleted",
                sensitivity="non_sensitive",
            ),
            MemoryRecord(
                id="m-conf",
                character_id="miku_nakano",
                memory_type="fact",
                memory_key="k2",
                content="Should not appear conflict",
                status="conflict",
                sensitivity="non_sensitive",
            ),
            MemoryRecord(
                id="m-sens",
                character_id="miku_nakano",
                memory_type="fact",
                memory_key="k3",
                content="Should not appear sensitive",
                status="active",
                sensitivity="restricted",
            ),
            MemoryRecord(
                id="m-ok",
                character_id="miku_nakano",
                memory_type="fact",
                memory_key="k4",
                content="Visible active memory",
                status="active",
                sensitivity="non_sensitive",
            ),
        ]
        filtered = PromptComposer.build_system_instruction(persona, memories=dirty)
        assert "Should not appear" not in filtered
        assert "- [fact] Visible active memory" in filtered


class TestOrchestratorMemoryIntegration:
    """Integration tests for ConversationOrchestrator + MemoryService + shared state."""

    async def _seed_llm(self, db: DatabaseManager, store: InMemoryCredentialStore) -> None:
        ref = build_byok_credential_ref("gemini", "llm_gemini_default")
        store.set(ref, TEST_FAKE_KEY)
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

    def test_orchestrator_and_memory_packages_have_zero_credential_or_provider_imports(
        self,
    ) -> None:
        root = Path(__file__).resolve().parents[1] / "app"
        for subpkg in ("orchestrator", "memory"):
            for py_file in (root / subpkg).glob("*.py"):
                tree = ast.parse(py_file.read_text(encoding="utf-8"))
                for node in ast.walk(tree):
                    if isinstance(node, ast.ImportFrom) and node.module:
                        assert "credential_store" not in node.module
                        assert "app.providers" not in node.module
                    elif isinstance(node, ast.Import):
                        for alias in node.names:
                            assert "credential_store" not in alias.name
                            assert "app.providers" not in alias.name

    async def test_shared_memory_service_on_state_and_turn_lifecycle(
        self, tmp_path: Path
    ) -> None:
        db = DatabaseManager(db_path=str(tmp_path / "orch_mem.db"))
        store = InMemoryCredentialStore()
        await self._seed_llm(db, store)

        captured_sys_instructions: list[str] = []

        def handler(request: httpx.Request) -> httpx.Response:
            body = json.loads(request.content.decode("utf-8"))
            sys_parts = body.get("systemInstruction", {}).get("parts", [])
            captured_sys_instructions.append(sys_parts[0]["text"] if sys_parts else "")
            return _gemini_ok_response()

        state = SimpleNamespace(
            db_manager=db,
            credential_store=store,
            gemini_llm_transport=httpx.MockTransport(handler),
            resolve_provider_dns=False,
            characters_dir=CHARACTERS_DIR,
        )
        hub = SessionHub()
        orch1 = await build_orchestrator_from_state(state, hub)
        orch2 = await build_orchestrator_from_state(state, hub)
        mem_service = get_memory_service_from_state(state)

        assert isinstance(getattr(state, "memory_service", None), MemoryService)
        assert mem_service is orch1._memory_service
        assert mem_service is orch2._memory_service

        persona_path = CHARACTERS_DIR / "miku_nakano" / "config" / "persona.yaml"
        persona_before = persona_path.read_text(encoding="utf-8")

        # Turn 1: teaches name & favorite drink
        await orch1.handle_user_text("conv-m1", "Tên mình là Khánh. Mình thích uống trà sữa.")
        assert "[Long-Term User Memories]" not in captured_sys_instructions[0]

        # Turn 2: retrieves previously learned memories into system_instruction
        await orch1.handle_user_text("conv-m1", "Chào Miku buổi sáng!")
        assert "[Long-Term User Memories]" in captured_sys_instructions[1]
        assert "Khánh" in captured_sys_instructions[1]

        # Turn 3 with memory_enabled=False: 0 memories injected, no new memories extracted
        await mem_service.set_memory_enabled("miku_nakano", False)
        count_before = len(await mem_service.list_memories("miku_nakano"))
        await orch1.handle_user_text("conv-m1", "Mình sống ở Hà Nội.")
        assert "[Long-Term User Memories]" not in captured_sys_instructions[2]
        assert len(await mem_service.list_memories("miku_nakano")) == count_before

        profile = await mem_service.get_relationship_profile("miku_nakano")
        assert profile.total_turns == 3
        assert profile.bond_xp == 30
        assert persona_path.read_text(encoding="utf-8") == persona_before

    async def test_memory_failures_are_non_fatal_and_zero_echo(
        self,
        tmp_path: Path,
        caplog: pytest.LogCaptureFixture,
    ) -> None:
        db = DatabaseManager(db_path=str(tmp_path / "orch_err.db"))
        store = InMemoryCredentialStore()
        await self._seed_llm(db, store)

        router = AIAccessRouter()
        router.register_strategy(
            ByokDirectStrategy(
                db_manager=db,
                credential_store=store,
                transport=httpx.MockTransport(lambda _req: _gemini_ok_response()),
                resolve_dns=False,
            )
        )

        class _FailingMemoryService(MemoryService):
            async def retrieve_active_memories(
                self,
                character_id: str,
                *,
                top_k: int = 6,
            ) -> list[MemoryRecord]:
                raise RuntimeError("simulated retrieval failure")

            async def process_turn(
                self,
                *,
                character_id: str,
                user_text: str,
                assistant_text: str | None = None,
                source_message_ids: Any = (),
            ) -> Any:
                raise RuntimeError("simulated background write failure")

        secret_user_phrase = "Mình tên là SecretTestUserPhraseXYZ"
        orchestrator = ConversationOrchestrator(
            db_manager=db,
            ai_router=router,
            session_hub=SessionHub(),
            characters_dir=CHARACTERS_DIR,
            memory_service=_FailingMemoryService(db_manager=db),
        )
        with caplog.at_level(logging.WARNING, logger="project_aic.orchestrator"):
            outcome = await orchestrator.handle_user_text("conv-err", secret_user_phrase)

        assert outcome.assistant_turn.emotion.label == "happy"
        assert any("Non-fatal memory retrieval failure" in rec.message for rec in caplog.records)
        assert any(
            "Non-fatal post-turn memory processing failure" in rec.message
            for rec in caplog.records
        )
        for rec in caplog.records:
            assert secret_user_phrase not in rec.getMessage()


class TestMemoriesRESTAPI:
    """Integration tests for all 8 `/api/v1/memories` endpoints."""

    def _create_client(self, tmp_path: Path) -> tuple[TestClient, DatabaseManager]:
        app = create_app()
        db = DatabaseManager(db_path=str(tmp_path / "memories_api.db"))
        app.state.db_manager = db
        return TestClient(app), db

    def test_all_eight_endpoints_require_session_token(self, tmp_path: Path) -> None:
        client, _ = self._create_client(tmp_path)
        with client:
            assert client.get("/api/v1/memories").status_code == 401
            assert (
                client.post(
                    "/api/v1/memories",
                    json={"memory_type": "fact", "content": "User likes tea"},
                ).status_code
                == 401
            )
            assert client.get("/api/v1/memories/changelog").status_code == 401
            assert client.get("/api/v1/memories/export").status_code == 401
            assert (
                client.patch(
                    "/api/v1/memories/settings",
                    json={"character_id": "miku_nakano", "memory_enabled": False},
                ).status_code
                == 401
            )
            assert client.post("/api/v1/memories/undo/log-1").status_code == 401
            assert (
                client.patch("/api/v1/memories/mem-1", json={"content": "Updated"}).status_code
                == 401
            )
            assert client.delete("/api/v1/memories/mem-1").status_code == 401

            bad_headers = {"X-AIC-Session-Token": "wrong-token"}
            assert client.get("/api/v1/memories", headers=bad_headers).status_code == 401

    def test_validation_and_static_route_ordering(self, tmp_path: Path) -> None:
        client, _ = self._create_client(tmp_path)
        headers = {"X-AIC-Session-Token": settings.session_token}
        with client:
            # Invalid character_id, status, memory_type, limit, offset -> 422
            assert (
                client.get(
                    "/api/v1/memories?character_id=../bad", headers=headers
                ).status_code
                == 422
            )
            assert (
                client.get("/api/v1/memories?status=invalid_status", headers=headers).status_code
                == 422
            )
            assert (
                client.get(
                    "/api/v1/memories?memory_type=invalid_type", headers=headers
                ).status_code
                == 422
            )
            assert client.get("/api/v1/memories?limit=0", headers=headers).status_code == 422
            assert client.get("/api/v1/memories?limit=501", headers=headers).status_code == 422
            assert client.get("/api/v1/memories?offset=-1", headers=headers).status_code == 422

            # Blank content -> 422
            assert (
                client.post(
                    "/api/v1/memories",
                    headers=headers,
                    json={"memory_type": "fact", "content": "   "},
                ).status_code
                == 422
            )

            # Static routes resolve to dedicated handlers, never /{memory_id}
            changelog_res = client.get("/api/v1/memories/changelog", headers=headers)
            assert changelog_res.status_code == 200
            assert "entries" in changelog_res.json()

            export_res = client.get("/api/v1/memories/export", headers=headers)
            assert export_res.status_code == 200
            assert "relationship_profile" in export_res.json()

            settings_res = client.patch(
                "/api/v1/memories/settings",
                headers=headers,
                json={"character_id": "miku_nakano", "memory_enabled": False},
            )
            assert settings_res.status_code == 200
            assert settings_res.json()["memory_enabled"] is False

    def test_crud_sensitivity_noop_undo_and_export_lifecycle(self, tmp_path: Path) -> None:
        client, _ = self._create_client(tmp_path)
        headers = {"X-AIC-Session-Token": settings.session_token}
        with client:
            # 1. Create manual memory with omitted memory_key (derived from content)
            create_res = client.post(
                "/api/v1/memories",
                headers=headers,
                json={
                    "character_id": "miku_nakano",
                    "memory_type": "preference",
                    "content": "Mình thích uống matcha đá",
                    "importance": 0.85,
                },
            )
            assert create_res.status_code == 200
            created = create_res.json()
            mem_id = created["id"]
            assert created["updated_by"] == "user"
            assert created["status"] == "active"
            assert created["memory_key"]

            # 2. Sensitivity block on POST returns 400 with zero-echo
            secret_payload = "AIzaSyFakeSecretValueForTesting123456"
            blocked_res = client.post(
                "/api/v1/memories",
                headers=headers,
                json={
                    "character_id": "miku_nakano",
                    "memory_type": "fact",
                    "content": f"My key is {secret_payload}",
                },
            )
            assert blocked_res.status_code == 400
            blocked_detail = blocked_res.json()["detail"]
            assert blocked_detail["error"] == "sensitive_content_blocked"
            assert blocked_detail["category"] == "api_key"
            assert secret_payload not in blocked_res.text

            # 3. No-op PATCH returns 400
            noop_res = client.patch(
                f"/api/v1/memories/{mem_id}",
                headers=headers,
                json={},
            )
            assert noop_res.status_code == 400
            assert noop_res.json()["detail"]["error"] == "empty_update"

            # 4. Sensitivity block on PATCH returns 400 zero-echo
            patch_blocked = client.patch(
                f"/api/v1/memories/{mem_id}",
                headers=headers,
                json={"content": f"Token là {settings.session_token}"},
            )
            assert patch_blocked.status_code == 400
            assert patch_blocked.json()["detail"]["category"] == "session_token"
            assert settings.session_token not in patch_blocked.text

            # 5. Valid PATCH + 404 on missing ID
            assert (
                client.patch(
                    "/api/v1/memories/does-not-exist",
                    headers=headers,
                    json={"content": "Valid text"},
                ).status_code
                == 404
            )
            patch_res = client.patch(
                f"/api/v1/memories/{mem_id}",
                headers=headers,
                json={"content": "Mình thích uống matcha nóng", "importance": 0.9},
            )
            assert patch_res.status_code == 200
            assert patch_res.json()["content"] == "Mình thích uống matcha nóng"
            assert patch_res.json()["version"] == 2

            # 6. Changelog lists create & update entries
            log_res = client.get(
                f"/api/v1/memories/changelog?character_id=miku_nakano&memory_id={mem_id}",
                headers=headers,
            )
            assert log_res.status_code == 200
            entries = log_res.json()["entries"]
            assert len(entries) == 2
            update_log_id = entries[0]["log_id"]
            assert entries[0]["action"] == "update"

            # 7. Bodyless undo restores previous content (200) + 404 on missing log_id
            assert (
                client.post(
                    "/api/v1/memories/undo/missing-log", headers=headers
                ).status_code
                == 404
            )
            undo_res = client.post(
                f"/api/v1/memories/undo/{update_log_id}",
                headers=headers,
            )
            assert undo_res.status_code == 200
            assert undo_res.json()["content"] == "Mình thích uống matcha đá"
            assert undo_res.json()["version"] == 3

            # Undo with explicit body also works
            undo_with_body = client.post(
                f"/api/v1/memories/undo/{update_log_id}",
                headers=headers,
                json={"reason": "explicit_reason"},
            )
            assert undo_with_body.status_code == 200
            assert undo_with_body.json()["change_reason"] == "explicit_reason"

            # 8. Soft DELETE excludes from active list, preserves in export & allows 404 on missing
            assert (
                client.delete("/api/v1/memories/missing-mem", headers=headers).status_code
                == 404
            )
            del_res = client.delete(f"/api/v1/memories/{mem_id}", headers=headers)
            assert del_res.status_code == 200
            assert del_res.json()["deleted"] is True
            assert del_res.json()["memory"]["status"] == "deleted"

            active_list = client.get(
                "/api/v1/memories?character_id=miku_nakano&status=active",
                headers=headers,
            )
            assert active_list.status_code == 200
            assert active_list.json()["total"] == 0

            # 9. Settings toggle
            settings_off = client.patch(
                "/api/v1/memories/settings",
                headers=headers,
                json={"character_id": "miku_nakano", "memory_enabled": False},
            )
            assert settings_off.status_code == 200
            assert settings_off.json()["memory_enabled"] is False

            # 10. Export includes deleted memory & full changelog, zero secrets
            export_res = client.get(
                "/api/v1/memories/export?character_id=miku_nakano",
                headers=headers,
            )
            assert export_res.status_code == 200
            export_body = export_res.json()
            assert export_body["relationship_profile"]["memory_enabled"] is False
            assert len(export_body["memories"]) == 1
            assert export_body["memories"][0]["status"] == "deleted"
            assert len(export_body["change_log"]) >= 4
            assert settings.session_token not in export_res.text

    async def test_export_fails_closed_on_leaked_session_token_in_db(
        self, tmp_path: Path
    ) -> None:
        client, db = self._create_client(tmp_path)
        headers = {"X-AIC-Session-Token": settings.session_token}

        # Bypass MemoryService and insert a record directly into SQLite containing the active token
        async with db.get_connection() as conn:
            await run_migrations(conn)
            await MemoryRepository(conn).create(
                MemoryRecord(
                    id="leaked-row-1",
                    character_id="miku_nakano",
                    memory_type="fact",
                    memory_key="leaked_key",
                    content=f"Injected {settings.session_token}",
                    status="active",
                    sensitivity="non_sensitive",
                )
            )

        with client:
            res = client.get(
                "/api/v1/memories/export?character_id=miku_nakano",
                headers=headers,
            )
            assert res.status_code == 500
            assert res.json()["detail"]["error"] == "export_sensitivity_violation"
            assert settings.session_token not in res.text

    def test_uuid4_with_hex_letters_not_false_positive_luhn_while_real_card_blocked(self) -> None:
        sf = SensitivityFilter()
        assert sf.check_text("6c151c20-2494-4023-850e-dcf13aad7a8a").allowed is True
        assert (
            sf.check_text("Conversation 6c151c20-2494-4023-850e-dcf13aad7a8a active").allowed
            is True
        )
        blocked = sf.check_text("4532-0151-1283-0366")
        assert blocked.allowed is False
        assert blocked.matched_category == "payment_card"
