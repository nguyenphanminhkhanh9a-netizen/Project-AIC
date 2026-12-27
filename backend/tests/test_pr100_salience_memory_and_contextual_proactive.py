"""PR #100 tests: Selective Silent Auto-Memory & Gentle Contextual Proactive Check-ins."""

from __future__ import annotations

import asyncio
import json
from datetime import UTC, datetime, timedelta
from pathlib import Path
from typing import Any

import httpx
import pytest
from fastapi.testclient import TestClient

from app.core.config import settings
from app.core.credential_store import InMemoryCredentialStore
from app.core.session_hub import SessionHub
from app.domain.addressing import UserAddressingProfile
from app.domain.contracts import (
    AIAccessMode,
    AIAccessRouter,
    AICapability,
    AIExecutionRequest,
    AIExecutionResult,
    AssistantTurn,
    EmotionState,
)
from app.domain.events import EventType
from app.main import create_app
from app.memory.extractor import ExtractedMemory
from app.memory.salience_extractor import (
    SALIENCE_MAX_AUTO_WRITES_PER_HOUR,
    SelectiveSalienceMemoryExtractor,
    should_run_salience_extraction,
)
from app.memory.service import MemoryService
from app.orchestrator.conversation_orchestrator import ConversationOrchestrator
from app.proactive.contextual_generator import (
    ContextualProactiveGenerator,
    ContextualProactiveInput,
)
from app.proactive.service import ProactiveService
from app.providers.lightweight_llm import _extract_json_dict, invoke_fast_json_llm
from app.storage.database import DatabaseManager
from app.storage.migrations import run_migrations
from app.storage.repositories import (
    CharacterRecord,
    CharacterRepository,
    ConversationRecord,
    ConversationRepository,
    MemoryRecord,
    MemoryRepository,
    MessageRecord,
    MessageRepository,
    ProviderProfileRecord,
    ProviderProfileRepository,
    RelationshipProfileRepository,
)


def _repo_characters_dir() -> Path:
    return Path(__file__).resolve().parents[1] / "app" / "resources" / "characters"


# ---------------------------------------------------------------------------
# 1. Pre-filter & Salience Extractor
# ---------------------------------------------------------------------------


@pytest.mark.parametrize(
    "text",
    [
        "",
        "Chào em",
        "Hôm nay thế nào?",
        "Mấy giờ rồi vậy em?",
        "Nhắc anh 9 giờ uống nước nhé",
        "Đổi cảnh sang phòng học đi",
        "Bật bài nhạc nhẹ cho anh",
        "Tắt nhạc giúp mình nhé",
        "API key của anh là sk-1234567890abcdef1234567890abcdef",
    ],
)
def test_should_run_salience_extraction_rejects_noise_commands_questions_secrets(
    text: str,
) -> None:
    assert should_run_salience_extraction(text) is False


@pytest.mark.parametrize(
    "text",
    [
        "Anh đang ôn thi chứng chỉ AWS Solutions Architect tháng tới.",
        "Thật ra mình bị dị ứng tôm nên không ăn hải sản được.",
        "Có chuyện này mình muốn kể. Mình sắp chuyển vào Đà Nẵng làm việc rồi?",
    ],
)
def test_should_run_salience_extraction_accepts_rich_declarative_turns(text: str) -> None:
    assert should_run_salience_extraction(text) is True


def test_salience_extractor_validates_thresholds_caps_and_existing_keys() -> None:
    captured_prompts: list[tuple[str, str]] = []

    async def fake_llm(sys_p: str, usr_p: str) -> dict[str, Any]:
        captured_prompts.append((sys_p, usr_p))
        return {
            "memories": [
                {
                    "memory_type": "goal",
                    "memory_key": "exam_goal",
                    "content": "Đang ôn thi chứng chỉ AWS vào tháng tới",
                    "importance": 0.92,
                    "confidence": 0.88,
                },
                {
                    "memory_type": "fact",
                    "memory_key": "allergy_shrimp",
                    "content": "Bị dị ứng tôm không ăn được",
                    "importance": 0.85,
                    "confidence": 0.90,
                },
                {
                    # Should be dropped because cap is 2
                    "memory_type": "preference",
                    "memory_key": "drink_tea",
                    "content": "Thích uống trà xanh buổi sáng",
                    "importance": 0.95,
                    "confidence": 0.95,
                },
            ]
        }

    existing = [
        MemoryRecord(
            id="m1",
            character_id="miku_nakano",
            memory_type="goal",
            memory_key="exam_goal",
            content="Chuẩn bị thi chứng chỉ cloud",
        )
    ]

    extractor = SelectiveSalienceMemoryExtractor(llm_caller=fake_llm)
    result = asyncio.run(
        extractor.extract_salient(
            character_id="miku_nakano",
            user_text="Anh đang ôn thi AWS tháng tới và bị dị ứng tôm.",
            existing_memories=existing,
            source_message_ids=("u1", "a1"),
        )
    )

    assert len(result) == 2
    assert result[0].memory_key == "exam_goal"
    assert result[0].change_reason == "salience_llm_extracted"
    assert result[1].memory_key == "allergy_shrimp"
    assert len(captured_prompts) == 1
    assert "key=exam_goal" in captured_prompts[0][1]


def test_salience_extractor_drops_low_scores_sensitive_and_malformed() -> None:
    async def bad_items(_sys: str, _usr: str) -> dict[str, Any]:
        return {
            "memories": [
                {
                    "memory_type": "fact",
                    "memory_key": "too_low_imp",
                    "content": "Hôm nay hơi mệt một chút",
                    "importance": 0.75,
                    "confidence": 0.9,
                },
                {
                    "memory_type": "fact",
                    "memory_key": "too_low_conf",
                    "content": "Có thể sẽ mua xe mới năm sau",
                    "importance": 0.9,
                    "confidence": 0.5,
                },
                {
                    "memory_type": "invalid_type",
                    "memory_key": "bad_type",
                    "content": "Thông tin không hợp lệ",
                    "importance": 0.9,
                    "confidence": 0.9,
                },
                {
                    "memory_type": "fact",
                    "memory_key": "bool_score",
                    "content": "Điểm là boolean phải bị loại",
                    "importance": True,
                    "confidence": 0.9,
                },
                {
                    "memory_type": "fact",
                    "memory_key": "secret_leak",
                    "content": "API key sk-1234567890abcdef1234567890abcdef",
                    "importance": 0.99,
                    "confidence": 0.99,
                },
            ]
        }

    extractor = SelectiveSalienceMemoryExtractor(llm_caller=bad_items)
    result = asyncio.run(
        extractor.extract_salient(
            character_id="miku_nakano",
            user_text="Đây là một câu kể chuyện dài bình thường về kế hoạch tuần sau.",
        )
    )
    assert result == []


# ---------------------------------------------------------------------------
# 2. MemoryService.store_salient_candidates (silent, cap, no bond XP, user precedence)
# ---------------------------------------------------------------------------


def test_store_salient_candidates_respects_disabled_cap_precedence_and_bond(
    tmp_path: Path,
) -> None:
    db = DatabaseManager(str(tmp_path / "mem.db"))
    service = MemoryService(db_manager=db)

    async def scenario() -> None:
        async with db.get_connection() as conn:
            await run_migrations(conn)
            prof_repo = RelationshipProfileRepository(conn)
            await prof_repo.set_memory_enabled("miku_nakano", False)

        # Disabled -> 0 writes
        disabled_res = await service.store_salient_candidates(
            character_id="miku_nakano",
            user_text="Anh thích uống matcha mỗi sáng",
            candidates=[
                ExtractedMemory(
                    memory_type="preference",
                    memory_key="drink_matcha",
                    content="Thích uống matcha mỗi sáng",
                    importance=0.9,
                    confidence=0.9,
                )
            ],
        )
        assert disabled_res.memory_enabled is False
        assert disabled_res.created_count == 0

        # Re-enable and seed a user-owned key
        async with db.get_connection() as conn:
            await RelationshipProfileRepository(conn).set_memory_enabled("miku_nakano", True)
            await MemoryRepository(conn).create(
                MemoryRecord(
                    id="user-owned-1",
                    character_id="miku_nakano",
                    memory_type="fact",
                    memory_key="user_job",
                    content="Kỹ sư phần mềm",
                    updated_by="user",
                    status="active",
                    confidence=1.0,
                    importance=0.9,
                )
            )
            before_profile = await RelationshipProfileRepository(conn).get("miku_nakano")
            assert before_profile is not None
            before_xp = before_profile.bond_xp
            before_turns = before_profile.total_turns

        # Attempt to overwrite user-owned key + add 5 new memories (hourly cap = 4)
        batch = [
            ExtractedMemory(
                memory_type="fact",
                memory_key="user_job",
                content="Bác sĩ phẫu thuật",
                importance=0.95,
                confidence=0.95,
            ),
            *[
                ExtractedMemory(
                    memory_type="fact",
                    memory_key=f"fact_{i}",
                    content=f"Thông tin bền vững số {i} của anh",
                    importance=0.9,
                    confidence=0.9,
                )
                for i in range(5)
            ],
        ]
        res = await service.store_salient_candidates(
            character_id="miku_nakano",
            user_text="Anh chia sẻ nhiều thông tin bền vững về bản thân",
            candidates=batch,
            max_per_hour=SALIENCE_MAX_AUTO_WRITES_PER_HOUR,
        )
        assert res.skipped_user_precedence_count == 1
        assert res.created_count == SALIENCE_MAX_AUTO_WRITES_PER_HOUR

        # Bond XP / total_turns MUST NOT advance
        async with db.get_connection() as conn:
            after_profile = await RelationshipProfileRepository(conn).get("miku_nakano")
            assert after_profile is not None
            assert after_profile.bond_xp == before_xp
            assert after_profile.total_turns == before_turns

        # Dedup reinforcement STILL works even when hourly creation cap is reached
        reinforce_res = await service.store_salient_candidates(
            character_id="miku_nakano",
            user_text="Nhắc lại thông tin bền vững số 0 của anh",
            candidates=[
                ExtractedMemory(
                    memory_type="fact",
                    memory_key="fact_0",
                    content="Thông tin bền vững số 0 của anh",
                    importance=0.9,
                    confidence=0.9,
                )
            ],
            max_per_hour=SALIENCE_MAX_AUTO_WRITES_PER_HOUR,
        )
        assert reinforce_res.deduplicated_count == 1
        assert reinforce_res.created_count == 0

    asyncio.run(scenario())


# ---------------------------------------------------------------------------
# 3. Orchestrator non-blocking background scheduling (0ms latency)
# ---------------------------------------------------------------------------


def test_orchestrator_schedules_salience_after_turn_completed_without_blocking(
    tmp_path: Path,
) -> None:
    db = DatabaseManager(str(tmp_path / "orch.db"))
    hub = SessionHub()
    bg_tasks: set[asyncio.Task[Any]] = set()
    salience_started = asyncio.Event()
    salience_release = asyncio.Event()
    observed_calls: list[tuple[str, str, tuple[str, str]]] = []

    class _FakeStrategy:
        mode = AIAccessMode.BYOK_DIRECT

        async def execute(self, request: AIExecutionRequest) -> AIExecutionResult:
            del request
            turn = AssistantTurn(
                text="うん、わかったよ。",
                subtitle_translations={"vi-VN": "Ừ, mình hiểu rồi nhé."},
                emotion=EmotionState(label="happy", intensity=0.6),
            )
            return AIExecutionResult(
                capability=AICapability.LLM,
                success=True,
                data={"assistant_turn": turn.model_dump(mode="json")},
                route_used=AIAccessMode.BYOK_DIRECT,
            )

    router = AIAccessRouter()
    router.register_strategy(_FakeStrategy())  # type: ignore[arg-type]
    router.set_route(AICapability.LLM, AIAccessMode.BYOK_DIRECT)

    async def slow_salience(char_id: str, user_text: str, msg_ids: tuple[str, str]) -> None:
        observed_calls.append((char_id, user_text, msg_ids))
        salience_started.set()
        await salience_release.wait()

    orch = ConversationOrchestrator(
        db_manager=db,
        ai_router=router,
        session_hub=hub,
        characters_dir=_repo_characters_dir(),
        salience_runner=slow_salience,
        background_tasks=bg_tasks,
    )

    async def scenario() -> None:
        # Turn completes immediately WITHOUT waiting for salience_release
        outcome = await asyncio.wait_for(
            orch.handle_user_text(
                "conv-pr100",
                "Anh đang chuẩn bị thi chứng chỉ tiếng Nhật N2 vào tháng 12.",
                character_id="miku_nakano",
            ),
            timeout=2.0,
        )
        assert outcome.turn_id
        assert len(bg_tasks) == 1
        await asyncio.wait_for(salience_started.wait(), timeout=2.0)
        assert len(observed_calls) == 1
        assert observed_calls[0][0] == "miku_nakano"
        salience_release.set()
        await asyncio.gather(*list(bg_tasks))
        assert len(bg_tasks) == 0

    asyncio.run(scenario())


# ---------------------------------------------------------------------------
# 4. Lightweight JSON LLM caller
# ---------------------------------------------------------------------------


def test_extract_json_dict_strips_think_tags_and_fences() -> None:
    raw = '<think>internal reasoning {"ignored": true}</think>\n```json\n{"memories": []}\n```'
    assert _extract_json_dict(raw) == {"memories": []}
    assert _extract_json_dict("<think>unclosed reasoning tail") is None
    assert _extract_json_dict("[1, 2, 3]") is None


def test_invoke_fast_json_llm_400_fallback_and_no_429_retry(tmp_path: Path) -> None:
    db = DatabaseManager(str(tmp_path / "llm.db"))
    store = InMemoryCredentialStore()
    store.set("llm_gemini_key", "super-secret-test-key")

    async def scenario() -> None:
        async with db.get_connection() as conn:
            await run_migrations(conn)
            await ProviderProfileRepository(conn).upsert(
                ProviderProfileRecord(
                    profile_id="llm_gemini_default",
                    capability="llm",
                    provider="gemini",
                    access_mode="byok_direct",
                    model_id="gemini-2.5-flash",
                    base_url="https://generativelanguage.googleapis.com",
                    credential_ref="llm_gemini_key",
                    disclosure_accepted=True,
                    extra_config_json={"llm_active": True},
                )
            )

        # Case 1: 400 -> single fallback without thinkingConfig / responseMimeType
        seen_payloads: list[dict[str, Any]] = []

        async def handler_400(request: httpx.Request) -> httpx.Response:
            assert request.url.path == "/v1beta/models/gemini-2.5-flash:generateContent"
            assert request.headers.get("x-goog-api-key") == "super-secret-test-key"
            payload = json.loads(request.content.decode("utf-8"))
            seen_payloads.append(payload)
            if len(seen_payloads) == 1:
                return httpx.Response(400, json={"error": "unsupported field"})
            return httpx.Response(
                200,
                json={
                    "candidates": [
                        {"content": {"parts": [{"text": '```json\n{"ok": true}\n```'}]}}
                    ]
                },
            )

        res = await invoke_fast_json_llm(
            db,
            store,
            "sys",
            "user",
            transport=httpx.MockTransport(handler_400),
            resolve_dns=False,
        )
        assert res == {"ok": True}
        assert len(seen_payloads) == 2
        assert "thinkingConfig" in seen_payloads[0]["generationConfig"]
        assert "thinkingConfig" not in seen_payloads[1]["generationConfig"]
        assert "responseMimeType" not in seen_payloads[1]["generationConfig"]

        # Case 2: 429 -> NO retry (protect quota)
        calls_429 = 0

        async def handler_429(_request: httpx.Request) -> httpx.Response:
            nonlocal calls_429
            calls_429 += 1
            return httpx.Response(429, json={"error": "rate limited"})

        res_429 = await invoke_fast_json_llm(
            db,
            store,
            "sys",
            "user",
            transport=httpx.MockTransport(handler_429),
            resolve_dns=False,
        )
        assert res_429 is None
        assert calls_429 == 1

        # Case 3: Top-level DB column disclosure_accepted == False -> returns None without HTTP call
        async with db.get_connection() as conn:
            repo = ProviderProfileRepository(conn)
            prof = await repo.get("llm_gemini_default")
            assert prof is not None
            prof.disclosure_accepted = False
            prof.extra_config_json = {"llm_active": True}
            await repo.upsert(prof)

        calls_consent = 0

        async def handler_consent(_request: httpx.Request) -> httpx.Response:
            nonlocal calls_consent
            calls_consent += 1
            return httpx.Response(200, json={})

        res_consent = await invoke_fast_json_llm(
            db,
            store,
            "sys",
            "user",
            transport=httpx.MockTransport(handler_consent),
            resolve_dns=False,
        )
        assert res_consent is None
        assert calls_consent == 0

    asyncio.run(scenario())


def test_invoke_fast_json_llm_gemini_v1beta_no_double_prefix(tmp_path: Path) -> None:
    db = DatabaseManager(str(tmp_path / "llm_v1beta.db"))
    store = InMemoryCredentialStore()
    store.set("llm_gemini_key", "super-secret-test-key")

    async def scenario() -> None:
        async with db.get_connection() as conn:
            await run_migrations(conn)
            await ProviderProfileRepository(conn).upsert(
                ProviderProfileRecord(
                    profile_id="llm_gemini_default",
                    capability="llm",
                    provider="gemini",
                    access_mode="byok_direct",
                    model_id="gemini-2.5-flash",
                    base_url="https://generativelanguage.googleapis.com/v1beta",
                    credential_ref="llm_gemini_key",
                    disclosure_accepted=True,
                    extra_config_json={"llm_active": True},
                )
            )

        async def handler(request: httpx.Request) -> httpx.Response:
            assert request.url.path == "/v1beta/models/gemini-2.5-flash:generateContent"
            assert request.headers.get("x-goog-api-key") == "super-secret-test-key"
            return httpx.Response(
                200,
                json={"candidates": [{"content": {"parts": [{"text": '{"ok": true}'}]}}]},
            )

        res = await invoke_fast_json_llm(
            db,
            store,
            "sys",
            "user",
            transport=httpx.MockTransport(handler),
            resolve_dns=False,
        )
        assert res == {"ok": True}

    asyncio.run(scenario())


def test_invoke_fast_json_llm_groq_legacy_tiebreak_and_explicit_disabled(
    tmp_path: Path,
) -> None:
    db = DatabaseManager(str(tmp_path / "llm_groq.db"))
    store = InMemoryCredentialStore()
    store.set("llm_groq_key", "gsk-test-secret-value")

    async def scenario() -> None:
        async with db.get_connection() as conn:
            await run_migrations(conn)
            await ProviderProfileRepository(conn).upsert(
                ProviderProfileRecord(
                    profile_id="llm_groq_legacy",
                    capability="llm",
                    provider="groq",
                    access_mode="byok_direct",
                    model_id="openai/gpt-oss-20b",
                    base_url="https://api.groq.com/openai/v1",
                    credential_ref="llm_groq_key",
                    disclosure_accepted=True,
                    extra_config_json={},
                )
            )

        seen_bodies: list[dict[str, Any]] = []

        async def handler_groq(request: httpx.Request) -> httpx.Response:
            assert request.url.path == "/openai/v1/chat/completions"
            assert request.headers.get("authorization") == "Bearer gsk-test-secret-value"
            seen_bodies.append(json.loads(request.content.decode("utf-8")))
            return httpx.Response(
                200,
                json={"choices": [{"message": {"content": '{"memories": []}'}}]},
            )

        res = await invoke_fast_json_llm(
            db,
            store,
            "sys",
            "user",
            transport=httpx.MockTransport(handler_groq),
            resolve_dns=False,
        )
        assert res == {"memories": []}
        assert len(seen_bodies) == 1
        assert seen_bodies[0]["model"] == "llama-3.3-70b-versatile"

        # Explicitly disabled profile (llm_active: False) -> MUST NOT be selected
        async with db.get_connection() as conn:
            repo = ProviderProfileRepository(conn)
            prof = await repo.get("llm_groq_legacy")
            assert prof is not None
            prof.extra_config_json = {"llm_active": False}
            await repo.upsert(prof)

        disabled_calls = 0

        async def handler_disabled(_request: httpx.Request) -> httpx.Response:
            nonlocal disabled_calls
            disabled_calls += 1
            return httpx.Response(200, json={})

        res_disabled = await invoke_fast_json_llm(
            db,
            store,
            "sys",
            "user",
            transport=httpx.MockTransport(handler_disabled),
            resolve_dns=False,
        )
        assert res_disabled is None
        assert disabled_calls == 0

    asyncio.run(scenario())


# ---------------------------------------------------------------------------
# 5. Contextual Proactive Generator & 3-Phase Lock-Free ProactiveService
# ---------------------------------------------------------------------------


def test_contextual_proactive_generator_validates_jp_vi_emotion_and_sensitivity() -> None:
    ctx = ContextualProactiveInput(
        character_id="miku_nakano",
        character_name="Nakano Miku",
        persona_intro="Quiet, gentle companion.",
        trigger_type="inactivity",
        local_time_hhmm="15:30",
        inactivity_minutes=120,
        addressing=UserAddressingProfile(user_pronoun="anh", assistant_pronoun="em"),
        active_memories=("Đang ôn thi N2",),
        recent_delivered_subtitles=("Anh nghỉ tay một chút nhé.",),
    )

    async def scenario() -> None:
        # Valid output (intensity clamped to 0.85)
        async def valid_llm(_s: str, _u: str) -> dict[str, Any]:
            return {
                "reply_ja": "お疲れさま。少しお茶でも飲んで休もうね。",
                "subtitle_vi": "Anh nghỉ một chút uống trà nhé, đừng căng thẳng quá.",
                "emotion": "comforting",
                "intensity": 1.4,
            }

        gen = ContextualProactiveGenerator(llm_caller=valid_llm)
        ok = await gen.generate(ctx)
        assert ok is not None
        assert ok.emotion == "comforting"
        assert ok.intensity == 0.85

        # Invalid: English word in reply_ja
        async def en_leak_llm(_s: str, _u: str) -> dict[str, Any]:
            return {
                "reply_ja": "お疲れさま、coffee を飲もう。",
                "subtitle_vi": "Anh uống cà phê một chút nhé.",
                "emotion": "happy",
            }

        assert await ContextualProactiveGenerator(llm_caller=en_leak_llm).generate(ctx) is None

        # Invalid: Vietnamese diacritics in reply_ja
        async def vi_leak_llm(_s: str, _u: str) -> dict[str, Any]:
            return {
                "reply_ja": "お疲れさま、anh nghỉ nhé。",
                "subtitle_vi": "Anh nghỉ một chút nhé.",
                "emotion": "happy",
            }

        assert await ContextualProactiveGenerator(llm_caller=vi_leak_llm).generate(ctx) is None

        # Invalid: unsupported emotion
        async def bad_emo_llm(_s: str, _u: str) -> dict[str, Any]:
            return {
                "reply_ja": "お疲れさま。",
                "subtitle_vi": "Anh nghỉ một chút nhé.",
                "emotion": "angry",
            }

        assert await ContextualProactiveGenerator(llm_caller=bad_emo_llm).generate(ctx) is None

    asyncio.run(scenario())


def test_proactive_service_grace_stale_cutoff_policy_first_and_lock_free(
    tmp_path: Path,
) -> None:
    db = DatabaseManager(str(tmp_path / "proactive.db"))
    hub = SessionHub()
    llm_calls: list[ContextualProactiveInput] = []
    lock_free_verified = False

    class _FakeContextualGen:
        async def generate(self, ctx: ContextualProactiveInput) -> Any:
            nonlocal lock_free_verified
            llm_calls.append(ctx)
            # Verify SQLite is NOT locked while contextual generation runs
            async with db.get_connection() as probe_conn:
                cursor = await probe_conn.execute("SELECT 1;")
                row = await cursor.fetchone()
                lock_free_verified = row is not None and row[0] == 1
            return None  # Trigger template fallback

    async def scenario() -> None:
        service = ProactiveService(
            db_manager=db,
            session_hub=hub,
            contextual_generator=_FakeContextualGen(),  # type: ignore[arg-type]
            characters_dir=_repo_characters_dir(),
            inactivity_startup_grace_seconds=90.0,
        )
        now = datetime.now(UTC)
        old_3h = (now - timedelta(hours=3)).isoformat()

        async with db.get_connection() as conn:
            await run_migrations(conn)
            await CharacterRepository(conn).create(
                CharacterRecord(id="miku_nakano", display_name="Nakano Miku")
            )
            await ConversationRepository(conn).create(
                ConversationRecord(
                    id="conv-p1",
                    character_id="miku_nakano",
                    title="Test",
                    created_at=old_3h,
                    updated_at=old_3h,
                )
            )
            await MessageRepository(conn).create(
                MessageRecord(
                    id="msg-p1",
                    conversation_id="conv-p1",
                    role="user",
                    text="Xin chào",
                    created_at=old_3h,
                )
            )
            await MemoryRepository(conn).create(
                MemoryRecord(
                    id="mem-p1",
                    character_id="miku_nakano",
                    memory_type="goal",
                    memory_key="study_n2",
                    content="Đang ôn thi N2",
                    status="active",
                    confidence=0.9,
                    importance=0.9,
                )
            )
            await RelationshipProfileRepository(conn).set_memory_enabled("miku_nakano", False)

        await service.update_settings(
            "miku_nakano",
            enabled=True,
            quiet_hours_enabled=False,
            inactivity_enabled=True,
            inactivity_minutes=60,
            max_messages_per_day=5,
            cooldown_minutes=1,
        )

        # 1. Scheduler tick (now=None) MUST skip inactivity during 90s startup grace
        grace_res = await service.evaluate_due_triggers("miku_nakano")
        assert grace_res.delivered_count == 0
        assert len(llm_calls) == 0

        # 2. Manual evaluate (respect_startup_grace=False) runs 3-phase lock-free & falls back cleanly
        manual_res = await service.evaluate_due_triggers(
            "miku_nakano",
            now=now,
            respect_startup_grace=False,
        )
        assert manual_res.delivered_count == 1
        assert len(llm_calls) == 1
        # memory_enabled=False -> NO memories passed to contextual generator
        assert llm_calls[0].active_memories == ()
        assert lock_free_verified is True

        # 3. Stale inactivity (>72h) MUST NOT fire
        llm_calls.clear()
        stale_ts = (now - timedelta(hours=80)).isoformat()
        async with db.get_connection() as conn:
            await conn.execute("DELETE FROM messages;")
            await conn.execute(
                "UPDATE conversations SET updated_at = ? WHERE id = 'conv-p1';",
                (stale_ts,),
            )
            await conn.commit()

        stale_res = await service.evaluate_due_triggers(
            "miku_nakano",
            now=now + timedelta(hours=2),
            respect_startup_grace=False,
        )
        assert stale_res.delivered_count == 0
        assert len(llm_calls) == 0

    asyncio.run(scenario())


def test_proactive_evaluate_endpoint_bypasses_startup_grace(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    app = create_app()
    test_db = DatabaseManager(str(tmp_path / "api_proactive.db"))
    app.state.db_manager = test_db
    app.state.auto_warmup_onnx_on_boot = False
    app.state.disable_proactive_tts = True
    app.state.proactive_inactivity_startup_grace_seconds = 90.0
    app.state.proactive_tick_interval_seconds = 3600.0
    monkeypatch.setattr(settings, "custom_characters_dir", str(tmp_path / "custom"))

    headers = {"X-AIC-Session-Token": settings.session_token}
    now = datetime.now(UTC)
    old_3h = (now - timedelta(hours=3)).isoformat()

    async def seed() -> None:
        async with test_db.get_connection() as conn:
            await run_migrations(conn)
            await CharacterRepository(conn).create(
                CharacterRecord(id="miku_nakano", display_name="Nakano Miku")
            )
            await ConversationRepository(conn).create(
                ConversationRecord(
                    id="conv-api",
                    character_id="miku_nakano",
                    title="API test",
                    created_at=old_3h,
                    updated_at=old_3h,
                )
            )

    asyncio.run(seed())

    with TestClient(app) as client:
        patch_resp = client.patch(
            "/api/v1/proactive/settings",
            headers=headers,
            json={
                "character_id": "miku_nakano",
                "enabled": True,
                "quiet_hours_enabled": False,
                "inactivity_enabled": True,
                "inactivity_minutes": 60,
                "max_messages_per_day": 5,
            },
        )
        assert patch_resp.status_code == 200

        # Calling POST /evaluate with empty body (now=None) must still bypass startup grace
        eval_resp = client.post(
            "/api/v1/proactive/evaluate",
            headers=headers,
            json={"character_id": "miku_nakano"},
        )
        assert eval_resp.status_code == 200
        body = eval_resp.json()
        assert body["delivered_count"] == 1
        assert EventType.PROACTIVE_MESSAGE.value == "proactive.message"


# ---------------------------------------------------------------------------
# 6. Round 3 Polish Tests (inactivity quota scope, memory.updated, addressing, 24h clock)
# ---------------------------------------------------------------------------


def test_inactivity_cooldown_and_daily_cap_ignore_reminders_and_bedtime(
    tmp_path: Path,
) -> None:
    from app.storage.repositories import ProactiveEventRecord, ProactiveEventRepository

    db = DatabaseManager(str(tmp_path / "inact_scope.db"))
    now = datetime(2026, 12, 27, 4, 0, tzinfo=UTC)  # 11:00 Asia/Ho_Chi_Minh
    activity_ts = (now - timedelta(hours=3)).isoformat()
    one_min_ago = (now - timedelta(minutes=1)).isoformat()

    async def scenario() -> None:
        async with db.get_connection() as conn:
            await run_migrations(conn)
            await CharacterRepository(conn).create(
                CharacterRecord(id="miku_nakano", display_name="Nakano Miku")
            )
            await ConversationRepository(conn).create(
                ConversationRecord(
                    id="conv-scope",
                    character_id="miku_nakano",
                    title="Scope test",
                    created_at=activity_ts,
                    updated_at=activity_ts,
                )
            )
            await MessageRepository(conn).create(
                MessageRecord(
                    id="msg-scope",
                    conversation_id="conv-scope",
                    role="user",
                    text="Chào em nhé",
                    created_at=activity_ts,
                )
            )
            ev_repo = ProactiveEventRepository(conn)
            await ev_repo.append(
                ProactiveEventRecord(
                    id="ev-rem-1",
                    character_id="miku_nakano",
                    trigger_type="reminder",
                    dedupe_key="rem-1",
                    decision="delivered",
                    reason_code="allowed",
                    created_at=one_min_ago,
                )
            )
            await ev_repo.append(
                ProactiveEventRecord(
                    id="ev-bed-1",
                    character_id="miku_nakano",
                    trigger_type="bedtime",
                    dedupe_key="bed-1",
                    decision="delivered",
                    reason_code="allowed",
                    created_at=one_min_ago,
                )
            )

        service = ProactiveService(db_manager=db)
        await service.update_settings(
            "miku_nakano",
            enabled=True,
            quiet_hours_enabled=False,
            inactivity_enabled=True,
            inactivity_minutes=60,
            cooldown_minutes=240,
            max_messages_per_day=1,
            bedtime_enabled=False,
        )

        res = await service.evaluate_due_triggers(
            "miku_nakano",
            now=now,
            respect_startup_grace=False,
        )
        assert res.delivered_count == 1
        assert any(
            o.trigger_type == "inactivity" and o.allowed is True for o in res.outcomes
        )

    asyncio.run(scenario())


def test_salience_runner_broadcasts_memory_updated_only_when_saved(
    tmp_path: Path,
) -> None:
    from types import SimpleNamespace

    from app.api.v1.orchestrator_deps import build_orchestrator_from_state

    db = DatabaseManager(str(tmp_path / "mem_evt.db"))
    hub = SessionHub()
    broadcasts: list[tuple[str, str, dict[str, Any]]] = []
    orig_broadcast = hub.broadcast

    async def spy_broadcast(conversation_id: str, envelope: Any) -> int:
        ev_type = envelope.type.value if hasattr(envelope.type, "value") else str(envelope.type)
        broadcasts.append((conversation_id, ev_type, dict(envelope.payload)))
        return await orig_broadcast(conversation_id, envelope)

    hub.broadcast = spy_broadcast  # type: ignore[method-assign]

    class _FakeWS:
        async def send_json(self, _data: Any) -> None:
            return None

    class _FakeStrategy:
        mode = AIAccessMode.BYOK_DIRECT

        async def execute(self, request: AIExecutionRequest) -> AIExecutionResult:
            del request
            from app.domain.contracts import EmotionState

            turn = AssistantTurn(
                text="うん、わかったよ。",
                subtitle_translations={"vi-VN": "Ừ, mình hiểu rồi."},
                emotion=EmotionState(label="happy", intensity=0.6),
            )
            return AIExecutionResult(
                capability=AICapability.LLM,
                success=True,
                data={"assistant_turn": turn.model_dump(mode="json")},
                route_used=AIAccessMode.BYOK_DIRECT,
            )

    router = AIAccessRouter()
    router.register_strategy(_FakeStrategy())  # type: ignore[arg-type]
    router.set_route(AICapability.LLM, AIAccessMode.BYOK_DIRECT)

    should_return_memory = {"enabled": True}

    async def fake_salience_llm(_sys: str, _usr: str) -> dict[str, Any]:
        if not should_return_memory["enabled"]:
            return {"memories": []}
        return {
            "memories": [
                {
                    "memory_type": "goal",
                    "memory_key": "jlpt_n2_goal",
                    "content": "Đang ôn thi JLPT N2 tháng 12",
                    "importance": 0.92,
                    "confidence": 0.90,
                }
            ]
        }

    bg_tasks: set[asyncio.Task[Any]] = set()
    state = SimpleNamespace(
        db_manager=db,
        credential_store=InMemoryCredentialStore(),
        ai_router=router,
        characters_dir=_repo_characters_dir(),
        salience_llm_caller=fake_salience_llm,
        background_tasks=bg_tasks,
        disable_proactive_tts=True,
    )

    async def scenario() -> None:
        await hub.connect("conv-mem-evt", _FakeWS())  # type: ignore[arg-type]
        orch = await build_orchestrator_from_state(state, hub)

        # Turn 1: saves memory -> emits memory.updated
        await orch.handle_user_text(
            "conv-mem-evt",
            "Anh đang ôn thi JLPT N2 vào tháng 12 năm nay.",
            character_id="miku_nakano",
        )
        if bg_tasks:
            await asyncio.gather(*list(bg_tasks))

        mem_events = [b for b in broadcasts if b[1] == EventType.MEMORY_UPDATED.value]
        assert len(mem_events) == 1
        assert mem_events[0][0] == "conv-mem-evt"
        assert mem_events[0][2]["character_id"] == "miku_nakano"
        assert mem_events[0][2]["created_count"] == 1

        # Turn 2: no memory extracted -> NO memory.updated emitted
        broadcasts.clear()
        should_return_memory["enabled"] = False
        await orch.handle_user_text(
            "conv-mem-evt",
            "Hôm nay trời mát mẻ và dễ chịu thật sự luôn.",
            character_id="miku_nakano",
        )
        if bg_tasks:
            await asyncio.gather(*list(bg_tasks))

        assert not any(b[1] == EventType.MEMORY_UPDATED.value for b in broadcasts)

    asyncio.run(scenario())


def test_addressing_priority_jp_translation_and_format_user_ref() -> None:
    from app.orchestrator.prompt_composer import CharacterPersona, PromptComposer
    from app.proactive.service import _format_user_ref

    persona = CharacterPersona(
        character_id="miku_nakano",
        display_name="Nakano Miku",
        locale="ja-JP",
        system_prompt_intro="You are Miku.",
        default_tone="calm_gentle",
        favorite_topics=("matcha",),
    )
    addr = UserAddressingProfile(
        user_name="Minh",
        user_pronoun="vua",
        assistant_pronoun="em",
        has_configured=True,
    )
    prompt = PromptComposer.build_system_instruction(persona, addressing=addr)
    assert "PRIMARY" in prompt
    assert "occasionally" in prompt
    assert "NEVER leak raw Vietnamese or Latin pronoun words" in prompt
    assert "王様" in prompt
    assert "Katakana" in prompt
    assert "'vua'" in prompt and "'em'" in prompt

    user_ref, u_pro, _cap, self_ref = _format_user_ref(addr)
    assert user_ref == "vua"
    assert u_pro == "vua"
    assert self_ref == "em"
    assert "Minh" not in user_ref

    # Contextual generator prompt carries the same rule
    captured_sys: list[str] = []

    async def spy_llm(sys_p: str, _usr: str) -> dict[str, Any]:
        captured_sys.append(sys_p)
        return {
            "reply_ja": "王様、少しお休みしましょうね。",
            "subtitle_vi": "Vua nghỉ một chút nhé.",
            "emotion": "comforting",
            "intensity": 0.6,
        }

    ctx = ContextualProactiveInput(
        character_id="miku_nakano",
        character_name="Nakano Miku",
        persona_intro="Gentle companion.",
        trigger_type="inactivity",
        local_time_hhmm="15:00",
        inactivity_minutes=120,
        addressing=addr,
    )
    gen_res = asyncio.run(ContextualProactiveGenerator(llm_caller=spy_llm).generate(ctx))
    assert gen_res is not None
    assert "primarily call the user 'vua'" in captured_sys[0]
    assert "NEVER leak Vietnamese/Latin words" in captured_sys[0]
    assert "Katakana" in captured_sys[0]


def test_action_registry_includes_24h_ground_truth_clock_directive() -> None:
    from app.orchestrator.action_registry import AppActionRegistry

    # 2026-12-27 04:02 UTC == 2026-12-27 11:02 Asia/Ho_Chi_Minh (morning / buổi sáng)
    now_utc = datetime(2026, 12, 27, 4, 2, tzinfo=UTC)
    directives = AppActionRegistry.build_prompt_directives(
        timezone_name="Asia/Ho_Chi_Minh",
        now_utc=now_utc,
    )
    assert directives
    clock_line = directives[0]
    assert "Current local date & time (ground truth): 2026-12-27 11:02" in clock_line
    assert "24-hour clock" in clock_line
    assert "morning / buổi sáng (午前)" in clock_line
