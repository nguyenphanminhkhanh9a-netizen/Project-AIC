import React from 'react';
import cozyStudyScene from '../assets/scenes/cozy-study.svg';
import sakuraNightScene from '../assets/scenes/sakura-night.svg';
import sunsetWarmScene from '../assets/scenes/sunset-warm.svg';
import type { ScenePresetId } from '../lib/types';
import { AnimatedCharacterSprite } from './AnimatedCharacterSprite';
import { EmotionEffectsLayer } from './EmotionEffectsLayer';

const SCENE_BACKGROUNDS: Record<ScenePresetId, { url: string; label: string }> = {
  default: { url: sakuraNightScene, label: 'Đêm Anh Đào' },
  cozy_study: { url: cozyStudyScene, label: 'Góc Học Tập Đêm' },
  sunset_warm: { url: sunsetWarmScene, label: 'Hoàng Hôn Ấm' },
};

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
      <div className="stage-scene-layers" aria-hidden="true">
        {(Object.keys(SCENE_BACKGROUNDS) as ScenePresetId[]).map((sceneId) => {
          const item = SCENE_BACKGROUNDS[sceneId];
          const isActive = scene === sceneId;
          return (
            <div
              key={sceneId}
              className={`stage-scene-layer stage-scene-layer--${sceneId} ${
                isActive ? 'is-active' : ''
              }`}
              data-scene-layer={sceneId}
              style={{ backgroundImage: `url(${item.url})` }}
            />
          );
        })}
      </div>
      <div className="stage-vignette" aria-hidden="true" />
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
