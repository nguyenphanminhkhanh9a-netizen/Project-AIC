/**
 * Per-character Overlay subtitle color tokens.
 * Allows adding or overriding character-specific subtitle colors without modifying
 * the CharacterOverlay component.
 */
export const CHARACTER_SUBTITLE_COLORS: Record<string, string> = {
  miku_nakano: '#ffe8f0',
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
