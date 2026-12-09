import React from 'react';
import { MOOD_PRESETS } from '../hooks/useSidecarSession';
import type {
  EmotionKey,
  MemoryPublic,
  MoodPreset,
  RelationshipProfilePublic,
  ScenePresetId,
} from '../lib/types';

interface FloatingRightHudProps {
  characterName?: string;
  activeEmotion: EmotionKey;
  activePreset: MoodPreset;
  activeScene?: ScenePresetId;
  relationshipProfile?: RelationshipProfilePublic | null;
  memories?: MemoryPublic[];
  isMemoryLoading?: boolean;
  onSelectEmotion: (emotion: EmotionKey) => void;
  onSelectScene?: (scene: ScenePresetId) => void;
}

function resolveHudShortName(characterName: string): string {
  if (characterName === 'Nakano Miku') {
    return 'Miku';
  }
  const firstToken = characterName.trim().split(/\s+/)[0];
  return firstToken || characterName;
}

const EMOTION_ORDER: EmotionKey[] = ['neutral', 'shy', 'happy', 'pout'];

const SCENE_OPTIONS: Array<{ id: ScenePresetId; label: string }> = [
  { id: 'default', label: 'Đêm Anh Đào' },
  { id: 'cozy_study', label: 'Góc Học Tập Đêm' },
  { id: 'sunset_warm', label: 'Hoàng Hôn Ấm' },
];

export const FloatingRightHud: React.FC<FloatingRightHudProps> = ({
  characterName = 'Nakano Miku',
  activeEmotion,
  activePreset,
  activeScene = 'default',
  relationshipProfile = null,
  memories = [],
  isMemoryLoading = false,
  onSelectEmotion,
  onSelectScene,
}) => {
  const shortName = resolveHudShortName(characterName);
  const bondLevel = relationshipProfile?.bond_level ?? 1;
  const bondXp = Math.max(0, Math.min(100, Math.round(relationshipProfile?.bond_xp ?? 0)));
  const memoryEnabled = relationshipProfile?.memory_enabled ?? true;
  const activeMemories = memories.filter((item) => item.status === 'active').slice(0, 4);

  return (
    <aside className="right-hud" aria-label="Bảng trạng thái đồng hành">
      <section className="hud-card">
        <div className="hud-card-header">
          <h2 className="hud-title">Tâm trạng hiện tại</h2>
          <span className="mood-badge">{activePreset.badgeText}</span>
        </div>

        <div>
          <div className="bond-row">
            <span>Độ thân thiết · Bond Lv.{bondLevel}</span>
            <span className="bond-percent">{bondXp}%</span>
          </div>
          <div
            className="bond-track"
            role="progressbar"
            aria-valuenow={bondXp}
            aria-valuemin={0}
            aria-valuemax={100}
          >
            <div className="bond-fill" style={{ width: `${bondXp}%` }} />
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
          <h2 className="hud-title">Ký ức {shortName} nhớ về bạn</h2>
          {!memoryEnabled ? (
            <span className="preview-tag hud-badge--paused">Đang tắt</span>
          ) : (
            <span className="preview-tag">
              {activeMemories.length > 0 ? `${activeMemories.length} ký ức` : 'Live M4'}
            </span>
          )}
        </div>

        {!memoryEnabled && (
          <div className="memory-item memory-item--empty">
            Ghi nhớ tự động đang tạm tắt. Bật lại trong tab Ký ức để {shortName} ghi nhận thêm.
          </div>
        )}

        {activeMemories.length > 0 ? (
          activeMemories.map((memory) => (
            <div key={memory.id} className="memory-item">
              • {memory.content}
            </div>
          ))
        ) : memoryEnabled ? (
          <div className="memory-item memory-item--empty">
            {isMemoryLoading
              ? 'Đang tải ký ức…'
              : `Chưa có ký ức nào được lưu. Hãy trò chuyện cùng ${shortName} hoặc thêm trong tab Ký ức!`}
          </div>
        ) : null}
      </section>
    </aside>
  );
};
