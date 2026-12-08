"""Tests for M0 public config, characters discovery, Settings env/port rules, and sidecar CLI."""

from __future__ import annotations

import json
import os
import subprocess
import sys
from pathlib import Path

import httpx
import pytest
from fastapi.testclient import TestClient
from pydantic import ValidationError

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
        ephemeral_secret = "ephemeral-sidecar-secret-xyz789"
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
