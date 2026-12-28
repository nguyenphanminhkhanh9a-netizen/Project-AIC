export type StageDialogueStyle = 'capsule_pill' | 'glass_card' | 'live_stream';
export type DialogueFontId = 'lora' | 'plus_jakarta' | 'lexend' | 'be_vietnam';

export const STAGE_DIALOGUE_STYLE_KEY = 'aic_stage_dialogue_style';
export const DIALOGUE_FONT_KEY = 'aic_dialogue_font';

export const DEFAULT_STAGE_DIALOGUE_STYLE: StageDialogueStyle = 'capsule_pill';
export const DEFAULT_DIALOGUE_FONT: DialogueFontId = 'lora';

export const STAGE_DIALOGUE_STYLE_OPTIONS: ReadonlyArray<{
  id: StageDialogueStyle;
  label: string;
}> = [
  { id: 'capsule_pill', label: 'Viên nang' },
  { id: 'glass_card', label: 'Khung kính' },
  { id: 'live_stream', label: 'Luồng tin' },
];

export const DIALOGUE_FONT_OPTIONS: ReadonlyArray<{
  id: DialogueFontId;
  label: string;
}> = [
  { id: 'lora', label: 'Lora' },
  { id: 'plus_jakarta', label: 'Plus Jakarta' },
  { id: 'lexend', label: 'Lexend' },
  { id: 'be_vietnam', label: 'Be Vietnam' },
];

export const DIALOGUE_FONT_CSS_MAP: Record<DialogueFontId, string> = {
  lora: 'var(--font-dialogue-lora)',
  plus_jakarta: 'var(--font-dialogue-plus-jakarta)',
  lexend: 'var(--font-dialogue-lexend)',
  be_vietnam: 'var(--font-dialogue-be-vietnam)',
};

const VALID_STAGE_DIALOGUE_STYLES: ReadonlySet<string> = new Set(
  STAGE_DIALOGUE_STYLE_OPTIONS.map((opt) => opt.id),
);

const VALID_DIALOGUE_FONTS: ReadonlySet<string> = new Set(
  DIALOGUE_FONT_OPTIONS.map((opt) => opt.id),
);

export function readStageDialogueStyle(): StageDialogueStyle {
  try {
    if (typeof window === 'undefined' || !window.localStorage) {
      return DEFAULT_STAGE_DIALOGUE_STYLE;
    }
    const raw = window.localStorage.getItem(STAGE_DIALOGUE_STYLE_KEY);
    if (raw && VALID_STAGE_DIALOGUE_STYLES.has(raw)) {
      return raw as StageDialogueStyle;
    }
  } catch {
    // Ignore storage access errors
  }
  return DEFAULT_STAGE_DIALOGUE_STYLE;
}

export function writeStageDialogueStyle(style: StageDialogueStyle): void {
  try {
    if (typeof window !== 'undefined' && window.localStorage) {
      window.localStorage.setItem(STAGE_DIALOGUE_STYLE_KEY, style);
    }
  } catch {
    // Ignore storage access errors
  }
}

export function readDialogueFont(): DialogueFontId {
  try {
    if (typeof window === 'undefined' || !window.localStorage) {
      return DEFAULT_DIALOGUE_FONT;
    }
    const raw = window.localStorage.getItem(DIALOGUE_FONT_KEY);
    if (raw && VALID_DIALOGUE_FONTS.has(raw)) {
      return raw as DialogueFontId;
    }
  } catch {
    // Ignore storage access errors
  }
  return DEFAULT_DIALOGUE_FONT;
}

export function writeDialogueFont(font: DialogueFontId): void {
  try {
    if (typeof window !== 'undefined' && window.localStorage) {
      window.localStorage.setItem(DIALOGUE_FONT_KEY, font);
    }
  } catch {
    // Ignore storage access errors
  }
}
