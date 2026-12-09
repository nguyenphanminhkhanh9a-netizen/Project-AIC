"""Generates the 5 Core Pack RGBA WebP sprites for Sora Kurosaki (黒崎 蒼).

Creates valid, high-resolution (1024x1536) transparent WebP images with:
- Original visual identity distinct from Nakano Miku:
  silver-blue / midnight-navy hair, warm amber-gold eyes, star hairpin,
  and an autumn wool coat over a dark turtleneck and cream scarf.
- True alpha transparency on background (RGBA).
- 5 distinct expressions:
  1. idle_neutral.webp: Calm, attentive gaze.
  2. happy.webp: Warm smile with subtle starlight sparkles.
  3. pout.webp: Mildly puffed cheeks and tilted brow.
  4. blush_shy.webp: Soft rose blush and bashful smile.
  5. comforting.webp: Gentle reassuring smile and warm expression.
"""

from __future__ import annotations

from pathlib import Path

from PIL import Image, ImageDraw


def draw_sora_sprite(
    expression_name: str,
    *,
    blush: bool = False,
    pout: bool = False,
    smile: bool = False,
    open_mouth: bool = False,
    sparkle: bool = False,
) -> Image.Image:
    """Render a procedural 1024x1536 RGBA anime sprite for Sora Kurosaki."""
    width, height = 1024, 1536
    img = Image.new("RGBA", (width, height), (0, 0, 0, 0))
    draw = ImageDraw.Draw(img)

    # Navy / silver-blue palette (distinct from Miku's auburn/cyan)
    hair_main = (158, 184, 218, 255)
    hair_shadow = (58, 78, 118, 255)
    hair_highlight = (212, 228, 248, 255)
    skin_color = (255, 240, 232, 255)
    skin_shadow = (238, 208, 198, 255)
    coat_navy = (28, 42, 74, 255)
    coat_lapel = (42, 62, 104, 255)
    turtleneck_charcoal = (44, 50, 68, 255)
    scarf_silver = (224, 234, 246, 255)
    scarf_stripe = (92, 132, 188, 255)
    eye_amber = (205, 148, 62, 255)
    eye_pupil = (55, 40, 24, 255)
    star_gold = (242, 212, 128, 255)

    # 1. Back hair (layered shoulder/mid-back silver-blue silhouette)
    draw.polygon(
        [
            (325, 440),
            (255, 760),
            (295, 1060),
            (395, 1140),
            (629, 1140),
            (729, 1060),
            (769, 760),
            (699, 440),
        ],
        fill=hair_shadow,
    )
    draw.polygon(
        [
            (345, 455),
            (280, 745),
            (320, 1015),
            (415, 1085),
            (609, 1085),
            (704, 1015),
            (744, 745),
            (679, 455),
        ],
        fill=hair_main,
    )

    # 2. Autumn coat & turtleneck torso
    draw.polygon(
        [
            (320, 710),
            (225, 1010),
            (195, 1455),
            (829, 1455),
            (799, 1010),
            (704, 710),
            (512, 745),
        ],
        fill=coat_navy,
    )
    # Coat lapels
    draw.polygon([(410, 700), (512, 920), (455, 1040), (355, 860)], fill=coat_lapel)
    draw.polygon([(614, 700), (512, 920), (569, 1040), (669, 860)], fill=coat_lapel)
    # Turtleneck inner layer
    draw.polygon([(435, 680), (512, 900), (589, 680)], fill=turtleneck_charcoal)
    # Gold coat buttons
    for by in (1040, 1155, 1270):
        draw.ellipse([500, by, 524, by + 24], fill=star_gold)

    # 3. Neck
    draw.rectangle([472, 575, 552, 695], fill=skin_shadow)
    draw.rectangle([482, 585, 542, 685], fill=skin_color)

    # 4. Cozy winter/autumn scarf
    draw.rounded_rectangle([388, 645, 636, 745], radius=28, fill=scarf_silver)
    draw.rectangle([405, 688, 619, 704], fill=scarf_stripe)
    draw.rounded_rectangle([540, 710, 622, 950], radius=18, fill=scarf_silver)
    draw.rectangle([552, 880, 610, 898], fill=scarf_stripe)

    # 5. Face
    draw.ellipse([372, 315, 652, 615], fill=skin_color)
    draw.polygon([(412, 515), (512, 625), (612, 515)], fill=skin_color)

    # 6. Hair crown, side locks, and parted bangs
    draw.ellipse([350, 245, 674, 460], fill=hair_main)
    draw.polygon(
        [
            (356, 330),
            (448, 255),
            (562, 255),
            (668, 330),
            (684, 455),
            (628, 505),
            (584, 415),
            (535, 488),
            (508, 395),
            (462, 495),
            (408, 415),
            (340, 455),
        ],
        fill=hair_main,
    )
    # Silver-blue hair highlight arc
    draw.arc([390, 290, 634, 380], start=195, end=345, fill=hair_highlight, width=8)
    # Side framing strands
    draw.polygon([(356, 400), (392, 410), (378, 625), (344, 595)], fill=hair_shadow)
    draw.polygon([(668, 400), (632, 410), (646, 625), (680, 595)], fill=hair_shadow)

    # Star hairpin accessory on left side
    draw.polygon(
        [(395, 378), (404, 396), (424, 398), (408, 410), (414, 428), (395, 416), (376, 428), (382, 410), (366, 398), (386, 396)],
        fill=star_gold,
    )

    # 7. Eyes (warm amber-gold)
    for ex_start in (420, 540):
        draw.ellipse([ex_start, 438, ex_start + 52, 476], fill=(255, 255, 255, 255))
        draw.ellipse([ex_start + 10, 441, ex_start + 42, 473], fill=eye_amber)
        draw.ellipse([ex_start + 19, 449, ex_start + 33, 465], fill=eye_pupil)
        draw.ellipse([ex_start + 15, 444, ex_start + 24, 453], fill=(255, 255, 255, 255))
        draw.arc([ex_start - 2, 435, ex_start + 54, 468], start=190, end=350, fill=hair_shadow, width=4)

    # Eyebrows
    if pout:
        draw.line([(420, 424), (470, 432)], fill=hair_shadow, width=5)
        draw.line([(542, 432), (592, 424)], fill=hair_shadow, width=5)
    else:
        draw.arc([418, 410, 472, 430], start=190, end=350, fill=hair_shadow, width=4)
        draw.arc([540, 410, 594, 430], start=190, end=350, fill=hair_shadow, width=4)

    # 8. Nose
    draw.line([(512, 488), (510, 495)], fill=(212, 158, 148, 255), width=3)

    # 9. Mouth
    if pout:
        draw.ellipse([502, 530, 522, 546], fill=(224, 118, 128, 255))
        draw.arc([388, 482, 422, 528], start=100, end=260, fill=(235, 148, 152, 255), width=4)
        draw.arc([602, 482, 636, 528], start=280, end=440, fill=(235, 148, 152, 255), width=4)
    elif smile and open_mouth:
        draw.chord([494, 518, 534, 554], start=0, end=180, fill=(205, 86, 102, 255))
        draw.chord([502, 518, 526, 530], start=0, end=180, fill=(255, 255, 255, 255))
    elif smile:
        draw.arc([494, 518, 534, 544], start=20, end=160, fill=(176, 86, 98, 255), width=4)
    else:
        draw.line([(499, 534), (525, 534)], fill=(170, 92, 105, 255), width=4)

    # 10. Blush
    if blush or pout:
        blush_opacity = 205 if blush else 135
        blush_color = (255, 154, 168, blush_opacity)
        for bx in (406, 550):
            draw.ellipse([bx, 484, bx + 58, 508], fill=blush_color)
            draw.line([(bx + 14, 489), (bx + 23, 503)], fill=(236, 105, 124, blush_opacity), width=3)
            draw.line([(bx + 29, 489), (bx + 38, 503)], fill=(236, 105, 124, blush_opacity), width=3)
            draw.line([(bx + 44, 489), (bx + 53, 503)], fill=(236, 105, 124, blush_opacity), width=3)

    # 11. Starlight sparkles for happy/comforting
    if sparkle:
        def draw_star_sparkle(cx: int, cy: int, r: int) -> None:
            col = (230, 242, 255, 235)
            draw.line([(cx - r, cy), (cx + r, cy)], fill=col, width=3)
            draw.line([(cx, cy - r), (cx, cy + r)], fill=col, width=3)

        draw_star_sparkle(326, 395, 18)
        draw_star_sparkle(692, 385, 15)
        draw_star_sparkle(292, 520, 12)

    # 12. Subtle bottom badge
    badge_bg = (22, 32, 54, 190)
    badge_text = f"Sora Kurosaki • {expression_name}"
    draw.rounded_rectangle([250, 1460, 774, 1510], radius=12, fill=badge_bg)
    draw.text((345, 1475), badge_text, fill=(230, 246, 255, 255))

    return img


def main() -> None:
    """Entrypoint for generating the 5 Sora Kurosaki core sprites."""
    backend_root = Path(__file__).resolve().parents[1]
    output_dir = backend_root / "app" / "resources" / "characters" / "sora_kurosaki" / "assets" / "core"
    output_dir.mkdir(parents=True, exist_ok=True)

    configs: list[tuple[str, str, dict[str, bool]]] = [
        ("idle_neutral.webp", "idle / neutral", {"smile": False, "blush": False, "pout": False}),
        ("happy.webp", "speaking / happy", {"smile": True, "open_mouth": True, "sparkle": True}),
        ("pout.webp", "idle / pout", {"pout": True, "blush": False}),
        ("blush_shy.webp", "speaking / shy", {"blush": True, "smile": True, "open_mouth": False}),
        ("comforting.webp", "speaking / comforting", {"smile": True, "sparkle": True, "blush": False}),
    ]

    for filename, label, params in configs:
        target = output_dir / filename
        sprite = draw_sora_sprite(label, **params)
        sprite.save(target, format="WEBP", lossless=False, quality=92, method=6)
        print(
            f"Generated {target.resolve()} "
            f"(Size: {target.stat().st_size} bytes, Mode: {sprite.mode})"
        )


if __name__ == "__main__":
    main()
