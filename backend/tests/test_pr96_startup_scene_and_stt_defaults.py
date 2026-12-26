"""PR #96 tests for smart 2-key STT default selection in ByokDirectStrategy."""

from __future__ import annotations

from pathlib import Path

import pytest

from app.core.credential_store import InMemoryCredentialStore
from app.domain.contracts import (
    AIAccessMode,
    AICapability,
)
from app.providers.byok_strategy import ByokDirectStrategy
from app.storage.database import DatabaseManager, ensure_db_migrated
from app.storage.repositories import ProviderProfileRecord, ProviderProfileRepository


async def _seed_profile(db: DatabaseManager, profile: ProviderProfileRecord) -> None:
    async with db.get_connection() as conn:
        await ensure_db_migrated(db, conn)
        await ProviderProfileRepository(conn).upsert(profile)


@pytest.mark.asyncio
async def test_stt_profile_prefers_dedicated_stt_first(tmp_path: Path) -> None:
    db = DatabaseManager(str(tmp_path / "stt_pref_1.db"))
    vault = InMemoryCredentialStore()
    vault.set("byok:gemini:llm_gemini_default", "gem-key")
    vault.set("byok:groq:stt_groq_default", "groq-key")

    await _seed_profile(
        db,
        ProviderProfileRecord(
            profile_id="llm_gemini_default",
            capability=AICapability.LLM.value,
            provider="gemini",
            model_id="gemini-2.5-flash",
            access_mode=AIAccessMode.BYOK_DIRECT.value,
            credential_ref="byok:gemini:llm_gemini_default",
            base_url="https://generativelanguage.googleapis.com/v1beta",
            status="configured",
            extra_config_json={"llm_active": True},
        ),
    )
    await _seed_profile(
        db,
        ProviderProfileRecord(
            profile_id="stt_groq_default",
            capability=AICapability.STT.value,
            provider="groq",
            model_id="whisper-large-v3",
            access_mode=AIAccessMode.BYOK_DIRECT.value,
            credential_ref="byok:groq:stt_groq_default",
            base_url="https://api.groq.com/openai/v1",
            status="configured",
            extra_config_json={"stt_active": True},
        ),
    )

    strategy = ByokDirectStrategy(db_manager=db, credential_store=vault)
    profile, is_shared = await strategy._load_active_stt_profile()
    assert profile is not None
    assert profile.profile_id == "stt_groq_default"
    assert is_shared is False


@pytest.mark.asyncio
async def test_stt_profile_prefers_keyed_gemini_llm_over_active_groq_llm(tmp_path: Path) -> None:
    db = DatabaseManager(str(tmp_path / "stt_pref_2.db"))
    vault = InMemoryCredentialStore()
    vault.set("byok:gemini:llm_gemini_default", "gem-key")
    vault.set("byok:groq:llm_groq_default", "groq-key")

    await _seed_profile(
        db,
        ProviderProfileRecord(
            profile_id="llm_groq_default",
            capability=AICapability.LLM.value,
            provider="groq",
            model_id="openai/gpt-oss-120b",
            access_mode=AIAccessMode.BYOK_DIRECT.value,
            credential_ref="byok:groq:llm_groq_default",
            base_url="https://api.groq.com/openai/v1",
            status="configured",
            extra_config_json={"llm_active": True},
        ),
    )
    await _seed_profile(
        db,
        ProviderProfileRecord(
            profile_id="llm_gemini_default",
            capability=AICapability.LLM.value,
            provider="gemini",
            model_id="gemini-2.5-flash",
            access_mode=AIAccessMode.BYOK_DIRECT.value,
            credential_ref="byok:gemini:llm_gemini_default",
            base_url="https://generativelanguage.googleapis.com/v1beta",
            status="configured",
            extra_config_json={"llm_active": False},
        ),
    )

    strategy = ByokDirectStrategy(db_manager=db, credential_store=vault)
    profile, is_shared = await strategy._load_active_stt_profile()
    assert profile is not None
    assert profile.profile_id == "llm_gemini_default"
    assert is_shared is True


@pytest.mark.asyncio
async def test_stt_profile_respects_gemini_share_opt_out_and_falls_back_to_groq(tmp_path: Path) -> None:
    db = DatabaseManager(str(tmp_path / "stt_pref_3.db"))
    vault = InMemoryCredentialStore()
    vault.set("byok:gemini:llm_gemini_default", "gem-key")
    vault.set("byok:groq:llm_groq_default", "groq-key")

    await _seed_profile(
        db,
        ProviderProfileRecord(
            profile_id="llm_groq_default",
            capability=AICapability.LLM.value,
            provider="groq",
            model_id="openai/gpt-oss-120b",
            access_mode=AIAccessMode.BYOK_DIRECT.value,
            credential_ref="byok:groq:llm_groq_default",
            base_url="https://api.groq.com/openai/v1",
            status="configured",
            extra_config_json={"llm_active": True},
        ),
    )
    await _seed_profile(
        db,
        ProviderProfileRecord(
            profile_id="llm_gemini_default",
            capability=AICapability.LLM.value,
            provider="gemini",
            model_id="gemini-2.5-flash",
            access_mode=AIAccessMode.BYOK_DIRECT.value,
            credential_ref="byok:gemini:llm_gemini_default",
            base_url="https://generativelanguage.googleapis.com/v1beta",
            status="configured",
            extra_config_json={"llm_active": False, "stt_shared_with_gemini": False},
        ),
    )

    strategy = ByokDirectStrategy(db_manager=db, credential_store=vault)
    profile, is_shared = await strategy._load_active_stt_profile()
    assert profile is not None
    assert profile.profile_id == "llm_groq_default"
    assert is_shared is True


@pytest.mark.asyncio
async def test_stt_profile_falls_back_to_groq_when_gemini_has_no_secret(tmp_path: Path) -> None:
    db = DatabaseManager(str(tmp_path / "stt_pref_4.db"))
    vault = InMemoryCredentialStore()
    vault.set("byok:groq:llm_groq_default", "groq-key")

    await _seed_profile(
        db,
        ProviderProfileRecord(
            profile_id="llm_groq_default",
            capability=AICapability.LLM.value,
            provider="groq",
            model_id="openai/gpt-oss-120b",
            access_mode=AIAccessMode.BYOK_DIRECT.value,
            credential_ref="byok:groq:llm_groq_default",
            base_url="https://api.groq.com/openai/v1",
            status="configured",
            extra_config_json={"llm_active": True},
        ),
    )
    await _seed_profile(
        db,
        ProviderProfileRecord(
            profile_id="llm_gemini_default",
            capability=AICapability.LLM.value,
            provider="gemini",
            model_id="gemini-2.5-flash",
            access_mode=AIAccessMode.BYOK_DIRECT.value,
            credential_ref="byok:gemini:llm_gemini_default",
            base_url="https://generativelanguage.googleapis.com/v1beta",
            status="missing",
            extra_config_json={"llm_active": False},
        ),
    )

    strategy = ByokDirectStrategy(db_manager=db, credential_store=vault)
    profile, is_shared = await strategy._load_active_stt_profile()
    assert profile is not None
    assert profile.profile_id == "llm_groq_default"
    assert is_shared is True
