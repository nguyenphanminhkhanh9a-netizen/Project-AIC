"""Offline unit and API tests for M1 Task 1.1:
- Fail-closed OS Credential Vault (`CredentialStore`)
- SQLite V2 `provider_profiles` non-secret persistence
- SSRF base_url guard & ADR-014 access mode enforcement
- Mocked Google Gemini connection probe (`x-goog-api-key` header)
- `/api/v1/providers/*` REST endpoints & zero-secret leakage
- Log redaction filter for API keys at DEBUG level
"""

from __future__ import annotations

import logging
from pathlib import Path

import httpx
import pytest
from fastapi.testclient import TestClient

from app.cli import _SessionTokenRedactionFilter
from app.core.config import settings
from app.core.credential_store import (
    CredentialVaultUnavailableError,
    InMemoryCredentialStore,
    OSKeyringCredentialStore,
    build_byok_credential_ref,
)
from app.domain.contracts import AIAccessMode
from app.main import create_app
from app.pipeline.security.ssrf_guard import SSRFSecurityError
from app.providers.gemini import (
    DEFAULT_GEMINI_BASE_URL,
    probe_gemini_connection,
    validate_provider_base_url,
)
from app.storage.database import DatabaseManager
from app.storage.migrations import run_migrations
from app.storage.repositories import ProviderProfileRecord, ProviderProfileRepository

TEST_FAKE_GEMINI_KEY = "AIzaSyTestFakeKeyDoNotUseInProd1234567890"
TEST_FAKE_SK_KEY = "sk-proj-TestFakeSecretKey1234567890abcdef"


class _FakeWinVaultKeyring:
    """Test double mimicking keyring.backends.Windows.WinVaultKeyring."""

    def __init__(self) -> None:
        self._store: dict[tuple[str, str], str] = {}

    def set_password(self, service: str, username: str, password: str) -> None:
        self._store[(service, username)] = password

    def get_password(self, service: str, username: str) -> str | None:
        return self._store.get((service, username))

    def delete_password(self, service: str, username: str) -> None:
        self._store.pop((service, username), None)


# Dynamically name class `WinVaultKeyring` so MRO check matches Windows Credential Manager
WinVaultKeyring = type("WinVaultKeyring", (_FakeWinVaultKeyring,), {})
PlaintextKeyring = type("PlaintextKeyring", (_FakeWinVaultKeyring,), {})
NullKeyring = type("NullKeyring", (_FakeWinVaultKeyring,), {})
FailKeyring = type("FailKeyring", (_FakeWinVaultKeyring,), {})
OtherSecureKeyring = type("OtherSecureKeyring", (_FakeWinVaultKeyring,), {})


class TestCredentialStoreFailClosed:
    """Verify OSKeyringCredentialStore fail-closed behavior and BYOK namespace isolation."""

    def test_build_byok_credential_ref_isolates_namespace(self) -> None:
        ref = build_byok_credential_ref("gemini", "llm_gemini_default")
        assert ref == "project-aic:byok:gemini:llm_gemini_default"
        assert "gateway" not in ref

        with pytest.raises(ValueError):
            build_byok_credential_ref("Gemini!", "llm_gemini_default")
        with pytest.raises(ValueError):
            build_byok_credential_ref("gemini", "../escape")

    @pytest.mark.parametrize(
        "bad_backend",
        [
            PlaintextKeyring(),
            NullKeyring(),
            FailKeyring(),
        ],
    )
    def test_rejects_insecure_or_plaintext_backends(self, bad_backend: object) -> None:
        store = OSKeyringCredentialStore(backend=bad_backend, platform_name="win32")
        with pytest.raises(CredentialVaultUnavailableError) as exc_info:
            store.set("project-aic:byok:gemini:default", TEST_FAKE_GEMINI_KEY)
        assert exc_info.value.error_code == "credential_vault_unavailable"
        assert TEST_FAKE_GEMINI_KEY not in str(exc_info.value)

    def test_windows_requires_win_vault_keyring(self) -> None:
        store = OSKeyringCredentialStore(backend=OtherSecureKeyring(), platform_name="win32")
        with pytest.raises(CredentialVaultUnavailableError):
            store.ensure_available()

    def test_win_vault_keyring_crud_and_empty_rejection(self) -> None:
        vault = WinVaultKeyring()
        store = OSKeyringCredentialStore(backend=vault, platform_name="win32")
        ref = build_byok_credential_ref("gemini", "llm_gemini_default")

        assert store.exists(ref) is False
        assert store.delete(ref) is False

        with pytest.raises(ValueError):
            store.set(ref, "   ")

        store.set(ref, TEST_FAKE_GEMINI_KEY)
        assert store.exists(ref) is True
        assert store.get(ref) == TEST_FAKE_GEMINI_KEY

        assert store.delete(ref) is True
        assert store.exists(ref) is False
        assert store.get(ref) is None

    def test_in_memory_store_for_tests(self) -> None:
        store = InMemoryCredentialStore()
        ref = build_byok_credential_ref("gemini", "llm_gemini_default")
        assert store.exists(ref) is False
        store.set(ref, TEST_FAKE_GEMINI_KEY)
        assert store.get(ref) == TEST_FAKE_GEMINI_KEY
        assert store.delete(ref) is True
        assert store.exists(ref) is False


class TestProviderProfileRepositoryAndZeroSecretInSqlite:
    """Verify V2 migration, CRUD, and that raw secrets never touch SQLite."""

    async def test_repository_upsert_and_no_secret_in_db_file(self, tmp_path: Path) -> None:
        db_file = tmp_path / "providers_test.db"
        db = DatabaseManager(db_path=str(db_file))
        store = InMemoryCredentialStore()
        ref = build_byok_credential_ref("gemini", "llm_gemini_default")
        store.set(ref, TEST_FAKE_GEMINI_KEY)

        async with db.get_connection() as conn:
            version = await run_migrations(conn)
            assert version >= 2

            repo = ProviderProfileRepository(conn)
            saved = await repo.upsert(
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
            assert saved.profile_id == "llm_gemini_default"
            assert saved.disclosure_accepted is True

            by_cap = await repo.list_by_capability("llm")
            assert len(by_cap) == 1
            assert by_cap[0].credential_ref == ref

            updated = await repo.update_status("llm_gemini_default", "missing")
            assert updated is not None
            assert updated.status == "missing"

        raw_db_bytes = db_file.read_bytes()
        assert TEST_FAKE_GEMINI_KEY.encode("utf-8") not in raw_db_bytes


class TestSSRFGuardAndGeminiProbe:
    """Verify SSRF base_url checks and offline mocked Gemini connection probe."""

    @pytest.mark.parametrize(
        "bad_url",
        [
            "http://generativelanguage.googleapis.com",
            "https://127.0.0.1",
            "https://169.254.169.254",
            "https://10.0.0.1",
            "https://localhost",
            "https://user:pass@generativelanguage.googleapis.com",
            "https://generativelanguage.googleapis.com?key=abc",
        ],
    )
    def test_ssrf_rejects_unsafe_urls(self, bad_url: str) -> None:
        with pytest.raises(SSRFSecurityError):
            validate_provider_base_url(bad_url, AIAccessMode.BYOK_DIRECT, resolve_dns=False)

    def test_ssrf_allows_official_gemini_https(self) -> None:
        normalized = validate_provider_base_url(
            "https://generativelanguage.googleapis.com/",
            AIAccessMode.BYOK_DIRECT,
            resolve_dns=False,
        )
        assert normalized == DEFAULT_GEMINI_BASE_URL

    async def test_probe_uses_header_never_query_param_and_handles_200(self) -> None:
        captured_headers: dict[str, str] = {}
        captured_url: list[str] = []

        def handler(request: httpx.Request) -> httpx.Response:
            captured_url.append(str(request.url))
            captured_headers.update(dict(request.headers))
            return httpx.Response(
                200,
                json={"models": [{"name": "models/gemini-2.5-flash"}]},
            )

        result = await probe_gemini_connection(
            TEST_FAKE_GEMINI_KEY,
            transport=httpx.MockTransport(handler),
        )
        assert result.ok is True
        assert result.status == "configured"
        assert result.error_code is None
        assert "gemini-2.5-flash" in result.available_models
        assert captured_headers.get("x-goog-api-key") == TEST_FAKE_GEMINI_KEY
        assert "?key=" not in captured_url[0]
        assert TEST_FAKE_GEMINI_KEY not in captured_url[0]

    @pytest.mark.parametrize(
        ("status_code", "expected_status", "expected_error"),
        [
            (401, "needs_reauth", "invalid_api_key"),
            (403, "needs_reauth", "invalid_api_key"),
            (429, "connection_failed", "quota_exceeded"),
        ],
    )
    async def test_probe_maps_http_errors_without_leaking_key(
        self,
        status_code: int,
        expected_status: str,
        expected_error: str,
    ) -> None:
        def handler(_request: httpx.Request) -> httpx.Response:
            return httpx.Response(status_code, json={"error": {"message": "denied"}})

        result = await probe_gemini_connection(
            TEST_FAKE_GEMINI_KEY,
            transport=httpx.MockTransport(handler),
        )
        assert result.ok is False
        assert result.status == expected_status
        assert result.error_code == expected_error
        assert TEST_FAKE_GEMINI_KEY not in result.message

    async def test_probe_handles_network_timeout(self) -> None:
        def handler(request: httpx.Request) -> httpx.Response:
            raise httpx.ConnectTimeout("timed out", request=request)

        result = await probe_gemini_connection(
            TEST_FAKE_GEMINI_KEY,
            transport=httpx.MockTransport(handler),
        )
        assert result.ok is False
        assert result.status == "connection_failed"
        assert result.error_code == "network_error"
        assert TEST_FAKE_GEMINI_KEY not in result.message

    async def test_probe_filters_generate_content_models_and_caps_at_50(self) -> None:
        raw_models = [
            {
                "name": "models/text-embedding-004",
                "supportedGenerationMethods": ["embedContent"],
            },
            {
                "name": "models/aqa",
                "supportedGenerationMethods": ["generateAnswer"],
            },
        ]
        for idx in range(55):
            raw_models.append(
                {
                    "name": f"models/gemini-2.5-test-{idx:02d}",
                    "supportedGenerationMethods": ["generateContent", "countTokens"],
                }
            )

        def handler(_request: httpx.Request) -> httpx.Response:
            return httpx.Response(200, json={"models": raw_models})

        result = await probe_gemini_connection(
            TEST_FAKE_GEMINI_KEY,
            transport=httpx.MockTransport(handler),
        )
        assert result.ok is True
        assert "text-embedding-004" not in result.available_models
        assert "aqa" not in result.available_models
        assert len(result.available_models) == 50
        assert result.available_models[0] == "gemini-2.5-test-00"


class TestProvidersRestAPI:
    """Integration tests for /api/v1/providers/* using isolated DB and InMemoryCredentialStore."""

    def _build_test_client(
        self,
        tmp_path: Path,
        *,
        probe_status: int = 200,
        vault_store: object | None = None,
    ) -> tuple[TestClient, DatabaseManager, object]:
        test_app = create_app()
        db = DatabaseManager(db_path=str(tmp_path / "api_test.db"))
        store = vault_store if vault_store is not None else InMemoryCredentialStore()

        def handler(_request: httpx.Request) -> httpx.Response:
            if probe_status == 200:
                return httpx.Response(200, json={"models": [{"name": "models/gemini-2.5-flash"}]})
            return httpx.Response(probe_status, json={"error": {"message": "unauthorized"}})

        test_app.state.db_manager = db
        test_app.state.credential_store = store
        test_app.state.gemini_probe_transport = httpx.MockTransport(handler)
        test_app.state.resolve_provider_dns = False
        return TestClient(test_app), db, store

    def test_providers_endpoints_require_session_token(self, tmp_path: Path) -> None:
        client, _, _ = self._build_test_client(tmp_path)
        with client:
            assert client.get("/api/v1/providers/profiles").status_code == 401
            assert (
                client.post(
                    "/api/v1/providers/profiles",
                    json={"profile_id": "llm_gemini_default"},
                ).status_code
                == 401
            )

    def test_get_profiles_returns_three_access_modes(self, tmp_path: Path) -> None:
        client, _, _ = self._build_test_client(tmp_path)
        headers = {"X-AIC-Session-Token": settings.session_token}
        with client:
            res = client.get("/api/v1/providers/profiles", headers=headers)
            assert res.status_code == 200
            data = res.json()
            assert data["vault_available"] is True
            modes = {item["mode"]: item["status"] for item in data["access_modes"]}
            assert modes == {
                "byok_direct": "available",
                "local": "opt_in_planned",
                "managed_gateway": "disabled",
            }

    def test_rejects_managed_gateway_local_and_missing_disclosure(self, tmp_path: Path) -> None:
        client, _, _ = self._build_test_client(tmp_path)
        headers = {"X-AIC-Session-Token": settings.session_token}
        with client:
            res_gw = client.post(
                "/api/v1/providers/profiles",
                headers=headers,
                json={"access_mode": "managed_gateway"},
            )
            assert res_gw.status_code == 400
            assert res_gw.json()["detail"]["error"] == "managed_gateway_disabled"

            res_local = client.post(
                "/api/v1/providers/profiles",
                headers=headers,
                json={"access_mode": "local"},
            )
            assert res_local.status_code == 400
            assert res_local.json()["detail"]["error"] == "local_mode_not_yet_available"

            res_disc = client.post(
                "/api/v1/providers/profiles",
                headers=headers,
                json={
                    "access_mode": "byok_direct",
                    "disclosure_accepted": False,
                    "api_key": TEST_FAKE_GEMINI_KEY,
                },
            )
            assert res_disc.status_code == 400
            assert res_disc.json()["detail"]["error"] == "disclosure_not_accepted"

    def test_fail_closed_503_when_vault_unavailable(self, tmp_path: Path) -> None:
        bad_store = OSKeyringCredentialStore(backend=PlaintextKeyring(), platform_name="win32")
        client, _, _ = self._build_test_client(tmp_path, vault_store=bad_store)
        headers = {"X-AIC-Session-Token": settings.session_token}
        with client:
            res_get = client.get("/api/v1/providers/profiles", headers=headers)
            assert res_get.status_code == 200
            assert res_get.json()["vault_available"] is False

            res_post = client.post(
                "/api/v1/providers/profiles",
                headers=headers,
                json={
                    "disclosure_accepted": True,
                    "api_key": TEST_FAKE_GEMINI_KEY,
                },
            )
            assert res_post.status_code == 503
            assert res_post.json()["detail"]["error"] == "credential_vault_unavailable"

    def test_full_save_probe_and_delete_without_secret_leak(self, tmp_path: Path) -> None:
        client, db, store = self._build_test_client(tmp_path, probe_status=200)
        headers = {"X-AIC-Session-Token": settings.session_token}
        with client:
            save_res = client.post(
                "/api/v1/providers/profiles",
                headers=headers,
                json={
                    "profile_id": "llm_gemini_default",
                    "capability": "llm",
                    "provider": "gemini",
                    "model_id": "gemini-2.5-flash",
                    "access_mode": "byok_direct",
                    "disclosure_accepted": True,
                    "api_key": TEST_FAKE_GEMINI_KEY,
                },
            )
            assert save_res.status_code == 200
            assert save_res.json()["has_credential"] is True
            assert TEST_FAKE_GEMINI_KEY not in save_res.text

            test_res = client.post(
                "/api/v1/providers/profiles/llm_gemini_default/test",
                headers=headers,
            )
            assert test_res.status_code == 200
            body = test_res.json()
            assert body["probe"]["ok"] is True
            assert body["profile"]["status"] == "configured"
            assert TEST_FAKE_GEMINI_KEY not in test_res.text

            del_res = client.delete(
                "/api/v1/providers/profiles/llm_gemini_default/credential",
                headers=headers,
            )
            assert del_res.status_code == 200
            assert del_res.json()["has_credential"] is False
            assert del_res.json()["status"] == "missing"

            assert isinstance(store, InMemoryCredentialStore)
            assert store.exists("project-aic:byok:gemini:llm_gemini_default") is False

            # Probing after deletion fails explicitly with no silent fallback
            after_del_test = client.post(
                "/api/v1/providers/profiles/llm_gemini_default/test",
                headers=headers,
            )
            assert after_del_test.status_code == 400
            assert after_del_test.json()["detail"]["error"] == "credential_missing"

        raw_db_bytes = Path(db.db_path).read_bytes()
        assert TEST_FAKE_GEMINI_KEY.encode("utf-8") not in raw_db_bytes

    def test_accepts_custom_model_id_and_allows_model_switch_without_reentering_key(
        self, tmp_path: Path
    ) -> None:
        client, _, _ = self._build_test_client(tmp_path, probe_status=200)
        headers = {"X-AIC-Session-Token": settings.session_token}
        with client:
            bad_model = client.post(
                "/api/v1/providers/profiles",
                headers=headers,
                json={
                    "model_id": "bad/model?inject",
                    "disclosure_accepted": True,
                    "api_key": TEST_FAKE_GEMINI_KEY,
                },
            )
            assert bad_model.status_code == 400
            assert bad_model.json()["detail"]["error"] == "invalid_model_id"

            initial = client.post(
                "/api/v1/providers/profiles",
                headers=headers,
                json={
                    "profile_id": "llm_gemini_default",
                    "model_id": "gemini-2.5-flash",
                    "disclosure_accepted": True,
                    "api_key": TEST_FAKE_GEMINI_KEY,
                },
            )
            assert initial.status_code == 200
            assert initial.json()["has_credential"] is True

            switched = client.post(
                "/api/v1/providers/profiles",
                headers=headers,
                json={
                    "profile_id": "llm_gemini_default",
                    "model_id": "gemini-2.0-flash-exp",
                },
            )
            assert switched.status_code == 200
            body = switched.json()
            assert body["model_id"] == "gemini-2.0-flash-exp"
            assert body["has_credential"] is True
            assert body["disclosure_accepted"] is True
            assert TEST_FAKE_GEMINI_KEY not in switched.text


class TestApiKeyLogRedaction:
    """Verify _SessionTokenRedactionFilter masks x-goog-api-key and raw API key patterns."""

    def test_redacts_api_keys_at_debug_level(self) -> None:
        filt = _SessionTokenRedactionFilter(session_token="session-secret-token")
        record = logging.LogRecord(
            name="httpx",
            level=logging.DEBUG,
            pathname=__file__,
            lineno=1,
            msg=(
                "x-goog-api-key: %s | ('x-goog-api-key', '%s') | "
                "?key=%s | {\"api_key\": \"%s\"} | raw=%s"
            ),
            args=(
                TEST_FAKE_GEMINI_KEY,
                TEST_FAKE_GEMINI_KEY,
                TEST_FAKE_GEMINI_KEY,
                TEST_FAKE_SK_KEY,
                TEST_FAKE_SK_KEY,
            ),
            exc_info=None,
        )
        record.exc_text = f"Header x-goog-api-key: {TEST_FAKE_GEMINI_KEY}"

        assert filt.filter(record) is True
        rendered = record.getMessage()
        assert TEST_FAKE_GEMINI_KEY not in rendered
        assert TEST_FAKE_SK_KEY not in rendered
        assert TEST_FAKE_GEMINI_KEY not in record.exc_text
