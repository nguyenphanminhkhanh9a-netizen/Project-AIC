"""Adversarial security, protocol robustness, CLI lifecycle, and concurrency stress tests."""

from __future__ import annotations

import asyncio
import base64
import contextlib
import io
import json
import os
import re
import secrets
import signal
import subprocess
import sys
from pathlib import Path
from typing import Any

import httpx
import pytest
import uvicorn
import websockets
from fastapi.testclient import TestClient
from starlette.websockets import WebSocketDisconnect
from websockets.exceptions import ConnectionClosed, InvalidStatus

from app.cli import SidecarServer
from app.core import config as app_config
from app.core.config import Settings, settings
from app.core.security import is_valid_session_token, verify_session_token
from app.core.session_hub import SessionHub, SessionHubClosingError, get_session_hub
from app.domain.events import EventEnvelope, EventType
from app.main import app, create_app

BACKEND_DIR = Path(__file__).resolve().parents[1]
if not (BACKEND_DIR / "app").is_dir():
    BACKEND_DIR = Path.cwd()


class _StressWebSocket:
    """Typed async WebSocket test double for high-concurrency SessionHub stress."""

    def __init__(self, *, fail_on_call: int | None = None, delay_s: float = 0.0) -> None:
        self.fail_on_call = fail_on_call
        self.delay_s = delay_s
        self.send_calls = 0
        self.sent_messages: list[dict[str, Any]] = []
        self.closed_codes: list[tuple[int, str | None]] = []

    async def send_json(self, data: Any, mode: str = "text") -> None:
        _ = mode
        self.send_calls += 1
        if self.delay_s > 0.0:
            await asyncio.sleep(self.delay_s)
        else:
            await asyncio.sleep(0)
        if self.fail_on_call is not None and self.send_calls >= self.fail_on_call:
            raise RuntimeError(f"Simulated mid-broadcast failure on call {self.send_calls}")
        self.sent_messages.append(data)

    async def close(self, code: int = 1000, reason: str | None = None) -> None:
        self.closed_codes.append((code, reason))


def _make_valid_webp_bytes() -> bytes:
    """Return minimal valid RIFF/WEBP header bytes accepted by CharacterPackLoader."""
    return b"RIFF\x18\x00\x00\x00WEBP" + b"\x00" * 16


def _write_test_pack(
    pack_dir: Path,
    *,
    character_id: str,
    asset_rel_path: str,
    create_asset_at: Path | None = None,
) -> None:
    """Write a minimal CharacterManifest and optional WebP asset file."""
    pack_dir.mkdir(parents=True, exist_ok=True)
    if create_asset_at is not None:
        create_asset_at.parent.mkdir(parents=True, exist_ok=True)
        create_asset_at.write_bytes(_make_valid_webp_bytes())
    manifest: dict[str, Any] = {
        "schema_version": "1.0",
        "character_id": character_id,
        "display_name": f"Character {character_id}",
        "default_locale": "ja-JP",
        "default_outfit": "school_uniform",
        "description": "Adversarial character pack fixture",
        "compatibility_groups": {
            "school_uniform": {
                "display_name": "Uniform",
                "allowed_poses": ["standing"],
                "fallback_outfit": None,
            }
        },
        "fallbacks": {
            "default_asset_id": "core_idle",
            "emotion_fallbacks": {},
            "state_fallbacks": {},
        },
        "assets": [
            {
                "asset_id": "core_idle",
                "path": asset_rel_path,
                "format": "webp",
                "state": "idle",
                "emotion": "neutral",
                "intensity": 0.5,
                "outfit": "school_uniform",
                "pose": "standing",
                "action": "idle",
                "asset_type": "sprite_full",
                "resolution": {"width": 512, "height": 512},
                "anchor": {
                    "anchor_type": "bottom_center",
                    "anchor_x": 0.5,
                    "anchor_y": 1.0,
                    "focal_x": 0.5,
                    "focal_y": 0.35,
                    "display_scale": 1.0,
                    "viewport_offset_x": 0,
                    "viewport_offset_y": 0,
                },
                "is_core": True,
                "status": "ready",
                "tags": ["core"],
                "priority": 100,
            }
        ],
    }
    (pack_dir / "manifest.json").write_text(json.dumps(manifest), encoding="utf-8")


def _terminate_sidecar_gracefully(proc: asyncio.subprocess.Process) -> None:
    """Send platform-appropriate graceful shutdown signal to the sidecar process."""
    if sys.platform == "win32":
        proc.send_signal(signal.CTRL_BREAK_EVENT)
    else:
        proc.send_signal(signal.SIGTERM)


class TestAdversarialQueryAndOrigin:
    """Adversarial query-string token variations, headers, and Origin spoofing tests."""

    @pytest.mark.parametrize(
        "query_suffix",
        [
            "token={tok}",
            "TOKEN={tok}",
            "SESSION_TOKEN={tok}",
            "session_token={tok}",
            "access_token={tok}",
            "ACCESS_TOKEN={tok}",
            "auth={tok}",
            "AUTH={tok}",
            "x-aic-session-token={tok}",
            "X-AIC-Session-Token={tok}",
            "token=",
            "token",
            "token=wrong-token",
            "foo=bar&access_token={tok}",
        ],
    )
    def test_query_string_auth_always_rejected_even_with_valid_header(
        self, query_suffix: str
    ) -> None:
        formatted_qs = query_suffix.format(tok=settings.session_token)
        with (
            TestClient(app) as client,
            pytest.raises(WebSocketDisconnect) as exc_info,
            client.websocket_connect(
                f"/api/v1/ws/conversations/conv-qs-adv?{formatted_qs}",
                headers={"X-AIC-Session-Token": settings.session_token},
            ),
        ):
            pass
        assert exc_info.value.code == 1008

    @pytest.mark.parametrize(
        "spoofed_origin",
        [
            "https://evil.com",
            "http://localhost:1420.evil.com",
            "https://tauri.localhost.evil.com",
            "null",
            "",
            "*",
            "HTTP://LOCALHOST:1420",
            "http://localhost:1420/",
            "https://tauri.localhost/",
            "tauri://localhost/",
        ],
    )
    def test_spoofed_or_malformed_origin_rejected_with_1008(self, spoofed_origin: str) -> None:
        with (
            TestClient(app) as client,
            pytest.raises(WebSocketDisconnect) as exc_info,
            client.websocket_connect(
                "/api/v1/ws/conversations/conv-origin-adv",
                headers={
                    "X-AIC-Session-Token": settings.session_token,
                    "Origin": spoofed_origin,
                },
            ),
        ):
            pass
        assert exc_info.value.code == 1008

    async def test_duplicate_origin_headers_rejected_over_real_tcp(self) -> None:
        test_app = create_app()
        uv_config = uvicorn.Config(
            app=test_app,
            host="127.0.0.1",
            port=0,
            log_level="warning",
            access_log=False,
        )
        handshake_buffer = io.StringIO()
        server = SidecarServer(
            uv_config,
            app_version=settings.version,
            fastapi_app=test_app,
            ready_stream=handshake_buffer,
        )
        serve_task = asyncio.create_task(server.serve())
        try:
            while not server.started:
                await asyncio.sleep(0.02)
            bound_port = int(json.loads(handshake_buffer.getvalue().strip())["port"])

            reader, writer = await asyncio.open_connection("127.0.0.1", bound_port)
            try:
                ws_key = base64.b64encode(os.urandom(16)).decode("ascii")
                raw_req = (
                    f"GET /api/v1/ws/conversations/conv-dup-origin HTTP/1.1\r\n"
                    f"Host: 127.0.0.1:{bound_port}\r\n"
                    f"Upgrade: websocket\r\n"
                    f"Connection: Upgrade\r\n"
                    f"Sec-WebSocket-Key: {ws_key}\r\n"
                    f"Sec-WebSocket-Version: 13\r\n"
                    f"X-AIC-Session-Token: {settings.session_token}\r\n"
                    f"Origin: http://localhost:1420\r\n"
                    f"Origin: https://evil.com\r\n"
                    f"\r\n"
                )
                writer.write(raw_req.encode("ascii"))
                await writer.drain()
                status_line = await asyncio.wait_for(reader.readline(), timeout=2.0)
                status_text = status_line.decode("ascii", errors="replace")
                assert "101" not in status_text
                assert "400" in status_text or "403" in status_text
            finally:
                writer.close()
                await writer.wait_closed()
        finally:
            server.should_exit = True
            with contextlib.suppress(asyncio.CancelledError):
                await asyncio.wait_for(serve_task, timeout=5.0)

    async def test_duplicate_session_token_headers_rejected_over_real_tcp(self) -> None:
        test_app = create_app()
        uv_config = uvicorn.Config(
            app=test_app,
            host="127.0.0.1",
            port=0,
            log_level="warning",
            access_log=False,
        )
        handshake_buffer = io.StringIO()
        server = SidecarServer(
            uv_config,
            app_version=settings.version,
            fastapi_app=test_app,
            ready_stream=handshake_buffer,
        )
        serve_task = asyncio.create_task(server.serve())
        try:
            while not server.started:
                await asyncio.sleep(0.02)
            bound_port = int(json.loads(handshake_buffer.getvalue().strip())["port"])

            reader, writer = await asyncio.open_connection("127.0.0.1", bound_port)
            try:
                ws_key = base64.b64encode(os.urandom(16)).decode("ascii")
                raw_req = (
                    f"GET /api/v1/ws/conversations/conv-dup-tok HTTP/1.1\r\n"
                    f"Host: 127.0.0.1:{bound_port}\r\n"
                    f"Upgrade: websocket\r\n"
                    f"Connection: Upgrade\r\n"
                    f"Sec-WebSocket-Key: {ws_key}\r\n"
                    f"Sec-WebSocket-Version: 13\r\n"
                    f"X-AIC-Session-Token: {settings.session_token}\r\n"
                    f"X-AIC-Session-Token: wrong-token\r\n"
                    f"\r\n"
                )
                writer.write(raw_req.encode("ascii"))
                await writer.drain()
                status_line = await asyncio.wait_for(reader.readline(), timeout=2.0)
                status_text = status_line.decode("ascii", errors="replace")
                assert "101" not in status_text
                assert "400" in status_text or "403" in status_text
                assert get_session_hub(test_app).active_connections_count == 0
            finally:
                writer.close()
                await writer.wait_closed()
        finally:
            server.should_exit = True
            with contextlib.suppress(asyncio.CancelledError):
                await asyncio.wait_for(serve_task, timeout=5.0)

    @pytest.mark.parametrize(
        "bad_header_token",
        [
            "",
            "   ",
            "\t\n",
            f" {settings.session_token}",
            f"{settings.session_token} ",
        ],
    )
    def test_whitespace_or_padded_header_token_rejected_with_1008(
        self, bad_header_token: str
    ) -> None:
        with (
            TestClient(app) as client,
            pytest.raises(WebSocketDisconnect) as exc_info,
            client.websocket_connect(
                "/api/v1/ws/conversations/conv-hdr-ws",
                headers={"X-AIC-Session-Token": bad_header_token},
            ),
        ):
            pass
        assert exc_info.value.code == 1008

    def test_overlong_conversation_id_rejected_boundary_accepted(self) -> None:
        with TestClient(app) as client:
            with (
                pytest.raises(WebSocketDisconnect) as exc_info,
                client.websocket_connect(
                    f"/api/v1/ws/conversations/{'a' * 257}",
                    headers={"X-AIC-Session-Token": settings.session_token},
                ),
            ):
                pass
            assert exc_info.value.code == 1008

            with client.websocket_connect(
                f"/api/v1/ws/conversations/{'a' * 256}",
                headers={"X-AIC-Session-Token": settings.session_token},
            ) as ws:
                ready = ws.receive_json()
                assert ready["type"] == EventType.SESSION_READY.value


class TestAdversarialFirstFrameAuth:
    """Adversarial first-frame authentication handshake edge cases."""

    def test_silent_client_times_out_and_leaves_zero_sessions(
        self, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        monkeypatch.setattr(app_config.settings, "ws_auth_timeout_seconds", 0.05)
        with TestClient(app) as client:
            with client.websocket_connect("/api/v1/ws/conversations/conv-silent") as ws:
                err = ws.receive_json()
                assert err["type"] == EventType.ERROR.value
                assert err["payload"]["code"] == "auth_timeout"
                with pytest.raises(WebSocketDisconnect) as exc_info:
                    ws.receive_json()
                assert exc_info.value.code == 1008
            assert client.get("/api/v1/health").json()["active_sessions"] == 0

    def test_non_auth_first_frame_rejected_with_1008(self) -> None:
        with (
            TestClient(app) as client,
            client.websocket_connect("/api/v1/ws/conversations/conv-ping-first") as ws,
        ):
            ws.send_json({"type": "client.ping", "payload": {"seq": 1}})
            err = ws.receive_json()
            assert err["type"] == EventType.ERROR.value
            assert err["payload"]["code"] == "invalid_auth_frame"
            with pytest.raises(WebSocketDisconnect) as exc_info:
                ws.receive_json()
            assert exc_info.value.code == 1008

    def test_binary_garbage_first_frame_rejected_with_1008(self) -> None:
        with (
            TestClient(app) as client,
            client.websocket_connect("/api/v1/ws/conversations/conv-bin-garbage") as ws,
        ):
            ws.send_bytes(b"\xff\xfe\x00\x80")
            err = ws.receive_json()
            assert err["type"] == EventType.ERROR.value
            assert err["payload"]["code"] in {"invalid_json", "invalid_auth_frame"}
            with pytest.raises(WebSocketDisconnect) as exc_info:
                ws.receive_json()
            assert exc_info.value.code == 1008

    def test_binary_json_first_frame_rejected_as_invalid_auth_frame(self) -> None:
        """Auth handshake requires a text JSON frame, not a binary frame (Arch 8.2)."""
        with (
            TestClient(app) as client,
            client.websocket_connect("/api/v1/ws/conversations/conv-bin-auth") as ws,
        ):
            ws.send_bytes(
                json.dumps({"type": "auth", "token": settings.session_token}).encode("utf-8")
            )
            err = ws.receive_json()
            assert err["type"] == EventType.ERROR.value
            assert err["payload"]["code"] == "invalid_auth_frame"
            with pytest.raises(WebSocketDisconnect) as exc_info:
                ws.receive_json()
            assert exc_info.value.code == 1008

    def test_oversized_ascii_and_utf8_multibyte_first_frame_rejected(
        self, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        monkeypatch.setattr(app_config.settings, "max_ws_message_bytes", 1024)
        with TestClient(app) as client:
            # 300 4-byte emoji chars -> 300 chars (< 1024), > 1200 UTF-8 bytes (> 1024)
            multibyte_auth = json.dumps(
                {"type": "auth", "token": settings.session_token, "pad": "😀" * 300},
                ensure_ascii=False,
            )
            assert len(multibyte_auth) < 1024
            assert len(multibyte_auth.encode("utf-8")) > 1024

            with client.websocket_connect("/api/v1/ws/conversations/conv-ff-big") as ws:
                ws.send_text(multibyte_auth)
                err = ws.receive_json()
                assert err["type"] == EventType.ERROR.value
                assert err["payload"]["code"] == "payload_too_large"
                with pytest.raises(WebSocketDisconnect) as exc_info:
                    ws.receive_json()
                assert exc_info.value.code == 1008

    @pytest.mark.parametrize(
        "bad_auth_payload",
        [
            {"type": "auth", "token": ""},
            {"type": "auth", "token": "   "},
            {"type": "auth", "token": None},
            {"type": "auth", "token": 12345},
            {"type": "auth", "payload": {"token": ""}},
            {"type": "auth", "payload": {"token": "   "}},
            {"type": "auth"},
        ],
    )
    def test_empty_whitespace_or_non_string_auth_token_rejected(
        self, bad_auth_payload: dict[str, Any]
    ) -> None:
        with (
            TestClient(app) as client,
            client.websocket_connect("/api/v1/ws/conversations/conv-bad-tok") as ws,
        ):
            ws.send_json(bad_auth_payload)
            err = ws.receive_json()
            assert err["type"] == EventType.ERROR.value
            assert err["payload"]["code"] == "invalid_session_token"
            with pytest.raises(WebSocketDisconnect) as exc_info:
                ws.receive_json()
            assert exc_info.value.code == 1008

    @pytest.mark.parametrize("non_ascii_token", ["café", "こんにちは", "token-😀"])
    def test_non_ascii_first_frame_auth_token_rejected_without_crash(
        self, non_ascii_token: str
    ) -> None:
        assert is_valid_session_token(non_ascii_token) is False
        assert is_valid_session_token(non_ascii_token, expected_token=non_ascii_token) is True
        with (
            TestClient(app) as client,
            client.websocket_connect("/api/v1/ws/conversations/conv-nonascii-ff") as ws,
        ):
            ws.send_json({"type": "auth", "token": non_ascii_token})
            err = ws.receive_json()
            assert err["type"] == EventType.ERROR.value
            assert err["payload"]["code"] == "invalid_session_token"
            with pytest.raises(WebSocketDisconnect) as exc_info:
                ws.receive_json()
            assert exc_info.value.code == 1008

    @pytest.mark.parametrize("surrogate_escape", [r"\ud800", r"\udfff"])
    def test_unpaired_utf16_surrogate_first_frame_auth_token_rejected_without_crash(
        self, surrogate_escape: str
    ) -> None:
        assert is_valid_session_token("\ud800") is False
        assert is_valid_session_token("\udfff") is False
        assert is_valid_session_token(settings.session_token, expected_token="\ud800") is False
        with (
            TestClient(app) as client,
            client.websocket_connect("/api/v1/ws/conversations/conv-surrogate-ff") as ws,
        ):
            ws.send_text(f'{{"type": "auth", "token": "{surrogate_escape}"}}')
            err = ws.receive_json()
            assert err["type"] == EventType.ERROR.value
            assert err["payload"]["code"] == "invalid_json"
            with pytest.raises(WebSocketDisconnect) as exc_info:
                ws.receive_json()
            assert exc_info.value.code == 1008
        with TestClient(app) as client:
            assert client.get("/api/v1/health").json()["active_sessions"] == 0

    @pytest.mark.parametrize(
        "nested_auth_frame",
        [
            "[" * 15000 + "]" * 15000,
            '{"type":"auth","token":"x","p":' + ("[" * 15000) + "1" + ("]" * 15000) + "}",
        ],
    )
    def test_deeply_nested_json_first_frame_rejected_with_1008_without_crash(
        self, nested_auth_frame: str
    ) -> None:
        assert len(nested_auth_frame.encode("utf-8")) < settings.max_ws_message_bytes
        with (
            TestClient(app) as client,
            client.websocket_connect("/api/v1/ws/conversations/conv-nested-ff") as ws,
        ):
            ws.send_text(nested_auth_frame)
            err = ws.receive_json()
            assert err["type"] == EventType.ERROR.value
            assert err["payload"]["code"] == "invalid_json"
            with pytest.raises(WebSocketDisconnect) as exc_info:
                ws.receive_json()
            assert exc_info.value.code == 1008
        with TestClient(app) as client:
            assert client.get("/api/v1/health").json()["active_sessions"] == 0

    def test_null_top_level_token_does_not_fall_back_to_payload_token(self) -> None:
        with (
            TestClient(app) as client,
            client.websocket_connect("/api/v1/ws/conversations/conv-no-fallback") as ws,
        ):
            ws.send_json(
                {
                    "type": "auth",
                    "token": None,
                    "payload": {"token": settings.session_token},
                }
            )
            err = ws.receive_json()
            assert err["type"] == EventType.ERROR.value
            assert err["payload"]["code"] == "invalid_session_token"
            with pytest.raises(WebSocketDisconnect) as exc_info:
                ws.receive_json()
            assert exc_info.value.code == 1008

    @pytest.mark.parametrize(
        "bad_text",
        [
            "{not-json",
            "[1, 2, 3]",
            '"plain-string"',
            "",
            '{"type": "auth", "token": "abc", "x": NaN}',
            '{"type": "auth", "token": "abc", "x": Infinity}',
        ],
    )
    def test_malformed_or_non_object_json_first_frame_rejected(self, bad_text: str) -> None:
        with (
            TestClient(app) as client,
            client.websocket_connect("/api/v1/ws/conversations/conv-bad-json-ff") as ws,
        ):
            ws.send_text(bad_text)
            err = ws.receive_json()
            assert err["type"] == EventType.ERROR.value
            assert err["payload"]["code"] in {"invalid_json", "invalid_auth_frame"}
            with pytest.raises(WebSocketDisconnect) as exc_info:
                ws.receive_json()
            assert exc_info.value.code == 1008

    @pytest.mark.parametrize(
        "auth_frame",
        [
            {"type": "auth", "token": "USE_VALID", "conversation_id": "conv-other"},
            {"type": "auth", "token": "USE_VALID", "conversation_id": ""},
            {"type": "auth", "token": "USE_VALID", "conversation_id": 123},
            {
                "type": "auth",
                "payload": {"token": "USE_VALID", "conversation_id": "conv-other"},
            },
        ],
    )
    def test_first_frame_auth_conversation_id_mismatch_rejected_with_1008(
        self, auth_frame: dict[str, Any]
    ) -> None:
        frame = json.loads(json.dumps(auth_frame).replace("USE_VALID", settings.session_token))
        with (
            TestClient(app) as client,
            client.websocket_connect("/api/v1/ws/conversations/conv-expected") as ws,
        ):
            ws.send_json(frame)
            err = ws.receive_json()
            assert err["type"] == EventType.ERROR.value
            assert err["payload"]["code"] == "conversation_mismatch"
            with pytest.raises(WebSocketDisconnect) as exc_info:
                ws.receive_json()
            assert exc_info.value.code == 1008


class TestAdversarialReceiveLoop:
    """Receive-loop robustness, byte-limit UTF-8 enforcement, and sibling isolation."""

    def test_utf8_multibyte_overflow_binary_garbage_and_exact_boundary(
        self, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        monkeypatch.setattr(app_config.settings, "max_ws_message_bytes", 1024)
        with (
            TestClient(app) as client,
            client.websocket_connect(
                "/api/v1/ws/conversations/conv-loop-adv",
                headers={"X-AIC-Session-Token": settings.session_token},
            ) as sibling_ws,
            client.websocket_connect(
                "/api/v1/ws/conversations/conv-loop-adv",
                headers={"X-AIC-Session-Token": settings.session_token},
            ) as attacker_ws,
        ):
            _ = sibling_ws.receive_json()
            _ = attacker_ws.receive_json()

            # Exact 1024-byte JSON boundary must succeed
            prefix = '{"type":"client.ping","payload":{"pad":"'
            suffix = '"}}'
            pad_len = 1024 - len(prefix) - len(suffix)
            exact_msg = prefix + ("a" * pad_len) + suffix
            assert len(exact_msg.encode("utf-8")) == 1024
            attacker_ws.send_text(exact_msg)
            assert attacker_ws.receive_json()["type"] == "server.pong"

            # 1025-byte JSON must be rejected
            attacker_ws.send_text(prefix + ("a" * (pad_len + 1)) + suffix)
            err_1025 = attacker_ws.receive_json()
            assert err_1025["payload"]["code"] == "payload_too_large"

            # UTF-8 multi-byte emoji payload: < 1024 chars, > 1024 bytes
            emoji_msg = json.dumps(
                {"type": "client.ping", "payload": {"e": "😀" * 260}},
                ensure_ascii=False,
            )
            assert len(emoji_msg) < 1024
            assert len(emoji_msg.encode("utf-8")) > 1024
            attacker_ws.send_text(emoji_msg)
            err_utf8 = attacker_ws.receive_json()
            assert err_utf8["payload"]["code"] == "payload_too_large"

            # Binary garbage frame
            attacker_ws.send_bytes(b"\xff\xfe\x80\x81")
            assert attacker_ws.receive_json()["payload"]["code"] == "invalid_json"

            # Empty text & malformed JSON
            attacker_ws.send_text("")
            assert attacker_ws.receive_json()["payload"]["code"] == "invalid_json"
            attacker_ws.send_text("{corrupt")
            assert attacker_ws.receive_json()["payload"]["code"] == "invalid_json"

            # Valid non-object JSON
            for scalar in ("[1, 2]", "42", "null", '"str"'):
                attacker_ws.send_text(scalar)
                assert attacker_ws.receive_json()["payload"]["code"] == "invalid_event"

            # Invalid EventEnvelope payloads
            bad_envelopes: list[dict[str, Any]] = [
                {"payload": {}},
                {"type": "visual.state", "payload": [1, 2]},
                {"type": "visual.state", "conversation_id": "", "payload": {}},
                {"type": "   ", "payload": {}},
            ]
            for bad_env in bad_envelopes:
                attacker_ws.send_json(bad_env)
                assert attacker_ws.receive_json()["payload"]["code"] == "invalid_event"

            # Unsupported event types in M1 Task 1.2 (audio streaming is M2)
            for unsupported in ("server.pong", "session.ready", "user.audio.chunk"):
                attacker_ws.send_json({"type": unsupported, "payload": {}})
                assert attacker_ws.receive_json()["payload"]["code"] == "unsupported_event_type"

            # Sibling healthy window must remain completely unaffected and responsive
            sibling_ws.send_json({"type": "client.ping", "payload": {"healthy": True}})
            pong = sibling_ws.receive_json()
            assert pong["type"] == "server.pong"
            assert pong["payload"]["echo"] == {"healthy": True}

    @pytest.mark.parametrize(
        "raw_non_finite",
        [
            '{"type":"client.ping","payload":{"v":NaN}}',
            '{"type":"client.ping","payload":{"v":Infinity}}',
            '{"type":"client.ping","payload":{"v":-Infinity}}',
            '{"type":"visual.state","payload":{"emotion":"happy","intensity":NaN}}',
            '{"type":"visual.state","payload":{"emotion":"happy","extra":Infinity}}',
        ],
    )
    def test_non_finite_json_constants_rejected_as_invalid_json(
        self, raw_non_finite: str
    ) -> None:
        with (
            TestClient(app) as client,
            client.websocket_connect(
                "/api/v1/ws/conversations/conv-nan-adv",
                headers={"X-AIC-Session-Token": settings.session_token},
            ) as ws,
        ):
            _ = ws.receive_json()
            ws.send_text(raw_non_finite)
            err = ws.receive_json()
            assert err["type"] == EventType.ERROR.value
            assert err["payload"]["code"] == "invalid_json"

    def test_cross_conversation_spoofing_never_leaks_to_other_session(self) -> None:
        with (
            TestClient(app) as client,
            client.websocket_connect(
                "/api/v1/ws/conversations/conv-victim",
                headers={"X-AIC-Session-Token": settings.session_token},
            ) as victim_ws,
            client.websocket_connect(
                "/api/v1/ws/conversations/conv-attacker",
                headers={"X-AIC-Session-Token": settings.session_token},
            ) as attacker_ws,
        ):
            _ = victim_ws.receive_json()
            _ = attacker_ws.receive_json()

            attacker_ws.send_json(
                {
                    "type": "visual.state",
                    "conversation_id": "conv-victim",
                    "payload": {"emotion": "angry"},
                }
            )
            err = attacker_ws.receive_json()
            assert err["type"] == EventType.ERROR.value
            assert err["payload"]["code"] == "conversation_mismatch"

            # Victim receives only its own ping pong (no spoofed visual.state queued)
            victim_ws.send_json({"type": "client.ping", "payload": {"check": 1}})
            victim_msg = victim_ws.receive_json()
            assert victim_msg["type"] == "server.pong"
            assert victim_msg["payload"]["echo"] == {"check": 1}

    @pytest.mark.parametrize(
        "invalid_visual_payload",
        [
            {"character_id": "", "asset_id": "miku_core_happy"},
            {"character_id": "miku_nakano"},
            {"intensity": -0.01},
            {"intensity": 1.01},
            {"intensity": True},
            {"intensity": "high"},
            {"transition_ms": -1},
            {"transition_ms": True},
            {"transition_ms": 1.5},
            {
                "character_id": "miku_nakano",
                "asset_id": "miku_core_happy",
                "intensity": True,
            },
            {
                "character_id": "miku_nakano",
                "asset_id": "miku_core_happy",
                "transition_ms": True,
            },
            {"state": 12345},
            {"emotion": ["not-a-string"]},
            {"scene": {"nested": "bad"}},
            {"outfit": 99},
            {"effects": "not-a-list"},
            {"effects": [123]},
        ],
    )
    def test_invalid_visual_state_payloads_rejected_and_not_broadcast(
        self, invalid_visual_payload: dict[str, Any]
    ) -> None:
        with (
            TestClient(app) as client,
            client.websocket_connect(
                "/api/v1/ws/conversations/conv-vs-adv",
                headers={"X-AIC-Session-Token": settings.session_token},
            ) as sibling_ws,
            client.websocket_connect(
                "/api/v1/ws/conversations/conv-vs-adv",
                headers={"X-AIC-Session-Token": settings.session_token},
            ) as sender_ws,
        ):
            _ = sibling_ws.receive_json()
            _ = sender_ws.receive_json()

            sender_ws.send_json({"type": "visual.state", "payload": invalid_visual_payload})
            err = sender_ws.receive_json()
            assert err["type"] == EventType.ERROR.value
            assert err["payload"]["code"] == "invalid_visual_state"

            sibling_ws.send_json({"type": "client.ping", "payload": {"clean": True}})
            sibling_msg = sibling_ws.receive_json()
            assert sibling_msg["type"] == "server.pong"

    def test_deeply_nested_json_post_auth_returns_invalid_json_and_keeps_connection_alive(
        self,
    ) -> None:
        deeply_nested = ("[" * 15000) + ("]" * 15000)
        assert len(deeply_nested.encode("utf-8")) < settings.max_ws_message_bytes
        with (
            TestClient(app) as client,
            client.websocket_connect(
                "/api/v1/ws/conversations/conv-nested-loop",
                headers={"X-AIC-Session-Token": settings.session_token},
            ) as ws,
        ):
            ready = ws.receive_json()
            assert ready["type"] == EventType.SESSION_READY.value

            ws.send_text(deeply_nested)
            err = ws.receive_json()
            assert err["type"] == EventType.ERROR.value
            assert err["payload"]["code"] == "invalid_json"

            ws.send_json({"type": "client.ping", "payload": {"after_nested": True}})
            pong = ws.receive_json()
            assert pong["type"] == "server.pong"
            assert pong["payload"]["echo"] == {"after_nested": True}

    def test_json_nesting_depth_boundary_and_rejection_testclient(self) -> None:
        """Depth <= 64 succeeds while 65..900 & 15000 return invalid_json without ASGI crash."""

        def _nest_list(depth: int) -> str:
            return ("[" * depth) + "1" + ("]" * depth)

        def _nest_dict(depth: int) -> str:
            return ('{"k":' * depth) + "1" + ("}" * depth)

        with TestClient(app) as client:
            with (
                client.websocket_connect(
                    "/api/v1/ws/conversations/conv-depth-tc",
                    headers={"X-AIC-Session-Token": settings.session_token},
                ) as sibling_ws,
                client.websocket_connect(
                    "/api/v1/ws/conversations/conv-depth-tc",
                    headers={"X-AIC-Session-Token": settings.session_token},
                ) as sender_ws,
            ):
                assert sibling_ws.receive_json()["type"] == EventType.SESSION_READY.value
                assert sender_ws.receive_json()["type"] == EventType.SESSION_READY.value

                # Payload depth 50 and 62 -> total root JSON depth 52 and 64 (<= MAX_WS_JSON_DEPTH)
                for inner_depth in (50, 62):
                    for mk in (_nest_list, _nest_dict):
                        sender_ws.send_text(
                            '{"type":"client.ping","payload":{"n":' + mk(inner_depth) + "}}"
                        )
                        pong = sender_ws.receive_json()
                        assert pong["type"] == "server.pong"

                        sender_ws.send_text(
                            '{"type":"visual.state","payload":{"emotion":"happy","n":'
                            + mk(inner_depth)
                            + "}}"
                        )
                        vis_sender = sender_ws.receive_json()
                        vis_sibling = sibling_ws.receive_json()
                        assert vis_sender["type"] == EventType.VISUAL_STATE.value
                        assert vis_sibling["type"] == EventType.VISUAL_STATE.value

                # Payload depth 63 (total 65 > 64) and 99, 100, 300, 900 -> invalid_json
                for bad_depth in (63, 99, 100, 300, 900):
                    for mk in (_nest_list, _nest_dict):
                        for msg_type in ("client.ping", "visual.state", "error"):
                            sender_ws.send_text(
                                '{"type":"'
                                + msg_type
                                + '","payload":{"n":'
                                + mk(bad_depth)
                                + "}}"
                            )
                            err = sender_ws.receive_json()
                            assert err["type"] == EventType.ERROR.value
                            assert err["payload"]["code"] == "invalid_json"

                # Sender and sibling sockets stay alive and responsive
                sender_ws.send_json({"type": "client.ping", "payload": {"still_alive": True}})
                assert sender_ws.receive_json()["type"] == "server.pong"
                sibling_ws.send_json({"type": "client.ping", "payload": {"sibling_alive": True}})
                assert sibling_ws.receive_json()["type"] == "server.pong"

            # First-frame auth with depth 99, 300, 900 -> error.invalid_json + close 1008
            for bad_depth in (99, 300, 900):
                with client.websocket_connect(
                    "/api/v1/ws/conversations/conv-depth-ff"
                ) as auth_ws:
                    auth_ws.send_text(
                        '{"type":"auth","token":"'
                        + settings.session_token
                        + '","extra":'
                        + _nest_list(bad_depth)
                        + "}"
                    )
                    err = auth_ws.receive_json()
                    assert err["type"] == EventType.ERROR.value
                    assert err["payload"]["code"] == "invalid_json"
                    with pytest.raises(WebSocketDisconnect) as exc_info:
                        auth_ws.receive_json()
                    assert exc_info.value.code == 1008

    async def test_json_nesting_depth_99_to_900_over_real_tcp_dual_client(
        self, caplog: pytest.LogCaptureFixture
    ) -> None:
        """Real TCP SidecarServer rejects 99..900 depth with invalid_json & zero ASGI errors."""

        def _nest_list(depth: int) -> str:
            return ("[" * depth) + "1" + ("]" * depth)

        def _nest_dict(depth: int) -> str:
            return ('{"k":' * depth) + "1" + ("}" * depth)

        caplog.set_level("ERROR", logger="uvicorn.error")
        test_app = create_app()
        uv_config = uvicorn.Config(
            app=test_app,
            host="127.0.0.1",
            port=0,
            log_level="warning",
            access_log=False,
        )
        handshake_buffer = io.StringIO()
        server = SidecarServer(
            uv_config,
            app_version=settings.version,
            fastapi_app=test_app,
            ready_stream=handshake_buffer,
        )
        serve_task = asyncio.create_task(server.serve())
        try:
            while not server.started:
                await asyncio.sleep(0.02)
            bound_port = int(json.loads(handshake_buffer.getvalue().strip())["port"])
            ws_uri = f"ws://127.0.0.1:{bound_port}/api/v1/ws/conversations/conv-depth-tcp"

            async with (
                websockets.connect(
                    ws_uri,
                    additional_headers={"X-AIC-Session-Token": settings.session_token},
                ) as sibling_ws,
                websockets.connect(
                    ws_uri,
                    additional_headers={"X-AIC-Session-Token": settings.session_token},
                ) as sender_ws,
            ):
                _ = json.loads(await asyncio.wait_for(sibling_ws.recv(), timeout=3.0))
                _ = json.loads(await asyncio.wait_for(sender_ws.recv(), timeout=3.0))

                # Depth 50 inside payload must succeed over real TCP
                await sender_ws.send(
                    '{"type":"client.ping","payload":{"n":' + _nest_dict(50) + "}}"
                )
                pong_50 = json.loads(await asyncio.wait_for(sender_ws.recv(), timeout=3.0))
                assert pong_50["type"] == "server.pong"

                await sender_ws.send(
                    '{"type":"visual.state","payload":{"emotion":"happy","n":'
                    + _nest_list(50)
                    + "}}"
                )
                vis_50_s = json.loads(await asyncio.wait_for(sender_ws.recv(), timeout=3.0))
                vis_50_sib = json.loads(await asyncio.wait_for(sibling_ws.recv(), timeout=3.0))
                assert vis_50_s["type"] == EventType.VISUAL_STATE.value
                assert vis_50_sib["type"] == EventType.VISUAL_STATE.value

                # Depths 99, 100, 300, 900 across client.ping, visual.state, error must not crash
                for bad_depth in (99, 100, 300, 900):
                    for mk in (_nest_list, _nest_dict):
                        for msg_type in ("client.ping", "visual.state", "error"):
                            await sender_ws.send(
                                '{"type":"'
                                + msg_type
                                + '","payload":{"n":'
                                + mk(bad_depth)
                                + "}}"
                            )
                            err = json.loads(
                                await asyncio.wait_for(sender_ws.recv(), timeout=3.0)
                            )
                            assert err["type"] == EventType.ERROR.value
                            assert err["payload"]["code"] == "invalid_json"

                # Both sender and sibling remain healthy
                await sender_ws.send(json.dumps({"type": "client.ping", "payload": {"ok": 1}}))
                assert (
                    json.loads(await asyncio.wait_for(sender_ws.recv(), timeout=3.0))["type"]
                    == "server.pong"
                )
                await sender_ws.send(
                    json.dumps(
                        {
                            "type": "visual.state",
                            "payload": {"emotion": "calm", "intensity": 0.5},
                        }
                    )
                )
                _ = json.loads(await asyncio.wait_for(sender_ws.recv(), timeout=3.0))
                sib_vis = json.loads(await asyncio.wait_for(sibling_ws.recv(), timeout=3.0))
                assert sib_vis["payload"]["emotion"] == "calm"

            # First-frame auth with depth 300 over real TCP -> error.invalid_json + close 1008
            async with websockets.connect(ws_uri) as ff_ws:
                await ff_ws.send(
                    '{"type":"auth","token":"'
                    + settings.session_token
                    + '","extra":'
                    + _nest_dict(300)
                    + "}"
                )
                ff_err = json.loads(await asyncio.wait_for(ff_ws.recv(), timeout=3.0))
                assert ff_err["type"] == EventType.ERROR.value
                assert ff_err["payload"]["code"] == "invalid_json"
                with pytest.raises(ConnectionClosed) as ff_close:
                    await asyncio.wait_for(ff_ws.recv(), timeout=3.0)
                assert ff_close.value.rcvd is not None
                assert ff_close.value.rcvd.code == 1008
        finally:
            server.should_exit = True
            with contextlib.suppress(asyncio.CancelledError):
                await asyncio.wait_for(serve_task, timeout=5.0)

        asgi_errors = [
            rec for rec in caplog.records if rec.levelname in {"ERROR", "CRITICAL"}
        ]
        assert asgi_errors == []

    async def test_unpaired_utf16_surrogates_and_deep_nesting_over_real_tcp_dual_client(
        self,
    ) -> None:
        test_app = create_app()
        uv_config = uvicorn.Config(
            app=test_app,
            host="127.0.0.1",
            port=0,
            log_level="warning",
            access_log=False,
        )
        handshake_buffer = io.StringIO()
        server = SidecarServer(
            uv_config,
            app_version=settings.version,
            fastapi_app=test_app,
            ready_stream=handshake_buffer,
        )
        serve_task = asyncio.create_task(server.serve())
        try:
            while not server.started:
                await asyncio.sleep(0.02)
            bound_port = int(json.loads(handshake_buffer.getvalue().strip())["port"])
            ws_uri = f"ws://127.0.0.1:{bound_port}/api/v1/ws/conversations/conv-surrogate-tcp"

            async with (
                websockets.connect(
                    ws_uri,
                    additional_headers={"X-AIC-Session-Token": settings.session_token},
                ) as sibling_ws,
                websockets.connect(ws_uri) as sender_ws,
            ):
                ready_1 = json.loads(await asyncio.wait_for(sibling_ws.recv(), timeout=3.0))
                assert ready_1["type"] == EventType.SESSION_READY.value

                await sender_ws.send(json.dumps({"type": "auth", "token": settings.session_token}))
                ready_2 = json.loads(await asyncio.wait_for(sender_ws.recv(), timeout=3.0))
                assert ready_2["type"] == EventType.SESSION_READY.value
                assert ready_2["payload"]["active_windows"] == 2

                bad_frames = [
                    '{"type":"visual.state","payload":{"emotion":"\\ud800","intensity":0.5}}',
                    '{"type":"client.ping","payload":{"msg":"\\ud800"}}',
                    '{"type":"error","payload":{"code":"test","message":"\\udfff"}}',
                    '{"type":"visual.state","payload":{"extra":["ok","\\udfff"],"\\ud800":"k"}}',
                    ("[" * 15000) + ("]" * 15000),
                ]
                for frame in bad_frames:
                    await sender_ws.send(frame)
                    err = json.loads(await asyncio.wait_for(sender_ws.recv(), timeout=3.0))
                    assert err["type"] == EventType.ERROR.value
                    assert err["payload"]["code"] == "invalid_json"

                # Valid paired UTF-16 surrogate escape (emoji) must still succeed
                await sender_ws.send(
                    '{"type":"client.ping","payload":{"emoji":"\\ud83d\\ude00"}}'
                )
                pong_emoji = json.loads(await asyncio.wait_for(sender_ws.recv(), timeout=3.0))
                assert pong_emoji["type"] == "server.pong"
                assert pong_emoji["payload"]["echo"] == {"emoji": "\U0001f600"}

                # Sibling window was never dropped and receives clean broadcast afterward
                await sender_ws.send(
                    json.dumps(
                        {
                            "type": "visual.state",
                            "payload": {"emotion": "calm", "intensity": 0.4},
                        }
                    )
                )
                vis_sender = json.loads(await asyncio.wait_for(sender_ws.recv(), timeout=3.0))
                vis_sibling = json.loads(await asyncio.wait_for(sibling_ws.recv(), timeout=3.0))
                assert vis_sender["type"] == EventType.VISUAL_STATE.value
                assert vis_sibling["type"] == EventType.VISUAL_STATE.value
                assert vis_sibling["payload"]["emotion"] == "calm"
        finally:
            server.should_exit = True
            with contextlib.suppress(asyncio.CancelledError):
                await asyncio.wait_for(serve_task, timeout=5.0)


class TestAdversarialConcurrencyAndFanOut:
    """High-concurrency multi-conversation stress, race guards, and dead-socket cleanup."""

    async def test_close_all_rejects_late_connect_and_leaves_zero_connections(self) -> None:
        hub = SessionHub()
        initial_ws = _StressWebSocket()
        late_ws = _StressWebSocket()

        await hub.connect("conv-race", initial_ws)
        assert await hub.close_all(code=1001, reason="Server shutting down") == 1
        assert hub.is_closing is True

        with pytest.raises(SessionHubClosingError):
            await hub.connect("conv-race", late_ws)
        assert hub.active_connections_count == 0
        assert hub.active_conversations_count == 0

        # Endpoint-level check: late-arriving WS against closing hub gets 1001 without session.ready
        test_app = create_app()
        await get_session_hub(test_app).close_all(code=1001, reason="Server shutting down")
        with (
            TestClient(test_app) as client,
        ):
            # Re-simulate closing state inside active lifespan (as shutdown begins)
            test_hub = get_session_hub(test_app)
            await test_hub.close_all(code=1001, reason="Server shutting down")
            with (
                pytest.raises(WebSocketDisconnect) as exc_info,
                client.websocket_connect(
                    "/api/v1/ws/conversations/conv-race-ep",
                    headers={"X-AIC-Session-Token": settings.session_token},
                ),
            ):
                pass
            assert exc_info.value.code == 1001
            assert test_hub.active_connections_count == 0

    async def test_session_hub_24_windows_concurrent_fanout_and_dead_pruning(self) -> None:
        hub = SessionHub()
        sockets_by_conv: dict[str, list[_StressWebSocket]] = {}

        async def _connect_one(conv_idx: int, win_idx: int) -> None:
            conv_id = f"conv-{conv_idx}"
            fail_on = 2 if win_idx % 2 == 1 else None
            ws = _StressWebSocket(fail_on_call=fail_on, delay_s=0.002)
            await hub.connect(conv_id, ws)
            sockets_by_conv.setdefault(conv_id, []).append(ws)

        await asyncio.gather(
            *(_connect_one(c, w) for c in range(4) for w in range(6))
        )
        assert hub.active_conversations_count == 4
        assert hub.active_connections_count == 24

        # Round 1: all 24 succeed (fail_on_call == 2 triggers on 2nd send)
        r1_tasks = [
            hub.broadcast(
                f"conv-{c}",
                EventEnvelope.create(
                    event_type=EventType.VISUAL_STATE,
                    conversation_id=f"conv-{c}",
                    payload={"emotion": f"r1_{c}"},
                ),
            )
            for c in range(4)
        ]
        assert await asyncio.gather(*r1_tasks) == [6, 6, 6, 6]
        assert hub.active_connections_count == 24

        # Round 2: 3 odd sockets per conversation fail mid-broadcast and are pruned
        r2_tasks = [
            hub.broadcast(
                f"conv-{c}",
                EventEnvelope.create(
                    event_type=EventType.VISUAL_STATE,
                    conversation_id=f"conv-{c}",
                    payload={"emotion": f"r2_{c}"},
                ),
            )
            for c in range(4)
        ]
        assert await asyncio.gather(*r2_tasks) == [3, 3, 3, 3]
        assert hub.active_connections_count == 12
        assert hub.active_conversations_count == 4

        # Close remaining 12 sockets via close_all(1001)
        closed = await hub.close_all(code=1001, reason="Stress teardown")
        assert closed == 12
        assert hub.active_connections_count == 0
        assert hub.active_conversations_count == 0

    async def test_24_real_websockets_concurrent_stress_with_live_health(self) -> None:
        test_app = create_app()
        uv_config = uvicorn.Config(
            app=test_app,
            host="127.0.0.1",
            port=0,
            log_level="warning",
            access_log=False,
        )
        handshake_buffer = io.StringIO()
        server = SidecarServer(
            uv_config,
            app_version=settings.version,
            fastapi_app=test_app,
            ready_stream=handshake_buffer,
        )
        serve_task = asyncio.create_task(server.serve())
        clients: list[tuple[int, str, Any]] = []
        try:
            while not server.started:
                await asyncio.sleep(0.02)
            bound_port = int(json.loads(handshake_buffer.getvalue().strip())["port"])

            # Verify pre-accept query-string rejection over real TCP
            with pytest.raises(InvalidStatus) as qs_exc:
                async with websockets.connect(
                    f"ws://127.0.0.1:{bound_port}/api/v1/ws/conversations/conv-qs"
                    f"?token={settings.session_token}",
                    additional_headers={"X-AIC-Session-Token": settings.session_token},
                ):
                    pass
            assert qs_exc.value.response.status_code == 403

            async def _open_client(idx: int) -> tuple[int, str, Any]:
                conv_id = f"conv-live-{idx % 4}"
                uri = f"ws://127.0.0.1:{bound_port}/api/v1/ws/conversations/{conv_id}"
                if idx % 2 == 0:
                    ws = await websockets.connect(
                        uri,
                        additional_headers={"X-AIC-Session-Token": settings.session_token},
                    )
                else:
                    ws = await websockets.connect(uri)
                    await ws.send(json.dumps({"type": "auth", "token": settings.session_token}))
                ready = json.loads(await asyncio.wait_for(ws.recv(), timeout=3.0))
                assert ready["type"] == EventType.SESSION_READY.value
                return (idx, conv_id, ws)

            clients = list(await asyncio.gather(*(_open_client(i) for i in range(24))))

            async with httpx.AsyncClient() as http:
                health_24 = await http.get(f"http://127.0.0.1:{bound_port}/api/v1/health")
                assert health_24.status_code == 200
                assert health_24.json()["active_sessions"] == 24

            # Broadcast one visual.state per conversation concurrently
            await asyncio.gather(
                *(
                    clients[c][2].send(
                        json.dumps(
                            {
                                "type": "visual.state",
                                "conversation_id": f"conv-live-{c}",
                                "payload": {"emotion": f"happy_{c}", "intensity": 0.75},
                            }
                        )
                    )
                    for c in range(4)
                )
            )

            async def _verify_recv(idx: int, conv_id: str, ws: Any) -> None:
                msg = json.loads(await asyncio.wait_for(ws.recv(), timeout=3.0))
                assert msg["type"] == EventType.VISUAL_STATE.value
                assert msg["conversation_id"] == conv_id
                assert msg["payload"]["emotion"] == f"happy_{idx % 4}"

            await asyncio.gather(*(_verify_recv(i, c, w) for i, c, w in clients))

            # Disconnect all 24 concurrently and verify exact cleanup via /health
            await asyncio.gather(*(w.close() for _, _, w in clients))
            clients.clear()

            hub = get_session_hub(test_app)
            for _ in range(40):
                if hub.active_connections_count == 0:
                    break
                await asyncio.sleep(0.05)

            assert hub.active_connections_count == 0
            assert hub.active_conversations_count == 0
            async with httpx.AsyncClient() as http:
                health_0 = await http.get(f"http://127.0.0.1:{bound_port}/api/v1/health")
                assert health_0.status_code == 200
                assert health_0.json()["active_sessions"] == 0
        finally:
            for _, _, w in clients:
                with contextlib.suppress(Exception):
                    await w.close()
            server.should_exit = True
            with contextlib.suppress(asyncio.CancelledError):
                await asyncio.wait_for(serve_task, timeout=5.0)


class TestAdversarialSidecarLifecycle:
    """Real subprocess CLI handshake, dual-window live WS sync, and 1001 shutdown."""

    async def test_live_sidecar_dual_ws_and_graceful_1001_shutdown(self) -> None:
        token = f"adv-live-token-{secrets.token_urlsafe(16)}"
        env = dict(os.environ)
        env["AIC_SESSION_TOKEN"] = token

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
            cwd=BACKEND_DIR,
            env=env,
            stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.PIPE,
            creationflags=creationflags,
        )
        ready_line = ""
        stdout_rest = ""
        stderr_out = ""
        try:
            assert proc.stdout is not None
            ready_bytes = await asyncio.wait_for(proc.stdout.readline(), timeout=10.0)
            ready_line = ready_bytes.decode("utf-8")
            assert ready_line.strip(), "Expected JSON ready handshake on stdout"
            handshake = json.loads(ready_line)
            assert handshake["status"] == "ready"
            assert handshake["host"] == "127.0.0.1"
            assert isinstance(handshake["port"], int)
            assert handshake["port"] > 0
            assert token not in ready_line
            assert token[:6] not in ready_line

            port = handshake["port"]
            ws_uri = f"ws://127.0.0.1:{port}/api/v1/ws/conversations/live-conv"
            http_base = f"http://127.0.0.1:{port}"

            async with (
                websockets.connect(
                    ws_uri,
                    additional_headers={"X-AIC-Session-Token": token},
                ) as ws_header,
                websockets.connect(ws_uri) as ws_ff,
                httpx.AsyncClient(base_url=http_base, timeout=5.0) as http_client,
            ):
                ready_1 = json.loads(await asyncio.wait_for(ws_header.recv(), timeout=3.0))
                assert ready_1["type"] == "session.ready"
                assert ready_1["payload"]["active_windows"] == 1

                await ws_ff.send(json.dumps({"type": "auth", "token": token}))
                ready_2 = json.loads(await asyncio.wait_for(ws_ff.recv(), timeout=3.0))
                assert ready_2["type"] == "session.ready"
                assert ready_2["payload"]["active_windows"] == 2

                health = await http_client.get("/api/v1/health")
                assert health.status_code == 200
                assert health.json()["active_sessions"] == 2

                await ws_header.send(
                    json.dumps(
                        {
                            "type": "client.ping",
                            "conversation_id": "live-conv",
                            "turn_id": "t-ping",
                            "payload": {"probe": 99},
                        }
                    )
                )
                pong = json.loads(await asyncio.wait_for(ws_header.recv(), timeout=3.0))
                assert pong["type"] == "server.pong"
                assert pong["turn_id"] == "t-ping"
                assert pong["payload"]["echo"] == {"probe": 99}

                await ws_header.send(
                    json.dumps(
                        {
                            "type": "visual.state",
                            "conversation_id": "live-conv",
                            "turn_id": "t-vis",
                            "payload": {
                                "character_id": "miku_nakano",
                                "asset_id": "miku_core_happy",
                                "state": "speaking",
                                "emotion": "happy",
                                "intensity": 0.9,
                            },
                        }
                    )
                )
                vis_1 = json.loads(await asyncio.wait_for(ws_header.recv(), timeout=3.0))
                vis_2 = json.loads(await asyncio.wait_for(ws_ff.recv(), timeout=3.0))
                assert vis_1["type"] == "visual.state"
                assert vis_2["type"] == "visual.state"
                assert vis_1["event_id"] == vis_2["event_id"]
                assert vis_2["payload"]["emotion"] == "happy"

                _terminate_sidecar_gracefully(proc)

                with pytest.raises(ConnectionClosed) as exc1:
                    await asyncio.wait_for(ws_header.recv(), timeout=5.0)
                with pytest.raises(ConnectionClosed) as exc2:
                    await asyncio.wait_for(ws_ff.recv(), timeout=5.0)

                assert exc1.value.rcvd is not None
                assert exc1.value.rcvd.code == 1001
                assert exc2.value.rcvd is not None
                assert exc2.value.rcvd.code == 1001

            stdout_bytes, stderr_bytes = await asyncio.wait_for(proc.communicate(), timeout=10.0)
            stdout_rest = stdout_bytes.decode("utf-8")
            stderr_out = stderr_bytes.decode("utf-8")
        finally:
            if proc.returncode is None:
                proc.kill()
                stdout_bytes, stderr_bytes = await proc.communicate()
                stdout_rest = stdout_bytes.decode("utf-8")
                stderr_out = stderr_bytes.decode("utf-8")

        stdout_lines = [ln for ln in (ready_line + stdout_rest).splitlines() if ln.strip()]
        assert len(stdout_lines) == 1
        assert "127.0.0.1:ephemeral" in stderr_out
        combined = ready_line + stdout_rest + stderr_out
        assert token not in combined
        assert token[:6] not in combined

    @pytest.mark.parametrize(
        ("cli_args", "token_override"),
        [
            (["--host", "0.0.0.0", "--port", "0"], "valid-cli-token-123"),
            (["--host", "192.168.1.10", "--port", "0"], "valid-cli-token-123"),
            (["--host", "127.0.0.1", "--port", "80"], "valid-cli-token-123"),
            (["--host", "127.0.0.1", "--port", "70000"], "valid-cli-token-123"),
            (["--host", "127.0.0.1", "--port", "0"], ""),
            (["--host", "127.0.0.1", "--port", "0"], "   "),
        ],
    )
    def test_cli_rejects_invalid_host_port_and_token(
        self, cli_args: list[str], token_override: str
    ) -> None:
        env = dict(os.environ)
        env["AIC_SESSION_TOKEN"] = token_override
        res = subprocess.run(
            [sys.executable, "-m", "app.cli", *cli_args],
            cwd=BACKEND_DIR,
            env=env,
            capture_output=True,
            text=True,
            timeout=10,
            check=False,
        )
        assert res.returncode != 0
        assert res.stdout.strip() == ""
        if token_override.strip():
            assert token_override not in res.stderr
            assert token_override[:6] not in res.stderr

    @pytest.mark.parametrize(
        ("env_key", "env_val"),
        [
            ("AIC_HOST", "0.0.0.0"),
            ("AIC_PORT", "80"),
        ],
    )
    def test_cli_rejects_invalid_env_overrides_cleanly_with_rc2(
        self, env_key: str, env_val: str
    ) -> None:
        env = dict(os.environ)
        env["AIC_SESSION_TOKEN"] = "valid-env-token-12345"
        env[env_key] = env_val
        res = subprocess.run(
            [sys.executable, "-m", "app.cli"],
            cwd=BACKEND_DIR,
            env=env,
            capture_output=True,
            text=True,
            timeout=10,
            check=False,
        )
        assert res.returncode == 2
        assert res.stdout.strip() == ""
        assert "Configuration error:" in res.stderr
        assert "Traceback" not in res.stderr
        assert "valid-env-token-12345" not in res.stderr

    def test_settings_rejects_whitespace_token_and_out_of_range_ports(self) -> None:
        with pytest.raises(ValueError):
            Settings(session_token="")
        with pytest.raises(ValueError):
            Settings(session_token="   ")
        with pytest.raises(ValueError):
            Settings(host="192.168.1.10")
        with pytest.raises(ValueError):
            Settings(port=80)
        with pytest.raises(ValueError):
            Settings(port=70000)


class TestAdversarialConfigCharactersAndEnvExample:
    """Adversarial checks for /api/v1/config, /api/v1/characters, and .env.example."""

    async def test_non_ascii_http_session_token_returns_401_without_crash(self) -> None:
        from fastapi import HTTPException

        for non_ascii_tok in ("café", "こんにちは"):
            with pytest.raises(HTTPException) as exc_info:
                await verify_session_token(x_aic_session_token=non_ascii_tok)
            assert exc_info.value.status_code == 401

        # Also exercise raw TCP HTTP request carrying non-ASCII UTF-8 bytes in header
        test_app = create_app()
        uv_config = uvicorn.Config(
            app=test_app,
            host="127.0.0.1",
            port=0,
            log_level="warning",
            access_log=False,
        )
        handshake_buffer = io.StringIO()
        server = SidecarServer(
            uv_config,
            app_version=settings.version,
            fastapi_app=test_app,
            ready_stream=handshake_buffer,
        )
        serve_task = asyncio.create_task(server.serve())
        try:
            while not server.started:
                await asyncio.sleep(0.02)
            bound_port = int(json.loads(handshake_buffer.getvalue().strip())["port"])
            reader, writer = await asyncio.open_connection("127.0.0.1", bound_port)
            try:
                raw_http = (
                    f"GET /api/v1/config HTTP/1.1\r\n"
                    f"Host: 127.0.0.1:{bound_port}\r\n"
                    f"Connection: close\r\n"
                    f"X-AIC-Session-Token: café\r\n"
                    f"\r\n"
                ).encode()
                writer.write(raw_http)
                await writer.drain()
                status_line = await asyncio.wait_for(reader.readline(), timeout=2.0)
                assert "401" in status_line.decode("ascii", errors="replace")
            finally:
                writer.close()
                await writer.wait_closed()
        finally:
            server.should_exit = True
            with contextlib.suppress(asyncio.CancelledError):
                await asyncio.wait_for(serve_task, timeout=5.0)

    def test_config_and_characters_auth_and_zero_secret_leak(self) -> None:
        with TestClient(app) as client:
            for endpoint in ("/api/v1/config", "/api/v1/characters"):
                assert client.get(endpoint).status_code == 401
                assert client.get(endpoint, headers={"X-AIC-Session-Token": ""}).status_code == 401
                assert (
                    client.get(endpoint, headers={"X-AIC-Session-Token": "   "}).status_code == 401
                )
                assert (
                    client.get(endpoint, headers={"X-AIC-Session-Token": "wrong"}).status_code
                    == 401
                )

            cfg_res = client.get(
                "/api/v1/config",
                headers={"X-AIC-Session-Token": settings.session_token},
            )
            assert cfg_res.status_code == 200
            assert set(cfg_res.json().keys()) == {
                "version",
                "environment",
                "default_output_language",
                "default_subtitle_languages",
                "ai_access_mode",
            }
            for forbidden in ("session_token", "database_path", "secret", "api_key"):
                assert forbidden not in cfg_res.text.lower()
            assert settings.session_token not in cfg_res.text

    def test_characters_skips_corrupt_and_traversal_packs_without_path_leak(
        self, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        outside_img = tmp_path / "outside_secret.webp"
        outside_img.write_bytes(_make_valid_webp_bytes())

        chars_dir = tmp_path / "chars"
        chars_dir.mkdir()
        _write_test_pack(
            chars_dir / "valid_pack",
            character_id="valid_char",
            asset_rel_path="assets/idle.webp",
            create_asset_at=chars_dir / "valid_pack" / "assets" / "idle.webp",
        )
        corrupt_dir = chars_dir / "corrupt_pack"
        corrupt_dir.mkdir()
        (corrupt_dir / "manifest.json").write_text("{corrupt json", encoding="utf-8")

        _write_test_pack(
            chars_dir / "traversal_pack",
            character_id="evil_traversal",
            asset_rel_path="../../outside_secret.webp",
            create_asset_at=None,
        )

        monkeypatch.setattr(app_config.settings, "characters_dir", str(chars_dir))
        with TestClient(app) as client:
            res = client.get(
                "/api/v1/characters",
                headers={"X-AIC-Session-Token": settings.session_token},
            )
            assert res.status_code == 200
            data = res.json()
            assert data["total"] == 1
            assert [c["character_id"] for c in data["characters"]] == ["valid_char"]
            assert str(tmp_path) not in res.text
            assert str(chars_dir) not in res.text
            assert settings.session_token not in res.text

    def test_characters_invalid_duplicate_id_does_not_shadow_valid_pack(
        self, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        """Regression test: broken/traversal packs with same character_id never hide valid pack."""
        # Case 1: valid sorted before broken
        chars_dir_1 = tmp_path / "chars_shadow_1"
        chars_dir_1.mkdir()
        _write_test_pack(
            chars_dir_1 / "01_valid",
            character_id="shared_char",
            asset_rel_path="assets/idle.webp",
            create_asset_at=chars_dir_1 / "01_valid" / "assets" / "idle.webp",
        )
        _write_test_pack(
            chars_dir_1 / "02_broken",
            character_id="shared_char",
            asset_rel_path="../../missing.webp",
            create_asset_at=None,
        )

        monkeypatch.setattr(app_config.settings, "characters_dir", str(chars_dir_1))
        with TestClient(app) as client:
            res = client.get(
                "/api/v1/characters",
                headers={"X-AIC-Session-Token": settings.session_token},
            )
            assert res.status_code == 200
            data = res.json()
            assert data["total"] == 1
            assert [c["character_id"] for c in data["characters"]] == ["shared_char"]

        # Case 2: broken sorted before valid
        chars_dir_2 = tmp_path / "chars_shadow_2"
        chars_dir_2.mkdir()
        _write_test_pack(
            chars_dir_2 / "01_broken",
            character_id="shared_char",
            asset_rel_path="../../missing.webp",
            create_asset_at=None,
        )
        _write_test_pack(
            chars_dir_2 / "02_valid",
            character_id="shared_char",
            asset_rel_path="assets/idle.webp",
            create_asset_at=chars_dir_2 / "02_valid" / "assets" / "idle.webp",
        )

        monkeypatch.setattr(app_config.settings, "characters_dir", str(chars_dir_2))
        with TestClient(app) as client:
            res = client.get(
                "/api/v1/characters",
                headers={"X-AIC-Session-Token": settings.session_token},
            )
            assert res.status_code == 200
            data = res.json()
            assert data["total"] == 1
            assert [c["character_id"] for c in data["characters"]] == ["shared_char"]

    def test_env_example_contains_zero_secrets(self) -> None:
        env_example = (BACKEND_DIR / ".env.example").read_text(encoding="utf-8")
        secret_patterns = [
            r"sk-[A-Za-z0-9]{16,}",
            r"AIza[0-9A-Za-z\-_]{20,}",
            r"ghp_[A-Za-z0-9]{20,}",
            r"AKIA[0-9A-Z]{16}",
            r"BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY",
        ]
        for pattern in secret_patterns:
            assert not re.search(pattern, env_example)
        for line in env_example.splitlines():
            stripped = line.strip()
            if stripped and not stripped.startswith("#"):
                assert not stripped.startswith("AIC_SESSION_TOKEN=")
