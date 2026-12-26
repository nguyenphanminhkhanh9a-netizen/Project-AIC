"""Live 32 ms Silero VAD v5 streaming WebSocket endpoint (PR #95).

- Endpoint: `WS /api/v1/ws/voice-stream` (mounted under `/ws`).
- Security parity with `ws.py`: Origin allowlist, forbidden query-string auth,
  `X-AIC-Session-Token` header or first-frame JSON auth handshake (`1008` on violation),
  and `hub.is_closing` check (`1001`).
- RAM-only PCM16 LE processing (`<= 16_384` bytes/frame) on worker thread via
  `asyncio.to_thread(...)`; emits neural VAD lifecycle events and base64 WAV on utterance end.
"""

from __future__ import annotations

import asyncio
import base64
import json
import logging
from typing import Any, Literal

from fastapi import APIRouter, WebSocket, WebSocketDisconnect

from app.api.v1.ws import FORBIDDEN_QUERY_AUTH_PARAMS, _safe_close
from app.core import config as app_config
from app.core.security import is_allowed_origin, is_valid_session_token
from app.core.session_hub import get_session_hub
from app.providers.silero_vad import (
    SILERO_SAMPLE_RATE,
    SILERO_WINDOW_SAMPLES,
    SileroStreamingVad,
    VoiceStreamEvent,
    get_default_silero_speech_gate,
)

logger = logging.getLogger(__name__)

router = APIRouter()

MAX_BINARY_PCM_BYTES = 16_384


def _format_event_payload(event: VoiceStreamEvent) -> dict[str, Any]:
    if event.kind == "utterance_ready" and event.wav_bytes is not None:
        return {
            "type": "utterance_ready",
            "wav_b64": base64.b64encode(event.wav_bytes).decode("ascii"),
            "duration_ms": event.duration_ms,
            "speech_ms": event.speech_ms,
            "max_prob": round(event.max_prob, 4),
        }
    return {
        "type": event.kind,
        "prob": round(event.prob, 4),
        "rms": round(event.rms, 5),
    }


async def _authenticate_first_frame(websocket: WebSocket) -> bool:
    timeout = app_config.settings.ws_auth_timeout_seconds
    max_bytes = app_config.settings.max_ws_message_bytes
    try:
        message = await asyncio.wait_for(websocket.receive(), timeout=timeout)
    except (TimeoutError, WebSocketDisconnect):
        await _safe_close(websocket, 1008, "Authentication timeout")
        return False

    if message.get("type") == "websocket.disconnect":
        return False

    text_data = message.get("text")
    if not isinstance(text_data, str) or len(text_data.encode("utf-8")) > max_bytes:
        await _safe_close(websocket, 1008, "Invalid auth frame")
        return False

    try:
        parsed = json.loads(text_data)
    except (json.JSONDecodeError, ValueError):
        await _safe_close(websocket, 1008, "Invalid auth JSON")
        return False

    if not isinstance(parsed, dict) or parsed.get("type") != "auth":
        await _safe_close(websocket, 1008, "Authentication required")
        return False

    token = parsed.get("token")
    if not isinstance(token, str) or not is_valid_session_token(token):
        await _safe_close(websocket, 1008, "Invalid session token")
        return False
    return True


@router.websocket("/voice-stream")
async def voice_stream_websocket(websocket: WebSocket) -> None:
    """Real-time 32 ms PCM16 LE streaming endpoint backed by Silero VAD v5."""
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
    if header_token is None and not await _authenticate_first_frame(websocket):
        return

    speech_gate = (
        getattr(websocket.app.state, "silero_speech_gate", None)
        or get_default_silero_speech_gate()
    )
    vad = SileroStreamingVad(speech_gate=speech_gate)

    try:
        await websocket.send_json(
            {
                "type": "voice_stream.ready",
                "sample_rate": SILERO_SAMPLE_RATE,
                "frame_samples": SILERO_WINDOW_SAMPLES,
            }
        )

        while True:
            try:
                message = await websocket.receive()
            except WebSocketDisconnect:
                break

            if message.get("type") == "websocket.disconnect":
                break

            text_data = message.get("text")
            if isinstance(text_data, str):
                if len(text_data.encode("utf-8")) > app_config.settings.max_ws_message_bytes:
                    continue
                try:
                    payload = json.loads(text_data)
                except (json.JSONDecodeError, ValueError):
                    continue
                if not isinstance(payload, dict):
                    continue
                msg_type = payload.get("type")
                if msg_type == "ping":
                    await websocket.send_json({"type": "pong"})
                elif msg_type == "reset":
                    vad.reset()
                elif msg_type == "config":
                    route_raw = payload.get("effective_output_route")
                    route: Literal["speaker", "headphone"] | None = (
                        route_raw if route_raw in ("speaker", "headphone") else None
                    )
                    is_speaking = payload.get("is_speaking_audio")
                    is_music = payload.get("is_music_playing")
                    smart_barge = payload.get("smart_barge_in_enabled")
                    vad.update_config(
                        is_speaking_audio=is_speaking if isinstance(is_speaking, bool) else None,
                        is_music_playing=is_music if isinstance(is_music, bool) else None,
                        effective_output_route=route,
                        smart_barge_in_enabled=(
                            smart_barge if isinstance(smart_barge, bool) else None
                        ),
                    )
                continue

            raw_bytes = message.get("bytes")
            if not isinstance(raw_bytes, (bytes, bytearray)):
                continue
            data = bytes(raw_bytes)
            if len(data) == 0 or len(data) > MAX_BINARY_PCM_BYTES or len(data) % 2 != 0:
                continue

            events = await asyncio.to_thread(vad.process_pcm16_frames, data)
            for ev in events:
                await websocket.send_json(_format_event_payload(ev))
    except WebSocketDisconnect:
        pass
    except Exception:
        logger.exception("Unexpected error in voice_stream WebSocket session")
    finally:
        vad.reset()
