"""Release security, privacy hardening, packaging, and governance tests (M6 Task 6.2 / R3).

100% offline, deterministic, fail-closed verification suite covering:
1. All protected `/api/v1/*` HTTP routes and WebSocket `/api/v1/ws/conversations/{id}` auth.
2. Production CSP, NSIS currentUser packaging metadata, and Tauri least-privilege capabilities.
3. Zero real secrets/API keys across production/config/docs and CharacterPackLoader SHA-256 checks.
4. Proactive strict opt-in default (`enabled=False`) and Memory export fail-closed sensitivity guard.
5. GitHub Actions 40-hex commit SHA pinning and release workflow trigger restrictions.
"""

from __future__ import annotations

import json
import re
import shutil
from datetime import UTC, datetime
from pathlib import Path
from typing import Any
from urllib.parse import urlparse

import pytest
import yaml
from fastapi.routing import APIWebSocketRoute, _IncludedRouter
from fastapi.testclient import TestClient
from starlette.websockets import WebSocketDisconnect

from app.core import config as app_config
from app.core.config import Settings, settings
from app.core.security import verify_session_token
from app.domain.events import EventType
from app.main import app, create_app
from app.proactive.policy_engine import ProactivePolicyEngine
from app.proactive.service import ProactiveService
from app.storage.character_pack import CharacterPackLoader
from app.storage.database import DatabaseManager
from app.storage.migrations import run_migrations
from app.storage.repositories import (
    MemoryChangeLogRecord,
    MemoryChangeLogRepository,
    MemoryRecord,
    MemoryRepository,
)

BACKEND_DIR = Path(__file__).resolve().parents[1]
REPO_ROOT = BACKEND_DIR.parent
TAURI_CONF_PATH = REPO_ROOT / "apps" / "desktop" / "src-tauri" / "tauri.conf.json"
TAURI_CAPABILITIES_PATH = (
    REPO_ROOT / "apps" / "desktop" / "src-tauri" / "capabilities" / "default.json"
)
CHARACTERS_DIR = BACKEND_DIR / "app" / "resources" / "characters"
CI_WORKFLOW_PATH = REPO_ROOT / ".github" / "workflows" / "ci.yml"
RELEASE_WORKFLOW_PATH = REPO_ROOT / ".github" / "workflows" / "release-windows.yml"

_PATH_PARAM_REPLACEMENTS: dict[str, str] = {
    "{character_id}": "miku_nakano",
    "{asset_id}": "idle_neutral",
    "{conversation_id}": "release-probe-conv",
    "{log_id}": "release-probe-log",
    "{memory_id}": "release-probe-memory",
    "{reminder_id}": "release-probe-reminder",
    "{profile_id}": "release-probe-profile",
    "{audio_id}": "release-probe-audio",
    "{song_id}": "release-probe-song",
    "{scene_id}": "release-probe-scene",
    "{track_id}": "builtin_rain_lofi_pad",
}

_SENSITIVE_RESPONSE_KEYS = frozenset(
    {"session_token", "api_key", "apikey", "secret", "password", "private_key", "credential"}
)

_BINARY_SUFFIXES = frozenset(
    {
        ".png",
        ".webp",
        ".jpg",
        ".jpeg",
        ".ico",
        ".pyc",
        ".npy",
        ".onnx",
        ".exe",
        ".dll",
        ".mp4",
        ".webm",
        ".ogg",
    }
)

_ALLOWED_SECRET_PLACEHOLDERS = (
    "replace-with-ephemeral-local-token",
    "your-api-key",
    "your_api_key",
    "<64-char-lowercase-hex>",
)

_SECRET_PATTERNS: tuple[tuple[str, re.Pattern[str]], ...] = (
    ("google_api_key", re.compile(r"AIza[0-9A-Za-z_-]{10,}")),
    ("openai_proj_key", re.compile(r"\bsk-proj-[0-9A-Za-z_-]{8,}")),
    ("anthropic_key", re.compile(r"\bsk-ant-[0-9A-Za-z_-]{8,}")),
    ("github_classic_pat", re.compile(r"\b(?:ghp|gho|ghu|ghs|ghr)_[0-9A-Za-z]{10,}")),
    ("github_fine_grained_pat", re.compile(r"\bgithub_pat_[0-9A-Za-z_]{10,}")),
    (
        "hardcoded_session_token",
        re.compile(r"""AIC_SESSION_TOKEN\s*[:=]\s*["']?[A-Za-z0-9._-]{8,}"""),
    ),
)

_SHA256_HEX_RE = re.compile(r"^[0-9a-f]{64}$")
_ACTION_SHA_PIN_RE = re.compile(r"^[^@\s]+@[0-9a-f]{40}$")


def _substitute_path_params(path: str) -> str:
    resolved = path
    for placeholder, replacement in _PATH_PARAM_REPLACEMENTS.items():
        resolved = resolved.replace(placeholder, replacement)
    assert "{" not in resolved and "}" not in resolved, f"Unhandled path param in {path}"
    return resolved


def _build_isolated_app(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> tuple[Any, DatabaseManager]:
    db = DatabaseManager(db_path=str(tmp_path / "release_hardening.db"))
    custom_dir = tmp_path / "custom_characters"
    monkeypatch.setattr(app_config.settings, "custom_characters_dir", str(custom_dir))
    isolated_app = create_app()
    isolated_app.state.db_manager = db
    return isolated_app, db


def _parse_csp_directives(csp: str) -> dict[str, list[str]]:
    directives: dict[str, list[str]] = {}
    for raw_part in csp.split(";"):
        part = raw_part.strip()
        if not part:
            continue
        tokens = part.split()
        name = tokens[0].lower()
        assert name not in directives, f"Duplicate CSP directive: {name}"
        directives[name] = tokens[1:]
    return directives


def _assert_no_secret_keys_in_json(obj: Any) -> None:
    if isinstance(obj, dict):
        for key, value in obj.items():
            assert str(key).lower() not in _SENSITIVE_RESPONSE_KEYS
            _assert_no_secret_keys_in_json(value)
    elif isinstance(obj, list):
        for item in obj:
            _assert_no_secret_keys_in_json(item)


def _collect_workflow_uses(node: Any) -> list[str]:
    uses_refs: list[str] = []
    if isinstance(node, dict):
        for key, value in node.items():
            if key == "uses" and isinstance(value, str):
                uses_refs.append(value.strip())
            else:
                uses_refs.extend(_collect_workflow_uses(value))
    elif isinstance(node, list):
        for item in node:
            uses_refs.extend(_collect_workflow_uses(item))
    return uses_refs


class TestReleaseApiAndWebSocketAuth:
    """Verify every `/api/v1/*` route (except minimal health) and WebSocket enforces session auth."""

    def test_route_inventory_and_dependency_coverage(self) -> None:
        openapi_paths = app.openapi()["paths"]
        assert len(openapi_paths) == 65
        assert "/api/v1/health" in openapi_paths

        included_routers = [r for r in app.routes if isinstance(r, _IncludedRouter)]
        assert len(included_routers) == 1

        all_contexts = list(included_routers[0].effective_route_contexts())
        http_contexts = [
            ctx for ctx in all_contexts if ctx.methods and ctx.dependant is not None
        ]
        ws_contexts = [
            ctx for ctx in all_contexts if not ctx.methods and ctx.dependant is None
        ]

        assert len(http_contexts) == 81
        assert len(ws_contexts) == 2
        ws_paths: set[str] = set()
        for ws_ctx in ws_contexts:
            assert isinstance(ws_ctx.starlette_route, APIWebSocketRoute)
            ws_paths.add(ws_ctx.starlette_route.path)
        assert ws_paths == {
            "/api/v1/ws/conversations/{conversation_id}",
            "/api/v1/ws/voice-stream",
        }

        discovered_pairs: set[tuple[str, str]] = set()
        for ctx in http_contexts:
            assert ctx.dependant is not None
            dep_calls = [dep.call for dep in ctx.dependant.dependencies]
            for method in sorted(ctx.methods):
                pair = (method.upper(), ctx.path)
                discovered_pairs.add(pair)
                if pair == ("GET", "/api/v1/health"):
                    assert verify_session_token not in dep_calls
                else:
                    assert verify_session_token in dep_calls, (
                        f"Protected route {method} {ctx.path} is missing verify_session_token"
                    )

        # Cross-check OpenAPI path/method set matches router effective contexts 1:1
        openapi_pairs: set[tuple[str, str]] = set()
        for path, ops in openapi_paths.items():
            for method in ops:
                openapi_pairs.add((method.upper(), path))
        assert discovered_pairs == openapi_pairs

    def test_all_protected_http_routes_return_401_without_or_with_invalid_token(
        self, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        isolated_app, _ = _build_isolated_app(tmp_path, monkeypatch)
        included_routers = [r for r in isolated_app.routes if isinstance(r, _IncludedRouter)]
        http_contexts = [
            ctx
            for ctx in included_routers[0].effective_route_contexts()
            if ctx.methods and ctx.dependant is not None
        ]

        checked_count = 0
        with TestClient(isolated_app) as client:
            for ctx in http_contexts:
                target_path = _substitute_path_params(ctx.path)
                for method in sorted(ctx.methods):
                    if (method.upper(), ctx.path) == ("GET", "/api/v1/health"):
                        continue

                    missing_resp = client.request(method, target_path)
                    assert missing_resp.status_code == 401, (
                        f"{method} {ctx.path} returned {missing_resp.status_code} without token"
                    )
                    assert missing_resp.json()["detail"]["error"] == "missing_session_token"

                    invalid_resp = client.request(
                        method,
                        target_path,
                        headers={"X-AIC-Session-Token": "invalid-release-probe-token"},
                    )
                    assert invalid_resp.status_code == 401, (
                        f"{method} {ctx.path} returned {invalid_resp.status_code} with invalid token"
                    )
                    assert invalid_resp.json()["detail"]["error"] == "invalid_session_token"
                    checked_count += 1

        assert checked_count == 80

    def test_public_health_endpoint_returns_200_without_auth_and_leaks_no_secrets(
        self, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        isolated_app, _ = _build_isolated_app(tmp_path, monkeypatch)
        with TestClient(isolated_app) as client:
            response = client.get("/api/v1/health")

        assert response.status_code == 200
        body = response.json()
        assert body["status"] == "healthy"
        assert body["version"] == settings.version
        assert settings.session_token not in response.text
        _assert_no_secret_keys_in_json(body)

    def test_websocket_rejects_unauthenticated_query_token_and_bad_origin_with_1008(
        self, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        isolated_app, _ = _build_isolated_app(tmp_path, monkeypatch)
        ws_path = "/api/v1/ws/conversations/release-probe"

        with TestClient(isolated_app) as client:
            # 1. Invalid header token -> 1008
            with (
                pytest.raises(WebSocketDisconnect) as invalid_hdr_exc,
                client.websocket_connect(
                    ws_path,
                    headers={"X-AIC-Session-Token": "invalid-release-probe-token"},
                ),
            ):
                pass
            assert invalid_hdr_exc.value.code == 1008

            # 2. Query-string auth -> 1008 (even if valid header is also provided)
            with (
                pytest.raises(WebSocketDisconnect) as query_exc,
                client.websocket_connect(
                    f"{ws_path}?token={settings.session_token}",
                    headers={"X-AIC-Session-Token": settings.session_token},
                ),
            ):
                pass
            assert query_exc.value.code == 1008

            # 3. Disallowed Origin -> 1008 (even with valid session token)
            with (
                pytest.raises(WebSocketDisconnect) as origin_exc,
                client.websocket_connect(
                    ws_path,
                    headers={
                        "X-AIC-Session-Token": settings.session_token,
                        "Origin": "https://evil.example",
                    },
                ),
            ):
                pass
            assert origin_exc.value.code == 1008

            # 4. Missing header + invalid first-frame auth -> 1008
            with client.websocket_connect(ws_path) as ws:
                ws.send_json({"type": "auth", "token": "wrong-first-frame-token"})
                err = ws.receive_json()
                assert err["type"] == EventType.ERROR.value
                assert err["payload"]["code"] == "invalid_session_token"
                with pytest.raises(WebSocketDisconnect) as ff_exc:
                    ws.receive_json()
                assert ff_exc.value.code == 1008


class TestTauriPackagingAndSecurityConfig:
    """Verify production CSP, NSIS currentUser metadata, and least-privilege Tauri capabilities."""

    def test_tauri_csp_enforces_self_blob_media_and_loopback_connect_only(self) -> None:
        conf = json.loads(TAURI_CONF_PATH.read_text(encoding="utf-8"))
        csp_raw = conf["app"]["security"]["csp"]
        assert isinstance(csp_raw, str) and csp_raw.strip()

        assert "'unsafe-eval'" not in csp_raw
        assert "http://*" not in csp_raw
        assert "https://*" not in csp_raw

        directives = _parse_csp_directives(csp_raw)
        for name, values in directives.items():
            assert "*" not in values, f"Wildcard '*' is forbidden in CSP directive '{name}'"

        assert directives.get("default-src") == ["'self'"]

        media_src = directives.get("media-src", [])
        assert "'self'" in media_src
        assert "blob:" in media_src

        connect_src = directives.get("connect-src", [])
        assert "'self'" in connect_src
        loopback_origins = [tok for tok in connect_src if tok != "'self'"]
        assert len(loopback_origins) >= 2
        for origin in loopback_origins:
            parsed = urlparse(origin)
            assert parsed.scheme in {"http", "ws"}, f"Unexpected connect-src scheme: {origin}"
            assert parsed.hostname in {"127.0.0.1", "localhost"}, (
                f"Non-loopback host in connect-src: {origin}"
            )

    def test_tauri_bundle_and_nsis_current_user_metadata(self) -> None:
        conf = json.loads(TAURI_CONF_PATH.read_text(encoding="utf-8"))
        bundle = conf["bundle"]

        assert bundle["active"] is True
        assert isinstance(bundle.get("shortDescription"), str) and bundle["shortDescription"].strip()
        assert isinstance(bundle.get("longDescription"), str) and bundle["longDescription"].strip()
        assert isinstance(bundle.get("category"), str) and bundle["category"].strip()

        nsis = bundle["windows"]["nsis"]
        assert nsis["installMode"] == "currentUser"
        languages = nsis["languages"]
        assert "English" in languages
        assert "Vietnamese" in languages

    def test_tauri_capabilities_follow_least_privilege(self) -> None:
        caps = json.loads(TAURI_CAPABILITIES_PATH.read_text(encoding="utf-8"))
        assert caps["windows"] == ["main", "overlay", "overlay-dismiss"]

        permissions = caps["permissions"]
        assert permissions == [
            "core:default",
            "core:window:allow-start-dragging",
            "core:window:allow-minimize",
            "core:window:allow-toggle-maximize",
            "core:window:allow-close",
            "core:window:allow-is-maximized",
        ]

        forbidden_prefixes = ("fs:", "shell:", "http:", "dialog:", "process:", "devtools")
        for perm in permissions:
            perm_lower = str(perm).lower()
            assert not perm_lower.startswith(forbidden_prefixes), (
                f"Over-privileged permission detected: {perm}"
            )
            assert "allow-all" not in perm_lower


class TestZeroSecretsAndCharacterPackIntegrity:
    """Verify no real secrets/API keys exist in repo/config and character packs pass SHA-256."""

    def test_no_real_secrets_or_api_keys_in_scoped_repo_files_or_default_config(self) -> None:
        default_settings = Settings()
        assert len(default_settings.session_token) >= 16
        assert default_settings.host in {"127.0.0.1", "localhost", "::1"}

        scan_roots = [
            REPO_ROOT / "backend" / "app",
            REPO_ROOT / "apps" / "desktop" / "src",
            REPO_ROOT / "apps" / "desktop" / "src-tauri" / "src",
            REPO_ROOT / "backend" / ".env.example",
            REPO_ROOT / "scripts",
            REPO_ROOT / "docs",
            REPO_ROOT / "README.md",
        ]

        findings: list[str] = []
        for target in scan_roots:
            assert target.exists(), f"Expected scan target does not exist: {target}"
            candidate_files = (
                [target]
                if target.is_file()
                else [
                    p
                    for p in target.rglob("*")
                    if p.is_file()
                    and "__tests__" not in p.parts
                    and "__pycache__" not in p.parts
                    and p.suffix.lower() not in _BINARY_SUFFIXES
                ]
            )
            for file_path in candidate_files:
                text = file_path.read_text(encoding="utf-8", errors="ignore")
                for label, pattern in _SECRET_PATTERNS:
                    for match in pattern.finditer(text):
                        snippet = match.group(0)
                        if any(ph in snippet for ph in _ALLOWED_SECRET_PLACEHOLDERS):
                            continue
                        rel = file_path.relative_to(REPO_ROOT)
                        findings.append(f"{label} in {rel}: {snippet[:24]}...")

        assert not findings, f"Potential hardcoded secret(s) detected: {findings}"

    def test_character_packs_discovered_verified_and_tamper_detected(self, tmp_path: Path) -> None:
        packs = CharacterPackLoader.discover_character_packs(CHARACTERS_DIR)
        assert {"miku_nakano", "sora_kurosaki"}.issubset(packs.keys())

        for char_id in ("miku_nakano", "sora_kurosaki"):
            pack_dir = packs[char_id]
            manifest = CharacterPackLoader.load_manifest(pack_dir, verify_files=True)
            assert manifest.character_id == char_id
            assert len(manifest.assets) >= 5

            for asset in manifest.assets:
                resolved = CharacterPackLoader.safe_resolve_path(pack_dir, asset.path)
                assert CharacterPackLoader.validate_image_file(resolved) is True
                digest = CharacterPackLoader.compute_file_sha256(resolved)
                assert _SHA256_HEX_RE.fullmatch(digest)
                if asset.sha256 is not None:
                    assert digest == asset.sha256

        # Tampering an asset in a pack with declared sha256 must fail closed
        sora_copy = tmp_path / "sora_kurosaki"
        shutil.copytree(packs["sora_kurosaki"], sora_copy)
        sora_manifest = CharacterPackLoader.load_manifest(sora_copy, verify_files=True)
        sha_asset = next(a for a in sora_manifest.assets if a.sha256 is not None)
        tampered_file = CharacterPackLoader.safe_resolve_path(sora_copy, sha_asset.path)
        tampered_file.write_bytes(tampered_file.read_bytes() + b"\x00tamper")

        with pytest.raises(ValueError, match="SHA-256"):
            CharacterPackLoader.load_manifest(sora_copy, verify_files=True)


class TestProactiveOptInAndMemoryExportGuard:
    """Verify proactive defaults to disabled (opt-in) and memory export blocks sensitive items."""

    async def test_proactive_defaults_to_disabled_and_policy_drops_global_disabled(
        self, tmp_path: Path
    ) -> None:
        db = DatabaseManager(db_path=str(tmp_path / "proactive_optin.db"))
        service = ProactiveService(db_manager=db)
        engine = ProactivePolicyEngine()
        now = datetime(2026, 6, 1, 14, 0, tzinfo=UTC)

        for char_id in ("miku_nakano", "sora_kurosaki"):
            rule = await service.get_settings(char_id)
            assert rule.enabled is False
            assert rule.inactivity_enabled is False
            assert rule.reminders_enabled is False
            assert rule.bedtime_enabled is False

            for trigger in ("inactivity", "reminder", "bedtime"):
                decision = engine.evaluate(rule=rule, trigger_type=trigger, now=now)
                assert decision.allowed is False
                assert decision.decision == "dropped"
                assert decision.reason_code == "global_disabled"

    async def test_memory_export_allows_benign_and_fails_closed_on_sensitive_items(
        self, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        isolated_app, db = _build_isolated_app(tmp_path, monkeypatch)
        headers = {"X-AIC-Session-Token": settings.session_token}

        # 1. Benign memory exports cleanly without token echo
        async with db.get_connection() as conn:
            await run_migrations(conn)
            await MemoryRepository(conn).create(
                MemoryRecord(
                    id="benign-mem-1",
                    character_id="miku_nakano",
                    memory_type="preference",
                    memory_key="favorite_tea",
                    content="Mình thích uống trà xanh buổi sáng",
                    status="active",
                    sensitivity="non_sensitive",
                )
            )

        with TestClient(isolated_app) as client:
            ok_resp = client.get(
                "/api/v1/memories/export?character_id=miku_nakano",
                headers=headers,
            )
            assert ok_resp.status_code == 200
            ok_data = ok_resp.json()
            assert len(ok_data["memories"]) == 1
            assert settings.session_token not in ok_resp.text

        # 2. Sensitive memory values injected into DB fail closed (HTTP 500, zero echo)
        sensitive_cases = [
            ("api_key_case", "AIzaSyFakeReleaseHardeningTestKey998877"),
            ("session_tok_case", f"token={settings.session_token}"),
            ("password_case", "my password is CorrectHorseBatteryStaple"),
            ("card_case", "4111 1111 1111 1111"),
            ("national_id_case", "CCCD 079099001234"),
            ("banking_case", "DE89370400440532013000"),
            ("sensitive_trait_case", "user religion is confidential"),
        ]

        for idx, (case_name, sensitive_text) in enumerate(sensitive_cases):
            case_db_path = tmp_path / f"export_fail_{idx}.db"
            case_db = DatabaseManager(db_path=str(case_db_path))
            isolated_app.state.db_manager = case_db
            async with case_db.get_connection() as conn:
                await run_migrations(conn)
                await MemoryRepository(conn).create(
                    MemoryRecord(
                        id=f"sens-{idx}",
                        character_id="miku_nakano",
                        memory_type="fact",
                        memory_key=case_name,
                        content=sensitive_text,
                        status="active",
                        sensitivity="non_sensitive",
                    )
                )

            with TestClient(isolated_app) as client:
                blocked_resp = client.get(
                    "/api/v1/memories/export?character_id=miku_nakano",
                    headers=headers,
                )
            assert blocked_resp.status_code == 500, f"{case_name} was not blocked on export"
            assert blocked_resp.json()["detail"]["error"] == "export_sensitivity_violation"
            assert sensitive_text not in blocked_resp.text
            assert settings.session_token not in blocked_resp.text

        # 3. Sensitive export field names (`api_key`, `session_token`, `password`) also fail closed
        for idx, sensitive_key in enumerate(("api_key", "session_token", "password")):
            key_db = DatabaseManager(db_path=str(tmp_path / f"key_field_{idx}.db"))
            isolated_app.state.db_manager = key_db
            async with key_db.get_connection() as conn:
                await run_migrations(conn)
                mem_id = f"benign-mem-{idx}"
                await MemoryRepository(conn).create(
                    MemoryRecord(
                        id=mem_id,
                        character_id="miku_nakano",
                        memory_type="fact",
                        memory_key="benign_key",
                        content="benign placeholder text",
                        status="active",
                        sensitivity="non_sensitive",
                    )
                )
                await MemoryChangeLogRepository(conn).append(
                    MemoryChangeLogRecord(
                        log_id=f"benign-log-{idx}",
                        memory_id=mem_id,
                        action="create",
                        actor="user",
                        version=1,
                        reason="test_sensitive_export_key",
                        previous_snapshot_json=None,
                        new_snapshot_json={sensitive_key: "benign placeholder value"},
                        created_at=datetime.now(UTC).isoformat(),
                    )
                )

            with TestClient(isolated_app) as client:
                key_resp = client.get(
                    "/api/v1/memories/export?character_id=miku_nakano",
                    headers=headers,
                )
            assert key_resp.status_code == 500
            assert key_resp.json()["detail"]["error"] == "export_sensitivity_violation"
            assert key_resp.json()["detail"]["category"] == "sensitive_export_key"


class TestGitHubWorkflowPinningAndTriggers:
    """Verify CI and Windows release workflows pin every Action to a 40-hex commit SHA."""

    @pytest.mark.parametrize("workflow_path", [CI_WORKFLOW_PATH, RELEASE_WORKFLOW_PATH])
    def test_all_github_actions_pinned_to_40_hex_commit_sha(self, workflow_path: Path) -> None:
        workflow = yaml.safe_load(workflow_path.read_text(encoding="utf-8"))
        assert isinstance(workflow, dict)
        uses_refs = _collect_workflow_uses(workflow.get("jobs", {}))
        assert len(uses_refs) >= 4
        for ref in uses_refs:
            assert _ACTION_SHA_PIN_RE.fullmatch(ref), (
                f"GitHub Action in {workflow_path.name} is not pinned to 40-hex SHA: {ref}"
            )

    def test_release_windows_workflow_never_triggers_on_pull_request(self) -> None:
        workflow = yaml.safe_load(RELEASE_WORKFLOW_PATH.read_text(encoding="utf-8"))
        assert isinstance(workflow, dict)
        triggers = workflow.get("on") if "on" in workflow else workflow.get(True)
        assert isinstance(triggers, dict)

        assert "pull_request" not in triggers
        assert "pull_request_target" not in triggers
        assert "workflow_dispatch" in triggers

        push_cfg = triggers.get("push")
        assert isinstance(push_cfg, dict)
        assert "branches" not in push_cfg
        assert push_cfg.get("tags") == ["v*.*.*"]
