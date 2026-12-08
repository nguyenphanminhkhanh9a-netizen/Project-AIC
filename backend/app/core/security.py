"""Authentication and security dependencies for local API endpoints."""

from __future__ import annotations

import secrets
from collections.abc import Sequence
from typing import Annotated

from fastapi import Header, HTTPException, status

from app.core import config as app_config


def is_valid_session_token(
    token: str | None,
    expected_token: str | None = None,
) -> bool:
    """Validate a session token using constant-time comparison.

    Fails closed when either the candidate token or expected server token is
    missing or empty/whitespace-only.
    """
    expected = app_config.settings.session_token if expected_token is None else expected_token
    if not token or not token.strip() or not expected or not expected.strip():
        return False
    try:
        return secrets.compare_digest(token.encode("utf-8"), expected.encode("utf-8"))
    except UnicodeEncodeError:
        return False


def is_allowed_origin(
    origin: str | None,
    allowed_origins: Sequence[str] | None = None,
) -> bool:
    """Validate an Origin header against the configured loopback/Tauri allowlist.

    Non-browser loopback clients (e.g. native Rust/Tauri IPC or Python clients)
    may omit the Origin header (`origin is None`) and are permitted when
    token-authenticated. Any present Origin (including `""` or `"*"`) must
    strictly match a non-wildcard entry in `allowed_origins`.
    """
    if origin is None:
        return True
    if not origin or origin == "*":
        return False
    origins = app_config.settings.cors_origins if allowed_origins is None else allowed_origins
    return any(entry != "*" and origin == entry for entry in origins)


async def verify_session_token(
    x_aic_session_token: Annotated[str | None, Header(alias="X-AIC-Session-Token")] = None,
) -> str:
    """Verify ephemeral session token provided in request headers.

    Uses constant-time comparison to prevent timing attacks.
    """
    if not x_aic_session_token:
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail={
                "error": "missing_session_token",
                "message": "Header 'X-AIC-Session-Token' is required for internal API calls.",
            },
        )

    if not is_valid_session_token(x_aic_session_token):
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail={
                "error": "invalid_session_token",
                "message": "Invalid session token provided.",
            },
        )

    return x_aic_session_token
