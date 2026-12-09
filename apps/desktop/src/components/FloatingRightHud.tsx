import React from 'react';
import { MOOD_PRESETS } from '../hooks/useSidecarSession';
import type { EmotionKey, MoodPreset, ScenePresetId } from '../lib/types';

interface FloatingRightHudProps {
  activeEmotion: EmotionKey;
  activePreset: MoodPreset;
  activeScene?: ScenePresetId;
  onSelectEmotion: (emotion: EmotionKey) => void;
  onSelectScene?: (scene: ScenePresetId) => void;
}

const EMOTION_ORDER: EmotionKey[] = ['neutral', 'shy', 'happy', 'pout'];

const SCENE_OPTIONS: Array<{ id: ScenePresetId; label: string }> = [
  { id: 'default', label: 'Đêm Anh Đào' },
  { id: 'cozy_study', label: 'Góc Học Tập Đêm' },
  { id: 'sunset_warm', label: 'Hoàng Hôn Ấm' },
];

export const FloatingRightHud: React.FC<FloatingRightHudProps> = ({
  activeEmotion,
  activePreset,
  activeScene = 'default',
  onSelectEmotion,
  onSelectScene,
}) => {
  return (
    <aside className="right-hud" aria-label="Bảng trạng thái đồng hành">
      <section className="hud-card">
        <div className="hud-card-header">
          <h2 className="hud-title">Tâm trạng hiện tại</h2>
          <span className="mood-badge">{activePreset.badgeText}</span>
        </div>

        <div>
          <div className="bond-row">
            <span>Độ thân thiết · Bond Lv.3</span>
            <span className="bond-percent">78%</span>
          </div>
          <div className="bond-track" role="progressbar" aria-valuenow={78} aria-valuemin={0} aria-valuemax={100}>
            <div className="bond-fill" style={{ width: '78%' }} />
          </div>
        </div>

        <div className="emotion-grid">
          {EMOTION_ORDER.map((emotionKey) => {
            const preset = MOOD_PRESETS[emotionKey];
            const isSelected = activeEmotion === emotionKey;
            return (
              <button
                key={emotionKey}
                type="button"
                className={`emotion-btn ${isSelected ? 'emotion-btn--active' : ''}`}
                aria-pressed={isSelected}
                onClick={() => onSelectEmotion(emotionKey)}
              >
                {preset.labelVi}
              </button>
            );
          })}
        </div>
      </section>

      {onSelectScene && (
        <section className="hud-card" aria-label="Cảnh nền Sân khấu">
          <div className="hud-card-header">
            <h2 className="hud-title">Cảnh nền Sân khấu</h2>
            <span className="preview-tag">Scene</span>
          </div>
          <div className="scene-grid">
            {SCENE_OPTIONS.map((sceneOpt) => {
              const isSelected = activeScene === sceneOpt.id;
              return (
                <button
                  key={sceneOpt.id}
                  type="button"
                  className={`scene-btn ${isSelected ? 'scene-btn--active' : ''}`}
                  aria-pressed={isSelected}
                  onClick={() => onSelectScene(sceneOpt.id)}
                >
                  {sceneOpt.label}
                </button>
              );
            })}
          </div>
        </section>
      )}

      <section className="hud-card">
        <div className="hud-card-header">
          <h2 className="hud-title">Ký ức Miku nhớ về bạn</h2>
          <span className="preview-tag">M2 Preview</span>
        </div>
        <div className="memory-item">• Thích giao diện Dark Mode tông hồng</div>
        <div className="memory-item">• Đang xây dựng Project AIC trên Windows 11</div>
      </section>
    </aside>
  );
};
