import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  DIALOGUE_FONT_OPTIONS,
  STAGE_DIALOGUE_STYLE_OPTIONS,
  type DialogueFontId,
  type StageDialogueStyle,
} from '../lib/stageAppearance';
import type { CustomSceneEntry, ScenePresetId } from '../lib/types';
import { IconScene } from './Icons';

export interface BlueHourRightPanelProps {
  activeScene: ScenePresetId;
  customScenes?: CustomSceneEntry[];
  activeCustomSceneId?: string | null;
  thumbUrls?: Record<string, string>;
  scrimOpacity: number;
  activeMemoryCount: number;
  characterShortName: string;
  defaultCollapsed?: boolean;
  collapsed?: boolean;
  onCollapsedChange?: (collapsed: boolean) => void;
  hideTrigger?: boolean;
  triggerRef?: React.RefObject<HTMLButtonElement>;
  onSelectScene: (scene: ScenePresetId) => void;
  onSelectCustomScene?: (sceneId: string) => void;
  onOpenSceneManager?: () => void;
  onChangeScrimOpacity: (opacity: number) => void;
  adaptiveLightingEnabled?: boolean;
  onToggleAdaptiveLighting?: (enabled: boolean) => void;
  dialogueStyle?: StageDialogueStyle;
  onChangeDialogueStyle?: (style: StageDialogueStyle) => void;
  dialogueFont?: DialogueFontId;
  onChangeDialogueFont?: (font: DialogueFontId) => void;
  onOpenMemories: () => void;
}

const PRESET_SCENES: Array<{ id: ScenePresetId; label: string }> = [
  { id: 'default', label: 'Giờ xanh' },
  { id: 'cozy_study', label: 'Sương mù' },
  { id: 'sunset_warm', label: 'Hoàng hôn' },
];

type UnifiedSceneItem =
  | { key: string; label: string; isCustom: false; presetId: ScenePresetId }
  | { key: string; label: string; isCustom: true; entry: CustomSceneEntry };

export const BlueHourRightPanel: React.FC<BlueHourRightPanelProps> = ({
  activeScene,
  customScenes = [],
  activeCustomSceneId = null,
  thumbUrls = {},
  scrimOpacity,
  activeMemoryCount,
  characterShortName,
  defaultCollapsed = false,
  collapsed: controlledCollapsed,
  onCollapsedChange,
  hideTrigger = false,
  triggerRef,
  onSelectScene,
  onSelectCustomScene,
  onOpenSceneManager,
  onChangeScrimOpacity,
  adaptiveLightingEnabled = true,
  onToggleAdaptiveLighting,
  dialogueStyle = 'capsule_pill',
  onChangeDialogueStyle,
  dialogueFont = 'lora',
  onChangeDialogueFont,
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

  const allScenes = useMemo<UnifiedSceneItem[]>(
    () => [
      ...PRESET_SCENES.map((item) => ({
        key: `preset:${item.id}`,
        label: item.label,
        isCustom: false as const,
        presetId: item.id,
      })),
      ...customScenes.map((entry) => ({
        key: `custom:${entry.scene_id}`,
        label: entry.title,
        isCustom: true as const,
        entry,
      })),
    ],
    [customScenes],
  );

  const activeIndex = useMemo(() => {
    if (activeCustomSceneId) {
      const customIdx = allScenes.findIndex(
        (item) => item.isCustom && item.entry.scene_id === activeCustomSceneId,
      );
      if (customIdx >= 0) {
        return customIdx;
      }
    }
    const presetIdx = allScenes.findIndex(
      (item) => !item.isCustom && item.presetId === activeScene,
    );
    return presetIdx >= 0 ? presetIdx : 0;
  }, [allScenes, activeCustomSceneId, activeScene]);

  const currentItem = allScenes[activeIndex] ?? allScenes[0];
  const currentCustomEntry = currentItem?.isCustom ? currentItem.entry : null;
  const currentThumbUrl = currentCustomEntry ? (thumbUrls[currentCustomEntry.scene_id] ?? null) : null;
  const scrimPercent = Math.round(scrimOpacity * 100);

  const activateItem = (item: UnifiedSceneItem) => {
    if (item.isCustom) {
      onSelectCustomScene?.(item.entry.scene_id);
    } else {
      onSelectScene(item.presetId);
    }
  };

  const handleCycle = (delta: number) => {
    if (allScenes.length <= 1) {
      return;
    }
    const nextIdx = (activeIndex + delta + allScenes.length) % allScenes.length;
    const nextItem = allScenes[nextIdx];
    if (nextItem) {
      activateItem(nextItem);
    }
  };

  const lightingMeta = !adaptiveLightingEnabled
    ? 'màu trang phục gốc'
    : currentCustomEntry
      ? currentCustomEntry.luminance >= 0.65
        ? 'nền sáng · giữ màu gốc'
        : 'tản đều · tự động'
      : activeScene === 'cozy_study'
        ? 'tản sương · tự động'
        : activeScene === 'sunset_warm'
          ? 'chiều tà · tự động'
          : 'ánh trăng · tự động';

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

        <div
          className={`bh-p3-stage ${
            !currentItem.isCustom ? `stage-scene--${currentItem.presetId}` : 'is-custom'
          }`}
        >
          {currentCustomEntry && currentThumbUrl && (
            <img className="bh-p3-stage-img" src={currentThumbUrl} alt="" aria-hidden="true" />
          )}
          {currentCustomEntry?.kind === 'video' && (
            <span className="bh-scene-video-badge bh-p3-badge">ĐỘNG</span>
          )}
          <div className="bh-p3-scrim" aria-hidden="true" />
          <span className="bh-p3-title">{currentItem.label}</span>

          <button
            type="button"
            className="bh-p3-nav bh-p3-nav--prev"
            aria-label="Khung cảnh trước"
            onClick={() => handleCycle(-1)}
          >
            ‹
          </button>
          <button
            type="button"
            className="bh-p3-nav bh-p3-nav--next"
            aria-label="Khung cảnh tiếp theo"
            onClick={() => handleCycle(1)}
          >
            ›
          </button>
        </div>

        <div className="bh-p3-dots" role="group" aria-label="Chọn khung cảnh sân khấu">
          {allScenes.map((item, idx) => {
            const isSelected = idx === activeIndex;
            return (
              <button
                key={item.key}
                type="button"
                className={`bh-p3-dot ${isSelected ? 'is-active' : ''}`}
                aria-label={item.label}
                aria-pressed={isSelected}
                title={item.label}
                onClick={() => activateItem(item)}
              />
            );
          })}
        </div>

        {onOpenSceneManager && (
          <button
            type="button"
            className="bh-p3-manage-btn"
            onClick={onOpenSceneManager}
          >
            <span>Quản lý &amp; thêm hình nền</span>
            <span aria-hidden="true">›</span>
          </button>
        )}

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
          <span className="bh-lighting-meta">{lightingMeta}</span>
        </div>

        <div className="bh-lighting-control">
          <div className="bh-lighting-head">
            <span>Kiểu lời thoại</span>
          </div>
          <div
            className="bh-lighting-seg bh-lighting-seg--3col"
            role="group"
            aria-label="Kiểu lời thoại"
          >
            {STAGE_DIALOGUE_STYLE_OPTIONS.map((opt) => (
              <button
                key={opt.id}
                type="button"
                className={`bh-lighting-seg-btn${dialogueStyle === opt.id ? ' is-active' : ''}`}
                aria-pressed={dialogueStyle === opt.id}
                onClick={() => onChangeDialogueStyle?.(opt.id)}
              >
                {opt.label}
              </button>
            ))}
          </div>
        </div>

        <div className="bh-lighting-control">
          <div className="bh-lighting-head">
            <span>Kiểu chữ</span>
          </div>
          <div
            className="bh-lighting-seg bh-lighting-seg--2x2"
            role="group"
            aria-label="Kiểu chữ"
          >
            {DIALOGUE_FONT_OPTIONS.map((opt) => (
              <button
                key={opt.id}
                type="button"
                className={`bh-lighting-seg-btn bh-font-opt--${opt.id}${dialogueFont === opt.id ? ' is-active' : ''}`}
                aria-pressed={dialogueFont === opt.id}
                onClick={() => onChangeDialogueFont?.(opt.id)}
              >
                {opt.label}
              </button>
            ))}
          </div>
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
