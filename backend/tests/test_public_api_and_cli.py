"""Tests for M0 public config, characters discovery, Settings env/port rules, and sidecar CLI."""

from __future__ import annotations

import asyncio
import json
import logging
import os
import signal
import subprocess
import sys
from pathlib import Path

import httpx
import pytest
import websockets
from fastapi.testclient import TestClient
from pydantic import ValidationError
from websockets.exceptions import ConnectionClosed, InvalidStatus

from app.cli import _SessionTokenRedactionFilter, build_uvicorn_log_config
from app.core import config as app_config
from app.core.config import Settings, settings
from app.main import app

BACKEND_DIR = Path(__file__).resolve().parents[1]


class TestPublicConfigEndpoint:
    """Tests for GET /api/v1/config."""

    def test_config_requires_authentication(self) -> None:
        with TestClient(app) as client:
            res_missing = client.get("/api/v1/config")
            assert res_missing.status_code == 401
            assert res_missing.json()["detail"]["error"] == "missing_session_token"

            res_invalid = client.get(
                "/api/v1/config",
                headers={"X-AIC-Session-Token": "wrong-token"},
            )
            assert res_invalid.status_code == 401
            assert res_invalid.json()["detail"]["error"] == "invalid_session_token"

    def test_config_returns_public_fields_and_zero_secrets(self) -> None:
        with TestClient(app) as client:
            response = client.get(
                "/api/v1/config",
                headers={"X-AIC-Session-Token": settings.session_token},
            )
            assert response.status_code == 200
            data = response.json()

            assert set(data.keys()) == {
                "version",
                "environment",
                "default_output_language",
                "default_subtitle_languages",
                "ai_access_mode",
            }
            assert data["version"] == settings.version
            assert data["environment"] == settings.environment
            assert data["default_output_language"] == "ja-JP"
            assert data["default_subtitle_languages"] == ["ja-JP", "vi-VN"]
            assert data["ai_access_mode"] == "byok_direct"

            raw_body = response.text
            assert "session_token" not in raw_body
            assert "database_path" not in raw_body
            assert settings.session_token not in raw_body


class TestCharactersEndpoint:
    """Tests for GET /api/v1/characters."""

    def test_characters_requires_authentication(self) -> None:
        with TestClient(app) as client:
            assert client.get("/api/v1/characters").status_code == 401
            assert (
                client.get(
                    "/api/v1/characters",
                    headers={"X-AIC-Session-Token": "bad-token"},
                ).status_code
                == 401
            )

    def test_characters_returns_miku_nakano_metadata_without_host_paths(self) -> None:
        with TestClient(app) as client:
            response = client.get(
                "/api/v1/characters",
                headers={"X-AIC-Session-Token": settings.session_token},
            )
            assert response.status_code == 200
            data = response.json()
            assert data["total"] >= 1
            assert len(data["characters"]) == data["total"]

            miku = next(
                (item for item in data["characters"] if item["character_id"] == "miku_nakano"),
                None,
            )
            assert miku is not None
            assert miku["display_name"] == "Nakano Miku"
            assert miku["schema_version"] == "1.0"
            assert miku["default_locale"] == "ja-JP"
            assert miku["default_outfit"] == "school_uniform"
            assert miku["default_asset_id"] == "miku_core_idle_neutral"
            assert miku["asset_count"] == 5
            assert "school_uniform" in miku["outfits"]
            assert len(miku["assets"]) == 5
            assert all(not Path(asset["path"]).is_absolute() for asset in miku["assets"])

            raw_body = response.text
            assert settings.session_token not in raw_body
            assert str(BACKEND_DIR) not in raw_body

    def test_characters_skips_invalid_pack_safely(
        self, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        corrupt_dir = tmp_path / "broken_pack"
        corrupt_dir.mkdir(parents=True)
        (corrupt_dir / "manifest.json").write_text("{not valid json", encoding="utf-8")

        monkeypatch.setattr(app_config.settings, "characters_dir", str(tmp_path))
        with TestClient(app) as client:
            response = client.get(
                "/api/v1/characters",
                headers={"X-AIC-Session-Token": settings.session_token},
            )
            assert response.status_code == 200
            assert response.json() == {"characters": [], "total": 0}


class TestSettingsAndCli:
    """Tests for Settings AIC_ prefix, port rules, and sidecar CLI subprocess."""

    def test_settings_reads_aic_prefixed_env_and_validates_port(
        self, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        monkeypatch.chdir(tmp_path)
        monkeypatch.setenv("AIC_SESSION_TOKEN", "env-token-abc-123456")
        monkeypatch.setenv("AIC_PORT", "0")
        loaded = Settings()
        assert loaded.session_token == "env-token-abc-123456"
        assert loaded.port == 0

        with pytest.raises(ValidationError):
            Settings(port=80)
        with pytest.raises(ValidationError):
            Settings(port=70000)
        with pytest.raises(ValidationError):
            Settings(session_token="   ")

    def test_cli_rejects_non_loopback_and_privileged_ports_and_empty_token(self) -> None:
        base_env = dict(os.environ)
        base_env["AIC_SESSION_TOKEN"] = "valid-test-token-1234"

        bad_host = subprocess.run(
            [sys.executable, "-m", "app.cli", "--host", "0.0.0.0", "--port", "0"],
            check=False,
            cwd=BACKEND_DIR,
            env=base_env,
            capture_output=True,
            text=True,
            timeout=10,
        )
        assert bad_host.returncode != 0
        assert "Security violation" in bad_host.stderr
        assert "valid-test-token-1234" not in bad_host.stdout + bad_host.stderr

        bad_port = subprocess.run(
            [sys.executable, "-m", "app.cli", "--host", "127.0.0.1", "--port", "80"],
            check=False,
            cwd=BACKEND_DIR,
            env=base_env,
            capture_output=True,
            text=True,
            timeout=10,
        )
        assert bad_port.returncode != 0

        empty_token_env = dict(os.environ)
        empty_token_env["AIC_SESSION_TOKEN"] = ""
        bad_token = subprocess.run(
            [sys.executable, "-m", "app.cli", "--host", "127.0.0.1", "--port", "0"],
            check=False,
            cwd=BACKEND_DIR,
            env=empty_token_env,
            capture_output=True,
            text=True,
            timeout=10,
        )
        assert bad_token.returncode != 0

    def test_cli_subprocess_dynamic_port_ready_handshake_and_no_token_leak(self) -> None:
        ephemeral_secret = "sidecar-secret-token-xyz789"
        env = dict(os.environ)
        env["AIC_SESSION_TOKEN"] = ephemeral_secret

        proc = subprocess.Popen(
            [sys.executable, "-m", "app.cli", "--host", "127.0.0.1", "--port", "0"],
            cwd=BACKEND_DIR,
            env=env,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
        )
        try:
            assert proc.stdout is not None
            ready_line = proc.stdout.readline()
            assert ready_line, "Expected JSON ready handshake line on stdout"
            handshake = json.loads(ready_line)
            assert handshake["status"] == "ready"
            assert handshake["host"] == "127.0.0.1"
            assert isinstance(handshake["port"], int)
            assert handshake["port"] > 0
            assert handshake["version"] == "0.5.0"

            base_url = f"http://127.0.0.1:{handshake['port']}"
            with httpx.Client(base_url=base_url, timeout=5.0) as http_client:
                health_res = http_client.get("/api/v1/health")
                assert health_res.status_code == 200
                assert health_res.json()["active_sessions"] == 0

                cfg_unauth = http_client.get("/api/v1/config")
                assert cfg_unauth.status_code == 401

                cfg_res = http_client.get(
                    "/api/v1/config",
                    headers={"X-AIC-Session-Token": ephemeral_secret},
                )
                assert cfg_res.status_code == 200
                assert ephemeral_secret not in cfg_res.text

                chars_res = http_client.get(
                    "/api/v1/characters",
                    headers={"X-AIC-Session-Token": ephemeral_secret},
                )
                assert chars_res.status_code == 200
                assert chars_res.json()["total"] >= 1
        finally:
            proc.terminate()
            stdout_rest, stderr_output = proc.communicate(timeout=10)

        combined_output = f"{ready_line}{stdout_rest}{stderr_output}"
        assert ephemeral_secret not in combined_output
        assert ephemeral_secret[:6] not in combined_output
        assert "Session token initialized (redacted)" in stderr_output

    def test_redaction_filter_handles_uvicorn_access_and_error_records(self) -> None:
        secret = "unit-filter-secret-token-987654"
        log_cfg = build_uvicorn_log_config("debug", session_token=secret)
        assert "filters" in log_cfg
        redaction_filter = _SessionTokenRedactionFilter(session_token=secret)

        # Standard uvicorn.error record with %s args and color_message
        err_record = logging.LogRecord(
            name="uvicorn.error",
            level=logging.DEBUG,
            pathname=__file__,
            lineno=1,
            msg="< %s",
            args=(f'TEXT \'{{"type": "auth", "token": "{secret}", "pct": "%20"}}\'',),
            exc_info=None,
        )
        err_record.__dict__["color_message"] = f"DEBUG: {secret}"
        assert redaction_filter.filter(err_record) is True
        rendered = err_record.getMessage()
        assert secret not in rendered
        assert "[REDACTED]" in rendered
        assert secret not in str(err_record.__dict__["color_message"])

        # uvicorn.access record must preserve 5-tuple args for AccessFormatter
        acc_record = logging.LogRecord(
            name="uvicorn.access",
            level=logging.INFO,
            pathname=__file__,
            lineno=1,
            msg='%s - "%s %s HTTP/%s" %d',
            args=("127.0.0.1:5000", "GET", f"/api/v1/config?token={secret}", "1.1", 401),
            exc_info=None,
        )
        assert redaction_filter.filter(acc_record) is True
        assert isinstance(acc_record.args, tuple)
        assert len(acc_record.args) == 5
        assert secret not in acc_record.getMessage()
        assert "[REDACTED]" in acc_record.getMessage()

    @pytest.mark.parametrize("log_level", ["debug", "trace"])
    async def test_cli_debug_and_trace_never_leak_token_over_http_or_ws(
        self, log_level: str
    ) -> None:
        ephemeral_secret = f"debug-trace-secret-{log_level}-xyz987"
        env = dict(os.environ)
        env["AIC_SESSION_TOKEN"] = ephemeral_secret

        creationflags = 0
        if sys.platform == "win32":
            creationflags = subprocess.CREATE_NEW_PROCESS_GROUP

        proc = await asyncio.create_subprocess_exec(
            sys.executable,
            "-m",
            "app.cli",
            "--host",
            "127.0.0.1",
            "--port",
            "0",
            "--log-level",
            log_level,
            cwd=BACKEND_DIR,
            env=env,
            stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.PIPE,
            creationflags=creationflags,
        )

        async def _drain(stream: asyncio.StreamReader | None) -> str:
            if stream is None:
                return ""
            chunks: list[bytes] = []
            while True:
                chunk = await stream.read(4096)
                if not chunk:
                    break
                chunks.append(chunk)
            return b"".join(chunks).decode("utf-8", errors="replace")

        stderr_task = asyncio.create_task(_drain(proc.stderr))
        ready_line = ""
        stdout_rest = ""
        stderr_output = ""
        try:
            assert proc.stdout is not None
            ready_bytes = await asyncio.wait_for(proc.stdout.readline(), timeout=10.0)
            ready_line = ready_bytes.decode("utf-8")
            handshake = json.loads(ready_line)
            assert handshake["status"] == "ready"
            port = int(handshake["port"])
            assert port > 0

            async with httpx.AsyncClient(base_url=f"http://127.0.0.1:{port}", timeout=5.0) as hc:
                cfg_res = await hc.get(
                    "/api/v1/config",
                    headers={"X-AIC-Session-Token": ephemeral_secret},
                )
                assert cfg_res.status_code == 200
                q_res = await hc.get(f"/api/v1/config?token={ephemeral_secret}")
                assert q_res.status_code == 401

            ws_uri = f"ws://127.0.0.1:{port}/api/v1/ws/conversations/conv-cli-{log_level}"
            async with (
                websockets.connect(
                    ws_uri,
                    additional_headers={"X-AIC-Session-Token": ephemeral_secret},
                ) as ws_hdr,
                websockets.connect(ws_uri) as ws_ff,
            ):
                ready_1 = json.loads(await asyncio.wait_for(ws_hdr.recv(), timeout=5.0))
                assert ready_1["type"] == "session.ready"

                await ws_ff.send(json.dumps({"type": "auth", "token": ephemeral_secret}))
                ready_2 = json.loads(await asyncio.wait_for(ws_ff.recv(), timeout=5.0))
                assert ready_2["type"] == "session.ready"

            if sys.platform == "win32":
                proc.send_signal(signal.CTRL_BREAK_EVENT)
            else:
                proc.send_signal(signal.SIGTERM)

            stdout_rest = await asyncio.wait_for(_drain(proc.stdout), timeout=10.0)
            stderr_output = await asyncio.wait_for(stderr_task, timeout=10.0)
            await asyncio.wait_for(proc.wait(), timeout=10.0)
        finally:
            if proc.returncode is None:
                proc.kill()
                if not stderr_task.done():
                    stderr_output = await stderr_task
                await proc.wait()

        stdout_lines = [ln for ln in (ready_line + stdout_rest).splitlines() if ln.strip()]
        assert len(stdout_lines) == 1
        assert ephemeral_secret not in (ready_line + stdout_rest)
        assert ephemeral_secret not in stderr_output
        assert ephemeral_secret[:8] not in stderr_output
        assert "[REDACTED]" in stderr_output

    async def test_cli_debug_with_auto_generated_ephemeral_token_redacts_auth_probes(
        self,
    ) -> None:
        env = dict(os.environ)
        env.pop("AIC_SESSION_TOKEN", None)

        creationflags = 0
        if sys.platform == "win32":
            creationflags = subprocess.CREATE_NEW_PROCESS_GROUP

        proc = await asyncio.create_subprocess_exec(
            sys.executable,
            "-m",
            "app.cli",
            "--host",
            "127.0.0.1",
            "--port",
            "0",
            "--log-level",
            "debug",
            cwd=BACKEND_DIR,
            env=env,
            stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.PIPE,
            creationflags=creationflags,
        )

        async def _drain(stream: asyncio.StreamReader | None) -> str:
            if stream is None:
                return ""
            chunks: list[bytes] = []
            while True:
                chunk = await stream.read(4096)
                if not chunk:
                    break
                chunks.append(chunk)
            return b"".join(chunks).decode("utf-8", errors="replace")

        stderr_task = asyncio.create_task(_drain(proc.stderr))
        ready_line = ""
        stdout_rest = ""
        stderr_output = ""
        probe_http_tok = "probe-http-ephemeral-111"
        probe_ws_hdr = "probe-ws-header-ephemeral-222"
        probe_ws_ff = "probe-ws-firstframe-ephemeral-333"
        probe_query = "probe-query-ephemeral-444"
        try:
            assert proc.stdout is not None
            ready_bytes = await asyncio.wait_for(proc.stdout.readline(), timeout=10.0)
            ready_line = ready_bytes.decode("utf-8")
            port = int(json.loads(ready_line)["port"])

            async with httpx.AsyncClient(base_url=f"http://127.0.0.1:{port}", timeout=5.0) as hc:
                assert (
                    await hc.get("/api/v1/config", headers={"X-AIC-Session-Token": probe_http_tok})
                ).status_code == 401
                assert (await hc.get(f"/api/v1/config?token={probe_query}")).status_code == 401

            ws_uri = f"ws://127.0.0.1:{port}/api/v1/ws/conversations/conv-ephemeral-dbg"
            with pytest.raises(InvalidStatus):
                async with websockets.connect(
                    ws_uri,
                    additional_headers={"X-AIC-Session-Token": probe_ws_hdr},
                ):
                    pass

            async with websockets.connect(ws_uri) as ws_ff:
                await ws_ff.send(json.dumps({"type": "auth", "token": probe_ws_ff}))
                err = json.loads(await asyncio.wait_for(ws_ff.recv(), timeout=5.0))
                assert err["payload"]["code"] == "invalid_session_token"
                with pytest.raises(ConnectionClosed):
                    await asyncio.wait_for(ws_ff.recv(), timeout=3.0)

            if sys.platform == "win32":
                proc.send_signal(signal.CTRL_BREAK_EVENT)
            else:
                proc.send_signal(signal.SIGTERM)

            stdout_rest = await asyncio.wait_for(_drain(proc.stdout), timeout=10.0)
            stderr_output = await asyncio.wait_for(stderr_task, timeout=10.0)
            await asyncio.wait_for(proc.wait(), timeout=10.0)
        finally:
            if proc.returncode is None:
                proc.kill()
                if not stderr_task.done():
                    stderr_output = await stderr_task
                await proc.wait()

        stdout_lines = [ln for ln in (ready_line + stdout_rest).splitlines() if ln.strip()]
        assert len(stdout_lines) == 1
        assert "Session token initialized (redacted)" in stderr_output
        assert "[REDACTED]" in stderr_output
        for probe in (probe_http_tok, probe_ws_hdr, probe_ws_ff, probe_query):
            assert probe not in stderr_output
            assert probe not in ready_line + stdout_rest


def test_tauri_localhost_http_in_cors_origins() -> None:
    """Tauri 2 Windows WebView2 production origin http://tauri.localhost must be allowed."""
    from app.core.config import Settings

    default_origins = Settings().cors_origins
    assert "http://tauri.localhost" in default_origins
    assert "https://tauri.localhost" in default_origins


@pytest.mark.asyncio
async def test_character_asset_endpoint_auth_and_safe_resolution(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """GET /api/v1/characters/{id}/assets/{asset_id} requires auth and blocks unknown/traversal IDs."""
    monkeypatch.setattr(app_config.settings, "session_token", "asset-endpoint-token")
    monkeypatch.setattr(app_config.settings, "characters_dir", None)

    transport = httpx.ASGITransport(app=app)
    async with httpx.AsyncClient(transport=transport, base_url="http://127.0.0.1") as client:
        unauth = await client.get("/api/v1/characters/miku_nakano/assets/miku_core_idle_neutral")
        assert unauth.status_code == 401

        bad_auth = await client.get(
            "/api/v1/characters/miku_nakano/assets/miku_core_idle_neutral",
            headers={"X-AIC-Session-Token": "wrong-token"},
        )
        assert bad_auth.status_code == 401

        ok = await client.get(
            "/api/v1/characters/miku_nakano/assets/miku_core_idle_neutral",
            headers={"X-AIC-Session-Token": "asset-endpoint-token"},
        )
        assert ok.status_code == 200
        assert ok.headers["content-type"].startswith("image/webp")
        assert ok.content[:4] == b"RIFF"
        assert ok.content[8:12] == b"WEBP"

        missing_char = await client.get(
            "/api/v1/characters/unknown_char/assets/miku_core_idle_neutral",
            headers={"X-AIC-Session-Token": "asset-endpoint-token"},
        )
        assert missing_char.status_code == 404

        missing_asset = await client.get(
            "/api/v1/characters/miku_nakano/assets/nonexistent_asset",
            headers={"X-AIC-Session-Token": "asset-endpoint-token"},
        )
        assert missing_asset.status_code == 404

        traversal = await client.get(
            "/api/v1/characters/miku_nakano/assets/..%2Fmanifest.json",
            headers={"X-AIC-Session-Token": "asset-endpoint-token"},
        )
        assert traversal.status_code == 404
