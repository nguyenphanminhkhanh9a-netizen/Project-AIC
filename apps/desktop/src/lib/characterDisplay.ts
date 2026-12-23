import type { TurnLatencyMetrics } from './types';

export function resolveCharacterShortName(displayName: string): string {
  if (displayName === 'Nakano Miku') {
    return 'Miku';
  }
  const firstToken = displayName.trim().split(/\s+/)[0];
  return firstToken || displayName;
}

export function resolveCharacterFullKanji(displayName: string): string {
  if (displayName === 'Nakano Miku') {
    return '中野 三玖';
  }
  if (displayName.includes('Sora Kurosaki')) {
    return '黒崎 蒼';
  }
  return displayName;
}

export function resolveCharacterShortKanji(
  characterId?: string,
  displayName?: string,
): string {
  if (characterId === 'miku_nakano' || displayName === 'Nakano Miku') {
    return '三玖';
  }
  if (characterId === 'sora_kurosaki' || displayName?.includes('Sora Kurosaki')) {
    return '蒼';
  }
  const trimmed = (displayName ?? characterId ?? 'AIC').trim();
  return trimmed.slice(0, 2).toUpperCase();
}

export function formatLatencyBadge(
  metrics: TurnLatencyMetrics | null | undefined,
): string | null {
  if (!metrics) {
    return null;
  }
  const parts: string[] = [];
  if (metrics.sttMs !== null && metrics.sttMs >= 0) {
    parts.push(`STT ${(metrics.sttMs / 1000).toFixed(1)}s`);
  }
  if (metrics.llmMs !== null && metrics.llmMs >= 0) {
    parts.push(`LLM ${(metrics.llmMs / 1000).toFixed(1)}s`);
  }
  if (metrics.ttsFirstAudioMs !== null && metrics.ttsFirstAudioMs >= 0) {
    parts.push(`TTS ${(metrics.ttsFirstAudioMs / 1000).toFixed(1)}s`);
  }
  return parts.length > 0 ? parts.join(' · ') : null;
}
