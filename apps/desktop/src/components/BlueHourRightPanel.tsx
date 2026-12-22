import React, { useState } from 'react';
import type { ScenePresetId } from '../lib/types';

export interface BlueHourRightPanelProps {
  activeScene: ScenePresetId;
  scrimOpacity: number;
  activeMemoryCount: number;
  characterShortName: string;
  onSelectScene: (scene: ScenePresetId) => void;
  onChangeScrimOpacity: (opacity: number) => void;
  onOpenMemories: () => void;
}

const SCENE_ITEMS: Array<{ id: ScenePresetId; label: string; short: string }> = [
  { id: 'default', label: 'Giờ xanh', short: 'Tuyết nhẹ' },
  { id: 'cozy_study', label: 'Sương mù', short: 'Tĩnh lặng' },
  { id: 'sunset_warm', label: 'Hoàng hôn', short: 'Chạng vạng' },
];

export const BlueHourRightPanel: React.FC<BlueHourRightPanelProps> = ({
  activeScene,
  scrimOpacity,
  activeMemoryCount,
  characterShortName,
  onSelectScene,
  onChangeScrimOpacity,
  onOpenMemories,
}) => {
  const [collapsed, setCollapsed] = useState(false);
  const currentScene = SCENE_ITEMS.find((item) => item.id === activeScene) ?? SCENE_ITEMS[0];
  const scrimPercent = Math.round(scrimOpacity * 100);

  if (collapsed) {
    return (
      <button
        type="button"
        className="bh-right-reopen"
        aria-label="Mở bảng không gian"
        title="Mở bảng không gian sân khấu"
        onClick={() => setCollapsed(false)}
      >
        Không gian ‹
      </button>
    );
  }

  return (
    <aside className="bh-right-panel" aria-label="Bảng không gian sân khấu">
      <div className="bh-right-sec">
        <div className="bh-right-k">
          <span>Khung cảnh</span>
          <button
            type="button"
            className="bh-right-k-btn"
            aria-label="Ẩn bảng không gian"
            onClick={() => setCollapsed(true)}
          >
            ẩn ›
          </button>
        </div>

        <div className="bh-right-scene-val">
          <strong>{currentScene.label}</strong>
          <span>{currentScene.short}</span>
        </div>

        <div className="bh-scene-seg" role="group" aria-label="Chọn khung cảnh sân khấu">
          {SCENE_ITEMS.map((item) => {
            const isSelected = item.id === activeScene;
            return (
              <button
                key={item.id}
                type="button"
                className={`bh-scene-seg-btn ${isSelected ? 'is-active' : ''}`}
                aria-pressed={isSelected}
                title={item.label}
                onClick={() => onSelectScene(item.id)}
              >
                <span className="bh-scene-seg-bar" aria-hidden="true" />
                <span className="bh-scene-seg-label">{item.label}</span>
              </button>
            );
          })}
        </div>

        <label className="bh-scrim-control">
          <span className="bh-scrim-head">
            <span>Lớp phủ bảo vệ</span>
            <span className="bh-mono-val">{scrimPercent}%</span>
          </span>
          <input
            type="range"
            min={0}
            max={70}
            step={5}
            value={scrimPercent}
            aria-label="Độ tối lớp phủ bảo vệ nền"
            onChange={(e) => onChangeScrimOpacity(Number(e.target.value) / 100)}
          />
        </label>
      </div>

      <div className="bh-right-sec">
        <div className="bh-right-k">
          <span>Ký ức</span>
          <button
            type="button"
            className="bh-right-k-btn"
            onClick={onOpenMemories}
          >
            mở ›
          </button>
        </div>
        <button
          type="button"
          className="bh-right-mem-row"
          onClick={onOpenMemories}
        >
          <strong>{activeMemoryCount}</strong>
          <span>điều {characterShortName} nhớ</span>
        </button>
      </div>
    </aside>
  );
};
