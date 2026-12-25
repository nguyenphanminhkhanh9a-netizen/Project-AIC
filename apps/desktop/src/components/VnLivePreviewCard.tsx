import React, { useEffect, useMemo, useState } from 'react';
import type {
  CharacterSummary,
  CustomSceneEntry,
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
  activeCustomScene?: CustomSceneEntry | null;
  customSceneThumbUrl?: string | null;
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
  activeCustomScene = null,
  customSceneThumbUrl = null,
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
  const [railOpen, setRailOpen] = useState(false);
  const [isCloseUp, setIsCloseUp] = useState(true);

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
        <span className="bh-section-heading-text">Xem trước trực tiếp</span>
        <span className="bh-section-heading-line" aria-hidden="true" />
      </h3>

      <div className={`bh-preview-frame ${railOpen ? 'is-rail-open' : ''}`}>
        <div className={`bh-preview-viewport stage-scene--${activeScene}`}>
          {activeCustomScene && customSceneThumbUrl && (
            <>
              <img
                className="bh-preview-custom-bg"
                src={customSceneThumbUrl}
                alt=""
                aria-hidden="true"
              />
              <div className="bh-preview-custom-scrim" aria-hidden="true" />
            </>
          )}
          <span className="bh-preview-sync-pill">
            <span className="bh-preview-sync-dot" aria-hidden="true" />
            <span>Đồng bộ Trang chủ</span>
          </span>

          <div className={`bh-preview-sprite-box ${isCloseUp ? 'is-closeup' : ''}`}>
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

          {!railOpen && (
            <button
              type="button"
              className="bh-preview-rail-handle"
              aria-label="Mở bảng tuỳ chỉnh xem trước"
              title="Tuỳ chỉnh"
              onClick={() => setRailOpen(true)}
            >
              <svg width="12" height="12" viewBox="0 0 12 12" fill="none" aria-hidden="true">
                <path
                  d="M7.5 2.5L4 6L7.5 9.5"
                  stroke="currentColor"
                  strokeWidth="1.4"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                />
              </svg>
            </button>
          )}
        </div>

        {railOpen && (
          <div className="bh-preview-rail" aria-label="Bảng tuỳ chỉnh xem trước">
            <div className="bh-preview-rail-head">
              <span className="bh-preview-rail-title">Tuỳ chỉnh</span>
              <button
                type="button"
                className="bh-preview-rail-close"
                aria-label="Thu gọn bảng tuỳ chỉnh xem trước"
                onClick={() => setRailOpen(false)}
              >
                <svg width="12" height="12" viewBox="0 0 12 12" fill="none" aria-hidden="true">
                  <path
                    d="M4.5 2.5L8 6L4.5 9.5"
                    stroke="currentColor"
                    strokeWidth="1.4"
                    strokeLinecap="round"
                    strokeLinejoin="round"
                  />
                </svg>
              </button>
            </div>

            <div className="bh-preview-rail-body">
              <div className="bh-preview-zoom-seg" role="group" aria-label="Góc nhìn xem trước">
                <button
                  type="button"
                  className={`bh-preview-zoom-seg-btn ${isCloseUp ? 'is-active' : ''}`}
                  aria-pressed={isCloseUp}
                  onClick={() => setIsCloseUp(true)}
                >
                  Cận mặt
                </button>
                <button
                  type="button"
                  className={`bh-preview-zoom-seg-btn ${!isCloseUp ? 'is-active' : ''}`}
                  aria-pressed={!isCloseUp}
                  onClick={() => setIsCloseUp(false)}
                >
                  Toàn thân
                </button>
              </div>

              {isVnMode ? (
                <>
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
                </>
              ) : (
                <span className="bh-preview-static-note">
                  Chế độ ảnh chuẩn · nhập gói .aicpack bên dưới để bật nháy mắt &amp; nhép môi
                </span>
              )}
            </div>

            <button type="button" className="bh-preview-stage-link" onClick={onBackToStage}>
              <span>Mở Trang chủ</span>
              <span aria-hidden="true">›</span>
            </button>
          </div>
        )}
      </div>
    </aside>
  );
};
