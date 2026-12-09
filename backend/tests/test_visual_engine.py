"""Unit tests for EmotionVisualEngine (Milestone M3 — Task 3.1)."""

from __future__ import annotations

from app.domain.asset_resolver import CharacterAssetResolver
from app.domain.character import AssetDefinition, CharacterManifest, FallbackConfig
from app.orchestrator.visual_engine import (
    MAX_TRANSITION_MS,
    MIN_TRANSITION_MS,
    EmotionVisualEngine,
    sanitize_visual_effects,
)


def _build_manifest(*, include_pout: bool = True) -> CharacterManifest:
    assets = [
        AssetDefinition(
            asset_id="miku_core_idle_neutral",
            path="assets/core/neutral.webp",
            state="idle",
            emotion="neutral",
            is_core=True,
        ),
        AssetDefinition(
            asset_id="miku_core_speaking_shy",
            path="assets/core/shy.webp",
            state="speaking",
            emotion="shy",
            is_core=True,
        ),
        AssetDefinition(
            asset_id="miku_core_speaking_happy",
            path="assets/core/happy.webp",
            state="speaking",
            emotion="happy",
            is_core=True,
        ),
        AssetDefinition(
            asset_id="miku_core_speaking_comforting",
            path="assets/core/comforting.webp",
            state="speaking",
            emotion="comforting",
            is_core=True,
        ),
    ]
    if include_pout:
        assets.append(
            AssetDefinition(
                asset_id="miku_core_speaking_pout",
                path="assets/core/pout.webp",
                state="speaking",
                emotion="pout",
                is_core=True,
            )
        )

    return CharacterManifest(
        character_id="miku_nakano",
        display_name="Nakano Miku",
        assets=assets,
        fallbacks=FallbackConfig(
            default_asset_id="miku_core_idle_neutral",
            emotion_fallbacks={"pout": "neutral", "comforting": "neutral"},
            state_fallbacks={"speaking": "idle"},
        ),
    )


def test_emotion_visual_engine_maps_emotions_and_effects() -> None:
    engine = EmotionVisualEngine(CharacterAssetResolver(_build_manifest()))

    shy = engine.resolve_visual_state(
        character_id="miku_nakano",
        emotion="shy",
        intensity=0.75,
        animation="speaking",
    )
    assert shy.asset_id == "miku_core_speaking_shy"
    assert shy.effects == ["blush_glow", "soft_sparkle"]
    assert MIN_TRANSITION_MS <= shy.transition_ms <= MAX_TRANSITION_MS
    assert "/" not in shy.asset_id

    happy = engine.resolve_visual_state(
        character_id="miku_nakano",
        emotion="happy",
        intensity=0.8,
        animation="speaking",
    )
    assert happy.asset_id == "miku_core_speaking_happy"
    assert happy.effects == ["sakura_petals", "warm_glow"]

    pout = engine.resolve_visual_state(
        character_id="miku_nakano",
        emotion="pout",
        intensity=0.6,
        animation="speaking",
    )
    assert pout.asset_id == "miku_core_speaking_pout"
    assert pout.effects == ["pout_pulse"]

    comforting = engine.resolve_visual_state(
        character_id="miku_nakano",
        emotion="comforting",
        intensity=0.2,
        animation="speaking",
    )
    assert comforting.asset_id == "miku_core_speaking_comforting"
    assert comforting.effects == ["gentle_aura"]


def test_emotion_visual_engine_low_intensity_and_unknown_emotion_fallback() -> None:
    engine = EmotionVisualEngine(CharacterAssetResolver(_build_manifest(include_pout=False)))

    low_shy = engine.resolve_visual_state(
        character_id="miku_nakano",
        emotion="shy",
        intensity=0.25,
    )
    assert low_shy.effects == []

    unknown = engine.resolve_visual_state(
        character_id="miku_nakano",
        emotion="unknown_super_emotion",
        intensity=0.9,
    )
    assert unknown.emotion == "neutral"
    assert unknown.asset_id == "miku_core_idle_neutral"
    assert unknown.effects == []

    missing_pout = engine.resolve_visual_state(
        character_id="miku_nakano",
        emotion="pout",
        intensity=0.7,
    )
    assert missing_pout.asset_id == "miku_core_idle_neutral"
    assert missing_pout.effects == ["pout_pulse"]


def test_sanitize_visual_effects_filters_unknown_and_duplicates() -> None:
    cleaned = sanitize_visual_effects(
        [
            "blush_glow",
            "  SAKURA_PETALS ",
            "blush_glow",
            "<script>alert(1)</script>",
            "invalid_effect",
        ]
    )
    assert cleaned == ["blush_glow", "sakura_petals"]
