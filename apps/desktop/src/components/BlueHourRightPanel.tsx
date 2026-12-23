import React, { useEffect, useRef, useState } from 'react';
import type { ScenePresetId } from '../lib/types';
import { IconScene } from './Icons';

export interface BlueHourRightPanelProps {
  activeScene: ScenePresetId;
  scrimOpacity: number;
  activeMemoryCount: number;
  characterShortName: string;
  defaultCollapsed?: boolean;
  collapsed?: boolean;
  onCollapsedChange?: (collapsed: boolean) => void;
  hideTrigger?: boolean;
  triggerRef?: React.RefObject<HTMLButtonElement>;
  onSelectScene: (scene: ScenePresetId) => void;
  onChangeScrimOpacity: (opacity: number) => void;
  adaptiveLightingEnabled?: boolean;
  onToggleAdaptiveLighting?: (enabled: boolean) => void;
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
  defaultCollapsed = false,
  collapsed: controlledCollapsed,
  onCollapsedChange,
  hideTrigger = false,
  triggerRef,
  onSelectScene,
  onChangeScrimOpacity,
  adaptiveLightingEnabled = true,
  onToggleAdaptiveLighting,
  onOpenMemories,
}) => {
  const [internalCollapsed, setInternalCollapsed] = useState(defaultCollapsed);
  const panelRef = useRef<HTMLElement | null>(null);
  const isCollapsed = controlledCollapsed ?? internalCollapsed;

  const setCollapsed = (next: boolean) => {
    if (controlledCollapsed === undefined) {
      setInternalCollapsed(next);
    }
    onCollapsedChange?.(next);
  };

  useEffect(() => {
    if (isCollapsed) {
      return;
    }
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        if (controlledCollapsed === undefined) {
          setInternalCollapsed(true);
        }
        onCollapsedChange?.(true);
      }
    };
    const handleMouseDown = (event: MouseEvent) => {
      const target = event.target;
      if (!(target instanceof Node)) {
        return;
      }
      if (panelRef.current?.contains(target)) {
        return;
      }
      if (triggerRef?.current?.contains(target)) {
        return;
      }
      if (controlledCollapsed === undefined) {
        setInternalCollapsed(true);
      }
      onCollapsedChange?.(true);
    };
    window.addEventListener('keydown', handleKeyDown);
    document.addEventListener('mousedown', handleMouseDown);
    return () => {
      window.removeEventListener('keydown', handleKeyDown);
      document.removeEventListener('mousedown', handleMouseDown);
    };
  }, [isCollapsed, controlledCollapsed, onCollapsedChange, triggerRef]);

  const currentScene = SCENE_ITEMS.find((item) => item.id === activeScene) ?? SCENE_ITEMS[0];
  const scrimPercent = Math.round(scrimOpacity * 100);

  if (isCollapsed) {
    if (hideTrigger) {
      return null;
    }
    return (
      <button
        type="button"
        className="bh-right-reopen bh-scene-trigger"
        aria-label="Mở bảng không gian"
        title="Mở bảng không gian sân khấu"
        onClick={() => setCollapsed(false)}
      >
        <IconScene size={14} />
        <span>Khung cảnh</span>
      </button>
    );
  }

  return (
    <aside ref={panelRef} className="bh-right-panel" aria-label="Bảng không gian sân khấu">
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

        <div className="bh-lighting-control">
          <div className="bh-lighting-head">
            <span>Hoà ánh sáng nhân vật</span>
          </div>
          <div className="bh-lighting-seg" role="group" aria-label="Chế độ hoà ánh sáng nhân vật">
            <button
              type="button"
              className={`bh-lighting-seg-btn${adaptiveLightingEnabled ? ' is-active' : ''}`}
              aria-pressed={adaptiveLightingEnabled}
              onClick={() => onToggleAdaptiveLighting?.(true)}
            >
              Tự động
            </button>
            <button
              type="button"
              className={`bh-lighting-seg-btn${!adaptiveLightingEnabled ? ' is-active' : ''}`}
              aria-pressed={!adaptiveLightingEnabled}
              onClick={() => onToggleAdaptiveLighting?.(false)}
            >
              Tắt
            </button>
          </div>
          <span className="bh-lighting-meta">
            {!adaptiveLightingEnabled
              ? 'màu trang phục gốc'
              : activeScene === 'cozy_study'
                ? 'tản sương · tự động'
                : activeScene === 'sunset_warm'
                  ? 'chiều tà · tự động'
                  : 'ánh trăng · tự động'}
          </span>
        </div>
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
