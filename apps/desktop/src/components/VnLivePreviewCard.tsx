import React, { useEffect, useMemo, useState } from 'react';
import type {
  CharacterSummary,
  EmotionKey,
  MouthLevel,
  ScenePresetId,
  VnRenderState,
} from '../lib/types';
import { VnLayeredSprite } from './VnLayeredSprite';

export interface VnLivePreviewCardProps {
  character: CharacterSummary | null;
  activeEmotion: EmotionKey;
  emotionLabel: string;
  activeScene: ScenePresetId;
  activeVnState?: VnRenderState | null;
  spriteUrl?: string | null;
  isSpeaking?: boolean;
  mouthLevel?: MouthLevel;
  loadVnAssetBlob?: (characterId: string, relPath: string) => Promise<Blob>;
  onCycleVnVariant?: () => void;
  onBackToStage: () => void;
}

const LIP_SYNC_SEQUENCE: readonly MouthLevel[] = [1, 2, 1, 0, 2, 1];
const LIP_SYNC_STEP_MS = 115;

export const VnLivePreviewCard: React.FC<VnLivePreviewCardProps> = ({
  character,
  activeEmotion,
  emotionLabel,
  activeScene,
  activeVnState = null,
  spriteUrl = null,
  isSpeaking = false,
  mouthLevel = 0,
  loadVnAssetBlob,
  onCycleVnVariant,
  onBackToStage,
}) => {
  const isVnMode = character?.render_mode === 'vn_layered';
  const [isLipSyncTesting, setIsLipSyncTesting] = useState(false);
  const [previewMouthLevel, setPreviewMouthLevel] = useState<MouthLevel>(0);

  useEffect(() => {
    setIsLipSyncTesting(false);
    setPreviewMouthLevel(0);
  }, [character?.character_id, isVnMode]);

  useEffect(() => {
    if (!isLipSyncTesting) {
      setPreviewMouthLevel(0);
      return;
    }

    let stepIndex = 0;
    setPreviewMouthLevel(LIP_SYNC_SEQUENCE[0]);
    const timerId = window.setInterval(() => {
      stepIndex = (stepIndex + 1) % LIP_SYNC_SEQUENCE.length;
      setPreviewMouthLevel(LIP_SYNC_SEQUENCE[stepIndex]);
    }, LIP_SYNC_STEP_MS);

    return () => {
      window.clearInterval(timerId);
      setPreviewMouthLevel(0);
    };
  }, [isLipSyncTesting]);

  const canRenderVn = Boolean(
    isVnMode &&
      character &&
      activeVnState &&
      activeVnState.render_mode === 'vn_layered' &&
      loadVnAssetBlob,
  );

  const pillLabel = useMemo(() => {
    const fallbackEmotion = emotionLabel || activeEmotion;
    if (isVnMode) {
      const activeOutfitId = activeVnState?.outfit_id ?? character?.active_vn_outfit ?? null;
      const matchedOutfit = character?.vn_outfits?.find(
        (item) => item.outfit_id === activeOutfitId,
      );
      const outfitTitle =
        matchedOutfit?.label ?? activeOutfitId ?? character?.display_name ?? 'Visual Novel';
      return `${outfitTitle} · ${fallbackEmotion}`;
    }
    return `${character?.display_name ?? 'Nhân vật'} · ${fallbackEmotion}`;
  }, [
    activeEmotion,
    activeVnState?.outfit_id,
    character?.active_vn_outfit,
    character?.display_name,
    character?.vn_outfits,
    emotionLabel,
    isVnMode,
  ]);

  const effectiveIsSpeaking = isLipSyncTesting || Boolean(isSpeaking);
  const effectiveMouthLevel: MouthLevel = isLipSyncTesting ? previewMouthLevel : mouthLevel;

  return (
    <aside className="vn-live-preview-card" aria-label="Xem trước trực tiếp nhân vật">
      <div className="vn-live-preview-header">
        <span className="vn-live-preview-eyebrow">XEM TRƯỚC TRỰC TIẾP</span>
        <span className="vn-live-preview-sync-pill">
          <span className="vn-live-preview-sync-dot" aria-hidden="true" />
          <span>Đồng bộ Sân khấu</span>
        </span>
      </div>

      <div className={`vn-live-preview-viewport stage-scene--${activeScene}`}>
        <div className="vn-live-preview-sprite-box">
          {canRenderVn && character && activeVnState && loadVnAssetBlob ? (
            <VnLayeredSprite
              vnState={activeVnState}
              characterId={character.character_id}
              characterName={character.display_name}
              emotionLabel={emotionLabel}
              isSpeaking={effectiveIsSpeaking}
              mouthLevel={effectiveMouthLevel}
              loadVnAssetBlob={loadVnAssetBlob}
              className="vn-live-preview-layered"
            />
          ) : spriteUrl ? (
            <img
              src={spriteUrl}
              alt={`${character?.display_name ?? 'Nhân vật'} (${emotionLabel})`}
              className="vn-live-preview-static-img"
              draggable={false}
            />
          ) : (
            <div className="vn-live-preview-empty">Đang tải khung xem trước…</div>
          )}
        </div>

        <div className="vn-live-preview-pill">{pillLabel}</div>
      </div>

      <div className="vn-live-preview-actions">
        {isVnMode && (
          <div className="vn-live-preview-vn-btns">
            <button
              type="button"
              className="overlay-btn-secondary vn-live-preview-action-btn"
              disabled={!onCycleVnVariant || !activeVnState}
              onClick={() => onCycleVnVariant?.()}
            >
              Đổi dáng / ánh mắt
            </button>
            <button
              type="button"
              className={`overlay-btn-secondary vn-live-preview-action-btn ${
                isLipSyncTesting ? 'is-active' : ''
              }`}
              aria-pressed={isLipSyncTesting}
              disabled={!activeVnState}
              onClick={() => setIsLipSyncTesting((prev) => !prev)}
            >
              Thử nhép môi
            </button>
          </div>
        )}

        <button
          type="button"
          className="overlay-btn-secondary vn-live-preview-stage-btn"
          onClick={onBackToStage}
        >
          Mở toàn màn hình Sân khấu
        </button>
      </div>
    </aside>
  );
};
