import React, { useEffect, useState } from 'react';
import type { AdaptiveLightingProfile } from '../lib/sceneLighting';
import type { BakedBottomMaskMode } from '../lib/sceneLightingBaker';
import type { MouthLevel, VnRenderState } from '../lib/types';
import { AnimatedCharacterSprite } from './AnimatedCharacterSprite';
import { VnLayeredSprite } from './VnLayeredSprite';

export interface AvatarStageProps {
  characterId: string;
  characterName: string;
  emotionLabel: string;
  spriteUrl: string | null;
  vnState?: VnRenderState | null;
  preferVnLayered?: boolean;
  isSpeaking?: boolean;
  mouthLevel?: MouthLevel;
  transitionMs?: number;
  className?: string;
  draggable?: boolean;
  lightingProfile?: AdaptiveLightingProfile | null;
  adaptiveLightingActive?: boolean;
  enableBakedLighting?: boolean;
  bakedBottomMask?: BakedBottomMaskMode;
  animationsPaused?: boolean;
  fallbackNode?: React.ReactNode;
  loadVnAssetBlob?: (characterId: string, relPath: string) => Promise<Blob>;
  onPreviousUrlReleased?: (url: string) => void;
  onIdleDecay?: () => void;
  onVisualReady?: (key: string) => void;
  onVnLoadError?: () => void;
  onLightingSourceReady?: (img: HTMLImageElement, cacheKey: string) => void;
}

/**
 * Unified dual-window avatar renderer:
 * automatically chooses `VnLayeredSprite` when a valid `vnState` + loader are active,
 * and falls back cleanly to `AnimatedCharacterSprite` otherwise or on load failure.
 */
export const AvatarStage: React.FC<AvatarStageProps> = ({
  characterId,
  characterName,
  emotionLabel,
  spriteUrl,
  vnState = null,
  preferVnLayered = false,
  isSpeaking = false,
  mouthLevel = 0,
  transitionMs = 260,
  className = 'character-sprite-img',
  draggable = false,
  lightingProfile = null,
  adaptiveLightingActive = false,
  enableBakedLighting = false,
  bakedBottomMask = 'none',
  animationsPaused = false,
  fallbackNode = null,
  loadVnAssetBlob,
  onPreviousUrlReleased,
  onIdleDecay,
  onVisualReady,
  onVnLoadError,
  onLightingSourceReady,
}) => {
  const [vnFailedKey, setVnFailedKey] = useState<string | null>(null);
  const vnStateKey = vnState
    ? `${characterId}:${vnState.outfit_id}:${vnState.pose_id}:${vnState.body_path}`
    : null;

  useEffect(() => {
    setVnFailedKey(null);
  }, [vnStateKey]);

  const canRenderVn = Boolean(
    vnState &&
      vnState.render_mode === 'vn_layered' &&
      loadVnAssetBlob &&
      vnFailedKey !== vnStateKey,
  );

  if (canRenderVn && vnState && loadVnAssetBlob) {
    return (
      <VnLayeredSprite
        vnState={vnState}
        characterId={characterId}
        characterName={characterName}
        emotionLabel={emotionLabel}
        isSpeaking={isSpeaking}
        mouthLevel={mouthLevel}
        loadVnAssetBlob={loadVnAssetBlob}
        draggable={draggable}
        lightingProfile={lightingProfile}
        adaptiveLightingActive={adaptiveLightingActive}
        enableBakedLighting={enableBakedLighting}
        bakedBottomMask={bakedBottomMask}
        animationsPaused={animationsPaused}
        onLoadError={() => {
          setVnFailedKey(vnStateKey);
          onVnLoadError?.();
        }}
        onIdleDecay={onIdleDecay}
        onVisualReady={onVisualReady}
        onLightingSourceReady={onLightingSourceReady}
      />
    );
  }

  if (preferVnLayered && !vnState && vnFailedKey === null) {
    return null;
  }

  if (spriteUrl) {
    return (
      <AnimatedCharacterSprite
        spriteUrl={spriteUrl}
        alt={`${characterName} (${emotionLabel})`}
        className={className}
        transitionMs={transitionMs}
        draggable={draggable}
        lightingProfile={lightingProfile}
        adaptiveLightingActive={adaptiveLightingActive}
        enableBakedLighting={enableBakedLighting}
        bakedBottomMask={bakedBottomMask}
        onPreviousUrlReleased={onPreviousUrlReleased}
        onVisualReady={onVisualReady}
        onLightingSourceReady={onLightingSourceReady}
      />
    );
  }

  return <>{fallbackNode}</>;
};
