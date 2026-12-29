"""Application settings and configuration management for Project AIC Sidecar.

Implements ADR-007 (Desktop-first with Tauri shell and Python sidecar).
Strictly binds to 127.0.0.1 (loopback) and issues an ephemeral session token.
"""

from __future__ import annotations

import secrets

from pydantic import Field, field_validator
from pydantic_settings import BaseSettings, SettingsConfigDict


class Settings(BaseSettings):
    """Runtime configuration loaded from environment or defaults."""

    model_config = SettingsConfigDict(
        env_prefix="AIC_",
        env_file=".env",
        env_file_encoding="utf-8",
        extra="ignore",
    )

    app_name: str = "Project AIC Sidecar"
    version: str = "0.5.0"
    environment: str = "development"

    # Network Security: Strictly loopback only (ADR-007)
    host: str = Field(
        default="127.0.0.1",
        description="Loopback bind host. Never bind 0.0.0.0.",
    )
    port: int = Field(
        default=8000,
        ge=0,
        le=65535,
        description="TCP port for loopback REST/WebSocket server (0 for ephemeral port)",
    )

    # Session authentication: Ephemeral token per app lifecycle
    session_token: str = Field(
        default_factory=lambda: secrets.token_urlsafe(32),
        description="Ephemeral session token passed from Tauri launcher or generated at startup",
    )

    # WebSocket transport & handshake limits (Section 8.2 / NFR-16)
    max_ws_message_bytes: int = Field(
        default=65536,
        ge=1024,
        le=10_485_760,
        description="Maximum allowed size in bytes for a single inbound WebSocket message",
    )
    ws_auth_timeout_seconds: float = Field(
        default=5.0,
        gt=0.0,
        le=60.0,
        description="Maximum seconds to wait for first-frame WebSocket auth handshake",
    )

    # Public M0 defaults (Section 14 / ADR-003 / ADR-014)
    default_output_language: str = Field(
        default="ja-JP",
        description="Default primary spoken/written assistant output language",
    )
    default_subtitle_languages: list[str] = Field(
        default_factory=lambda: ["ja-JP", "vi-VN"],
        description="Default subtitle languages displayed in UI",
    )
    ai_access_mode: str = Field(
        default="byok_direct",
        description="Active AI access mode per ADR-014",
    )
    characters_dir: str | None = Field(
        default=None,
        description="Optional override path for character packs directory",
    )
    custom_characters_dir: str | None = Field(
        default=None,
        description="Optional override path for runtime custom character assets",
    )
    custom_scenes_dir: str | None = Field(
        default=None,
        description="Optional override path for runtime custom scene backgrounds",
    )
    custom_ambient_bgm_dir: str | None = Field(
        default=None,
        description="Optional override path for runtime user-uploaded ambient BGM tracks",
    )

    # Database Storage: Local SQLite database file (Section 3.5 / Architecture Section 9)
    database_path: str = Field(
        default="data/aic.db",
        description="Path to SQLite database file. Supports ':memory:' or filesystem paths.",
    )

    # CORS Origins: Restricted strictly to Tauri local webview
    cors_origins: list[str] = Field(
        default_factory=lambda: [
            "http://localhost:1420",
            "http://127.0.0.1:1420",
            "tauri://localhost",
            "http://tauri.localhost",
            "https://tauri.localhost",
        ]
    )

    @field_validator("host")
    @classmethod
    def validate_loopback_only(cls, value: str) -> str:
        """Enforce strict loopback binding rule per ADR-007."""
        allowed_loopbacks = {"127.0.0.1", "localhost", "::1"}
        if value not in allowed_loopbacks:
            raise ValueError(
                f"Security violation: Binding to '{value}' is prohibited. "
                "AIC Sidecar must bind strictly to loopback (127.0.0.1) to prevent LAN exposure."
            )
        return value

    @field_validator("port")
    @classmethod
    def validate_port(cls, value: int) -> int:
        """Allow dynamic port 0 (ephemeral) or unprivileged ports 1024..65535."""
        if value != 0 and not (1024 <= value <= 65535):
            raise ValueError(
                f"Invalid port {value}: must be 0 (ephemeral) or between 1024 and 65535."
            )
        return value

    @field_validator("session_token")
    @classmethod
    def validate_session_token_non_empty(cls, value: str) -> str:
        """Reject empty or whitespace-only session tokens (fail closed)."""
        if not value or not value.strip():
            raise ValueError("AIC_SESSION_TOKEN must not be empty or whitespace-only.")
        return value


# Global singleton settings instance
settings = Settings()
