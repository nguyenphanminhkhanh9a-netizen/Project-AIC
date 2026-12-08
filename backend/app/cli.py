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
import os
import socket
import sys
from collections.abc import Sequence
from typing import TYPE_CHECKING, TextIO

import uvicorn
import uvicorn.config

if TYPE_CHECKING:
    from fastapi import FastAPI


def build_uvicorn_log_config(log_level: str) -> dict[str, object]:
    """Return a copy of Uvicorn logging config with all streams routed to stderr."""
    log_config: dict[str, object] = copy.deepcopy(uvicorn.config.LOGGING_CONFIG)
    handlers = log_config.get("handlers")
    if isinstance(handlers, dict):
        for handler_name in ("default", "access"):
            handler = handlers.get(handler_name)
            if isinstance(handler, dict):
                handler["stream"] = "ext://sys.stderr"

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

    log_config = build_uvicorn_log_config(args.log_level)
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
