import React, { useEffect, useRef } from 'react';
import { resolveCharacterShortName } from '../lib/characterDisplay';
import type { CustomSceneKind, DockTabId, ScenePresetId } from '../lib/types';
import {
  IconMemory,
  IconMusicNote,
  IconScene,
  IconSettings,
  IconStage,
  IconUser,
} from './Icons';

export interface FloatingLeftDockProps {
  activeTab: DockTabId;
  onSelectTab: (tab: DockTabId) => void;
  isOpen?: boolean;
  pinnedMode?: boolean;
  onClose?: () => void;
  returnFocusRef?: React.RefObject<HTMLButtonElement>;
  characterName?: string;
  characterSpriteUrl?: string | null;
  characterAvatarUrl?: string | null;
  sidecarStatusText?: string;
  isOnline?: boolean;
  activeMemoryCount?: number;
  activeScene?: ScenePresetId;
  activeCustomSceneTitle?: string | null;
  activeCustomSceneKind?: CustomSceneKind | null;
  hasUnreadStageNotice?: boolean;
}

const SCENE_LABELS: Record<ScenePresetId, string> = {
  default: 'giờ xanh · tuyết nhẹ',
  cozy_study: 'sương mù · tĩnh lặng',
  sunset_warm: 'hoàng hôn · chạng vạng',
};

export const FloatingLeftDock: React.FC<FloatingLeftDockProps> = ({
  activeTab,
  onSelectTab,
  isOpen = true,
  pinnedMode = false,
  onClose,
  returnFocusRef,
  characterName = 'Nakano Miku',
  characterSpriteUrl = null,
  characterAvatarUrl = null,
  sidecarStatusText = 'Đã kết nối',
  isOnline = true,
  activeMemoryCount = 0,
  activeScene = 'default',
  activeCustomSceneTitle = null,
  activeCustomSceneKind = null,
  hasUnreadStageNotice = false,
}) => {
  const drawerRef = useRef<HTMLElement | null>(null);
  const wasOpenRef = useRef(isOpen);
  const shortName = resolveCharacterShortName(characterName);
  const drawerPortraitUrl = characterAvatarUrl ?? characterSpriteUrl;

  useEffect(() => {
    if (pinnedMode) {
      wasOpenRef.current = isOpen;
      return;
    }
    if (isOpen) {
      const firstTarget =
        drawerRef.current?.querySelector<HTMLElement>('button[aria-current="page"]') ??
        drawerRef.current?.querySelector<HTMLElement>('button');
      firstTarget?.focus();
    } else if (wasOpenRef.current) {
      returnFocusRef?.current?.focus();
    }
    wasOpenRef.current = isOpen;
  }, [isOpen, pinnedMode, returnFocusRef]);

  useEffect(() => {
    if (!isOpen || pinnedMode) {
      return;
    }
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        onClose?.();
        return;
      }
      if (event.key === 'Tab' && drawerRef.current) {
        const focusables = Array.from(
          drawerRef.current.querySelectorAll<HTMLElement>(
            'button:not(:disabled), [href], input:not(:disabled), [tabindex]:not([tabindex="-1"])',
          ),
        );
        if (focusables.length === 0) {
          return;
        }
        const first = focusables[0];
        const last = focusables[focusables.length - 1];
        if (event.shiftKey && document.activeElement === first) {
          event.preventDefault();
          last.focus();
        } else if (!event.shiftKey && document.activeElement === last) {
          event.preventDefault();
          first.focus();
        }
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [isOpen, pinnedMode, onClose]);

  if (!isOpen) {
    return null;
  }

  const navItems: Array<{
    id: DockTabId;
    label: string;
    subtitle: string;
    index: string;
    Icon: React.FC<{ size?: number; className?: string }>;
  }> = [
    {
      id: 'stage',
      label: 'Trang chủ',
      subtitle: `Không gian cùng ${shortName}`,
      index: '01',
      Icon: IconStage,
    },
    {
      id: 'memory',
      label: 'Ký ức',
      subtitle: `${activeMemoryCount} điều ${shortName} đang nhớ`,
      index: '02',
      Icon: IconMemory,
    },
    {
      id: 'character',
      label: 'Nhân vật',
      subtitle: 'Người đồng hành & trang phục',
      index: '03',
      Icon: IconUser,
    },
    {
      id: 'scenes',
      label: 'Khung cảnh',
      subtitle: 'Cảnh nền, ánh sáng & hiển thị',
      index: '04',
      Icon: IconScene,
    },
    {
      id: 'music',
      label: 'Âm nhạc',
      subtitle: 'Nhạc nền & tủ nhạc',
      index: '05',
      Icon: IconMusicNote,
    },
    {
      id: 'settings',
      label: 'Cài đặt',
      subtitle: 'Bộ não, giọng nói & nhắc nhở',
      index: '06',
      Icon: IconSettings,
    },
  ];

  const handleSelect = (tab: DockTabId) => {
    onSelectTab(tab);
    if (!pinnedMode && tab === 'stage') {
      onClose?.();
    }
  };

  return (
    <>
      {!pinnedMode && onClose && (
        <div
          className="bh-drawer-scrim"
          aria-hidden="true"
          onClick={onClose}
        />
      )}
      <aside
        ref={drawerRef}
        id="bh-dashboard-drawer"
        className={`left-dock bh-dashboard-drawer ${pinnedMode ? 'bh-dashboard-drawer--pinned' : ''}`}
        role={pinnedMode ? 'navigation' : 'dialog'}
        aria-modal={!pinnedMode && onClose ? 'true' : undefined}
        aria-label="Menu điều hướng"
      >
        <div className="bh-drawer-head">
          <div className="bh-drawer-brand">
            <span className="bh-drawer-badge" aria-hidden="true">AI</span>
            <div className="bh-drawer-brand-text">
              <span className="bh-drawer-brand-title">project aic</span>
              <span className="bh-drawer-brand-sub">blue hour · v0.5</span>
            </div>
          </div>
          {onClose && (
            <button
              type="button"
              className="bh-drawer-close"
              aria-label="Đóng menu"
              onClick={onClose}
            >
              ‹
            </button>
          )}
        </div>

        <div className="bh-drawer-section-label">KHÔNG GIAN</div>

        <nav className="bh-drawer-nav" aria-label="Điều hướng chính">
          {navItems.map(({ id, label, subtitle, index, Icon }) => {
            const isActive = id === activeTab;
            return (
              <React.Fragment key={id}>
                {id === 'settings' && (
                  <div className="bh-drawer-divider" aria-hidden="true" />
                )}
                <button
                  type="button"
                  className={`dock-item bh-drawer-item ${isActive ? 'dock-item--active' : ''}`}
                  aria-label={label}
                  aria-current={isActive ? 'page' : undefined}
                  onClick={() => handleSelect(id)}
                >
                  <span className="bh-drawer-item-icon" aria-hidden="true">
                    <Icon size={15} />
                  </span>
                  <span className="bh-drawer-item-copy">
                    <span className="dock-item-label">
                      {label}
                      {id === 'stage' && hasUnreadStageNotice && (
                        <span
                          className="messenger-reopen-dot"
                          aria-hidden="true"
                          data-testid="dock-stage-unread-dot"
                        />
                      )}
                    </span>
                    <span className="bh-drawer-item-sub">{subtitle}</span>
                  </span>
                  <span className="bh-drawer-item-index" aria-hidden="true">{index}</span>
                </button>
              </React.Fragment>
            );
          })}
        </nav>

        <div className="bh-drawer-footer">
          <div className="bh-drawer-companion">
            <div className="bh-drawer-companion-top">
              <div className="bh-drawer-avatar" aria-hidden="true">
                {drawerPortraitUrl ? (
                  <img src={drawerPortraitUrl} alt="" />
                ) : (
                  <span>{shortName.slice(0, 1).toUpperCase()}</span>
                )}
              </div>
              <div className="bh-drawer-companion-meta">
                <span className="bh-drawer-companion-name">{characterName}</span>
                <span className="bh-drawer-companion-status">
                  <span
                    className={`bh-drawer-status-dot ${isOnline ? 'is-online' : ''}`}
                    aria-hidden="true"
                  />
                  <span>{sidecarStatusText}</span>
                </span>
              </div>
            </div>

            <div className="bh-drawer-companion-stats">
              <span><strong>{activeMemoryCount}</strong> ký ức</span>
              <span>
                {activeCustomSceneTitle
                  ? `${activeCustomSceneTitle.toLowerCase()} · ${activeCustomSceneKind === 'video' ? 'nền động' : 'nền ảnh'}`
                  : (SCENE_LABELS[activeScene] ?? SCENE_LABELS.default)}
              </span>
            </div>
          </div>

          <div className="bh-drawer-shortcut">
            <span>đóng / mở nhanh</span>
            <kbd className="bh-drawer-kbd">Ctrl + B</kbd>
          </div>
        </div>
      </aside>
    </>
  );
};
