import React, { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import type { UseAmbientBgmResult } from '../hooks/useAmbientBgm';
import { resolveCharacterFullKanji } from '../lib/characterDisplay';
import {
  analyzeImageElementLuminance,
  computeAdaptiveLightingProfile,
  DEFAULT_OUTFIT_METRICS,
  type OutfitLuminanceMetrics,
} from '../lib/sceneLighting';
import type {
  ActiveMusicState,
  CustomSceneEntry,
  MouthLevel,
  MusicPlaybackState,
  ScenePresetId,
  SidecarConnectionInfo,
  SongEntry,
  VnRenderState,
} from '../lib/types';
import { AvatarStage } from './AvatarStage';
import { BlueHourSceneBackdrop } from './BlueHourSceneBackdrop';
import { BlueHourSnowCanvas } from './BlueHourSnowCanvas';
import { EmotionEffectsLayer } from './EmotionEffectsLayer';
import { MusicDiscWidget } from './MusicDiscWidget';

const SCENE_IDS: ScenePresetId[] = ['default', 'cozy_study', 'sunset_warm'];

interface CompanionStageProps {
  characterId?: string;
  characterName: string;
  spriteUrl: string | null;
  vnState?: VnRenderState | null;
  preferVnLayered?: boolean;
  isSpeaking?: boolean;
  mouthLevel?: MouthLevel;
  emotionLabel: string;
  scene?: ScenePresetId;
  scrimOpacity?: number;
  subpageActive?: boolean;
  effects?: string[];
  transitionMs?: number;
  loadVnAssetBlob?: (characterId: string, relPath: string) => Promise<Blob>;
  onPreviousUrlReleased?: (url: string) => void;
  onVisualReady?: (key: string) => void;
  onVnLoadError?: () => void;
  adaptiveLightingEnabled?: boolean;
  backdropLuminance?: number | null;
  activeCustomScene?: CustomSceneEntry | null;
  customSceneMediaUrl?: string | null;
  customSceneThumbUrl?: string | null;
  liveSceneMotionEnabled?: boolean;
  activeMusic?: ActiveMusicState | null;
  musicPlaybackState?: MusicPlaybackState;
  ambientBgm?: UseAmbientBgmResult;
  connection?: SidecarConnectionInfo | null;
  showMusicWidget?: boolean;
  onPlayMusicEntry?: (song: SongEntry) => void | Promise<void>;
  onToggleMusicPause?: () => void | Promise<void>;
  onStopMusic?: () => void;
  onNextMusic?: () => void | Promise<void>;
  onPrevMusic?: () => void | Promise<void>;
  onSeekMusic?: (timeS: number) => void;
  onMusicVolumeChange?: (volume: number) => void;
}

export const CompanionStage: React.FC<CompanionStageProps> = ({
  characterId = 'miku_nakano',
  characterName,
  spriteUrl,
  vnState = null,
  preferVnLayered = false,
  isSpeaking = false,
  mouthLevel = 0,
  emotionLabel,
  scene = 'default',
  scrimOpacity = 0.1,
  subpageActive = false,
  effects = [],
  transitionMs = 260,
  loadVnAssetBlob,
  onPreviousUrlReleased,
  onVisualReady,
  onVnLoadError,
  adaptiveLightingEnabled = true,
  backdropLuminance = null,
  activeCustomScene = null,
  customSceneMediaUrl = null,
  customSceneThumbUrl = null,
  liveSceneMotionEnabled = true,
  activeMusic = null,
  musicPlaybackState,
  ambientBgm,
  connection = null,
  showMusicWidget = false,
  onPlayMusicEntry,
  onToggleMusicPause,
  onStopMusic,
  onNextMusic,
  onPrevMusic,
  onSeekMusic,
  onMusicVolumeChange,
}) => {
  const stageKanji = resolveCharacterFullKanji(characterName);
  const rawId = useId();
  const lightingFilterId = `bh-stage-lighting-${rawId.replace(/[^a-zA-Z0-9_-]/g, '')}`;
  const [outfitMetrics, setOutfitMetrics] = useState<OutfitLuminanceMetrics | null>(null);
  const lastLightingSourceRef = useRef<{ img: HTMLImageElement; cacheKey: string } | null>(null);
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const [docHidden, setDocHidden] = useState<boolean>(() =>
    typeof document !== 'undefined' ? Boolean(document.hidden) : false,
  );
  const [prefersReducedMotion, setPrefersReducedMotion] = useState<boolean>(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') {
      return false;
    }
    return window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  });

  useEffect(() => {
    const handleVisibility = () => {
      setDocHidden(Boolean(document.hidden));
    };
    document.addEventListener('visibilitychange', handleVisibility);
    return () => {
      document.removeEventListener('visibilitychange', handleVisibility);
    };
  }, []);

  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') {
      return;
    }
    const mq = window.matchMedia('(prefers-reduced-motion: reduce)');
    const handleChange = () => setPrefersReducedMotion(mq.matches);
    mq.addEventListener?.('change', handleChange);
    return () => mq.removeEventListener?.('change', handleChange);
  }, []);

  const isCustomVideo = activeCustomScene?.kind === 'video';
  const shouldPlayCustomVideo = Boolean(
    isCustomVideo &&
      liveSceneMotionEnabled &&
      !subpageActive &&
      !docHidden &&
      !prefersReducedMotion &&
      customSceneMediaUrl,
  );
  const shouldPlayCustomVideoRef = useRef(shouldPlayCustomVideo);
  shouldPlayCustomVideoRef.current = shouldPlayCustomVideo;
  const wakeupCleanupRef = useRef<(() => void) | null>(null);

  const clearWakeupListeners = useCallback(() => {
    if (wakeupCleanupRef.current) {
      wakeupCleanupRef.current();
      wakeupCleanupRef.current = null;
    }
  }, []);

  const attachWakeupListeners = useCallback(
    (videoEl: HTMLVideoElement) => {
      clearWakeupListeners();
      const handleWakeup = () => {
        clearWakeupListeners();
        if (shouldPlayCustomVideoRef.current && videoRef.current === videoEl) {
          const retryPromise = videoEl.play?.();
          if (retryPromise && typeof retryPromise.catch === 'function') {
            retryPromise.catch(() => {});
          }
        }
      };
      window.addEventListener('pointerdown', handleWakeup, { once: true });
      window.addEventListener('keydown', handleWakeup, { once: true });
      wakeupCleanupRef.current = () => {
        window.removeEventListener('pointerdown', handleWakeup);
        window.removeEventListener('keydown', handleWakeup);
      };
    },
    [clearWakeupListeners],
  );

  const tryPlayVideo = useCallback(
    (videoEl: HTMLVideoElement) => {
      const playPromise = videoEl.play?.();
      if (playPromise && typeof playPromise.then === 'function') {
        playPromise.then(
          () => {
            clearWakeupListeners();
          },
          () => {
            if (shouldPlayCustomVideoRef.current && videoRef.current === videoEl) {
              attachWakeupListeners(videoEl);
            }
          },
        );
      }
    },
    [attachWakeupListeners, clearWakeupListeners],
  );

  const activeCustomSceneId = activeCustomScene?.scene_id ?? null;

  useEffect(() => {
    const videoEl = videoRef.current;
    if (!videoEl || !isCustomVideo) {
      clearWakeupListeners();
      return;
    }
    if (shouldPlayCustomVideo) {
      tryPlayVideo(videoEl);
    } else {
      clearWakeupListeners();
      videoEl.pause?.();
    }
    return () => {
      clearWakeupListeners();
    };
  }, [
    isCustomVideo,
    shouldPlayCustomVideo,
    customSceneMediaUrl,
    activeCustomSceneId,
    tryPlayVideo,
    clearWakeupListeners,
  ]);

  const updateMetricsIfChanged = useCallback((next: OutfitLuminanceMetrics) => {
    setOutfitMetrics((prev) => {
      if (
        prev &&
        prev.isMeasured === next.isMeasured &&
        Math.abs(prev.highlightShare - next.highlightShare) < 0.001 &&
        Math.abs(prev.darkShare - next.darkShare) < 0.001 &&
        Math.abs(prev.p85Luminance - next.p85Luminance) < 0.001
      ) {
        return prev;
      }
      return next;
    });
  }, []);

  const handleLightingSourceReady = useCallback(
    (img: HTMLImageElement, cacheKey: string) => {
      lastLightingSourceRef.current = { img, cacheKey };
      if (!adaptiveLightingEnabled) {
        return;
      }
      const next = analyzeImageElementLuminance(img, cacheKey);
      updateMetricsIfChanged(next);
    },
    [adaptiveLightingEnabled, updateMetricsIfChanged],
  );

  useEffect(() => {
    if (!adaptiveLightingEnabled) {
      return;
    }
    const last = lastLightingSourceRef.current;
    if (last && last.img.complete && last.img.naturalWidth > 0) {
      const next = analyzeImageElementLuminance(last.img, last.cacheKey);
      updateMetricsIfChanged(next);
    }
  }, [adaptiveLightingEnabled, updateMetricsIfChanged]);

  useEffect(() => {
    if (!vnState && !spriteUrl) {
      lastLightingSourceRef.current = null;
      setOutfitMetrics(null);
    }
  }, [vnState, spriteUrl]);

  const lightingProfile = useMemo(
    () =>
      computeAdaptiveLightingProfile(
        activeCustomScene ? 'default' : scene,
        outfitMetrics ?? DEFAULT_OUTFIT_METRICS,
        {
          backdropLuminance: activeCustomScene ? activeCustomScene.luminance : backdropLuminance,
          lightDirectionOverride: activeCustomScene ? 'ambient' : null,
        },
      ),
    [scene, outfitMetrics, activeCustomScene, backdropLuminance],
  );

  const isLightingActive =
    adaptiveLightingEnabled && !subpageActive && lightingProfile.strength > 0.001;

  return (
    <div
      className={`stage-backdrop stage-scene--${scene} ${subpageActive ? 'stage-backdrop--subpage' : ''}`}
      data-scene={scene}
      style={{ '--bh-scrim-alpha': String(scrimOpacity) } as React.CSSProperties}
      aria-label="Sân khấu nhân vật"
    >
      <div className="stage-scene-layers" aria-hidden="true">
        {!activeCustomScene &&
          SCENE_IDS.map((sceneId) => {
            const isActive = scene === sceneId;
            return (
              <div
                key={sceneId}
                className={`stage-scene-layer stage-scene-layer--${sceneId} ${
                  isActive ? 'is-active' : ''
                }`}
                data-scene-layer={sceneId}
              >
                <BlueHourSceneBackdrop sceneId={sceneId} />
              </div>
            );
          })}
        {activeCustomScene && (
          <div
            className="stage-scene-layer stage-scene-layer--custom is-active"
            data-scene-layer="custom"
            data-custom-scene-id={activeCustomScene.scene_id}
            data-custom-scene-kind={activeCustomScene.kind}
          >
            {activeCustomScene.kind === 'video' ? (
              <video
                ref={videoRef}
                className="bh-custom-scene-media"
                src={customSceneMediaUrl ?? undefined}
                poster={customSceneThumbUrl ?? undefined}
                autoPlay={shouldPlayCustomVideo}
                muted
                loop
                playsInline
                preload={shouldPlayCustomVideo ? 'auto' : 'metadata'}
                onLoadedData={(e) => {
                  if (shouldPlayCustomVideo && e.currentTarget.paused) {
                    tryPlayVideo(e.currentTarget);
                  }
                }}
                onCanPlay={(e) => {
                  if (shouldPlayCustomVideo && e.currentTarget.paused) {
                    tryPlayVideo(e.currentTarget);
                  }
                }}
              />
            ) : (
              (customSceneMediaUrl || customSceneThumbUrl) && (
                <img
                  className="bh-custom-scene-media"
                  src={customSceneMediaUrl ?? customSceneThumbUrl ?? undefined}
                  alt=""
                  draggable={false}
                />
              )
            )}
          </div>
        )}
      </div>
      <div className="bh-stage-scrim" aria-hidden="true" />
      <BlueHourSnowCanvas active={!activeCustomScene && (scene === 'default' || scene === 'sunset_warm')} />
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
          ambientBgm={ambientBgm}
          characterId={characterId}
          characterName={characterName}
          connection={connection}
          onPlayMusicEntry={onPlayMusicEntry}
          onTogglePause={onToggleMusicPause}
          onStop={onStopMusic}
          onNext={onNextMusic}
          onPrev={onPrevMusic}
          onSeek={onSeekMusic}
          onVolumeChange={onMusicVolumeChange}
        />
      )}

      {isLightingActive && (
        <svg className="bh-lighting-svg-defs" width="0" height="0" aria-hidden="true" focusable="false">
          <defs>
            <filter
              id={lightingFilterId}
              x="-12%"
              y="-12%"
              width="124%"
              height="124%"
              colorInterpolationFilters="sRGB"
            >
              <feComponentTransfer in="SourceGraphic" result="graded">
                <feFuncR type="table" tableValues={lightingProfile.tableR} />
                <feFuncG type="table" tableValues={lightingProfile.tableG} />
                <feFuncB type="table" tableValues={lightingProfile.tableB} />
                <feFuncA type="identity" />
              </feComponentTransfer>
              <feOffset
                in="SourceAlpha"
                dx={lightingProfile.rimDx}
                dy={lightingProfile.rimDy}
                result="shiftedAlpha"
              />
              <feComposite in="SourceAlpha" in2="shiftedAlpha" operator="out" result="rimEdge" />
              <feGaussianBlur in="rimEdge" stdDeviation={lightingProfile.rimBlur} result="rimSoft" />
              <feFlood
                floodColor={lightingProfile.rimColor}
                floodOpacity={lightingProfile.rimOpacity}
                result="rimTint"
              />
              <feComposite in="rimTint" in2="rimSoft" operator="in" result="coloredRim" />
              <feBlend in="graded" in2="coloredRim" mode="screen" result="withRim" />
              <feDropShadow
                in="withRim"
                dx="0"
                dy="6"
                stdDeviation="8"
                floodColor={lightingProfile.dropShadowColor}
                floodOpacity={lightingProfile.dropShadowOpacity}
              />
            </filter>
          </defs>
        </svg>
      )}

      <div
        className={`character-stage-slot${isLightingActive ? ' has-adaptive-lighting' : ''}`}
        data-adaptive-lighting={isLightingActive ? 'auto' : 'off'}
        data-lighting-direction={lightingProfile.lightDirection}
        data-lighting-strength={isLightingActive ? lightingProfile.strength.toFixed(2) : '0.00'}
        data-outfit-tone={lightingProfile.outfitTone}
        style={
          isLightingActive
            ? ({ '--bh-stage-lighting-filter': `url(#${lightingFilterId})` } as React.CSSProperties)
            : undefined
        }
      >
        <div
          className={`bh-stage-character-halo ${isLightingActive ? 'is-active' : ''}`}
          aria-hidden="true"
          style={{
            background: lightingProfile.haloBackground,
            opacity: isLightingActive ? lightingProfile.haloOpacity : 0,
          }}
        />
        <AvatarStage
          characterId={characterId}
          characterName={characterName}
          emotionLabel={emotionLabel}
          spriteUrl={spriteUrl}
          vnState={vnState}
          preferVnLayered={preferVnLayered}
          isSpeaking={isSpeaking}
          mouthLevel={mouthLevel}
          className="character-sprite-img"
          transitionMs={transitionMs}
          lightingProfile={isLightingActive ? lightingProfile : null}
          adaptiveLightingActive={isLightingActive}
          enableBakedLighting={!subpageActive}
          bakedBottomMask={!subpageActive ? 'stage' : 'none'}
          loadVnAssetBlob={loadVnAssetBlob}
          onPreviousUrlReleased={onPreviousUrlReleased}
          onVisualReady={onVisualReady}
          onVnLoadError={onVnLoadError}
          onLightingSourceReady={handleLightingSourceReady}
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
