import React from 'react';
import type { DockTabId } from '../lib/types';

interface FloatingLeftDockProps {
  activeTab: DockTabId;
  onSelectTab: (tab: DockTabId) => void;
  chatCollapsed?: boolean;
  onToggleChatCollapsed?: () => void;
}

const DOCK_ITEMS: Array<{ id: DockTabId; label: string; index: string }> = [
  { id: 'stage', label: 'Sân khấu', index: '01' },
  { id: 'memory', label: 'Ký ức', index: '02' },
  { id: 'character', label: 'Nhân vật', index: '03' },
  { id: 'settings', label: 'Cài đặt', index: '04' },
];

export const FloatingLeftDock: React.FC<FloatingLeftDockProps> = ({
  activeTab,
  onSelectTab,
  chatCollapsed,
  onToggleChatCollapsed,
}) => {
  return (
    <div className="left-dock bh-option-a-left">
      <nav className="bh-dock-list" aria-label="Điều hướng chính">
        {DOCK_ITEMS.map((item) => {
          const isActive = item.id === activeTab;
          return (
            <button
              key={item.id}
              type="button"
              className={`dock-item ${isActive ? 'dock-item--active' : ''}`}
              data-index={item.index}
              aria-current={isActive ? 'page' : undefined}
              onClick={() => onSelectTab(item.id)}
            >
              <span className="dock-item-label">{item.label}</span>
            </button>
          );
        })}
      </nav>

      {onToggleChatCollapsed && activeTab === 'stage' && (
        <>
          <div className="bh-dock-divider" aria-hidden="true" />
          <button
            type="button"
            className="bh-dock-mode-btn"
            aria-pressed={!chatCollapsed}
            title={chatCollapsed ? 'Mở khung trò chuyện' : 'Chuyển sang chế độ phim'}
            onClick={onToggleChatCollapsed}
          >
            <span className={chatCollapsed ? 'is-active' : ''}>phim</span>
            <span className={!chatCollapsed ? 'is-active' : ''}>chat ›</span>
          </button>
        </>
      )}
    </div>
  );
};
