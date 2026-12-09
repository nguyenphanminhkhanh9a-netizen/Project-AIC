/**
 * Per-character Overlay subtitle color tokens.
 * Allows adding or overriding character-specific subtitle colors without modifying
 * the CharacterOverlay component.
 */
export const CHARACTER_SUBTITLE_COLORS: Record<string, string> = {
  miku_nakano: '#ffe8f0',
  sora_kurosaki: '#e6f6ff',
};

export function resolveOverlaySubtitleColor(
  characterId?: string | null,
  overrideColor?: string,
): string | undefined {
  if (overrideColor && overrideColor.trim().length > 0) {
    return overrideColor.trim();
  }
  if (!characterId) {
    return undefined;
  }
  return CHARACTER_SUBTITLE_COLORS[characterId];
}

export function computeOverlaySubtitleFadeMs(text: string): number {
  const len = text.trim().length;
  return Math.min(12000, Math.max(5000, len * 95));
}
