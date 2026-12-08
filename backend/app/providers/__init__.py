"""AI provider adapters and connection probes for Project AIC."""

from app.providers.byok_strategy import ByokDirectStrategy
from app.providers.cloud_tts import (
    CLOUD_TTS_DEFAULT_BASE_URLS,
    CLOUD_TTS_DEFAULT_MODELS,
    CloudTTSProvider,
    probe_cloud_tts_connection,
)
from app.providers.gemini import (
    DEFAULT_GEMINI_BASE_URL,
    SUPPORTED_GEMINI_MODELS,
    ProbeResult,
    probe_gemini_connection,
    validate_provider_base_url,
)
from app.providers.gemini_llm import (
    ALLOWED_EMOTIONS,
    GeminiLLMProvider,
    LLMProviderError,
)
from app.providers.gpt_sovits_tts import (
    DEFAULT_GPT_SOVITS_BASE_URL,
    LocalGPTSoVitsTTSProvider,
    TTSProviderError,
    probe_gpt_sovits_connection,
    validate_local_loopback_url,
)
from app.providers.local_strategy import LocalAccessStrategy

__all__ = [
    "ALLOWED_EMOTIONS",
    "CLOUD_TTS_DEFAULT_BASE_URLS",
    "CLOUD_TTS_DEFAULT_MODELS",
    "DEFAULT_GEMINI_BASE_URL",
    "DEFAULT_GPT_SOVITS_BASE_URL",
    "SUPPORTED_GEMINI_MODELS",
    "ByokDirectStrategy",
    "CloudTTSProvider",
    "GeminiLLMProvider",
    "LLMProviderError",
    "LocalAccessStrategy",
    "LocalGPTSoVitsTTSProvider",
    "ProbeResult",
    "TTSProviderError",
    "probe_cloud_tts_connection",
    "probe_gemini_connection",
    "probe_gpt_sovits_connection",
    "validate_local_loopback_url",
    "validate_provider_base_url",
]
