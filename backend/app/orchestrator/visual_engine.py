"""Emotion-to-Visual Engine for Project AIC (Milestone M3 — Task 3.1).

Pure domain-adjacent mapping layer that translates normalized emotion + intensity
into safe `VisualState` payloads:
- Resolves `asset_id` strictly via `CharacterAssetResolver` (never file paths)
- Sanitizes `effects` against a fixed allowlist (`ALLOWED_VISUAL_EFFECTS`)
- Computes smooth crossfade duration `transition_ms` within `[220, 350]`
"""

from __future__ import annotations

import re
from collections.abc import Sequence

from app.domain.asset_resolver import CharacterAssetResolver
from app.domain.character import AssetDefinition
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


_VARIANT_SUFFIX_RE = re.compile(r"_v(\d+)$")


def _variant_sort_key(asset: AssetDefinition) -> tuple[int, str]:
    match = _VARIANT_SUFFIX_RE.search(asset.asset_id)
    if match is not None:
        return int(match.group(1)), asset.asset_id
    return 999_999, asset.asset_id


class EmotionVisualEngine:
    """Pure, deterministic engine mapping emotion + intensity to `VisualState`."""

    def __init__(self, asset_resolver: CharacterAssetResolver) -> None:
        self._asset_resolver = asset_resolver

    def _select_pool_asset_id(
        self,
        *,
        default_asset_id: str,
        emotion: str,
        previous_asset_id: str | None,
    ) -> str:
        """Select from ready `[default, v1, v2, ...]` pool with zero-network anti-repeat rotation."""
        variants = sorted(
            (
                asset
                for asset in self._asset_resolver.manifest.assets
                if asset.status == "ready"
                and asset.emotion == emotion
                and asset.asset_id != default_asset_id
                and ("variant" in asset.tags or bool(_VARIANT_SUFFIX_RE.search(asset.asset_id)))
            ),
            key=_variant_sort_key,
        )
        pool_ids = [default_asset_id, *(variant.asset_id for variant in variants)]
        if len(pool_ids) <= 1:
            return default_asset_id
        if previous_asset_id and previous_asset_id in pool_ids:
            idx = pool_ids.index(previous_asset_id)
            return pool_ids[(idx + 1) % len(pool_ids)]
        return pool_ids[0]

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
        previous_asset_id: str | None = None,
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
        selected_asset_id = self._select_pool_asset_id(
            default_asset_id=resolved_asset.asset.asset_id,
            emotion=normalized_emotion,
            previous_asset_id=previous_asset_id,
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
            asset_id=selected_asset_id,
            effects=combined_effects,
            transition_ms=_compute_transition_ms(clamped_intensity),
        )
