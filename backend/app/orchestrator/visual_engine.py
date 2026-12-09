"""Emotion-to-Visual Engine for Project AIC (Milestone M3 — Task 3.1).

Pure domain-adjacent mapping layer that translates normalized emotion + intensity
into safe `VisualState` payloads:
- Resolves `asset_id` strictly via `CharacterAssetResolver` (never file paths)
- Sanitizes `effects` against a fixed allowlist (`ALLOWED_VISUAL_EFFECTS`)
- Computes smooth crossfade duration `transition_ms` within `[220, 350]`
"""

from __future__ import annotations

from collections.abc import Sequence

from app.domain.asset_resolver import CharacterAssetResolver
from app.domain.contracts import VisualState

ALLOWED_VISUAL_EFFECTS: frozenset[str] = frozenset(
    {
        "blush_glow",
        "soft_sparkle",
        "sakura_petals",
        "warm_glow",
        "pout_pulse",
        "gentle_aura",
    }
)

KNOWN_EMOTIONS: frozenset[str] = frozenset(
    {
        "neutral",
        "happy",
        "shy",
        "pout",
        "comforting",
    }
)

MIN_TRANSITION_MS = 220
MAX_TRANSITION_MS = 350


def sanitize_visual_effects(effects: Sequence[str] | None) -> list[str]:
    """Filter and deduplicate visual effects against `ALLOWED_VISUAL_EFFECTS`."""
    if not effects:
        return []
    sanitized: list[str] = []
    seen: set[str] = set()
    for raw in effects:
        effect = raw.strip().lower()
        if effect in ALLOWED_VISUAL_EFFECTS and effect not in seen:
            seen.add(effect)
            sanitized.append(effect)
    return sanitized


def _compute_emotion_effects(emotion: str, intensity: float) -> list[str]:
    """Map standardized emotion and intensity to allowlisted CSS/SVG effects."""
    if emotion == "shy" and intensity >= 0.4:
        return ["blush_glow", "soft_sparkle"]
    if emotion == "happy" and intensity >= 0.4:
        return ["sakura_petals", "warm_glow"]
    if emotion == "pout" and intensity >= 0.4:
        return ["pout_pulse"]
    if emotion == "comforting":
        return ["gentle_aura"]
    return []


def _compute_transition_ms(intensity: float) -> int:
    """Compute crossfade duration clamped strictly to 220..350 ms."""
    clamped = max(0.0, min(1.0, intensity))
    ms = round(MIN_TRANSITION_MS + clamped * (MAX_TRANSITION_MS - MIN_TRANSITION_MS))
    return max(MIN_TRANSITION_MS, min(MAX_TRANSITION_MS, ms))


class EmotionVisualEngine:
    """Pure, deterministic engine mapping emotion + intensity to `VisualState`."""

    def __init__(self, asset_resolver: CharacterAssetResolver) -> None:
        self._asset_resolver = asset_resolver

    def resolve_visual_state(
        self,
        *,
        character_id: str,
        emotion: str,
        intensity: float = 0.5,
        scene: str = "default",
        outfit: str | None = None,
        animation: str = "speaking",
        requested_effects: Sequence[str] | None = None,
    ) -> VisualState:
        """Resolve a safe `VisualState` from emotion, intensity, and character manifest."""
        normalized_emotion = (emotion or "neutral").strip().lower()
        if normalized_emotion not in KNOWN_EMOTIONS:
            normalized_emotion = "neutral"

        clamped_intensity = max(0.0, min(1.0, float(intensity)))
        resolved_state = (animation or "speaking").strip() or "speaking"
        resolved_scene = (scene or "default").strip() or "default"

        resolved_asset = self._asset_resolver.resolve(
            state=resolved_state,
            emotion=normalized_emotion,
            outfit=outfit,
        )

        mapped_effects = _compute_emotion_effects(normalized_emotion, clamped_intensity)
        extra_effects = sanitize_visual_effects(requested_effects)
        combined_effects = list(mapped_effects)
        for effect in extra_effects:
            if effect not in combined_effects:
                combined_effects.append(effect)

        return VisualState(
            character_id=character_id,
            state=resolved_state,
            emotion=normalized_emotion,
            intensity=clamped_intensity,
            scene=resolved_scene,
            asset_id=resolved_asset.asset.asset_id,
            effects=combined_effects,
            transition_ms=_compute_transition_ms(clamped_intensity),
        )
