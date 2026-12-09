"""WebSocket session endpoint for real-time dual-window conversation sync.

Implements Section 8.2 & ADR-008 of AIC_ARCHITECTURE_v0.5.md:
- Single endpoint `WS /api/v1/ws/conversations/{conversation_id}`
- Pre-accept checks: conversation_id, Origin allowlist, no query-string tokens,
  optional `X-AIC-Session-Token` header validation (`1008` on violation).
- First-frame auth handshake when header is omitted (`ws_auth_timeout_seconds`).
- Enforces `max_ws_message_bytes`, structured `EventEnvelope` validation,
  `session.ready`, `client.ping` -> `server.pong`, and `visual.state` / `error`
  fan-out broadcast to all windows sharing `conversation_id`.
"""

from __future__ import annotations

import asyncio
import json
import logging
import math
from collections.abc import Mapping
from datetime import UTC, datetime
from typing import Any

from fastapi import APIRouter, WebSocket, WebSocketDisconnect
from pydantic import ValidationError

from app.api.v1.orchestrator_deps import build_orchestrator_from_state
from app.core import config as app_config
from app.core.security import is_allowed_origin, is_valid_session_token
from app.core.session_hub import SessionHub, SessionHubClosingError, get_session_hub
from app.domain.contracts import VisualState
from app.domain.events import EventEnvelope, EventType
from app.orchestrator.conversation_orchestrator import OrchestratorTurnError

logger = logging.getLogger(__name__)

router = APIRouter()

FORBIDDEN_QUERY_AUTH_PARAMS = frozenset(
    {
        "token",
        "session_token",
        "access_token",
        "auth",
        "x-aic-session-token",
    }
)
MAX_CONVERSATION_ID_LENGTH = 256
MAX_WS_JSON_DEPTH = 64
BROADCASTABLE_EVENT_TYPES = frozenset({EventType.VISUAL_STATE.value, EventType.ERROR.value})


def _is_valid_conversation_id(conversation_id: str) -> bool:
    """Reject empty, whitespace-only, overlong, surrogate, or control-character IDs."""
    if not conversation_id or not conversation_id.strip():
        return False
    if len(conversation_id) > MAX_CONVERSATION_ID_LENGTH:
        return False
    if any(ord(ch) < 32 or ord(ch) == 127 for ch in conversation_id):
        return False
    try:
        conversation_id.encode("utf-8")
    except UnicodeEncodeError:
        return False
    return True


def _reject_non_finite_json(value: str) -> Any:
    """Reject non-RFC-8259 JSON constants (NaN, Infinity, -Infinity)."""
    raise ValueError(f"Non-standard JSON constant '{value}' is not allowed.")


def _validate_no_surrogates(value: Any, *, max_depth: int = MAX_WS_JSON_DEPTH) -> None:
    """Iteratively reject unpaired UTF-16 surrogates and excessive JSON nesting depth."""
    stack: list[tuple[Any, int]] = [(value, 1)]
    while stack:
        current, depth = stack.pop()
        if depth > max_depth:
            raise ValueError(
                f"JSON nesting depth exceeds maximum allowed depth of {max_depth}."
            )
        if isinstance(current, str):
            current.encode("utf-8")
        elif isinstance(current, dict):
            next_depth = depth + 1
            for key, item in current.items():
                if isinstance(key, str):
                    key.encode("utf-8")
                if isinstance(item, str):
                    item.encode("utf-8")
                elif isinstance(item, (dict, list)):
                    stack.append((item, next_depth))
        elif isinstance(current, list):
            next_depth = depth + 1
            for item in current:
                if isinstance(item, str):
                    item.encode("utf-8")
                elif isinstance(item, (dict, list)):
                    stack.append((item, next_depth))


def _decode_ws_json(raw_bytes: bytes) -> Any:
    """Decode UTF-8 JSON while rejecting non-finite numbers, deep recursion, and surrogates."""
    try:
        parsed = json.loads(
            raw_bytes.decode("utf-8"),
            parse_constant=_reject_non_finite_json,
        )
    except RecursionError as exc:
        raise ValueError("JSON nesting depth exceeds maximum recursion limit.") from exc
    _validate_no_surrogates(parsed)
    return parsed


def _extract_raw_bytes(message: Mapping[str, Any]) -> bytes | None:
    """Extract raw payload bytes from an ASGI WebSocket receive message."""
    raw_bytes = message.get("bytes")
    if isinstance(raw_bytes, (bytes, bytearray)):
        return bytes(raw_bytes)
    text_data = message.get("text")
    if isinstance(text_data, str):
        return text_data.encode("utf-8")
    return None


async def _safe_close(websocket: WebSocket, code: int, reason: str) -> None:
    """Close WebSocket tolerating an already-disconnected peer."""
    try:
        await websocket.close(code=code, reason=reason)
    except (WebSocketDisconnect, RuntimeError, OSError):
        pass


async def _send_error_event(
    hub: SessionHub,
    websocket: WebSocket,
    conversation_id: str,
    code: str,
    message: str,
    *,
    turn_id: str | None = None,
    extra: dict[str, Any] | None = None,
) -> None:
    """Send a structured `error` EventEnvelope to a single WebSocket client."""
    payload: dict[str, Any] = {"code": code, "message": message}
    if extra:
        payload.update(extra)
    envelope = EventEnvelope.create(
        event_type=EventType.ERROR,
        conversation_id=conversation_id,
        payload=payload,
        turn_id=turn_id,
    )
    await hub.send_personal(websocket, envelope)


async def _authenticate_first_frame(
    websocket: WebSocket,
    hub: SessionHub,
    conversation_id: str,
) -> bool:
    """Await and validate first-frame JSON auth handshake after accept()."""
    timeout = app_config.settings.ws_auth_timeout_seconds
    max_bytes = app_config.settings.max_ws_message_bytes

    try:
        message = await asyncio.wait_for(websocket.receive(), timeout=timeout)
    except TimeoutError:
        await _send_error_event(
            hub,
            websocket,
            conversation_id,
            "auth_timeout",
            "WebSocket authentication handshake timed out.",
        )
        await _safe_close(websocket, 1008, "Authentication timeout")
        return False
    except WebSocketDisconnect:
        return False

    if message.get("type") == "websocket.disconnect":
        return False

    text_data = message.get("text")
    if not isinstance(text_data, str):
        await _send_error_event(
            hub,
            websocket,
            conversation_id,
            "invalid_auth_frame",
            "First WebSocket frame must be a text JSON auth message.",
        )
        await _safe_close(websocket, 1008, "Invalid auth frame")
        return False

    try:
        raw_bytes = text_data.encode("utf-8")
    except UnicodeEncodeError:
        await _send_error_event(
            hub,
            websocket,
            conversation_id,
            "invalid_json",
            "Malformed JSON in authentication handshake frame.",
        )
        await _safe_close(websocket, 1008, "Invalid auth JSON")
        return False

    if len(raw_bytes) > max_bytes:
        await _send_error_event(
            hub,
            websocket,
            conversation_id,
            "payload_too_large",
            f"Auth frame exceeds maximum size of {max_bytes} bytes.",
            extra={"max_bytes": max_bytes},
        )
        await _safe_close(websocket, 1008, "Auth payload too large")
        return False

    try:
        parsed = _decode_ws_json(raw_bytes)
    except (UnicodeDecodeError, json.JSONDecodeError, ValueError, RecursionError):
        await _send_error_event(
            hub,
            websocket,
            conversation_id,
            "invalid_json",
            "Malformed JSON in authentication handshake frame.",
        )
        await _safe_close(websocket, 1008, "Invalid auth JSON")
        return False

    if not isinstance(parsed, dict) or parsed.get("type") != "auth":
        await _send_error_event(
            hub,
            websocket,
            conversation_id,
            "invalid_auth_frame",
            "First WebSocket frame must have type 'auth'.",
        )
        await _safe_close(websocket, 1008, "Authentication required")
        return False

    candidate_token: str | None = None
    payload = parsed.get("payload")
    if "token" in parsed:
        raw_token = parsed.get("token")
        if isinstance(raw_token, str):
            candidate_token = raw_token
    elif isinstance(payload, dict):
        raw_token = payload.get("token")
        if isinstance(raw_token, str):
            candidate_token = raw_token

    if not is_valid_session_token(candidate_token):
        await _send_error_event(
            hub,
            websocket,
            conversation_id,
            "invalid_session_token",
            "Invalid or missing session token in auth frame.",
        )
        await _safe_close(websocket, 1008, "Invalid session token")
        return False

    auth_conv_candidates: list[Any] = []
    if "conversation_id" in parsed:
        auth_conv_candidates.append(parsed["conversation_id"])
    if isinstance(payload, dict) and "conversation_id" in payload:
        auth_conv_candidates.append(payload["conversation_id"])

    for auth_conv_id in auth_conv_candidates:
        if (
            not isinstance(auth_conv_id, str)
            or not auth_conv_id.strip()
            or auth_conv_id != conversation_id
        ):
            await _send_error_event(
                hub,
                websocket,
                conversation_id,
                "conversation_mismatch",
                "Auth frame conversation_id does not match connected session.",
            )
            await _safe_close(websocket, 1008, "Conversation mismatch")
            return False

    return True


def _validate_visual_state_payload(payload: dict[str, Any]) -> dict[str, Any]:
    """Validate visual.state payload against VisualState contract when applicable."""
    if "intensity" in payload:
        intensity = payload["intensity"]
        if isinstance(intensity, bool) or not isinstance(intensity, (int, float)):
            raise ValueError("VisualState 'intensity' must be a number between 0.0 and 1.0.")
        intensity_float = float(intensity)
        if not math.isfinite(intensity_float) or not (0.0 <= intensity_float <= 1.0):
            raise ValueError("VisualState 'intensity' must be between 0.0 and 1.0.")

    if "transition_ms" in payload:
        transition_ms = payload["transition_ms"]
        if isinstance(transition_ms, bool) or not isinstance(transition_ms, int):
            raise ValueError("VisualState 'transition_ms' must be a non-negative integer.")
        if transition_ms < 0:
            raise ValueError("VisualState 'transition_ms' must be >= 0.")

    if "character_id" in payload or "asset_id" in payload:
        visual_state = VisualState.model_validate(payload)
        return visual_state.model_dump(mode="json")

    for str_field in ("state", "emotion", "scene", "outfit"):
        if str_field in payload and not isinstance(payload[str_field], str):
            raise ValueError(f"VisualState '{str_field}' must be a string.")

    if "effects" in payload:
        effects = payload["effects"]
        if not isinstance(effects, list) or not all(isinstance(item, str) for item in effects):
            raise ValueError("VisualState 'effects' must be a list of strings.")

    return payload


@router.websocket("/conversations/{conversation_id}")
async def conversation_websocket(websocket: WebSocket, conversation_id: str) -> None:
    """Shared WebSocket endpoint for Main Window and Character Overlay sync."""
    if not _is_valid_conversation_id(conversation_id):
        await _safe_close(websocket, 1008, "Invalid conversation_id")
        return

    origin_headers = websocket.headers.getlist("origin")
    if len(origin_headers) > 1 or (
        len(origin_headers) == 1 and not is_allowed_origin(origin_headers[0])
    ):
        await _safe_close(websocket, 1008, "Origin not allowed")
        return

    if any(key.lower() in FORBIDDEN_QUERY_AUTH_PARAMS for key in websocket.query_params):
        await _safe_close(websocket, 1008, "Query-string authentication is forbidden")
        return

    hub = get_session_hub(websocket.app)
    token_headers = websocket.headers.getlist("x-aic-session-token")
    if len(token_headers) > 1:
        await _safe_close(websocket, 1008, "Duplicate session token header")
        return

    header_token = token_headers[0] if token_headers else None
    if header_token is not None and not is_valid_session_token(header_token):
        await _safe_close(websocket, 1008, "Invalid session token")
        return

    if hub.is_closing:
        await _safe_close(websocket, 1001, "Server shutting down")
        return

    await websocket.accept()
    if header_token is None:
        authenticated = await _authenticate_first_frame(websocket, hub, conversation_id)
        if not authenticated:
            return

    try:
        active_windows = await hub.connect(conversation_id, websocket)
    except SessionHubClosingError:
        await _safe_close(websocket, 1001, "Server shutting down")
        return

    turn_tasks: set[asyncio.Task[None]] = set()

    async def _run_user_text_turn(
        text_value: str,
        character_id_value: str,
        turn_id_value: str | None,
    ) -> None:
        orchestrator = await build_orchestrator_from_state(websocket.app.state, hub)
        try:
            await orchestrator.handle_user_text(
                conversation_id,
                text_value,
                character_id=character_id_value,
                turn_id=turn_id_value,
            )
        except OrchestratorTurnError:
            # Already broadcast as structured EventType.ERROR by ConversationOrchestrator
            pass
        except asyncio.CancelledError:
            raise
        except Exception:
            logger.exception("Unexpected error during WebSocket user.text.submit turn")
            await _send_error_event(
                hub,
                websocket,
                conversation_id,
                "turn_execution_failed",
                "Không thể xử lý lượt hội thoại do lỗi nội bộ.",
                turn_id=turn_id_value,
            )

    try:
        ready_envelope = EventEnvelope.create(
            event_type=EventType.SESSION_READY,
            conversation_id=conversation_id,
            payload={
                "status": "ready",
                "active_windows": active_windows,
                "schema_version": "1.0",
            },
        )
        sent = await hub.send_personal(websocket, ready_envelope)
        if not sent:
            return

        while True:
            try:
                message = await websocket.receive()
            except WebSocketDisconnect:
                break

            if message.get("type") == "websocket.disconnect":
                break

            try:
                raw_bytes = _extract_raw_bytes(message)
            except UnicodeEncodeError:
                await _send_error_event(
                    hub,
                    websocket,
                    conversation_id,
                    "invalid_json",
                    "Malformed UTF-8 or JSON WebSocket frame.",
                )
                continue
            if raw_bytes is None:
                continue

            max_bytes = app_config.settings.max_ws_message_bytes
            if len(raw_bytes) > max_bytes:
                await _send_error_event(
                    hub,
                    websocket,
                    conversation_id,
                    "payload_too_large",
                    f"Message exceeds maximum size of {max_bytes} bytes.",
                    extra={"max_bytes": max_bytes},
                )
                continue

            try:
                parsed = _decode_ws_json(raw_bytes)
            except (UnicodeDecodeError, json.JSONDecodeError, ValueError, RecursionError):
                await _send_error_event(
                    hub,
                    websocket,
                    conversation_id,
                    "invalid_json",
                    "Malformed UTF-8 or JSON WebSocket frame.",
                )
                continue

            if not isinstance(parsed, dict):
                await _send_error_event(
                    hub,
                    websocket,
                    conversation_id,
                    "invalid_event",
                    "WebSocket frame must be a JSON object.",
                )
                continue

            envelope_input: dict[str, Any] = dict(parsed)
            if "conversation_id" not in envelope_input:
                envelope_input["conversation_id"] = conversation_id

            try:
                envelope = EventEnvelope.model_validate(envelope_input)
            except ValidationError as exc:
                await _send_error_event(
                    hub,
                    websocket,
                    conversation_id,
                    "invalid_event",
                    f"Invalid EventEnvelope payload: {exc.errors()[0]['msg']}",
                )
                continue

            if envelope.conversation_id != conversation_id:
                await _send_error_event(
                    hub,
                    websocket,
                    conversation_id,
                    "conversation_mismatch",
                    "Event conversation_id does not match connected session.",
                    turn_id=envelope.turn_id,
                )
                continue

            event_type = (
                envelope.type.value if isinstance(envelope.type, EventType) else envelope.type
            )
            if not isinstance(event_type, str) or not event_type.strip():
                await _send_error_event(
                    hub,
                    websocket,
                    conversation_id,
                    "invalid_event",
                    "Event type must be a non-empty string.",
                    turn_id=envelope.turn_id,
                )
                continue

            if event_type == EventType.CLIENT_PING.value:
                pong_envelope = EventEnvelope.create(
                    event_type="server.pong",
                    conversation_id=conversation_id,
                    payload={
                        "timestamp": datetime.now(UTC).isoformat(),
                        "echo": envelope.payload,
                    },
                    turn_id=envelope.turn_id,
                )
                await hub.send_personal(websocket, pong_envelope)
                continue

            if event_type in BROADCASTABLE_EVENT_TYPES:
                outbound_payload = envelope.payload
                if event_type == EventType.VISUAL_STATE.value:
                    try:
                        outbound_payload = _validate_visual_state_payload(envelope.payload)
                    except (ValidationError, ValueError) as exc:
                        await _send_error_event(
                            hub,
                            websocket,
                            conversation_id,
                            "invalid_visual_state",
                            f"Invalid visual.state payload: {exc}",
                            turn_id=envelope.turn_id,
                        )
                        continue

                outbound = EventEnvelope(
                    schema_version=envelope.schema_version,
                    event_id=envelope.event_id,
                    timestamp=envelope.timestamp,
                    conversation_id=conversation_id,
                    turn_id=envelope.turn_id,
                    type=envelope.type,
                    payload=outbound_payload,
                )
                await hub.broadcast(conversation_id, outbound)
                continue

            if event_type == EventType.USER_TEXT_SUBMIT.value:
                raw_text = envelope.payload.get("text")
                if not isinstance(raw_text, str) or not raw_text.strip():
                    await _send_error_event(
                        hub,
                        websocket,
                        conversation_id,
                        "empty_message",
                        "Nội dung tin nhắn không được để trống.",
                        turn_id=envelope.turn_id,
                    )
                    continue
                if len(raw_text.strip()) > 8000:
                    await _send_error_event(
                        hub,
                        websocket,
                        conversation_id,
                        "message_too_long",
                        "Tin nhắn vượt quá giới hạn 8000 ký tự.",
                        turn_id=envelope.turn_id,
                    )
                    continue
                raw_char = envelope.payload.get("character_id")
                char_id = (
                    raw_char.strip()
                    if isinstance(raw_char, str) and raw_char.strip()
                    else "miku_nakano"
                )
                task = asyncio.create_task(
                    _run_user_text_turn(raw_text, char_id, envelope.turn_id)
                )
                turn_tasks.add(task)
                task.add_done_callback(turn_tasks.discard)
                hub.register_turn_task(conversation_id, task, turn_id=envelope.turn_id)
                continue

            if event_type == EventType.USER_TURN_CANCEL.value:
                cancelled_count = hub.cancel_active_turns(
                    conversation_id,
                    turn_id=envelope.turn_id,
                )
                await hub.broadcast(
                    conversation_id,
                    EventEnvelope.create(
                        event_type=EventType.TURN_COMPLETED,
                        conversation_id=conversation_id,
                        turn_id=envelope.turn_id,
                        payload={
                            "turn_id": envelope.turn_id,
                            "status": "cancelled",
                            "cancelled_tasks": cancelled_count,
                        },
                    ),
                )
                continue

            await _send_error_event(
                hub,
                websocket,
                conversation_id,
                "unsupported_event_type",
                f"Unsupported WebSocket event type '{event_type}'.",
                turn_id=envelope.turn_id,
            )
    finally:
        for pending in list(turn_tasks):
            pending.cancel()
        if turn_tasks:
            await asyncio.gather(*turn_tasks, return_exceptions=True)
        await hub.disconnect(conversation_id, websocket)
