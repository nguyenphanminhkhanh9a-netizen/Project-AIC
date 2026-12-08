"""Authenticated public configuration endpoint (M0 Task 0.6).

Returns strictly non-sensitive runtime configuration defaults for frontend windows.
Never exposes `session_token`, `database_path`, or any credentials/secrets.
"""

from __future__ import annotations

from fastapi import APIRouter, Depends
from pydantic import BaseModel, Field

from app.core import config as app_config
from app.core.security import verify_session_token

router = APIRouter()


class PublicConfigResponse(BaseModel):
    """Schema for GET /api/v1/config response (non-secret fields only)."""

    version: str = Field(description="Application version string")
    environment: str = Field(description="Runtime environment name")
    default_output_language: str = Field(description="Default primary output language locale")
    default_subtitle_languages: list[str] = Field(
        description="Default subtitle languages displayed in UI"
    )
    ai_access_mode: str = Field(description="Configured AI access mode (ADR-014)")


@router.get(
    "",
    response_model=PublicConfigResponse,
    summary="Read public sidecar configuration",
    description=(
        "Returns non-sensitive public configuration defaults for authenticated "
        "Tauri frontend windows."
    ),
)
async def get_public_config(
    _token: str = Depends(verify_session_token),
) -> PublicConfigResponse:
    """Return non-sensitive runtime configuration."""
    current = app_config.settings
    return PublicConfigResponse(
        version=current.version,
        environment=current.environment,
        default_output_language=current.default_output_language,
        default_subtitle_languages=list(current.default_subtitle_languages),
        ai_access_mode=current.ai_access_mode,
    )
