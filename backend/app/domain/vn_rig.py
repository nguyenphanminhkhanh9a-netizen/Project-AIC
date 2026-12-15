"""Pydantic v2 schema for external 3-layer Visual Novel character rigs (`vn_rig.json`, ADR-016)."""

from __future__ import annotations

from typing import Literal

from pydantic import BaseModel, Field, model_validator

ALLOWED_VN_MOTIONS: frozenset[str] = frozenset(
    {
        "none",
        "hop_soft",
        "hop_double",
        "sway",
        "pout_shake",
        "sad_drop",
        "surprised_jump",
    }
)

VnMotion = Literal[
    "none",
    "hop_soft",
    "hop_double",
    "sway",
    "pout_shake",
    "sad_drop",
    "surprised_jump",
]


class CanvasSize(BaseModel):
    """Logical canvas dimensions for proportional 3-layer positioning."""

    width: int = Field(gt=0, description="Canvas width in pixels")
    height: int = Field(gt=0, description="Canvas height in pixels")


class LayerRect(BaseModel):
    """Bounding box for an eye or mouth overlay region inside the pose canvas."""

    x: int = Field(ge=0, description="Left offset inside canvas")
    y: int = Field(ge=0, description="Top offset inside canvas")
    w: int = Field(gt=0, description="Layer width in pixels")
    h: int = Field(gt=0, description="Layer height in pixels")


class VnPoseLayers(BaseModel):
    """Overlay layer rectangles for eyes and mouth."""

    eye_rect: LayerRect
    mouth_rect: LayerRect


class VnExpressionVariant(BaseModel):
    """Single expression variant inside a pose with intensity range and frame lists."""

    id: str = Field(min_length=1, description="Variant identifier within pose/emotion")
    min_intensity: float = Field(default=0.0, ge=0.0, le=1.0)
    max_intensity: float = Field(default=1.0, ge=0.0, le=1.0)
    blink: bool = Field(default=True, description="Whether auto-blink is active")
    eyes: list[str] = Field(min_length=1, description="Eye frames: [open, half?, closed?]")
    mouth: list[str] = Field(min_length=1, description="Mouth frames: [closed, half?, open?]")
    motion: VnMotion = Field(default="none", description="One-shot GPU-composited motion preset")

    @model_validator(mode="after")
    def validate_variant(self) -> VnExpressionVariant:
        """Ensure intensity bounds and frame lists are valid."""
        if self.min_intensity > self.max_intensity:
            raise ValueError(
                f"Variant '{self.id}' has min_intensity ({self.min_intensity}) > "
                f"max_intensity ({self.max_intensity})."
            )
        cleaned_eyes = [item.strip() for item in self.eyes if item.strip()]
        cleaned_mouth = [item.strip() for item in self.mouth if item.strip()]
        if not cleaned_eyes:
            raise ValueError(f"Variant '{self.id}' must declare at least one non-empty eye frame.")
        if not cleaned_mouth:
            raise ValueError(f"Variant '{self.id}' must declare at least one non-empty mouth frame.")
        self.eyes = cleaned_eyes
        self.mouth = cleaned_mouth
        return self


class VnPoseConfig(BaseModel):
    """Pose definition with base body sprite, layer rects, and emotion variants."""

    canvas: CanvasSize
    body: str = Field(min_length=1, description="Relative path to base body PNG/WebP")
    layers: VnPoseLayers
    expressions: dict[str, list[VnExpressionVariant]] = Field(default_factory=dict)

    @model_validator(mode="after")
    def validate_layer_bounds(self) -> VnPoseConfig:
        """Ensure eye_rect and mouth_rect fit strictly within canvas bounds."""
        for label, rect in (("eye_rect", self.layers.eye_rect), ("mouth_rect", self.layers.mouth_rect)):
            if rect.x + rect.w > self.canvas.width:
                raise ValueError(
                    f"{label} exceeds canvas width ({rect.x} + {rect.w} > {self.canvas.width})."
                )
            if rect.y + rect.h > self.canvas.height:
                raise ValueError(
                    f"{label} exceeds canvas height ({rect.y} + {rect.h} > {self.canvas.height})."
                )
        return self


class VnOutfitConfig(BaseModel):
    """Outfit definition mapping emotions to candidate poses."""

    label: str = Field(min_length=1, description="Human-readable outfit display label")
    default_pose: str = Field(min_length=1, description="Fallback pose ID for this outfit")
    emotion_to_poses: dict[str, list[str]] = Field(default_factory=dict)
    poses: dict[str, VnPoseConfig] = Field(min_length=1)

    @model_validator(mode="after")
    def validate_poses(self) -> VnOutfitConfig:
        """Ensure default_pose and emotion_to_poses references exist in poses."""
        if self.default_pose not in self.poses:
            raise ValueError(
                f"default_pose '{self.default_pose}' not found in outfit poses {sorted(self.poses)}."
            )
        for emotion, pose_ids in self.emotion_to_poses.items():
            for pose_id in pose_ids:
                if pose_id not in self.poses:
                    raise ValueError(
                        f"emotion_to_poses['{emotion}'] references unknown pose '{pose_id}'."
                    )
        return self


class OutfitScheduleSlot(BaseModel):
    """Hourly outfit schedule slot (supports wrap-around e.g. 22 -> 6)."""

    start_hour: int = Field(ge=0, le=23)
    end_hour: int = Field(ge=0, le=23)
    outfit_id: str = Field(min_length=1)


class OutfitSchedule(BaseModel):
    """Optional time-of-day outfit schedule."""

    enabled: bool = False
    slots: list[OutfitScheduleSlot] = Field(default_factory=list)


class VnRigManifest(BaseModel):
    """Top-level manifest for an external 3-layer Visual Novel character pack (`vn_rig.json`)."""

    schema_version: Literal["1.0"] = "1.0"
    character_id: str = Field(min_length=1)
    render_mode: Literal["vn_layered"] = "vn_layered"
    default_outfit: str = Field(min_length=1)
    idle_decay_seconds: int = Field(default=25, ge=5, le=300)
    outfit_schedule: OutfitSchedule = Field(default_factory=OutfitSchedule)
    outfits: dict[str, VnOutfitConfig] = Field(min_length=1)

    @model_validator(mode="after")
    def validate_outfits(self) -> VnRigManifest:
        """Ensure default_outfit and schedule slots reference valid outfits."""
        if self.default_outfit not in self.outfits:
            raise ValueError(
                f"default_outfit '{self.default_outfit}' not found in outfits {sorted(self.outfits)}."
            )
        for slot in self.outfit_schedule.slots:
            if slot.outfit_id not in self.outfits:
                raise ValueError(
                    f"outfit_schedule slot references unknown outfit '{slot.outfit_id}'."
                )
        return self
