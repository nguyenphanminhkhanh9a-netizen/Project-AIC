import React from 'react';
import cozyStudyScene from '../assets/scenes/cozy-study.svg';
import sakuraNightScene from '../assets/scenes/sakura-night.svg';
import sunsetWarmScene from '../assets/scenes/sunset-warm.svg';
import type {
  ActiveMusicState,
  MouthLevel,
  MusicPlaybackState,
  ScenePresetId,
  SidecarConnectionInfo,
  SongEntry,
  VnRenderState,
} from '../lib/types';
import { AvatarStage } from './AvatarStage';
import { BlueHourSnowCanvas } from './BlueHourSnowCanvas';
import { EmotionEffectsLayer } from './EmotionEffectsLayer';
import { MusicDiscWidget } from './MusicDiscWidget';

const SCENE_BACKGROUNDS: Record<ScenePresetId, { url: string; label: string }> = {
  default: { url: sakuraNightScene, label: 'Giờ xanh' },
  cozy_study: { url: cozyStudyScene, label: 'Sương mù' },
  sunset_warm: { url: sunsetWarmScene, label: 'Hoàng hôn' },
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
  scrimOpacity?: number;
  effects?: string[];
  transitionMs?: number;
  loadVnAssetBlob?: (characterId: string, relPath: string) => Promise<Blob>;
  onPreviousUrlReleased?: (url: string) => void;
  activeMusic?: ActiveMusicState | null;
  musicPlaybackState?: MusicPlaybackState;
  connection?: SidecarConnectionInfo | null;
  showMusicWidget?: boolean;
  onPlayMusicEntry?: (song: SongEntry) => void | Promise<void>;
  onToggleMusicPause?: () => void | Promise<void>;
  onStopMusic?: () => void;
  onNextMusic?: () => void | Promise<void>;
  onSeekMusic?: (timeS: number) => void;
  onMusicVolumeChange?: (volume: number) => void;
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
  scrimOpacity = 0.22,
  effects = [],
  transitionMs = 260,
  loadVnAssetBlob,
  onPreviousUrlReleased,
  activeMusic = null,
  musicPlaybackState,
  connection = null,
  showMusicWidget = false,
  onPlayMusicEntry,
  onToggleMusicPause,
  onStopMusic,
  onNextMusic,
  onSeekMusic,
  onMusicVolumeChange,
}) => {
  const stageKanji = resolveStageKanji(characterName);

  return (
    <div
      className={`stage-backdrop stage-scene--${scene}`}
      data-scene={scene}
      style={{ '--bh-scrim-alpha': String(scrimOpacity) } as React.CSSProperties}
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
      <div className="bh-stage-scrim" aria-hidden="true" />
      <BlueHourSnowCanvas active={scene === 'default' || scene === 'sunset_warm'} />
      <div className="stage-vignette" aria-hidden="true" />
      <div className="bh-stage-bottom-fog" aria-hidden="true" />
      <EmotionEffectsLayer effects={effects} />
      <p className="stage-watermark" aria-hidden="true">
        {stageKanji}
      </p>

      {showMusicWidget && musicPlaybackState && onToggleMusicPause && onStopMusic && (
        <MusicDiscWidget
          activeMusic={activeMusic}
          playbackState={musicPlaybackState}
          characterId={characterId}
          connection={connection}
          onPlayMusicEntry={onPlayMusicEntry}
          onTogglePause={onToggleMusicPause}
          onStop={onStopMusic}
          onNext={onNextMusic}
          onSeek={onSeekMusic}
          onVolumeChange={onMusicVolumeChange}
        />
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
