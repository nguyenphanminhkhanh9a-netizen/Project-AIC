import React from 'react';
import type { DockTabId } from '../lib/types';
import { IconMemory, IconSettings, IconStage, IconUser } from './Icons';

interface FloatingLeftDockProps {
  activeTab: DockTabId;
  onSelectTab: (tab: DockTabId) => void;
}

const DOCK_ITEMS: Array<{ id: DockTabId; label: string; icon: React.ReactNode }> = [
  {
    id: 'stage',
    label: 'Sân khấu',
    icon: <IconStage size={18} />,
  },
  {
    id: 'memory',
    label: 'Ký ức',
    icon: <IconMemory size={18} />,
  },
  {
    id: 'character',
    label: 'Nhân vật',
    icon: <IconUser size={18} />,
  },
  {
    id: 'settings',
    label: 'Cài đặt',
    icon: <IconSettings size={18} />,
  },
];

export const FloatingLeftDock: React.FC<FloatingLeftDockProps> = ({
  activeTab,
  onSelectTab,
}) => {
  return (
    <nav className="left-dock" aria-label="Điều hướng chính">
      {DOCK_ITEMS.map((item) => {
        const isActive = item.id === activeTab;
        return (
          <button
            key={item.id}
            type="button"
            className={`dock-item ${isActive ? 'dock-item--active' : ''}`}
            aria-current={isActive ? 'page' : undefined}
            onClick={() => onSelectTab(item.id)}
          >
            <span aria-hidden="true">{item.icon}</span>
            <span>{item.label}</span>
          </button>
        );
      })}
    </nav>
  );
};
