import React from 'react';
import { AnimatedCharacterSprite } from './AnimatedCharacterSprite';
import { EmotionEffectsLayer } from './EmotionEffectsLayer';

interface CompanionStageProps {
  characterName: string;
  spriteUrl: string | null;
  emotionLabel: string;
  effects?: string[];
  transitionMs?: number;
  onPreviousUrlReleased?: (url: string) => void;
}

export const CompanionStage: React.FC<CompanionStageProps> = ({
  characterName,
  spriteUrl,
  emotionLabel,
  effects = [],
  transitionMs = 260,
  onPreviousUrlReleased,
}) => {
  return (
    <div className="stage-backdrop" aria-label="Sân khấu nhân vật">
      <div className="aura-pink" aria-hidden="true" />
      <div className="aura-lavender" aria-hidden="true" />
      <EmotionEffectsLayer effects={effects} />
      <p className="stage-watermark" aria-hidden="true">
        中野 三玖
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
            <p className="character-fallback-kanji">中野 三玖</p>
            <p className="character-fallback-sub">
              {characterName} · Đang chờ nạp sprite từ Character Pack
            </p>
          </div>
        )}
      </div>
    </div>
  );
};
