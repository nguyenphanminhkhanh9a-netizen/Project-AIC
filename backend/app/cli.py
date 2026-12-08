"""Managed sidecar CLI entrypoint for Project AIC (ADR-007).

Supports `--host` (strictly loopback), `--port` (including `0` for dynamic OS port
allocation), and `--log-level`. Redirects Uvicorn logs to `stderr` and emits a
single-line JSON `ready` handshake on `stdout` once the socket is bound, without
ever printing or logging the `AIC_SESSION_TOKEN`.
"""

from __future__ import annotations

import argparse
import copy
import json
import logging
import os
import re
import socket
import sys
import urllib.parse
from collections.abc import Sequence
from typing import TYPE_CHECKING, TextIO

import uvicorn
import uvicorn.config

if TYPE_CHECKING:
    from fastapi import FastAPI

_HEADER_TOKEN_RE = re.compile(
    r"(?i)(\b(?:x-aic-session-token|x-goog-api-key)\s*:\s*)([^\r\n]+)"
)
_HEADER_REPR_TOKEN_RE = re.compile(
    r"""(?i)(b?["'](?:x-aic-session-token|x-goog-api-key)["']\s*[,:]\s*b?["'])([^"']*)(["'])"""
)
_JSON_DQ_TOKEN_RE = re.compile(
    r'(?i)("(?:token|api_key|apiKey)"\s*:\s*")((?:[^"\\\r\n]|\\.)*)("|\r?$)'
)
_JSON_SQ_TOKEN_RE = re.compile(
    r"(?i)('(?:token|api_key|apiKey)'\s*:\s*')((?:[^'\\\r\n]|\\.)*)('|\r?$)"
)
_JSON_ESC_TOKEN_RE = re.compile(
    r'(?i)(\\"(?:token|api_key|apiKey)\\"\s*:\s*\\")((?:[^"\\\r\n]|\\.)*)(\\"|\r?$)'
)
_QUERY_TOKEN_RE = re.compile(
    r"(?i)((?:[?&]|(?<![A-Za-z0-9_]))(?:x-aic-session-token|x-goog-api-key|session_token|access_token|api_key|token|auth|key)=)([^&\s\"']*)"
)
_GOOGLE_API_KEY_RE = re.compile(r"\bAIza[0-9A-Za-z_-]{20,}\b")
_SK_API_KEY_RE = re.compile(r"\bsk-(?:proj-|ant-|live-|test-)?[A-Za-z0-9_-]{16,}\b")


class _SessionTokenRedactionFilter(logging.Filter):
    """Redact active session tokens and token-bearing protocol fields from logs."""

    def __init__(self, session_token: str | None = None) -> None:
        super().__init__()
        self._explicit_token = session_token

    def _active_token_variants(self) -> tuple[str, ...]:
        token = self._explicit_token
        if token is None:
            cfg_mod = sys.modules.get("app.core.config")
            cfg_settings = getattr(cfg_mod, "settings", None) if cfg_mod is not None else None
            token = getattr(cfg_settings, "session_token", None)
        if not isinstance(token, str) or len(token.strip()) < 6:
            return ()

        variants: list[str] = [token]
        for candidate in (
            urllib.parse.quote(token, safe=""),
            urllib.parse.quote_plus(token),
            json.dumps(token)[1:-1],
        ):
            if candidate and len(candidate) >= 6 and candidate not in variants:
                variants.append(candidate)
        return tuple(variants)

    def redact_text(self, text: str) -> str:
        """Return `text` with raw session tokens and auth credentials redacted."""
        redacted = _HEADER_TOKEN_RE.sub(r"\1[REDACTED]", text)
        redacted = _HEADER_REPR_TOKEN_RE.sub(r"\1[REDACTED]\3", redacted)
        redacted = _JSON_DQ_TOKEN_RE.sub(r"\1[REDACTED]\3", redacted)
        redacted = _JSON_SQ_TOKEN_RE.sub(r"\1[REDACTED]\3", redacted)
        redacted = _JSON_ESC_TOKEN_RE.sub(r"\1[REDACTED]\3", redacted)
        redacted = _QUERY_TOKEN_RE.sub(r"\1[REDACTED]", redacted)
        redacted = _GOOGLE_API_KEY_RE.sub("[REDACTED_API_KEY]", redacted)
        redacted = _SK_API_KEY_RE.sub("[REDACTED_API_KEY]", redacted)
        for token_variant in self._active_token_variants():
            if token_variant in redacted:
                redacted = redacted.replace(token_variant, "[REDACTED]")
        return redacted

    def filter(self, record: logging.LogRecord) -> bool:
        if (
            record.name == "uvicorn.access"
            and isinstance(record.args, tuple)
            and len(record.args) == 5
        ):
            record.args = tuple(
                self.redact_text(arg) if isinstance(arg, str) else arg for arg in record.args
            )
            if isinstance(record.msg, str):
                record.msg = self.redact_text(record.msg)
            color_msg = record.__dict__.get("color_message")
            if isinstance(color_msg, str):
                record.__dict__["color_message"] = self.redact_text(color_msg)
            return True

        try:
            rendered = record.getMessage()
        except (TypeError, ValueError):
            rendered = str(record.msg)

        redacted = self.redact_text(rendered)
        raw_msg_redacted = (
            self.redact_text(record.msg) if isinstance(record.msg, str) else None
        )
        if redacted != rendered or (
            raw_msg_redacted is not None and raw_msg_redacted != record.msg
        ):
            record.msg = redacted
            record.args = ()
            if "color_message" in record.__dict__:
                record.__dict__["color_message"] = redacted
        if isinstance(record.exc_text, str):
            record.exc_text = self.redact_text(record.exc_text)
        return True


def build_uvicorn_log_config(
    log_level: str,
    session_token: str | None = None,
) -> dict[str, object]:
    """Return Uvicorn logging config routed to stderr with session-token redaction."""
    log_config: dict[str, object] = copy.deepcopy(uvicorn.config.LOGGING_CONFIG)
    log_config["filters"] = {
        "redact_session_token": {
            "()": _SessionTokenRedactionFilter,
            "session_token": session_token,
        }
    }
    handlers = log_config.get("handlers")
    if isinstance(handlers, dict):
        for handler_name in ("default", "access"):
            handler = handlers.get(handler_name)
            if isinstance(handler, dict):
                handler["stream"] = "ext://sys.stderr"
                existing_filters = handler.get("filters")
                filter_list = list(existing_filters) if isinstance(existing_filters, list) else []
                if "redact_session_token" not in filter_list:
                    filter_list.append("redact_session_token")
                handler["filters"] = filter_list

    loggers = log_config.get("loggers")
    if isinstance(loggers, dict):
        loggers["project_aic"] = {
            "handlers": ["default"],
            "level": log_level.upper(),
            "propagate": False,
        }
    return log_config


class SidecarServer(uvicorn.Server):
    """Uvicorn server that emits a JSON `ready` handshake on stdout after socket bind."""

    def __init__(
        self,
        config: uvicorn.Config,
        app_version: str,
        fastapi_app: FastAPI | None = None,
        ready_stream: TextIO | None = None,
    ) -> None:
        super().__init__(config)
        self._app_version = app_version
        self._fastapi_app = fastapi_app
        self._ready_stream = ready_stream if ready_stream is not None else sys.stdout

    async def startup(self, sockets: list[socket.socket] | None = None) -> None:
        """Bind server socket, start FastAPI lifespan, and emit ready handshake."""
        await super().startup(sockets=sockets)
        if self.lifespan.should_exit:
            return

        bound_port = self.config.port
        if self.servers and self.servers[0].sockets:
            sockname = self.servers[0].sockets[0].getsockname()
            if isinstance(sockname, tuple) and len(sockname) >= 2:
                bound_port = int(sockname[1])

        handshake = {
            "status": "ready",
            "host": self.config.host,
            "port": bound_port,
            "version": self._app_version,
        }
        self._ready_stream.write(json.dumps(handshake, separators=(",", ":")) + "\n")
        self._ready_stream.flush()

    async def shutdown(self, sockets: list[socket.socket] | None = None) -> None:
        """Close active SessionHub WebSockets with 1001 before Uvicorn connection teardown."""
        if self._fastapi_app is not None:
            from app.core.session_hub import get_session_hub

            await get_session_hub(self._fastapi_app).close_all(
                code=1001,
                reason="Server shutting down",
            )
        await super().shutdown(sockets=sockets)


def parse_args(argv: Sequence[str] | None = None) -> argparse.Namespace:
    """Parse CLI arguments for sidecar execution."""
    parser = argparse.ArgumentParser(
        prog="python -m app.cli",
        description="Run the Project AIC local loopback FastAPI sidecar.",
    )
    parser.add_argument(
        "--host",
        type=str,
        default=None,
        help="Loopback bind host (127.0.0.1, localhost, or ::1).",
    )
    parser.add_argument(
        "--port",
        type=int,
        default=None,
        help="Bind TCP port (0 for dynamic OS allocation, or 1024..65535).",
    )
    parser.add_argument(
        "--log-level",
        type=str,
        default="info",
        choices=["critical", "error", "warning", "info", "debug", "trace"],
        help="Uvicorn log level (logs are written strictly to stderr).",
    )
    return parser.parse_args(argv)


def main(argv: Sequence[str] | None = None) -> int:
    """CLI entrypoint for launching the managed sidecar server."""
    args = parse_args(argv)

    env_token = os.environ.get("AIC_SESSION_TOKEN")
    if env_token is not None and not env_token.strip():
        sys.stderr.write("Security error: AIC_SESSION_TOKEN is set but empty.\n")
        sys.stderr.flush()
        return 2

    try:
        from app.core import config as app_config
        from app.core.config import Settings
        from app.main import app

        resolved_host = Settings.validate_loopback_only(
            args.host if args.host is not None else app_config.settings.host
        )
        resolved_port = Settings.validate_port(
            args.port if args.port is not None else app_config.settings.port
        )
    except ValueError as exc:
        sys.stderr.write(f"Configuration error: {exc}\n")
        sys.stderr.flush()
        return 2

    app_config.settings.host = resolved_host
    app_config.settings.port = resolved_port

    log_config = build_uvicorn_log_config(
        args.log_level,
        session_token=app_config.settings.session_token,
    )
    uv_config = uvicorn.Config(
        app=app,
        host=resolved_host,
        port=resolved_port,
        log_level=args.log_level,
        log_config=log_config,
        access_log=True,
        ws_max_size=max(app_config.settings.max_ws_message_bytes * 2, 131072),
    )
    server = SidecarServer(
        config=uv_config,
        app_version=app_config.settings.version,
        fastapi_app=app,
    )
    server.run()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
