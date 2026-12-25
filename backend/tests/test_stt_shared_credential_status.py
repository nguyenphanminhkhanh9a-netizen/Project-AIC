"""Tests for shared Groq/Gemini LLM key status synchronization on STT profiles."""

from __future__ import annotations

from collections.abc import Iterator
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

from app.core.config import settings
from app.main import create_app
from app.storage.database import DatabaseManager


class _InMemoryCredentialStore:
    def __init__(self) -> None:
        self._secrets: dict[str, str] = {}

    def ensure_available(self) -> None:
        return None

    def set(self, ref: str, value: str) -> None:
        self._secrets[ref] = value

    def get(self, ref: str) -> str | None:
        return self._secrets.get(ref)

    def exists(self, ref: str) -> bool:
        return ref in self._secrets

    def delete(self, ref: str) -> None:
        self._secrets.pop(ref, None)


@pytest.fixture
def isolated_providers_env(
    tmp_path: Path,
) -> Iterator[tuple[TestClient, dict[str, str], _InMemoryCredentialStore]]:
    app = create_app()
    app.state.db_manager = DatabaseManager(str(tmp_path / "providers_test.db"))
    app.state.auto_warmup_onnx_on_boot = False
    store = _InMemoryCredentialStore()
    app.state.credential_store = store
    headers = {"X-AIC-Session-Token": settings.session_token}
    with TestClient(app) as client:
        yield client, headers, store


def test_stt_groq_shares_llm_groq_credential_status(
    isolated_providers_env: tuple[TestClient, dict[str, str], _InMemoryCredentialStore],
) -> None:
    client, headers, _ = isolated_providers_env

    # 1. Configure llm_groq_default with an API key
    res_llm = client.post(
        "/api/v1/providers/profiles",
        headers=headers,
        json={
            "profile_id": "llm_groq_default",
            "capability": "llm",
            "provider": "groq",
            "model_id": "llama-3.3-70b-versatile",
            "access_mode": "byok_direct",
            "api_key": "gsk_test_shared_key",
            "disclosure_accepted": True,
            "extra_config": {},
        },
    )
    assert res_llm.status_code == 200

    # 2. Upsert stt_groq_default with stt_shared_with_groq=True and NO separate key
    res_stt_shared = client.post(
        "/api/v1/providers/profiles",
        headers=headers,
        json={
            "profile_id": "stt_groq_default",
            "capability": "stt",
            "provider": "groq",
            "model_id": "whisper-large-v3-turbo",
            "access_mode": "byok_direct",
            "disclosure_accepted": True,
            "extra_config": {"stt_shared_with_groq": True},
        },
    )
    assert res_stt_shared.status_code == 200
    body_shared = res_stt_shared.json()
    assert body_shared["has_credential"] is True
    assert body_shared["status"] == "configured"

    list_res = client.get("/api/v1/providers/profiles", headers=headers)
    assert list_res.status_code == 200
    stt_listed = next(
        p for p in list_res.json()["profiles"] if p["profile_id"] == "stt_groq_default"
    )
    assert stt_listed["has_credential"] is True
    assert stt_listed["status"] == "configured"

    # 3. Disable sharing -> must report has_credential=False, status="missing"
    res_stt_unshared = client.post(
        "/api/v1/providers/profiles",
        headers=headers,
        json={
            "profile_id": "stt_groq_default",
            "capability": "stt",
            "provider": "groq",
            "model_id": "whisper-large-v3-turbo",
            "access_mode": "byok_direct",
            "disclosure_accepted": True,
            "extra_config": {"stt_shared_with_groq": False},
        },
    )
    assert res_stt_unshared.status_code == 200
    body_unshared = res_stt_unshared.json()
    assert body_unshared["has_credential"] is False
    assert body_unshared["status"] == "missing"

    list_res_2 = client.get("/api/v1/providers/profiles", headers=headers)
    assert list_res_2.status_code == 200
    stt_listed_2 = next(
        p for p in list_res_2.json()["profiles"] if p["profile_id"] == "stt_groq_default"
    )
    assert stt_listed_2["has_credential"] is False
    assert stt_listed_2["status"] == "missing"


def test_stt_groq_preserves_connected_status_and_gemini_shares_key(
    isolated_providers_env: tuple[TestClient, dict[str, str], _InMemoryCredentialStore],
) -> None:
    import sqlite3

    client, headers, _ = isolated_providers_env

    # 1. Seed Groq LLM + shared STT, then mark STT as "connected" in isolated SQLite DB
    assert (
        client.post(
            "/api/v1/providers/profiles",
            headers=headers,
            json={
                "profile_id": "llm_groq_default",
                "capability": "llm",
                "provider": "groq",
                "model_id": "llama-3.3-70b-versatile",
                "access_mode": "byok_direct",
                "api_key": "gsk_keep_connected",
                "disclosure_accepted": True,
                "extra_config": {},
            },
        ).status_code
        == 200
    )
    assert (
        client.post(
            "/api/v1/providers/profiles",
            headers=headers,
            json={
                "profile_id": "stt_groq_default",
                "capability": "stt",
                "provider": "groq",
                "model_id": "whisper-large-v3-turbo",
                "access_mode": "byok_direct",
                "disclosure_accepted": True,
                "extra_config": {"stt_shared_with_groq": True},
            },
        ).status_code
        == 200
    )
    db_path = client.app.state.db_manager.db_path  # type: ignore[attr-defined]
    with sqlite3.connect(db_path) as conn:
        conn.execute(
            "UPDATE provider_profiles SET status = 'connection_failed' WHERE profile_id = 'stt_groq_default'"
        )
        conn.commit()

    res_keep = client.post(
        "/api/v1/providers/profiles",
        headers=headers,
        json={
            "profile_id": "stt_groq_default",
            "capability": "stt",
            "provider": "groq",
            "model_id": "whisper-large-v3",
            "access_mode": "byok_direct",
            "disclosure_accepted": True,
            "extra_config": {"stt_shared_with_groq": True},
        },
    )
    assert res_keep.status_code == 200
    assert res_keep.json()["has_credential"] is True
    assert res_keep.json()["status"] == "connection_failed"

    # 2. Gemini LLM + shared STT Gemini
    assert (
        client.post(
            "/api/v1/providers/profiles",
            headers=headers,
            json={
                "profile_id": "llm_gemini_default",
                "capability": "llm",
                "provider": "gemini",
                "model_id": "gemini-2.5-flash",
                "access_mode": "byok_direct",
                "api_key": "AIza_gemini_shared_test",
                "disclosure_accepted": True,
                "extra_config": {},
            },
        ).status_code
        == 200
    )
    res_gem_shared = client.post(
        "/api/v1/providers/profiles",
        headers=headers,
        json={
            "profile_id": "stt_gemini_default",
            "capability": "stt",
            "provider": "gemini",
            "model_id": "gemini-2.5-flash",
            "access_mode": "byok_direct",
            "disclosure_accepted": True,
            "extra_config": {"stt_shared_with_gemini": True},
        },
    )
    assert res_gem_shared.status_code == 200
    assert res_gem_shared.json()["has_credential"] is True
    assert res_gem_shared.json()["status"] == "configured"

    res_gem_unshared = client.post(
        "/api/v1/providers/profiles",
        headers=headers,
        json={
            "profile_id": "stt_gemini_default",
            "capability": "stt",
            "provider": "gemini",
            "model_id": "gemini-2.5-flash",
            "access_mode": "byok_direct",
            "disclosure_accepted": True,
            "extra_config": {"stt_shared_with_gemini": False},
        },
    )
    assert res_gem_unshared.status_code == 200
    assert res_gem_unshared.json()["has_credential"] is False
    assert res_gem_unshared.json()["status"] == "missing"
