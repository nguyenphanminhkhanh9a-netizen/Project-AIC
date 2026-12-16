import React from 'react';
import cozyStudyScene from '../assets/scenes/cozy-study.svg';
import sakuraNightScene from '../assets/scenes/sakura-night.svg';
import sunsetWarmScene from '../assets/scenes/sunset-warm.svg';
import type { ActiveSingingState, MouthLevel, ScenePresetId, VnRenderState } from '../lib/types';
import { AvatarStage } from './AvatarStage';
import { EmotionEffectsLayer } from './EmotionEffectsLayer';
import { IconMusicNote } from './Icons';

const SCENE_BACKGROUNDS: Record<ScenePresetId, { url: string; label: string }> = {
  default: { url: sakuraNightScene, label: 'Đêm Anh Đào' },
  cozy_study: { url: cozyStudyScene, label: 'Góc Học Tập Đêm' },
  sunset_warm: { url: sunsetWarmScene, label: 'Hoàng Hôn Ấm' },
};

interface CompanionStageProps {
  characterId?: string;
  characterName: string;
  spriteUrl: string | null;
  vnState?: VnRenderState | null;
  isSpeaking?: boolean;
  mouthLevel?: MouthLevel;
  emotionLabel: string;
  scene?: ScenePresetId;
  effects?: string[];
  transitionMs?: number;
  loadVnAssetBlob?: (characterId: string, relPath: string) => Promise<Blob>;
  onPreviousUrlReleased?: (url: string) => void;
  activeSinging?: ActiveSingingState | null;
  activeSongLyric?: string | null;
  onStopSinging?: () => void;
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
  characterId = 'miku_nakano',
  characterName,
  spriteUrl,
  vnState = null,
  isSpeaking = false,
  mouthLevel = 0,
  emotionLabel,
  scene = 'default',
  effects = [],
  transitionMs = 260,
  loadVnAssetBlob,
  onPreviousUrlReleased,
  activeSinging = null,
  activeSongLyric = null,
  onStopSinging,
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

      {activeSinging && (
        <div
          className="stage-singing-bar"
          role="status"
          aria-label="Trạng thái phát nhạc nhân vật"
        >
          <span className="stage-singing-icon">
            <IconMusicNote size={15} />
          </span>
          <div className="stage-singing-copy">
            <span className="stage-singing-meta">
              {activeSinging.kind === 'humming' ? 'Đang khẽ ngân nga' : 'Đang hát'} ·{' '}
              <strong>{activeSinging.title}</strong>
            </span>
            {activeSongLyric && <span className="stage-singing-lyric">{activeSongLyric}</span>}
          </div>
          {onStopSinging && (
            <button
              type="button"
              className="btn-glass-subtle stage-singing-stop-btn"
              onClick={onStopSinging}
            >
              Dừng hát
            </button>
          )}
        </div>
      )}

      <div className="character-stage-slot">
        <AvatarStage
          characterId={characterId}
          characterName={characterName}
          emotionLabel={emotionLabel}
          spriteUrl={spriteUrl}
          vnState={vnState}
          isSpeaking={isSpeaking}
          mouthLevel={mouthLevel}
          className="character-sprite-img"
          transitionMs={transitionMs}
          loadVnAssetBlob={loadVnAssetBlob}
          onPreviousUrlReleased={onPreviousUrlReleased}
          fallbackNode={
            <div className="character-fallback-card">
              <p className="character-fallback-kanji">{stageKanji}</p>
              <p className="character-fallback-sub">
                {characterName} · Đang chờ nạp sprite từ Character Pack
              </p>
            </div>
          }
        />
      </div>
    </div>
  );
};
