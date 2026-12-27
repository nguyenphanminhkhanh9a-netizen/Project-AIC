"""Runtime model discovery cache, chat-model filtering, tier ranking & cooldown registry.

Strictly app-state scoped (no module-level mutable globals) and language-neutral.
"""

from __future__ import annotations

import re
import threading
import time
from collections.abc import Callable
from dataclasses import dataclass
from typing import Literal

ModelSpeedTier = Literal["fast", "deep", "balanced"]

_GEMINI_NON_CHAT_TOKENS: tuple[str, ...] = (
    "embedding",
    "aqa",
    "imagen",
    "veo",
    "tts",
    "transcribe",
    "audio",
    "robotics",
    "computer-use",
    "deep-research",
    "nano-banana",
    "omni",
    "gemma",
    "learnlm",
    "lyria",
    "chirp",
    "bison",
    "gecko",
    "palm",
    "-image",
    "customtools",
)

_GROQ_NON_CHAT_TOKENS: tuple[str, ...] = (
    "safeguard",
    "guard",
    "whisper",
    "tts",
    "playai",
    "orpheus",
    "moderation",
    "embedding",
    "transcribe",
    "audio",
    "speech",
)

_GENERIC_OAI_NON_CHAT_TOKENS: tuple[str, ...] = (
    "embedding",
    "embed",
    "whisper",
    "tts",
    "moderation",
    "rerank",
)

_TINY_FAST_EXACT_TOKENS: frozenset[str] = frozenset({"mini", "nano", "8b", "7b", "4b"})
_TINY_FAST_SUBSTRINGS: tuple[str, ...] = ("flash-lite",)
_DEEP_SUBSTRING_SIGNALS: tuple[str, ...] = (
    "gpt-oss",
    "qwen3",
    "deepseek-r1",
    "qwq",
    "thinking",
    "reason",
    "/o1",
    "/o3",
    "maverick",
    "opus",
    "sonnet",
    "ultra",
    "120b",
)
_FAST_SUBSTRING_SIGNALS: tuple[str, ...] = (
    "flash-lite",
    "flash",
    "instant",
    "haiku",
    "scout",
    "versatile",
)
_FAST_EXACT_TOKENS: frozenset[str] = frozenset({"mini", "nano", "lite", "8b", "7b", "4b"})
_TOKEN_SPLIT_RE = re.compile(r"[^a-z0-9]+")
_GEMINI_VERSION_RE = re.compile(r"^gemini-(\d+)(?:\.(\d+))?")


def _gemini_version_sort_key(model_id: str) -> tuple[int, int]:
    match = _GEMINI_VERSION_RE.match(model_id.strip().lower())
    if not match:
        return (0, 0)
    major = int(match.group(1))
    minor = int(match.group(2)) if match.group(2) is not None else 0
    return (-major, -minor)


def is_gemini_chat_model(model_id: str) -> bool:
    """Return True if `model_id` is a text-chat Gemini model."""
    lowered = model_id.strip().lower()
    if not lowered or not lowered.startswith("gemini-"):
        return False
    return not any(tok in lowered for tok in _GEMINI_NON_CHAT_TOKENS)


def is_openai_compatible_chat_model(provider_id: str, model_id: str) -> bool:
    """Return True if `model_id` is a text-chat LLM for Groq/OpenRouter/Ollama."""
    lowered = model_id.strip().lower()
    if not lowered:
        return False
    clean_provider = provider_id.strip().lower()
    tokens = _GROQ_NON_CHAT_TOKENS if clean_provider == "groq" else _GENERIC_OAI_NON_CHAT_TOKENS
    return not any(tok in lowered for tok in tokens)


def _is_specialty_model(model_id: str) -> bool:
    return "allam" in model_id.strip().lower()


def _is_preview_like(model_id: str) -> bool:
    lowered = model_id.strip().lower()
    return any(tok in lowered for tok in ("preview", "exp", "latest"))


def classify_chat_model_tier(provider: str, model_id: str) -> ModelSpeedTier:
    """Classify any chat model ID into `fast`, `deep`, or `balanced` by naming pattern."""
    _ = provider
    lowered = model_id.strip().lower()
    if not lowered or _is_specialty_model(lowered):
        return "balanced"

    tokens = {t for t in _TOKEN_SPLIT_RE.split(lowered) if t}
    is_tiny = bool(tokens & _TINY_FAST_EXACT_TOKENS) or any(
        tok in lowered for tok in _TINY_FAST_SUBSTRINGS
    )

    if not is_tiny:
        if any(sig in lowered for sig in _DEEP_SUBSTRING_SIGNALS):
            return "deep"
        if "pro" in tokens:
            return "deep"
        if "70b" in lowered and "versatile" not in lowered and "instruct" not in lowered:
            return "deep"

    if any(sig in lowered for sig in _FAST_SUBSTRING_SIGNALS):
        return "fast"
    if tokens & _FAST_EXACT_TOKENS:
        return "fast"

    return "balanced"


def _fast_lane_sort_key(provider: str, model_id: str) -> tuple[int, int, int, int, int]:
    clean_provider = provider.strip().lower()
    lowered = model_id.strip().lower()
    if _is_specialty_model(lowered):
        return (3, 0, 0, 0, 0)

    tier = classify_chat_model_tier(clean_provider, model_id)
    preview_penalty = 1 if _is_preview_like(lowered) else 0
    ver_major, ver_minor = _gemini_version_sort_key(lowered)

    if tier == "fast":
        if clean_provider == "gemini":
            sub = 0 if "flash-lite" in lowered else 1 if "flash" in lowered else 2
            return (0, preview_penalty, sub, ver_major, ver_minor)
        sub = 0 if "instant" in lowered else 1 if "versatile" in lowered else 2
        return (0, preview_penalty, sub, ver_major, ver_minor)
    if tier == "balanced":
        return (1, preview_penalty, 0, ver_major, ver_minor)

    # Cross-lane borrowing into deep/reasoning models when fast models are absent.
    if "qwen3" in lowered or "27b" in lowered or "32b" in lowered:
        sub = 0
    elif "70b" in lowered or "maverick" in lowered or "sonnet" in lowered:
        sub = 1
    elif "gpt-oss-20b" in lowered or ("gpt-oss" in lowered and "20b" in set(_TOKEN_SPLIT_RE.split(lowered))):
        sub = 3
    elif "120b" in lowered or "pro" in set(_TOKEN_SPLIT_RE.split(lowered)):
        sub = 2
    else:
        sub = 2
    return (2, sub, preview_penalty, ver_major, ver_minor)


def _deep_lane_sort_key(provider: str, model_id: str) -> tuple[int, int, int, int, int]:
    clean_provider = provider.strip().lower()
    lowered = model_id.strip().lower()
    if _is_specialty_model(lowered):
        return (3, 0, 0, 0, 0)

    tier = classify_chat_model_tier(clean_provider, model_id)
    preview_penalty = 1 if _is_preview_like(lowered) else 0
    tokens = {t for t in _TOKEN_SPLIT_RE.split(lowered) if t}
    ver_major, ver_minor = _gemini_version_sort_key(lowered)

    if tier == "deep":
        if "gpt-oss-20b" in lowered or ("gpt-oss" in lowered and "20b" in tokens):
            return (0, 3, preview_penalty, ver_major, ver_minor)
        if "120b" in lowered or "opus" in lowered or "ultra" in lowered:
            return (0, 0, preview_penalty, ver_major, ver_minor)
        if "pro" in tokens:
            return (0, 0 if not preview_penalty else 2, preview_penalty, ver_major, ver_minor)
        if any(sig in lowered for sig in ("qwen3", "deepseek-r1", "qwq", "70b", "maverick", "sonnet")):
            return (0, 1, preview_penalty, ver_major, ver_minor)
        return (0, 2, preview_penalty, ver_major, ver_minor)
    if tier == "balanced":
        return (1, preview_penalty, 0, ver_major, ver_minor)

    # Cross-lane borrowing into fast models when deep models are absent.
    sub = 0 if "flash-lite" in lowered else 1 if "flash" in lowered else 2
    return (2, preview_penalty, sub, ver_major, ver_minor)


def rank_chat_models(
    provider: str,
    models: list[str],
    *,
    lane: str = "fast",
) -> list[str]:
    """Return all unique input chat models ranked for `lane` (`fast` or `deep`)."""
    unique: list[str] = []
    seen: set[str] = set()
    for raw in models:
        clean = raw.strip()
        if clean and clean not in seen:
            seen.add(clean)
            unique.append(clean)
    key_fn = _deep_lane_sort_key if lane == "deep" else _fast_lane_sort_key
    return sorted(unique, key=lambda m: key_fn(provider, m))


def pick_auto_paired_models(provider: str, live_models: list[str]) -> tuple[str, str]:
    """Select optimal `(fast_model, deep_model)` pair from discovered live models."""
    fast_ranked = rank_chat_models(provider, live_models, lane="fast")
    if not fast_ranked:
        raise ValueError("live_models must contain at least one chat model.")
    deep_ranked = rank_chat_models(provider, live_models, lane="deep")
    return fast_ranked[0], deep_ranked[0]


@dataclass(frozen=True)
class CooldownEntry:
    """Temporary avoidance window for an unhealthy `(provider, model_id)` pair."""

    until: float
    reason: str


@dataclass(frozen=True)
class DiscoveredModelsEntry:
    """Cached live chat-model list for a `(provider, base_url)` endpoint."""

    models: tuple[str, ...]
    expires_at: float


class ModelHealthRegistry:
    """Thread-safe runtime cooldown and live model discovery cache (attached to `app.state`)."""

    def __init__(
        self,
        *,
        clock: Callable[[], float] = time.monotonic,
        discovery_ttl_seconds: float = 600.0,
    ) -> None:
        self._clock = clock
        self._discovery_ttl_seconds = max(1.0, float(discovery_ttl_seconds))
        self._lock = threading.Lock()
        self._cooldowns: dict[tuple[str, str], CooldownEntry] = {}
        self._discovered: dict[tuple[str, str], DiscoveredModelsEntry] = {}

    @staticmethod
    def _normalize_provider(provider: str) -> str:
        return (provider or "").strip().lower()

    @staticmethod
    def _normalize_base_url(base_url: str) -> str:
        return (base_url or "").strip().rstrip("/")

    def mark_unhealthy(
        self,
        provider: str,
        model_id: str,
        *,
        reason: str,
        retry_after_seconds: float | None = None,
        is_daily_exhausted: bool = False,
    ) -> float:
        """Record a cooldown window for `(provider, model_id)` and return its duration in seconds."""
        if reason == "model_not_found":
            duration = 3600.0
        elif reason == "quota_exceeded":
            if is_daily_exhausted:
                duration = 1800.0
            elif retry_after_seconds is not None:
                duration = max(15.0, min(float(retry_after_seconds), 1800.0))
            else:
                duration = 90.0
        else:
            duration = 120.0

        key = (self._normalize_provider(provider), model_id.strip())
        with self._lock:
            self._cooldowns[key] = CooldownEntry(until=self._clock() + duration, reason=reason)
        return duration

    def get_cooldown_reason(self, provider: str, model_id: str) -> str | None:
        """Return active cooldown reason or `None` (pruning expired entries)."""
        key = (self._normalize_provider(provider), model_id.strip())
        with self._lock:
            entry = self._cooldowns.get(key)
            if entry is None:
                return None
            if self._clock() >= entry.until:
                self._cooldowns.pop(key, None)
                return None
            return entry.reason

    def is_in_cooldown(self, provider: str, model_id: str) -> bool:
        """Return True if `(provider, model_id)` is currently in cooldown."""
        return self.get_cooldown_reason(provider, model_id) is not None

    def mark_healthy(self, provider: str, model_id: str) -> None:
        """Clear any cooldown for `(provider, model_id)` after a successful call."""
        key = (self._normalize_provider(provider), model_id.strip())
        with self._lock:
            self._cooldowns.pop(key, None)

    def get_discovered_models(self, provider: str, base_url: str) -> list[str] | None:
        """Return cached live models if present and within TTL, else `None`."""
        key = (self._normalize_provider(provider), self._normalize_base_url(base_url))
        with self._lock:
            entry = self._discovered.get(key)
            if entry is None:
                return None
            if self._clock() >= entry.expires_at:
                self._discovered.pop(key, None)
                return None
            return list(entry.models)

    def set_discovered_models(
        self,
        provider: str,
        base_url: str,
        models: list[str],
        *,
        clear_not_found_cooldowns: bool = True,
    ) -> None:
        """Cache discovered live models and optionally clear `model_not_found` cooldowns."""
        norm_provider = self._normalize_provider(provider)
        key = (norm_provider, self._normalize_base_url(base_url))
        clean_models = tuple(m.strip() for m in models if isinstance(m, str) and m.strip())
        clean_set = set(clean_models)
        with self._lock:
            self._discovered[key] = DiscoveredModelsEntry(
                models=clean_models,
                expires_at=self._clock() + self._discovery_ttl_seconds,
            )
            if clear_not_found_cooldowns:
                stale_keys = [
                    c_key
                    for c_key, entry in self._cooldowns.items()
                    if c_key[0] == norm_provider
                    and c_key[1] in clean_set
                    and entry.reason == "model_not_found"
                ]
                for c_key in stale_keys:
                    self._cooldowns.pop(c_key, None)

    def invalidate_provider(self, provider: str) -> None:
        """Clear all cooldowns and discovered model caches for `provider`."""
        norm_provider = self._normalize_provider(provider)
        with self._lock:
            for c_key in [k for k in self._cooldowns if k[0] == norm_provider]:
                self._cooldowns.pop(c_key, None)
            for d_key in [k for k in self._discovered if k[0] == norm_provider]:
                self._discovered.pop(d_key, None)
