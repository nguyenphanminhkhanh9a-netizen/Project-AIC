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
    <aside className="bh-preview-section" aria-label="Xem trước trực tiếp nhân vật">
      <h3 className="bh-section-heading">
        <span className="bh-section-heading-text">xem trước trực tiếp</span>
        <span className="bh-section-heading-line" aria-hidden="true" />
      </h3>

      <div className="bh-preview-frame">
        <div className={`bh-preview-viewport stage-scene--${activeScene}`}>
          <span className="bh-preview-sync-pill">
            <span className="bh-preview-sync-dot" aria-hidden="true" />
            <span>Đồng bộ Sân khấu</span>
          </span>

          <div className="bh-preview-sprite-box">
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
                className="bh-preview-static-img"
                draggable={false}
              />
            ) : (
              <div className="bh-preview-empty">Đang tải khung xem trước…</div>
            )}
          </div>

          <div className="bh-preview-meta-pill">{pillLabel}</div>
        </div>

        <div className="bh-preview-actions">
          {isVnMode ? (
            <div className="bh-preview-vn-btns">
              <button
                type="button"
                className="bh-pill-subtle"
                disabled={!onCycleVnVariant || !activeVnState}
                onClick={() => onCycleVnVariant?.()}
              >
                Đổi dáng / ánh mắt
              </button>
              <button
                type="button"
                className={`bh-pill-subtle ${isLipSyncTesting ? 'is-active' : ''}`}
                aria-pressed={isLipSyncTesting}
                disabled={!activeVnState}
                onClick={() => setIsLipSyncTesting((prev) => !prev)}
              >
                Thử nhép môi
              </button>
            </div>
          ) : (
            <span className="bh-preview-static-note">
              Chế độ ảnh chuẩn · nhập gói .aicpack bên dưới để bật nháy mắt &amp; nhép môi
            </span>
          )}

          <button type="button" className="bh-preview-stage-link" onClick={onBackToStage}>
            <span>Mở Sân khấu</span>
            <span aria-hidden="true">›</span>
          </button>
        </div>
      </div>
    </aside>
  );
};
