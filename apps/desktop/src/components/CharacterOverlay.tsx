import React, { useEffect, useState } from 'react';

export interface CharacterOverlayProps {
  characterName: string;
  spriteUrl: string | null;
  emotionLabel: string;
  subtitleVi: string;
  subtitleColor?: string;
  alwaysOnTop: boolean;
  onFocusMainWindow: () => void;
  onToggleAlwaysOnTop: () => void;
  onHideOverlay: () => void;
}

interface ContextMenuPosition {
  x: number;
  y: number;
}

export const CharacterOverlay: React.FC<CharacterOverlayProps> = ({
  characterName,
  spriteUrl,
  emotionLabel,
  subtitleVi,
  subtitleColor,
  alwaysOnTop,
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

  return (
    <div
      className="overlay-root"
      style={subtitleStyle}
      onContextMenu={handleContextMenu}
    >
      <div
        className="overlay-sprite-stage"
        data-tauri-drag-region=""
        aria-label={characterName}
      >
        {spriteUrl ? (
          <img
            src={spriteUrl}
            alt={`${characterName} (${emotionLabel})`}
            className="overlay-sprite-img"
            draggable={false}
          />
        ) : (
          <span className="overlay-sprite-minimal-fallback">中野 三玖</span>
        )}
      </div>

      {trimmedSubtitle.length > 0 && (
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
