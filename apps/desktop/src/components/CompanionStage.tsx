import React from 'react';
import type { ScenePresetId } from '../lib/types';
import { AnimatedCharacterSprite } from './AnimatedCharacterSprite';
import { EmotionEffectsLayer } from './EmotionEffectsLayer';

interface CompanionStageProps {
  characterName: string;
  spriteUrl: string | null;
  emotionLabel: string;
  scene?: ScenePresetId;
  effects?: string[];
  transitionMs?: number;
  onPreviousUrlReleased?: (url: string) => void;
}

function resolveStageKanji(characterName: string): string {
  if (characterName === 'Nakano Miku') {
    return '中野 三玖';
  }
  if (characterName.includes('Sora Kurosaki')) {
    return '黒崎 蒼';
  }
  return characterName;
}

export const CompanionStage: React.FC<CompanionStageProps> = ({
  characterName,
  spriteUrl,
  emotionLabel,
  scene = 'default',
  effects = [],
  transitionMs = 260,
  onPreviousUrlReleased,
}) => {
  const stageKanji = resolveStageKanji(characterName);

  return (
    <div
      className={`stage-backdrop stage-scene--${scene}`}
      data-scene={scene}
      aria-label="Sân khấu nhân vật"
    >
      <div className="aura-pink" aria-hidden="true" />
      <div className="aura-lavender" aria-hidden="true" />
      <EmotionEffectsLayer effects={effects} />
      <p className="stage-watermark" aria-hidden="true">
        {stageKanji}
      </p>

      <div className="character-stage-slot">
        {spriteUrl ? (
          <AnimatedCharacterSprite
            spriteUrl={spriteUrl}
            alt={`${characterName} (${emotionLabel})`}
            className="character-sprite-img"
            transitionMs={transitionMs}
            onPreviousUrlReleased={onPreviousUrlReleased}
          />
        ) : (
          <div className="character-fallback-card">
            <p className="character-fallback-kanji">{stageKanji}</p>
            <p className="character-fallback-sub">
              {characterName} · Đang chờ nạp sprite từ Character Pack
            </p>
          </div>
        )}
      </div>
    </div>
  );
};
