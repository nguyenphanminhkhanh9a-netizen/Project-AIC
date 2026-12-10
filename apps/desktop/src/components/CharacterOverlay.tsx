import React, { useEffect, useState } from 'react';
import { startCurrentWindowDragging } from '../lib/tauriBridge';
import { AnimatedCharacterSprite } from './AnimatedCharacterSprite';

export interface CharacterOverlayProps {
  characterName: string;
  spriteUrl: string | null;
  emotionLabel: string;
  subtitleVi: string;
  subtitleVisible?: boolean;
  subtitleColor?: string;
  transitionMs?: number;
  alwaysOnTop: boolean;
  onPreviousUrlReleased?: (url: string) => void;
  onFocusMainWindow: () => void;
  onToggleAlwaysOnTop: () => void;
  onHideOverlay: () => void;
}

interface ContextMenuPosition {
  x: number;
  y: number;
}

function resolveOverlayFallbackKanji(characterName: string): string {
  if (characterName === 'Nakano Miku') {
    return '中野 三玖';
  }
  if (characterName.includes('Sora Kurosaki')) {
    return '黒崎 蒼';
  }
  return characterName;
}

export const CharacterOverlay: React.FC<CharacterOverlayProps> = ({
  characterName,
  spriteUrl,
  emotionLabel,
  subtitleVi,
  subtitleVisible = true,
  subtitleColor,
  transitionMs = 260,
  alwaysOnTop,
  onPreviousUrlReleased,
  onFocusMainWindow,
  onToggleAlwaysOnTop,
  onHideOverlay,
}) => {
  const [menuPos, setMenuPos] = useState<ContextMenuPosition | null>(null);

  useEffect(() => {
    if (!menuPos) {
      return;
    }

    const handleDismiss = () => setMenuPos(null);
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        setMenuPos(null);
      }
    };

    window.addEventListener('pointerdown', handleDismiss);
    window.addEventListener('keydown', handleKeyDown);
    return () => {
      window.removeEventListener('pointerdown', handleDismiss);
      window.removeEventListener('keydown', handleKeyDown);
    };
  }, [menuPos]);

  const trimmedSubtitle = subtitleVi.trim();
  const subtitleStyle = subtitleColor
    ? ({ '--overlay-subtitle-color': subtitleColor } as React.CSSProperties)
    : undefined;

  const handleContextMenu = (event: React.MouseEvent) => {
    event.preventDefault();
    const clampedX = Math.min(event.clientX, Math.max(12, window.innerWidth - 210));
    const clampedY = Math.min(event.clientY, Math.max(12, window.innerHeight - 130));
    setMenuPos({ x: clampedX, y: clampedY });
  };

  const handleMouseDown = (event: React.MouseEvent) => {
    if (event.button !== 0) {
      return;
    }
    const target = event.target as HTMLElement | null;
    if (target?.closest('.overlay-context-menu, button')) {
      return;
    }
    event.preventDefault();
    void startCurrentWindowDragging();
  };

  return (
    <div
      className="overlay-root"
      style={subtitleStyle}
      onMouseDown={handleMouseDown}
      onContextMenu={handleContextMenu}
    >
      <div
        className="overlay-sprite-stage"
        data-tauri-drag-region=""
        aria-label={characterName}
      >
        {spriteUrl ? (
          <AnimatedCharacterSprite
            spriteUrl={spriteUrl}
            alt={`${characterName} (${emotionLabel})`}
            className="overlay-sprite-img"
            transitionMs={transitionMs}
            draggable={false}
            onPreviousUrlReleased={onPreviousUrlReleased}
          />
        ) : (
          <span className="overlay-sprite-minimal-fallback">
            {resolveOverlayFallbackKanji(characterName)}
          </span>
        )}
      </div>

      {trimmedSubtitle.length > 0 && subtitleVisible && (
        <p className="overlay-subtitle">{trimmedSubtitle}</p>
      )}

      {menuPos && (
        <div
          className="overlay-context-menu"
          role="menu"
          aria-label="Điều khiển Character Overlay"
          style={{ left: `${menuPos.x}px`, top: `${menuPos.y}px` }}
          onPointerDown={(event) => event.stopPropagation()}
        >
          <button
            type="button"
            role="menuitem"
            className="overlay-context-item"
            onClick={() => {
              setMenuPos(null);
              onFocusMainWindow();
            }}
          >
            Mở Cửa sổ Chính
          </button>
          <button
            type="button"
            role="menuitem"
            className="overlay-context-item"
            onClick={() => {
              setMenuPos(null);
              onToggleAlwaysOnTop();
            }}
          >
            {alwaysOnTop ? 'Tắt Ghim trên cùng' : 'Bật Ghim trên cùng'}
          </button>
          <button
            type="button"
            role="menuitem"
            className="overlay-context-item"
            onClick={() => {
              setMenuPos(null);
              onHideOverlay();
            }}
          >
            Ẩn Overlay
          </button>
        </div>
      )}
    </div>
  );
};
