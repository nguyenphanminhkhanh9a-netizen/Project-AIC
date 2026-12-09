"""Comprehensive unit tests for Milestone 2 — Automatic Memory Engine (`app.memory`).

Covers:
- `SensitivityFilter` (all 7 categories, NFKC + invisible char normalization, Luhn,
  active `session_token`, input/output check, export payload validation, zero-echo)
- `RuleBasedMemoryExtractor` & `CompositeMemoryExtractor` (user-only extraction,
  VN/EN patterns, interrogative filtering, clause-scoped hedging, canonical keys)
- `MemoryService` (migrations, confidence thresholds, active/low_confidence-only dedup,
  supersede, conflict, user precedence across edit & delete, memory_enabled toggle,
  bond XP/level cap, persona.yaml immutability, undo single-active invariant &
  create-undo soft-delete, export fail-closed, atomic rollback, per-char concurrency)
"""

from __future__ import annotations

import ast
import asyncio
import hashlib
from collections.abc import Sequence
from pathlib import Path
from typing import Any

import pytest

import app.core.config as app_config
from app.memory import (
    ACTIVE_CONFIDENCE_THRESHOLD,
    BOND_XP_PER_TURN,
    DEDUP_CONFIDENCE_BOOST,
    MAX_BOND_LEVEL,
    SUPERSEDE_CONFIDENCE_THRESHOLD,
    CompositeMemoryExtractor,
    ExtractedMemory,
    MemoryService,
    RuleBasedMemoryExtractor,
    SensitivityFilter,
    SensitivityViolationError,
    is_luhn_valid,
    normalize_for_sensitivity_scan,
    normalize_memory_content,
    normalize_memory_key,
)
from app.storage.database import DatabaseManager
from app.storage.migrations import run_migrations
from app.storage.repositories import MemoryRecord, MemoryRepository

# Synthetic fake secret tokens for offline testing only (never real credentials)
FAKE_GEMINI_KEY = "AIzaSyFakeMemoryEngineTestToken000001"
FAKE_OPENAI_KEY = "sk-proj-FakeMemoryEngineTestToken12345"
FAKE_GH_TOKEN = "ghp_FakeMemoryEngineTestToken123456"
FAKE_SESSION_SECRET = "fake-aic-session-token-for-memory-test-999"

PERSONA_YAML_PATH = (
    Path(__file__).resolve().parents[1]
    / "app"
    / "resources"
    / "characters"
    / "miku_nakano"
    / "config"
    / "persona.yaml"
)


class _StubExtractor:
    """Deterministic stub extractor for testing service thresholds and concurrency."""

    def __init__(self, items: Sequence[ExtractedMemory]) -> None:
        self._items = list(items)

    async def extract(
        self,
        *,
        character_id: str,
        user_text: str,
        assistant_text: str | None = None,
        source_message_ids: Sequence[str] = (),
    ) -> list[ExtractedMemory]:
        _ = (character_id, user_text, assistant_text)
        msg_ids = tuple(source_message_ids)
        return [
            ExtractedMemory(
                memory_type=item.memory_type,
                memory_key=item.memory_key,
                content=item.content,
                confidence=item.confidence,
                importance=item.importance,
                source_message_ids=item.source_message_ids or msg_ids,
                change_reason=item.change_reason,
                topic=item.topic,
            )
            for item in self._items
        ]


class TestSensitivityFilter:
    """Unit tests for `SensitivityFilter`, normalization, Luhn, and Zero-Echo."""

    def test_nfkc_and_zero_width_normalization(self) -> None:
        obfuscated = "ｓ\u200bｋ\u200c－\ufeffｐｒｏｊ－ａｂｃｄｅｆ１２３４５６"
        normalized = normalize_for_sensitivity_scan(obfuscated)
        assert normalized == "sk-proj-abcdef123456"

        sf = SensitivityFilter()
        res = sf.check_text(f"Đây là key {obfuscated}")
        assert res.allowed is False
        assert res.matched_category == "api_key"
        assert res.reason is not None
        assert "abcdef123456" not in res.reason
        assert obfuscated not in res.reason

    def test_luhn_validation(self) -> None:
        # Standard Luhn-valid synthetic test card numbers
        assert is_luhn_valid("4111111111111111") is True
        assert is_luhn_valid("4111 1111 1111 1111") is True
        assert is_luhn_valid("4111-1111-1111-1111") is True
        assert is_luhn_valid("4000000000006") is True  # 13 digits valid Luhn
        # Invalid check digit / wrong lengths / zeros
        assert is_luhn_valid("4111111111111112") is False
        assert is_luhn_valid("411111111111") is False  # 12 digits
        assert is_luhn_valid("4" * 20) is False  # 20 digits
        assert is_luhn_valid("0" * 16) is False
        assert is_luhn_valid("411111111111111a") is False

    @pytest.mark.parametrize(
        ("text", "expected_category"),
        [
            (f"Key của mình là {FAKE_GEMINI_KEY}", "api_key"),
            (f"Use {FAKE_OPENAI_KEY}", "api_key"),
            (f"GitHub token {FAKE_GH_TOKEN}", "api_key"),
            ("api_key = supersecretvalue123", "api_key"),
            ("Authorization: Bearer abcdefgh12345678", "api_key"),
            ("Header X-AIC-Session-Token là abc", "session_token"),
            ("My session_token is secret", "session_token"),
            ("Mật khẩu của mình là Hunter2!", "password_pin_otp"),
            ("My password is secret123", "password_pin_otp"),
            ("Mã PIN của tôi là 482910", "password_pin_otp"),
            ("pin code: 123456", "password_pin_otp"),
            ("Mã OTP xác thực là 889900", "password_pin_otp"),
            ("Verification code 123456", "password_pin_otp"),
            ("Thẻ của mình 4111 1111 1111 1111", "payment_card"),
            ("4111-1111-1111-1111", "payment_card"),
            ("Số thẻ tín dụng là 123456789012", "payment_card"),
            ("CVV là 842", "payment_card"),
            ("My SSN is 123-45-6789", "national_id"),
            ("Số CCCD của mình là 079099001234", "national_id"),
            ("Chứng minh nhân dân 012345678", "national_id"),
            ("National ID number 012345678901", "national_id"),
            ("IBAN DE89370400440532013000", "banking"),
            ("GB29 NWBK 6016 1331 9268 19", "banking"),
            ("STK của mình là 190012345678", "banking"),
            ("Số tài khoản ngân hàng: 001122334455", "banking"),
            ("SWIFT code VTCBVNVX", "banking"),
            ("Mình theo đạo Phật", "sensitive_trait"),
            ("My religion is Catholic", "sensitive_trait"),
            ("Quan điểm chính trị của mình", "sensitive_trait"),
            ("I am a Democrat", "sensitive_trait"),
            ("Hồ sơ bệnh án chẩn đoán tiểu đường", "sensitive_trait"),
            ("My medical record shows psychiatric prescription", "sensitive_trait"),
        ],
    )
    def test_blocks_all_seven_categories_with_zero_echo(
        self, text: str, expected_category: str
    ) -> None:
        sf = SensitivityFilter()
        res = sf.check_text(text)
        assert res.allowed is False
        assert res.matched_category == expected_category
        assert res.reason is not None
        assert text not in res.reason

        err = SensitivityViolationError(res)
        assert err.matched_category == expected_category
        assert text not in str(err)

    def test_allows_benign_text_and_word_boundary_pin_false_positives(self) -> None:
        sf = SensitivityFilter()
        benign_samples = [
            "Hôm nay mình mệt quá",
            "Mình hay thức khuya làm việc",
            "Mình thích ăn pineapple và chơi spin wheel",
            "Mình thích uống matcha soda và nghe nhạc lofi",
            "Tên mình là Khánh, đang làm dự án AIC",
            "Mã đơn hàng 4111111111111112 đã giao",  # Non-Luhn without card marker
        ]
        for sample in benign_samples:
            res = sf.check_text(sample)
            assert res.allowed is True, f"False positive on benign sample: {sample!r}"

    def test_active_session_token_blocked_even_obfuscated(self) -> None:
        sf = SensitivityFilter()
        obfuscated = FAKE_SESSION_SECRET[:6] + "\u200b" + FAKE_SESSION_SECRET[6:]
        res = sf.check_text(
            f"Remember {obfuscated}",
            extra_forbidden_tokens=(FAKE_SESSION_SECRET,),
        )
        assert res.allowed is False
        assert res.matched_category == "session_token"
        assert FAKE_SESSION_SECRET not in (res.reason or "")

    def test_check_turn_input_output_and_export_payload_validation(self) -> None:
        sf = SensitivityFilter()
        # Sensitive input blocks benign extracted output
        turn_res = sf.check_turn_input_output(
            f"Key của mình là {FAKE_OPENAI_KEY}. Mình thích matcha.",
            "Thích matcha",
        )
        assert turn_res.allowed is False
        assert turn_res.matched_category == "api_key"

        # Sensitive candidate output blocks even if user_text looked benign
        out_res = sf.check_turn_input_output(
            "Mình thích trà",
            f"Thích trà {FAKE_SESSION_SECRET}",
            extra_forbidden_tokens=(FAKE_SESSION_SECRET,),
        )
        assert out_res.allowed is False
        assert out_res.matched_category == "session_token"

        # Export payload validation: clean passes, nested secret or sensitive key fails
        clean_payload = {
            "character_id": "miku_nakano",
            "memories": [{"memory_key": "favorite_drink", "content": "Thích matcha soda"}],
        }
        assert sf.validate_export_payload(clean_payload).allowed is True

        bad_key_payload = {"character_id": "miku_nakano", "api_key": "harmless-looking"}
        bad_key_res = sf.validate_export_payload(bad_key_payload)
        assert bad_key_res.allowed is False
        assert bad_key_res.matched_category == "sensitive_export_key"

        nested_secret_payload = {
            "memories": [{"nested": ["ok", f"token={FAKE_SESSION_SECRET}"]}]
        }
        nested_res = sf.validate_export_payload(
            nested_secret_payload,
            extra_forbidden_tokens=(FAKE_SESSION_SECRET,),
        )
        assert nested_res.allowed is False
        assert nested_res.matched_category == "session_token"
        assert FAKE_SESSION_SECRET not in (nested_res.reason or "")


class TestRuleBasedMemoryExtractor:
    """Unit tests for offline VN & EN extraction, interrogatives, hedging, and keys."""

    def test_normalization_helpers(self) -> None:
        assert normalize_memory_key("Đồ uống yêu thích!") == "do_uong_yeu_thich"
        assert normalize_memory_key("   ") == "memory_custom"
        assert len(normalize_memory_key("a" * 100)) == 64
        assert normalize_memory_content("  Thích   Matcha Soda!!  ") == "thích matcha soda"

    async def test_user_only_extraction_ignores_assistant_text(self) -> None:
        extractor = RuleBasedMemoryExtractor()
        items = await extractor.extract(
            character_id="miku_nakano",
            user_text="Chào Miku nhé.",
            assistant_text="Tên mình là Miku. Mình thích matcha soda và lịch sử Chiến Quốc.",
            source_message_ids=("u1", "a1"),
        )
        assert items == []

    async def test_interrogative_filtering_and_clause_scoped_hedging(self) -> None:
        extractor = RuleBasedMemoryExtractor()

        # Pure questions must never be extracted
        for question in (
            "Mình thích uống gì?",
            "Mình thích uống gì",
            "What do I like?",
            "What do I like",
            "Mình sống ở đâu?",
            "Bạn biết tên mình là gì không?",
        ):
            assert await extractor.extract(character_id="miku_nakano", user_text=question) == []

        # Mixed turn: assertive + question + hedged clause
        text = "Tên mình là Khánh. Mình thích uống gì? Có lẽ mình thích trà sữa."
        items = await extractor.extract(
            character_id="miku_nakano",
            user_text=text,
            source_message_ids=("msg_1",),
        )
        assert len(items) == 2

        by_key = {item.memory_key: item for item in items}
        assert by_key["user_name"].confidence == 0.92
        assert "Khánh" in by_key["user_name"].content
        # Hedging applied ONLY to the hedged clause
        assert by_key["favorite_drink"].confidence == 0.50
        assert by_key["favorite_drink"].confidence < ACTIVE_CONFIDENCE_THRESHOLD

    async def test_canonical_vietnamese_and_english_patterns(self) -> None:
        extractor = RuleBasedMemoryExtractor()

        samples = [
            ("Mình tên là Minh Khánh", "fact", "user_name"),
            ("My name is Alex", "fact", "user_name"),
            ("Mình đang làm dự án Project AIC", "fact", "user_project"),
            ("I am working on a voice assistant", "fact", "user_project"),
            ("Mình là kỹ sư phần mềm", "fact", "user_role"),
            ("I work as a researcher", "fact", "user_role"),
            ("Mình sống ở Hà Nội", "fact", "user_location"),
            ("I live in Kyoto", "fact", "user_location"),
            ("Mình thích cà phê đen", "preference", "favorite_drink"),
            ("My favorite drink is matcha soda", "preference", "favorite_drink"),
            ("Mình thích màu xanh dương", "preference", "favorite_color"),
            ("My favorite color is purple", "preference", "favorite_color"),
            ("Mình thích phở bò", "preference", "favorite_food"),
            ("Mình thích nghe nhạc lofi", "preference", "favorite_music"),
            ("Mình thích lịch sử Chiến Quốc", "preference", "favorite_topic"),
            ("I love Sengoku history", "preference", "favorite_topic"),
            ("Mình không thích sầu riêng", "preference", "dislike_sau_rieng"),
            ("Mục tiêu của mình là thi đậu N2", "goal", "user_goal_thi_dau_n2"),
            ("Mình hay thức khuya", "routine", "sleep_routine"),
            ("I often stay up late", "routine", "sleep_routine"),
            ("Mỗi sáng mình chạy bộ", "routine", "routine_chay_bo"),
            ("Gọi mình là Khánh-san", "relationship", "preferred_addressing"),
            ("Trả lời ngắn gọn", "relationship", "communication_style"),
            ("Keep responses short", "relationship", "communication_style"),
        ]

        for user_text, expected_type, expected_key in samples:
            items = await extractor.extract(
                character_id="miku_nakano",
                user_text=user_text,
                source_message_ids=("m1",),
            )
            assert len(items) == 1, f"Expected 1 extracted memory for {user_text!r}, got {items}"
            assert items[0].memory_type == expected_type
            assert items[0].memory_key == expected_key
            assert items[0].confidence >= ACTIVE_CONFIDENCE_THRESHOLD

    async def test_composite_extractor_merges_and_deduplicates(self) -> None:
        stub = _StubExtractor(
            [
                ExtractedMemory(
                    memory_type="preference",
                    memory_key="favorite_drink",
                    content="Thích matcha",
                    confidence=0.95,
                    importance=0.80,
                )
            ]
        )
        comp = CompositeMemoryExtractor([RuleBasedMemoryExtractor(), stub])
        items = await comp.extract(
            character_id="miku_nakano",
            user_text="Mình thích matcha",
            source_message_ids=("m1",),
        )
        assert len(items) == 1
        assert items[0].confidence == 0.95


class TestMemoryService:
    """Integration tests for `MemoryService` lifecycle, invariants, and concurrency."""

    def test_memory_package_has_zero_credential_or_provider_imports(self) -> None:
        memory_dir = Path(__file__).resolve().parents[1] / "app" / "memory"
        for py_file in memory_dir.glob("*.py"):
            tree = ast.parse(py_file.read_text(encoding="utf-8"))
            for node in ast.walk(tree):
                if isinstance(node, ast.ImportFrom) and node.module:
                    assert "credential_store" not in node.module
                    assert "app.providers" not in node.module
                elif isinstance(node, ast.Import):
                    for alias in node.names:
                        assert "credential_store" not in alias.name
                        assert "app.providers" not in alias.name

    async def test_fresh_db_auto_migrates_and_respects_confidence_tiers(
        self, tmp_path: Path
    ) -> None:
        db = DatabaseManager(db_path=str(tmp_path / "mem_tiers.db"))
        service = MemoryService(db_manager=db)

        # Turn 1: hedged -> low_confidence (< 0.65), excluded from active retrieval
        res_hedged = await service.process_turn(
            character_id="miku_nakano",
            user_text="Có lẽ mình thích trà sữa.",
            source_message_ids=("m1",),
        )
        assert res_hedged.low_confidence_count == 1
        assert res_hedged.created_count == 0
        assert await service.retrieve_active_memories("miku_nakano") == []

        all_rows = await service.list_memories("miku_nakano")
        assert len(all_rows) == 1
        assert all_rows[0].status == "low_confidence"
        assert all_rows[0].confidence == 0.50

        # Turn 2..4: reinforce low_confidence until it promotes (>= 0.65)
        for idx in range(3):
            await service.process_turn(
                character_id="miku_nakano",
                user_text="Có lẽ mình thích trà sữa.",
                source_message_ids=(f"m{idx + 2}",),
            )

        active = await service.retrieve_active_memories("miku_nakano")
        assert len(active) == 1
        assert active[0].status == "active"
        assert active[0].confidence == pytest.approx(0.50 + 3 * DEDUP_CONFIDENCE_BOOST)
        assert active[0].source_message_ids_json == ["m1", "m2", "m3", "m4"]

    async def test_dedup_excludes_superseded_conflict_deleted_and_supersede_vs_conflict(
        self, tmp_path: Path
    ) -> None:
        db = DatabaseManager(db_path=str(tmp_path / "mem_lifecycle.db"))
        service = MemoryService(db_manager=db)

        # 1. Create active favorite_drink = matcha (0.85)
        await service.process_turn(
            character_id="miku_nakano",
            user_text="Mình thích matcha",
            source_message_ids=("t1",),
        )
        # 2. Ambiguous confidence (0.72 in 0.65..0.79) with differing content -> conflict
        ambiguous_service = MemoryService(
            db_manager=db,
            extractor=_StubExtractor(
                [
                    ExtractedMemory(
                        memory_type="preference",
                        memory_key="favorite_drink",
                        content="Thích trà đào",
                        confidence=0.72,
                        importance=0.75,
                    )
                ]
            ),
        )
        conflict_res = await ambiguous_service.process_turn(
            character_id="miku_nakano",
            user_text="trà đào",
            source_message_ids=("t2",),
        )
        assert conflict_res.conflict_count == 1
        retrieved = await service.retrieve_active_memories("miku_nakano")
        assert len(retrieved) == 1
        assert retrieved[0].content == "Thích matcha"

        # 3. High confidence (>= 0.80) differing content -> supersedes active row
        sup_res = await service.process_turn(
            character_id="miku_nakano",
            user_text="Mình thích cà phê đen",
            source_message_ids=("t3",),
        )
        assert sup_res.superseded_count == 1
        assert sup_res.created_count == 1
        assert SUPERSEDE_CONFIDENCE_THRESHOLD == 0.80

        retrieved_after = await service.retrieve_active_memories("miku_nakano")
        assert len(retrieved_after) == 1
        assert retrieved_after[0].content == "Thích cà phê đen"

        # 4. Re-mentioning superseded "matcha" MUST NOT deduplicate onto the superseded row;
        #    instead it supersedes "cà phê đen" and creates a fresh active row.
        re_matcha = await service.process_turn(
            character_id="miku_nakano",
            user_text="Mình thích matcha",
            source_message_ids=("t4",),
        )
        assert re_matcha.deduplicated_count == 0
        assert re_matcha.superseded_count == 1
        assert re_matcha.created_count == 1

        # 5. Soft-deleted row also must NEVER be deduplicated by automation if not user-owned
        async with db.get_connection() as conn:
            repo = MemoryRepository(conn)
            cur = await repo.list_by_key("miku_nakano", "favorite_drink")
            active_now = next(r for r in cur if r.status == "active")
            active_now.status = "deleted"
            active_now.updated_by = "automation"
            await repo.update(active_now)

        re_create = await service.process_turn(
            character_id="miku_nakano",
            user_text="Mình thích matcha",
            source_message_ids=("t5",),
        )
        assert re_create.deduplicated_count == 0
        assert re_create.created_count == 1

    async def test_user_precedence_immunity_across_edit_and_delete(
        self, tmp_path: Path
    ) -> None:
        db = DatabaseManager(db_path=str(tmp_path / "user_prec.db"))
        service = MemoryService(db_manager=db)

        await service.process_turn(
            character_id="miku_nakano",
            user_text="Tên mình là Khánh",
            source_message_ids=("t1",),
        )
        active = await service.retrieve_active_memories("miku_nakano")
        assert len(active) == 1
        mem_id = active[0].id

        # User edits memory -> updated_by = "user"
        edited = await service.update_memory(mem_id, content="Tên là Minh Khánh")
        assert edited is not None
        assert edited.updated_by == "user"

        # Automation must NOT overwrite user-edited key
        turn2 = await service.process_turn(
            character_id="miku_nakano",
            user_text="Tên mình là An",
            source_message_ids=("t2",),
        )
        assert turn2.skipped_user_precedence_count == 1
        assert (await service.retrieve_active_memories("miku_nakano"))[0].content == "Tên là Minh Khánh"

        # User soft-deletes memory -> automation must STILL NOT recreate that key
        deleted = await service.delete_memory(mem_id)
        assert deleted is not None
        assert deleted.status == "deleted"
        assert deleted.updated_by == "user"
        assert await service.retrieve_active_memories("miku_nakano") == []

        turn3 = await service.process_turn(
            character_id="miku_nakano",
            user_text="Tên mình là Bình",
            source_message_ids=("t3",),
        )
        assert turn3.skipped_user_precedence_count == 1
        assert await service.retrieve_active_memories("miku_nakano") == []

    async def test_memory_enabled_toggle_bond_xp_cap_and_persona_immutability(
        self, tmp_path: Path
    ) -> None:
        persona_before = hashlib.sha256(PERSONA_YAML_PATH.read_bytes()).hexdigest()

        db = DatabaseManager(db_path=str(tmp_path / "bond_toggle.db"))
        service = MemoryService(db_manager=db)

        await service.set_memory_enabled("miku_nakano", False)
        res_off = await service.process_turn(
            character_id="miku_nakano",
            user_text="Mình thích lịch sử Chiến Quốc",
            source_message_ids=("t1",),
        )
        assert res_off.memory_enabled is False
        assert res_off.extracted_count == 0
        assert res_off.total_turns == 1
        assert res_off.bond_xp == BOND_XP_PER_TURN
        assert res_off.bond_level == 1
        assert await service.list_memories("miku_nakano") == []
        assert (await service.get_relationship_profile("miku_nakano")).preferred_topics_json == []

        # Re-enable and run enough turns to verify MAX_BOND_LEVEL cap
        await service.set_memory_enabled("miku_nakano", True)
        await service.process_turn(
            character_id="miku_nakano",
            user_text="Mình thích lịch sử Chiến Quốc",
            source_message_ids=("t2",),
        )
        assert len(await service.retrieve_active_memories("miku_nakano")) == 1

        # Disable retrieval hides memories without deleting them
        await service.set_memory_enabled("miku_nakano", False)
        assert await service.retrieve_active_memories("miku_nakano") == []

        # Advance 250 turns -> capped at MAX_BOND_LEVEL = 20 and bond_xp <= 100
        last_res = res_off
        for _ in range(250):
            last_res = await service.process_turn(
                character_id="miku_nakano",
                user_text="Xin chào",
            )
        assert last_res.bond_level == MAX_BOND_LEVEL
        assert 0 <= last_res.bond_xp <= 100

        persona_after = hashlib.sha256(PERSONA_YAML_PATH.read_bytes()).hexdigest()
        assert persona_after == persona_before

    async def test_sensitivity_rejection_in_turn_manual_update_undo_and_export(
        self, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        monkeypatch.setattr(app_config.settings, "session_token", FAKE_SESSION_SECRET)

        db = DatabaseManager(db_path=str(tmp_path / "sens_service.db"))
        service = MemoryService(db_manager=db)

        # Turn containing session_token + topic must reject candidate AND never store topic
        res = await service.process_turn(
            character_id="miku_nakano",
            user_text=f"Mình thích lịch sử Chiến Quốc và token {FAKE_SESSION_SECRET}",
            source_message_ids=("t1",),
        )
        assert res.rejected_sensitive_count == 1
        assert res.created_count == 0
        assert await service.list_memories("miku_nakano") == []
        assert (await service.get_relationship_profile("miku_nakano")).preferred_topics_json == []

        # Manual create & update enforce SensitivityFilter + active session_token without echo
        with pytest.raises(SensitivityViolationError) as exc_manual:
            await service.create_manual_memory(
                character_id="miku_nakano",
                memory_type="fact",
                content=f"My token is {FAKE_SESSION_SECRET}",
            )
        assert FAKE_SESSION_SECRET not in str(exc_manual.value)

        safe_mem = await service.create_manual_memory(
            character_id="miku_nakano",
            memory_type="preference",
            memory_key="favorite_drink",
            content="Thích trà xanh",
        )
        with pytest.raises(SensitivityViolationError) as exc_upd:
            await service.update_memory(safe_mem.id, content=f"Key {FAKE_GEMINI_KEY}")
        assert FAKE_GEMINI_KEY not in str(exc_upd.value)

        # Export succeeds on clean data
        exported = await service.export_character_data("miku_nakano")
        assert exported["character_id"] == "miku_nakano"
        assert len(exported["memories"]) == 1
        assert len(exported["change_log"]) == 1

        # If a forbidden token ever existed in DB, export fails closed
        async with db.get_connection() as conn:
            await run_migrations(conn)
            await MemoryRepository(conn).create(
                MemoryRecord(
                    id="poisoned_row",
                    character_id="miku_nakano",
                    memory_type="fact",
                    memory_key="poisoned",
                    content=f"leaked {FAKE_SESSION_SECRET}",
                )
            )

        with pytest.raises(SensitivityViolationError) as exc_export:
            await service.export_character_data("miku_nakano")
        assert FAKE_SESSION_SECRET not in str(exc_export.value)

    async def test_undo_change_preserves_single_active_invariant_and_soft_deletes_create(
        self, tmp_path: Path
    ) -> None:
        db = DatabaseManager(db_path=str(tmp_path / "undo.db"))
        service = MemoryService(db_manager=db)

        # 1. Create M1 (active)
        m1 = await service.create_manual_memory(
            character_id="miku_nakano",
            memory_type="preference",
            memory_key="favorite_drink",
            content="Thích trà đá",
        )
        # 2. Create M2 with same key (supersedes M1 -> M1 is superseded, M2 is active)
        m2 = await service.create_manual_memory(
            character_id="miku_nakano",
            memory_type="preference",
            memory_key="favorite_drink",
            content="Thích matcha soda",
        )
        logs_m1 = await service.list_changelog("miku_nakano", memory_id=m1.id)
        sup_log = next(entry for entry in logs_m1 if entry.action == "supersede")

        # 3. Undo M1's supersede while M2 is active -> must supersede M2 first, then restore M1 active
        restored_m1 = await service.undo_change(sup_log.log_id)
        assert restored_m1 is not None
        assert restored_m1.id == m1.id
        assert restored_m1.status == "active"

        all_drink = [
            m
            for m in await service.list_memories("miku_nakano")
            if m.memory_key == "favorite_drink"
        ]
        active_drink = [m for m in all_drink if m.status == "active"]
        assert [m.id for m in active_drink] == [m1.id]
        m2_after = next(m for m in all_drink if m.id == m2.id)
        assert m2_after.status == "superseded"

        # 4. Undo M1's initial create (previous_snapshot_json is None) -> soft-delete
        create_log_m1 = next(entry for entry in logs_m1 if entry.action == "create")
        undone_create = await service.undo_change(create_log_m1.log_id)
        assert undone_create is not None
        assert undone_create.status == "deleted"
        assert undone_create.updated_by == "user"
        assert await service.retrieve_active_memories("miku_nakano") == []

    async def test_atomic_rollback_on_mid_transaction_failure(self, tmp_path: Path) -> None:
        db = DatabaseManager(db_path=str(tmp_path / "rollback.db"))

        class _BoomAfterWriteService(MemoryService):
            pass

        service = _BoomAfterWriteService(db_manager=db)
        await service.process_turn(
            character_id="miku_nakano",
            user_text="Tên mình là Khánh",
            source_message_ids=("t1",),
        )

        # Simulate DB failure on MemoryChangeLogRepository.append mid-transaction
        from app.memory import service as service_mod

        orig_append = service_mod.MemoryChangeLogRepository.append

        async def _failing_append(
            self: Any,
            record: Any,
            *,
            commit: bool = True,
        ) -> Any:
            _ = (self, record, commit)
            raise RuntimeError("simulated_mid_tx_failure")

        service_mod.MemoryChangeLogRepository.append = _failing_append  # type: ignore[method-assign]
        try:
            with pytest.raises(RuntimeError, match="simulated_mid_tx_failure"):
                await service.process_turn(
                    character_id="miku_nakano",
                    user_text="Mình thích matcha",
                    source_message_ids=("t2",),
                )
        finally:
            service_mod.MemoryChangeLogRepository.append = orig_append  # type: ignore[method-assign]

        # Profile total_turns and memories must remain untouched from turn 1
        profile = await service.get_relationship_profile("miku_nakano")
        assert profile.total_turns == 1
        memories = await service.list_memories("miku_nakano")
        assert [m.memory_key for m in memories] == ["user_name"]

    async def test_per_character_lock_serializes_concurrent_turns(self, tmp_path: Path) -> None:
        db = DatabaseManager(db_path=str(tmp_path / "concurrent.db"))
        service = MemoryService(db_manager=db)

        drinks = [
            "Mình thích cà phê",
            "Mình thích matcha",
            "Mình thích trà sữa",
            "Mình thích nước cam",
            "Mình thích soda",
            "Mình thích trà đào",
            "Mình thích sữa tươi",
            "Mình thích trà xanh",
        ]
        results = await asyncio.gather(
            *[
                service.process_turn(
                    character_id="miku_nakano",
                    user_text=text,
                    source_message_ids=(f"c_{i}",),
                )
                for i, text in enumerate(drinks)
            ]
        )
        assert len(results) == len(drinks)
        profile = await service.get_relationship_profile("miku_nakano")
        assert profile.total_turns == len(drinks)
        assert profile.bond_xp == len(drinks) * BOND_XP_PER_TURN

        active_drinks = [
            m
            for m in await service.list_memories("miku_nakano", status="active")
            if m.memory_key == "favorite_drink"
        ]
        assert len(active_drinks) == 1
