"""Shared structured error types for local TTS providers (ONNX Style-Bert-VITS2)."""

from __future__ import annotations

from typing import Literal

TTSErrorCode = Literal[
    "invalid_api_key",
    "quota_exceeded",
    "network_error",
    "invalid_audio_output",
    "invalid_config",
    "local_tts_dependency_missing",
    "voice_pack_missing",
    "voice_pack_integrity_error",
]


class TTSProviderError(RuntimeError):
    """Structured error raised by TTS provider adapters (never contains secrets)."""

    def __init__(self, error_code: TTSErrorCode, message: str) -> None:
        self.error_code = error_code
        self.message = message
        super().__init__(message)
