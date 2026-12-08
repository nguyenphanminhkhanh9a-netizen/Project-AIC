"""Unit and integration tests for SessionHub and WS /api/v1/ws/conversations/{id}."""

from __future__ import annotations

import asyncio
import contextlib
import io
import json
from typing import Any

import pytest
import uvicorn
import websockets
from fastapi.testclient import TestClient
from starlette.websockets import WebSocketDisconnect
from websockets.exceptions import ConnectionClosed

from app.cli import SidecarServer
from app.core import config as app_config
from app.core.config import settings
from app.core.session_hub import SessionHub, get_session_hub
from app.domain.events import EventEnvelope, EventType
from app.main import app, create_app, lifespan


class _FakeWebSocket:
    """Minimal async WebSocket test double for SessionHub concurrency tests."""

    def __init__(self, *, fail_send: bool = False) -> None:
        self.fail_send = fail_send
        self.sent_messages: list[dict[str, Any]] = []
        self.closed_codes: list[tuple[int, str | None]] = []

    async def send_json(self, data: Any, mode: str = "text") -> None:
        _ = mode
        if self.fail_send:
            raise RuntimeError("Simulated broken socket")
        await asyncio.sleep(0)
        self.sent_messages.append(data)

    async def close(self, code: int = 1000, reason: str | None = None) -> None:
        self.closed_codes.append((code, reason))


class TestWebSocketAuthAndSecurity:
    """Authentication, origin allowlist, and query-string rejection tests."""

    def test_header_auth_succeeds_and_emits_session_ready(self) -> None:
        with TestClient(app) as client, client.websocket_connect(
            "/api/v1/ws/conversations/conv-header-1",
            headers={"X-AIC-Session-Token": settings.session_token},
        ) as ws:
            ready = ws.receive_json()
            assert ready["type"] == EventType.SESSION_READY.value
            assert ready["conversation_id"] == "conv-header-1"
            assert ready["payload"]["status"] == "ready"
            assert ready["payload"]["active_windows"] == 1
            assert settings.session_token not in json.dumps(ready)

    def test_first_frame_auth_flat_and_payload_forms_succeed(self) -> None:
        with TestClient(app) as client:
            with client.websocket_connect("/api/v1/ws/conversations/conv-ff-1") as ws:
                ws.send_json({"type": "auth", "token": settings.session_token})
                ready = ws.receive_json()
                assert ready["type"] == EventType.SESSION_READY.value
                assert ready["payload"]["active_windows"] == 1

            with client.websocket_connect("/api/v1/ws/conversations/conv-ff-2") as ws:
                ws.send_json({"type": "auth", "payload": {"token": settings.session_token}})
                ready = ws.receive_json()
                assert ready["type"] == EventType.SESSION_READY.value
                assert ready["payload"]["active_windows"] == 1

    def test_invalid_or_empty_header_token_rejected_with_1008(self) -> None:
        with TestClient(app) as client:
            for bad_token in ("wrong-token", ""):
                with (
                    pytest.raises(WebSocketDisconnect) as exc_info,
                    client.websocket_connect(
                        "/api/v1/ws/conversations/conv-bad-hdr",
                        headers={"X-AIC-Session-Token": bad_token},
                    ),
                ):
                    pass
                assert exc_info.value.code == 1008

    def test_first_frame_auth_invalid_token_returns_error_and_1008(self) -> None:
        with TestClient(app) as client, client.websocket_connect(
            "/api/v1/ws/conversations/conv-bad-ff"
        ) as ws:
            ws.send_json({"type": "auth", "token": "not-the-right-token"})
            err = ws.receive_json()
            assert err["type"] == EventType.ERROR.value
            assert err["payload"]["code"] == "invalid_session_token"
            with pytest.raises(WebSocketDisconnect) as exc_info:
                ws.receive_json()
            assert exc_info.value.code == 1008

    def test_first_frame_non_auth_message_rejected_with_1008(self) -> None:
        with TestClient(app) as client, client.websocket_connect(
            "/api/v1/ws/conversations/conv-non-auth"
        ) as ws:
            ws.send_json({"type": "client.ping", "payload": {}})
            err = ws.receive_json()
            assert err["type"] == EventType.ERROR.value
            assert err["payload"]["code"] == "invalid_auth_frame"
            with pytest.raises(WebSocketDisconnect) as exc_info:
                ws.receive_json()
            assert exc_info.value.code == 1008

    def test_first_frame_auth_timeout_closes_with_1008(
        self, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        monkeypatch.setattr(app_config.settings, "ws_auth_timeout_seconds", 0.05)
        with TestClient(app) as client, client.websocket_connect(
            "/api/v1/ws/conversations/conv-timeout"
        ) as ws:
            err = ws.receive_json()
            assert err["type"] == EventType.ERROR.value
            assert err["payload"]["code"] == "auth_timeout"
            with pytest.raises(WebSocketDisconnect) as exc_info:
                ws.receive_json()
            assert exc_info.value.code == 1008

    @pytest.mark.parametrize(
        "param_name",
        ["token", "session_token", "access_token", "auth", "x-aic-session-token", "TOKEN"],
    )
    def test_query_string_token_always_rejected_with_1008(self, param_name: str) -> None:
        with TestClient(app) as client:
            with (
                pytest.raises(WebSocketDisconnect) as exc_info,
                client.websocket_connect(
                    f"/api/v1/ws/conversations/conv-qs?{param_name}={settings.session_token}",
                    headers={"X-AIC-Session-Token": settings.session_token},
                ),
            ):
                pass
            assert exc_info.value.code == 1008

    @pytest.mark.parametrize(
        "bad_origin",
        ["https://evil.example", "http://127.0.0.1:9999", "*", ""],
    )
    def test_foreign_or_invalid_origin_blocked_with_1008(self, bad_origin: str) -> None:
        with TestClient(app) as client:
            with (
                pytest.raises(WebSocketDisconnect) as exc_info,
                client.websocket_connect(
                    "/api/v1/ws/conversations/conv-origin",
                    headers={
                        "X-AIC-Session-Token": settings.session_token,
                        "Origin": bad_origin,
                    },
                ),
            ):
                pass
            assert exc_info.value.code == 1008

    def test_allowed_tauri_origin_permitted(self) -> None:
        with TestClient(app) as client, client.websocket_connect(
            "/api/v1/ws/conversations/conv-tauri-origin",
            headers={
                "X-AIC-Session-Token": settings.session_token,
                "Origin": "http://localhost:1420",
            },
        ) as ws:
            ready = ws.receive_json()
            assert ready["type"] == EventType.SESSION_READY.value

    def test_blank_conversation_id_rejected_with_1008(self) -> None:
        with TestClient(app) as client:
            with (
                pytest.raises(WebSocketDisconnect) as exc_info,
                client.websocket_connect(
                    "/api/v1/ws/conversations/%20%20%20",
                    headers={"X-AIC-Session-Token": settings.session_token},
                ),
            ):
                pass
            assert exc_info.value.code == 1008


class TestWebSocketHubAndProtocol:
    """Dual-window synchronization, ping/pong, validation errors, and live health."""

    def test_ping_pong_and_dual_window_broadcast_with_live_health(self) -> None:
        with TestClient(app) as client:
            assert client.get("/api/v1/health").json()["active_sessions"] == 0

            with client.websocket_connect(
                "/api/v1/ws/conversations/conv-dual",
                headers={"X-AIC-Session-Token": settings.session_token},
            ) as main_ws:
                ready_1 = main_ws.receive_json()
                assert ready_1["payload"]["active_windows"] == 1
                assert client.get("/api/v1/health").json()["active_sessions"] == 1

                # Ping from main window
                main_ws.send_json(
                    {
                        "type": "client.ping",
                        "conversation_id": "conv-dual",
                        "turn_id": "turn-ping",
                        "payload": {"seq": 42},
                    }
                )
                pong = main_ws.receive_json()
                assert pong["type"] == "server.pong"
                assert pong["turn_id"] == "turn-ping"
                assert pong["payload"]["echo"] == {"seq": 42}

                # Second window (Overlay) joins same conversation via first-frame auth
                with client.websocket_connect("/api/v1/ws/conversations/conv-dual") as overlay_ws:
                    overlay_ws.send_json({"type": "auth", "token": settings.session_token})
                    ready_2 = overlay_ws.receive_json()
                    assert ready_2["payload"]["active_windows"] == 2
                    assert client.get("/api/v1/health").json()["active_sessions"] == 2

                    # Broadcast visual.state from main window -> both windows receive it
                    main_ws.send_json(
                        {
                            "type": "visual.state",
                            "conversation_id": "conv-dual",
                            "turn_id": "turn-1",
                            "payload": {
                                "character_id": "miku_nakano",
                                "asset_id": "miku_core_happy",
                                "state": "speaking",
                                "emotion": "happy",
                                "intensity": 0.8,
                            },
                        }
                    )
                    msg_main = main_ws.receive_json()
                    msg_overlay = overlay_ws.receive_json()
                    assert msg_main["type"] == EventType.VISUAL_STATE.value
                    assert msg_overlay["type"] == EventType.VISUAL_STATE.value
                    assert msg_main["event_id"] == msg_overlay["event_id"]
                    assert msg_overlay["payload"]["character_id"] == "miku_nakano"
                    assert msg_overlay["payload"]["emotion"] == "happy"

                    # Broadcast error event from overlay -> both windows receive it
                    overlay_ws.send_json(
                        {
                            "type": "error",
                            "conversation_id": "conv-dual",
                            "payload": {"code": "render_warn", "message": "fallback frame"},
                        }
                    )
                    err_main = main_ws.receive_json()
                    err_overlay = overlay_ws.receive_json()
                    assert err_main["type"] == EventType.ERROR.value
                    assert err_overlay["payload"]["code"] == "render_warn"

                # Overlay disconnected; main window remains connected
                assert client.get("/api/v1/health").json()["active_sessions"] == 1

            # Both disconnected; hub cleaned up
            assert client.get("/api/v1/health").json()["active_sessions"] == 0
            assert get_session_hub(app).active_conversations_count == 0

    def test_oversized_payload_and_malformed_json_return_structured_error(
        self, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        monkeypatch.setattr(app_config.settings, "max_ws_message_bytes", 1024)
        with TestClient(app) as client, client.websocket_connect(
            "/api/v1/ws/conversations/conv-errors",
            headers={"X-AIC-Session-Token": settings.session_token},
        ) as sibling_ws, client.websocket_connect(
            "/api/v1/ws/conversations/conv-errors",
            headers={"X-AIC-Session-Token": settings.session_token},
        ) as ws:
            _ = sibling_ws.receive_json()
            _ = ws.receive_json()

            # Oversized payload (> 1024 bytes)
            ws.send_text("x" * 2048)
            err_big = ws.receive_json()
            assert err_big["type"] == EventType.ERROR.value
            assert err_big["payload"]["code"] == "payload_too_large"

            # Malformed JSON
            ws.send_text("{bad json")
            err_json = ws.receive_json()
            assert err_json["type"] == EventType.ERROR.value
            assert err_json["payload"]["code"] == "invalid_json"

            # Invalid EventEnvelope
            ws.send_json({"unexpected": "object"})
            err_env = ws.receive_json()
            assert err_env["type"] == EventType.ERROR.value
            assert err_env["payload"]["code"] == "invalid_event"

            # Invalid VisualState bounds
            ws.send_json(
                {
                    "type": "visual.state",
                    "payload": {
                        "character_id": "miku_nakano",
                        "asset_id": "miku_core_happy",
                        "intensity": 2.5,
                    },
                }
            )
            err_vs = ws.receive_json()
            assert err_vs["type"] == EventType.ERROR.value
            assert err_vs["payload"]["code"] == "invalid_visual_state"

            # Cross-conversation mismatch
            ws.send_json(
                {
                    "type": "visual.state",
                    "conversation_id": "conv-other",
                    "payload": {"emotion": "happy"},
                }
            )
            err_mismatch = ws.receive_json()
            assert err_mismatch["type"] == EventType.ERROR.value
            assert err_mismatch["payload"]["code"] == "conversation_mismatch"

            # Hub and sibling connection remain completely healthy
            sibling_ws.send_json({"type": "client.ping", "payload": {"ok": True}})
            pong = sibling_ws.receive_json()
            assert pong["type"] == "server.pong"
            assert pong["payload"]["echo"] == {"ok": True}

    async def test_session_hub_concurrent_broadcast_and_dead_socket_pruning(self) -> None:
        hub = SessionHub()
        healthy_1 = _FakeWebSocket()
        healthy_2 = _FakeWebSocket()
        broken = _FakeWebSocket(fail_send=True)

        await hub.connect("conv-c", healthy_1)
        await hub.connect("conv-c", broken)
        await hub.connect("conv-c", healthy_2)
        assert hub.get_connection_count("conv-c") == 3

        event = EventEnvelope.create(
            event_type=EventType.VISUAL_STATE,
            conversation_id="conv-c",
            payload={"emotion": "happy"},
        )
        delivered_counts = await asyncio.gather(
            hub.broadcast("conv-c", event),
            hub.broadcast("conv-c", event),
        )
        assert all(count == 2 for count in delivered_counts)
        assert hub.get_connection_count("conv-c") == 2
        assert len(healthy_1.sent_messages) == 2
        assert len(healthy_2.sent_messages) == 2

    async def test_lifespan_exit_triggers_session_hub_close_all_1001(self) -> None:
        test_app = create_app()
        fake_ws = _FakeWebSocket()
        hub = get_session_hub(test_app)
        await hub.connect("conv-life", fake_ws)
        assert hub.active_connections_count == 1

        async with lifespan(test_app):
            pass

        assert hub.active_connections_count == 0
        assert fake_ws.closed_codes == [(1001, "Server shutting down")]

    async def test_graceful_shutdown_closes_live_websockets_with_1001(self) -> None:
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
            handshake = json.loads(handshake_buffer.getvalue().strip())
            bound_port = int(handshake["port"])

            uri = f"ws://127.0.0.1:{bound_port}/api/v1/ws/conversations/conv-shutdown"
            async with websockets.connect(
                uri,
                additional_headers={"X-AIC-Session-Token": settings.session_token},
            ) as ws:
                ready_raw = await asyncio.wait_for(ws.recv(), timeout=2.0)
                ready = json.loads(ready_raw)
                assert ready["type"] == EventType.SESSION_READY.value
                assert get_session_hub(test_app).active_connections_count == 1

                # Trigger server shutdown -> SidecarServer.shutdown -> close_all(code=1001)
                server.should_exit = True
                with pytest.raises(ConnectionClosed) as exc_info:
                    await asyncio.wait_for(ws.recv(), timeout=3.0)
                assert exc_info.value.rcvd is not None
                assert exc_info.value.rcvd.code == 1001
        finally:
            server.should_exit = True
            with contextlib.suppress(asyncio.CancelledError):
                await asyncio.wait_for(serve_task, timeout=5.0)
