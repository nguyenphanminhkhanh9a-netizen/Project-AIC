"""Emotion-to-Visual Engine for Project AIC (M3 Task 3.1 / ADR-016 VN Layered Avatar).

Pure domain-adjacent mapping layer that translates normalized emotion + intensity
into safe `VisualState` payloads:
- Supports 9 standardized emotions + synonym normalization
- Resolves static `asset_id` strictly via `CharacterAssetResolver` (never file paths),
  with safe static fallbacks for the 4 extended emotions (`sad`, `surprised`, `thinking`, `angry`)
- When a `VnRigManifest` is attached, computes `vn_state` (outfit schedule, pose anti-jitter,
  intensity-filtered variant anti-repeat, and pose preload list)
- Sanitizes `effects` against a fixed allowlist (`ALLOWED_VISUAL_EFFECTS`)
- Computes smooth crossfade duration `transition_ms` within `[220, 350]`
"""

from __future__ import annotations

import re
from collections.abc import Sequence
from datetime import datetime
from typing import Any

from app.domain.asset_resolver import CharacterAssetResolver
from app.domain.character import AssetDefinition
from app.domain.contracts import VisualState
from app.domain.vn_rig import VnExpressionVariant, VnOutfitConfig, VnPoseConfig, VnRigManifest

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
        "sad",
        "surprised",
        "thinking",
        "angry",
    }
)

EMOTION_SYNONYMS: dict[str, str] = {
    "excited": "happy",
    "smile": "happy",
    "joy": "happy",
    "blush": "shy",
    "embarrassed": "shy",
    "upset": "pout",
    "annoyed": "pout",
    "shock": "surprised",
    "shocked": "surprised",
    "curious": "thinking",
    "ponder": "thinking",
    "mad": "angry",
    "furious": "angry",
}

STATIC_EMOTION_FALLBACKS: dict[str, str] = {
    "sad": "comforting",
    "surprised": "happy",
    "thinking": "neutral",
    "angry": "pout",
}

MIN_TRANSITION_MS = 220
MAX_TRANSITION_MS = 350
POSE_COOLDOWN_TURNS = 3


def normalize_emotion(raw: str | None) -> str:
    """Normalize raw emotion string using 9-emotion set and synonym table."""
    cleaned = (raw or "neutral").strip().lower()
    if cleaned in KNOWN_EMOTIONS:
        return cleaned
    mapped = EMOTION_SYNONYMS.get(cleaned)
    if mapped is not None:
        return mapped
    return "neutral"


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
    if emotion in {"comforting", "sad"}:
        return ["gentle_aura"]
    if emotion == "surprised" and intensity >= 0.5:
        return ["soft_sparkle"]
    if emotion == "angry" and intensity >= 0.5:
        return ["pout_pulse"]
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


def _hour_in_slot(hour: int, start_hour: int, end_hour: int) -> bool:
    if start_hour <= end_hour:
        return start_hour <= hour < end_hour
    return hour >= start_hour or hour < end_hour


def _select_vn_outfit(
    vn_rig: VnRigManifest,
    requested_outfit: str | None,
    now_hour: int | None,
) -> tuple[str, VnOutfitConfig]:
    if requested_outfit and requested_outfit in vn_rig.outfits:
        return requested_outfit, vn_rig.outfits[requested_outfit]

    if vn_rig.outfit_schedule.enabled and vn_rig.outfit_schedule.slots:
        hour = datetime.now().hour if now_hour is None else max(0, min(23, int(now_hour)))
        for slot in vn_rig.outfit_schedule.slots:
            if _hour_in_slot(hour, slot.start_hour, slot.end_hour) and slot.outfit_id in vn_rig.outfits:
                return slot.outfit_id, vn_rig.outfits[slot.outfit_id]

    return vn_rig.default_outfit, vn_rig.outfits[vn_rig.default_outfit]


_POSE_CHANGE_PHRASES: tuple[str, ...] = (
    "đổi dáng",
    "đổi tư thế",
    "tạo dáng khác",
    "dáng khác",
    "tư thế khác",
    "đổi kiểu đứng",
    "change pose",
    "switch pose",
    "different pose",
    "new pose",
    "another pose",
)


def detect_explicit_pose_change_request(user_text: str) -> bool:
    """Return True only when user_text contains an explicit pose-change phrase."""
    if not isinstance(user_text, str):
        return False
    normalized = " ".join(user_text.strip().lower().split())
    if not normalized:
        return False
    return any(phrase in normalized for phrase in _POSE_CHANGE_PHRASES)


def _select_vn_pose(
    outfit_id: str,
    outfit_cfg: VnOutfitConfig,
    emotion: str,
    session_state: dict[str, Any] | None,
    *,
    force_pose_change: bool = False,
) -> tuple[str, VnPoseConfig]:
    candidates = [
        p for p in outfit_cfg.emotion_to_poses.get(emotion, []) if p in outfit_cfg.poses
    ]
    if not candidates and emotion in STATIC_EMOTION_FALLBACKS:
        fallback_emo = STATIC_EMOTION_FALLBACKS[emotion]
        candidates = [
            p for p in outfit_cfg.emotion_to_poses.get(fallback_emo, []) if p in outfit_cfg.poses
        ]
    if not candidates:
        candidates = [outfit_cfg.default_pose]

    cur_outfit = session_state.get("outfit_id") if session_state is not None else None
    cur_pose = session_state.get("pose_id") if session_state is not None else None
    raw_streak = session_state.get("pose_streak", 0) if session_state is not None else 0
    streak = int(raw_streak) if isinstance(raw_streak, int) else 0

    if force_pose_change and cur_outfit == outfit_id and isinstance(cur_pose, str):
        pool = candidates if len(candidates) > 1 else list(outfit_cfg.poses.keys())
        if len(pool) > 1 and cur_pose in pool:
            idx = pool.index(cur_pose)
            chosen_pose = pool[(idx + 1) % len(pool)]
        else:
            chosen_pose = next((p for p in pool if p != cur_pose), candidates[0])
        next_streak = 1
    elif cur_outfit == outfit_id and isinstance(cur_pose, str) and cur_pose in candidates:
        if streak < POSE_COOLDOWN_TURNS or len(candidates) == 1:
            chosen_pose = cur_pose
            next_streak = streak + 1
        else:
            idx = candidates.index(cur_pose)
            chosen_pose = candidates[(idx + 1) % len(candidates)]
            next_streak = 1
    else:
        chosen_pose = candidates[0]
        next_streak = 1

    if session_state is not None:
        session_state["outfit_id"] = outfit_id
        session_state["pose_id"] = chosen_pose
        session_state["pose_streak"] = next_streak

    return chosen_pose, outfit_cfg.poses[chosen_pose]


def _select_vn_variant(
    pose_cfg: VnPoseConfig,
    emotion: str,
    intensity: float,
    session_state: dict[str, Any] | None,
) -> VnExpressionVariant | None:
    variants = pose_cfg.expressions.get(emotion)
    if not variants and emotion in STATIC_EMOTION_FALLBACKS:
        variants = pose_cfg.expressions.get(STATIC_EMOTION_FALLBACKS[emotion])
    if not variants:
        variants = pose_cfg.expressions.get("neutral")
    if not variants:
        variants = next((v for v in pose_cfg.expressions.values() if v), [])
    if not variants:
        return None

    in_range = [v for v in variants if v.min_intensity <= intensity <= v.max_intensity]
    pool = in_range if in_range else variants

    last_by_emo: dict[str, str] = {}
    if session_state is not None:
        raw_map = session_state.get("last_variant_by_emotion")
        if isinstance(raw_map, dict):
            last_by_emo = raw_map
        else:
            session_state["last_variant_by_emotion"] = last_by_emo

    last_variant_id = last_by_emo.get(emotion)
    if len(pool) > 1 and last_variant_id is not None:
        ids = [v.id for v in pool]
        if last_variant_id in ids:
            chosen = pool[(ids.index(last_variant_id) + 1) % len(pool)]
        else:
            chosen = pool[0]
    else:
        chosen = pool[0]

    if session_state is not None:
        last_by_emo[emotion] = chosen.id

    return chosen


def _collect_pose_preload_paths(pose_cfg: VnPoseConfig) -> list[str]:
    seen: set[str] = set()
    ordered: list[str] = []

    def _add(rel_path: str) -> None:
        if rel_path and rel_path not in seen:
            seen.add(rel_path)
            ordered.append(rel_path)

    _add(pose_cfg.body)
    for variants in pose_cfg.expressions.values():
        for variant in variants:
            for path in variant.eyes:
                _add(path)
            for path in variant.mouth:
                _add(path)
    return ordered


def resolve_vn_render_state(
    vn_rig: VnRigManifest,
    *,
    emotion: str,
    intensity: float = 0.5,
    outfit: str | None = None,
    session_state: dict[str, Any] | None = None,
    now_hour: int | None = None,
    force_pose_change: bool = False,
) -> dict[str, Any] | None:
    """Resolve 3-layer `vn_state` payload from `VnRigManifest` and anti-jitter state."""
    normalized_emotion = normalize_emotion(emotion)
    clamped_intensity = max(0.0, min(1.0, float(intensity)))
    outfit_id, outfit_cfg = _select_vn_outfit(vn_rig, outfit, now_hour)
    pose_id, pose_cfg = _select_vn_pose(
        outfit_id,
        outfit_cfg,
        normalized_emotion,
        session_state,
        force_pose_change=force_pose_change,
    )
    variant = _select_vn_variant(pose_cfg, normalized_emotion, clamped_intensity, session_state)
    if variant is None:
        return None

    neutral_variants = pose_cfg.expressions.get("neutral")
    neutral_default = neutral_variants[0] if neutral_variants else None

    return {
        "render_mode": "vn_layered",
        "outfit_id": outfit_id,
        "pose_id": pose_id,
        "variant_id": variant.id,
        "emotion": normalized_emotion,
        "intensity": clamped_intensity,
        "motion": variant.motion,
        "blink": variant.blink,
        "idle_decay_seconds": vn_rig.idle_decay_seconds,
        "canvas": {
            "width": pose_cfg.canvas.width,
            "height": pose_cfg.canvas.height,
        },
        "eye_rect": pose_cfg.layers.eye_rect.model_dump(),
        "mouth_rect": pose_cfg.layers.mouth_rect.model_dump(),
        "body_path": pose_cfg.body,
        "eye_paths": list(variant.eyes),
        "mouth_paths": list(variant.mouth),
        "neutral_eye_paths": list(neutral_default.eyes) if neutral_default else list(variant.eyes),
        "neutral_mouth_paths": list(neutral_default.mouth)
        if neutral_default
        else list(variant.mouth),
        "neutral_blink": neutral_default.blink if neutral_default else True,
        "pose_preload_paths": _collect_pose_preload_paths(pose_cfg),
    }


class EmotionVisualEngine:
    """Pure, deterministic engine mapping emotion + intensity to `VisualState`."""

    def __init__(self, asset_resolver: CharacterAssetResolver) -> None:
        self._asset_resolver = asset_resolver

    def _has_ready_asset_for_emotion(self, emotion: str) -> bool:
        return any(
            asset.status == "ready" and asset.emotion == emotion
            for asset in self._asset_resolver.manifest.assets
        )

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
        vn_rig: VnRigManifest | None = None,
        vn_session_state: dict[str, Any] | None = None,
        now_hour: int | None = None,
        force_pose_change: bool = False,
    ) -> VisualState:
        """Resolve a safe `VisualState` from emotion, intensity, and character manifest."""
        normalized_emotion = normalize_emotion(emotion)
        clamped_intensity = max(0.0, min(1.0, float(intensity)))
        resolved_state = (animation or "speaking").strip() or "speaking"
        resolved_scene = (scene or "default").strip() or "default"

        static_lookup_emotion = normalized_emotion
        if (
            normalized_emotion in STATIC_EMOTION_FALLBACKS
            and not self._has_ready_asset_for_emotion(normalized_emotion)
        ):
            static_lookup_emotion = STATIC_EMOTION_FALLBACKS[normalized_emotion]

        resolved_asset = self._asset_resolver.resolve(
            state=resolved_state,
            emotion=static_lookup_emotion,
            outfit=outfit,
        )
        selected_asset_id = self._select_pool_asset_id(
            default_asset_id=resolved_asset.asset.asset_id,
            emotion=static_lookup_emotion,
            previous_asset_id=previous_asset_id,
        )

        vn_state: dict[str, Any] | None = None
        if vn_rig is not None:
            vn_state = resolve_vn_render_state(
                vn_rig,
                emotion=normalized_emotion,
                intensity=clamped_intensity,
                outfit=outfit,
                session_state=vn_session_state,
                now_hour=now_hour,
                force_pose_change=force_pose_change,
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
            vn_state=vn_state,
        )
