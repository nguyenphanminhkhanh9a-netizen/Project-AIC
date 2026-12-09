import React from 'react';
import type { CharacterAssetSummary, CharacterSummary, EmotionKey } from '../lib/types';

export type OnnxVoicePackStatus = 'configured' | 'failed' | 'unconfigured';

export interface CharactersPanelProps {
  character: CharacterSummary | null;
  activeEmotion: EmotionKey;
  activeAssetId: string | null;
  onnxVoicePackStatus: OnnxVoicePackStatus;
  onPreviewAsset: (asset: CharacterAssetSummary) => void;
  onOpenSettings: () => void;
  onBackToStage: () => void;
}

const EMOTION_LABELS_VI: Record<string, string> = {
  neutral: 'Bình tĩnh',
  shy: 'Ngại ngùng',
  happy: 'Vui vẻ',
  pout: 'Giận dỗi',
  comforting: 'An ủi',
};

function formatOnnxStatusLabel(status: OnnxVoicePackStatus): string {
  switch (status) {
    case 'configured':
      return 'ONNX Voice Pack: Sẵn sàng';
    case 'failed':
      return 'ONNX Voice Pack: Cần kiểm tra';
    default:
      return 'ONNX Voice Pack: Chưa cấu hình';
  }
}

export const CharactersPanel: React.FC<CharactersPanelProps> = ({
  character,
  activeEmotion,
  activeAssetId,
  onnxVoicePackStatus,
  onPreviewAsset,
  onOpenSettings,
  onBackToStage,
}) => {
  const assets = character?.assets ?? [];

  return (
    <section
      className="dock-placeholder-panel glass-panel characters-panel"
      aria-label="Hồ sơ nhân vật"
    >
      <div className="characters-panel-header">
        <div>
          <span className="placeholder-badge">Character Pack · M3</span>
          <h2 className="characters-panel-title">
            {character?.display_name ?? 'Nakano Miku'}
          </h2>
          <p className="characters-panel-sub">
            {character?.description ||
              'Nhân vật đồng hành trung tâm, đồng bộ biểu cảm hai cửa sổ qua SessionHub.'}
          </p>
        </div>
        <button type="button" className="btn-glass-pink" onClick={onBackToStage}>
          ← Quay lại Sân khấu
        </button>
      </div>

      {character ? (
        <>
          <div className="character-meta-grid">
            <div className="character-meta-card">
              <span className="meta-label">Mã nhân vật</span>
              <strong className="meta-value">{character.character_id}</strong>
            </div>
            <div className="character-meta-card">
              <span className="meta-label">Ngôn ngữ gốc</span>
              <strong className="meta-value">{character.default_locale}</strong>
            </div>
            <div className="character-meta-card">
              <span className="meta-label">Trang phục mặc định</span>
              <strong className="meta-value">{character.default_outfit}</strong>
            </div>
            <div className="character-meta-card">
              <span className="meta-label">Số lượng biểu cảm</span>
              <strong className="meta-value">{character.asset_count} sprites</strong>
            </div>
          </div>

          <div className="character-voice-pack-row">
            <span className={`voice-pack-pill status-${onnxVoicePackStatus}`}>
              {formatOnnxStatusLabel(onnxVoicePackStatus)}
            </span>
            <button
              type="button"
              className="btn-glass-subtle"
              onClick={onOpenSettings}
            >
              Mở Cài đặt Giọng nói
            </button>
          </div>

          <div className="expression-gallery-section">
            <div className="expression-gallery-head">
              <h3>Bộ sưu tập Biểu cảm (Expression Gallery)</h3>
              <span className="gallery-hint">
                Bấm để xem trước đồng bộ trên Sân khấu & Overlay
              </span>
            </div>

            {assets.length === 0 ? (
              <p className="gallery-empty">
                Character Pack chưa khai báo sprite nào trong manifest.
              </p>
            ) : (
              <div className="expression-gallery-grid">
                {assets.map((asset) => {
                  const isActive = activeAssetId
                    ? activeAssetId === asset.asset_id
                    : asset.emotion === activeEmotion;
                  const emotionVi = EMOTION_LABELS_VI[asset.emotion] ?? asset.emotion;
                  const isReady = asset.status === 'ready';

                  return (
                    <button
                      key={asset.asset_id}
                      type="button"
                      disabled={!isReady}
                      className={`expression-card ${isActive ? 'is-active' : ''}`}
                      onClick={() => onPreviewAsset(asset)}
                    >
                      <div className="expression-card-top">
                        <span className="expression-emotion-pill">{emotionVi}</span>
                        {asset.is_core && <span className="expression-core-tag">Core</span>}
                      </div>
                      <strong className="expression-asset-id">{asset.asset_id}</strong>
                      <span className="expression-card-meta">
                        {asset.state} · {asset.outfit} · {isReady ? 'Sẵn sàng' : asset.status}
                      </span>
                    </button>
                  );
                })}
              </div>
            )}
          </div>
        </>
      ) : (
        <div className="gallery-empty">
          Đang chờ backend nạp thông tin Character Pack từ <code>/api/v1/characters</code>…
        </div>
      )}
    </section>
  );
};
