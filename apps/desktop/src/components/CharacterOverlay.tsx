import React, { useEffect, useRef, useState } from 'react';
import {
  beginOverlayDrag,
  finishOverlayDrag,
  setOverlaySize,
  updateOverlayDrag,
} from '../lib/tauriBridge';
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
  onResetGeometry?: () => void;
  onHideOverlay: () => void;
}

interface ContextMenuPosition {
  x: number;
  y: number;
}

interface DragSession {
  pointerId: number;
  startScreenX: number;
  startScreenY: number;
  startWinX: number;
  startWinY: number;
  lastWinX: number;
  lastWinY: number;
  ready: boolean;
}

interface ResizeSession {
  pointerId: number;
  startScreenX: number;
  startWidth: number;
  lastWidth: number;
}

const STICKER_ASPECT_RATIO = 420 / 640;
const MIN_STICKER_WIDTH = 220;
const MAX_STICKER_WIDTH = 640;

function clampStickerDimensions(rawWidth: number): { width: number; height: number } {
  const width = Math.round(
    Math.max(MIN_STICKER_WIDTH, Math.min(MAX_STICKER_WIDTH, rawWidth)),
  );
  const height = Math.round(width / STICKER_ASPECT_RATIO);
  return { width, height };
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
  onResetGeometry,
  onHideOverlay,
}) => {
  const [menuPos, setMenuPos] = useState<ContextMenuPosition | null>(null);
  const [dismissArmed, setDismissArmed] = useState(false);
  const [isResizing, setIsResizing] = useState(false);

  const dragRef = useRef<DragSession | null>(null);
  const dragRafRef = useRef<number | null>(null);
  const resizeRef = useRef<ResizeSession | null>(null);
  const resizeRafRef = useRef<number | null>(null);
  const stickerWidthRef = useRef<number>(
    typeof window !== 'undefined' && window.innerWidth >= MIN_STICKER_WIDTH
      ? window.innerWidth
      : 420,
  );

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

  useEffect(() => {
    return () => {
      if (dragRafRef.current !== null) {
        window.cancelAnimationFrame(dragRafRef.current);
      }
      if (resizeRafRef.current !== null) {
        window.cancelAnimationFrame(resizeRafRef.current);
      }
    };
  }, []);

  const trimmedSubtitle = subtitleVi.trim();
  const subtitleStyle = subtitleColor
    ? ({ '--overlay-subtitle-color': subtitleColor } as React.CSSProperties)
    : undefined;

  const handleContextMenu = (event: React.MouseEvent) => {
    event.preventDefault();
    const clampedX = Math.min(event.clientX, Math.max(12, window.innerWidth - 210));
    const clampedY = Math.min(event.clientY, Math.max(12, window.innerHeight - 165));
    setMenuPos({ x: clampedX, y: clampedY });
  };

  const handleRootPointerDown = (event: React.PointerEvent<HTMLDivElement>) => {
    if (event.button !== 0) {
      return;
    }
    const target = event.target as HTMLElement | null;
    if (target?.closest('.overlay-context-menu, .overlay-resize-handle, button')) {
      return;
    }
    event.preventDefault();
    if (typeof event.currentTarget.setPointerCapture === 'function') {
      try {
        event.currentTarget.setPointerCapture(event.pointerId);
      } catch {
        // Ignore synthetic pointer events in unit tests
      }
    }

    const session: DragSession = {
      pointerId: event.pointerId,
      startScreenX: event.screenX,
      startScreenY: event.screenY,
      startWinX: 0,
      startWinY: 0,
      lastWinX: 0,
      lastWinY: 0,
      ready: false,
    };
    dragRef.current = session;

    void beginOverlayDrag()
      .then((geo) => {
        if (dragRef.current !== session) {
          return;
        }
        stickerWidthRef.current = geo.width;
        session.startWinX = geo.x;
        session.startWinY = geo.y;
        session.lastWinX = geo.x + (session.lastWinX - session.startWinX);
        session.lastWinY = geo.y + (session.lastWinY - session.startWinY);
        session.ready = true;
      })
      .catch(() => {});
  };

  const handleRootPointerMove = (event: React.PointerEvent<HTMLDivElement>) => {
    const session = dragRef.current;
    if (!session || session.pointerId !== event.pointerId) {
      return;
    }
    const dx = event.screenX - session.startScreenX;
    const dy = event.screenY - session.startScreenY;
    const nextX = session.startWinX + dx;
    const nextY = session.startWinY + dy;
    session.lastWinX = nextX;
    session.lastWinY = nextY;

    if (!session.ready) {
      return;
    }
    if (dragRafRef.current !== null) {
      return;
    }
    dragRafRef.current = window.requestAnimationFrame(() => {
      dragRafRef.current = null;
      const active = dragRef.current;
      if (!active || !active.ready) {
        return;
      }
      void updateOverlayDrag(active.lastWinX, active.lastWinY)
        .then((hovered) => {
          if (dragRef.current === active) {
            setDismissArmed(hovered);
          }
        })
        .catch(() => {});
    });
  };

  const finalizeDrag = (event: React.PointerEvent<HTMLDivElement>) => {
    const session = dragRef.current;
    if (!session || session.pointerId !== event.pointerId) {
      return;
    }
    dragRef.current = null;
    if (dragRafRef.current !== null) {
      window.cancelAnimationFrame(dragRafRef.current);
      dragRafRef.current = null;
    }
    setDismissArmed(false);
    const dx = event.screenX - session.startScreenX;
    const dy = event.screenY - session.startScreenY;
    const finalX = session.ready ? session.startWinX + dx : session.lastWinX;
    const finalY = session.ready ? session.startWinY + dy : session.lastWinY;
    void finishOverlayDrag(finalX, finalY).catch(() => {});
  };

  const handleResizePointerDown = (event: React.PointerEvent<HTMLDivElement>) => {
    if (event.button !== 0) {
      return;
    }
    event.preventDefault();
    event.stopPropagation();
    if (typeof event.currentTarget.setPointerCapture === 'function') {
      try {
        event.currentTarget.setPointerCapture(event.pointerId);
      } catch {
        // Ignore synthetic pointer events in unit tests
      }
    }
    const baseWidth =
      window.innerWidth >= MIN_STICKER_WIDTH ? window.innerWidth : stickerWidthRef.current;
    resizeRef.current = {
      pointerId: event.pointerId,
      startScreenX: event.screenX,
      startWidth: baseWidth,
      lastWidth: baseWidth,
    };
    setIsResizing(true);
  };

  const handleResizePointerMove = (event: React.PointerEvent<HTMLDivElement>) => {
    const session = resizeRef.current;
    if (!session || session.pointerId !== event.pointerId) {
      return;
    }
    event.stopPropagation();
    const dx = event.screenX - session.startScreenX;
    session.lastWidth = session.startWidth + dx;
    if (resizeRafRef.current !== null) {
      return;
    }
    resizeRafRef.current = window.requestAnimationFrame(() => {
      resizeRafRef.current = null;
      const active = resizeRef.current;
      if (!active) {
        return;
      }
      const { width, height } = clampStickerDimensions(active.lastWidth);
      stickerWidthRef.current = width;
      void setOverlaySize(width, height).catch(() => {});
    });
  };

  const finalizeResize = (event: React.PointerEvent<HTMLDivElement>) => {
    const session = resizeRef.current;
    if (!session || session.pointerId !== event.pointerId) {
      return;
    }
    event.stopPropagation();
    resizeRef.current = null;
    if (resizeRafRef.current !== null) {
      window.cancelAnimationFrame(resizeRafRef.current);
      resizeRafRef.current = null;
    }
    setIsResizing(false);
    const dx = event.screenX - session.startScreenX;
    const { width, height } = clampStickerDimensions(session.startWidth + dx);
    stickerWidthRef.current = width;
    void setOverlaySize(width, height).catch(() => {});
  };

  const handleWheel = (event: React.WheelEvent<HTMLDivElement>) => {
    if (!event.ctrlKey) {
      return;
    }
    event.preventDefault();
    const step = event.deltaY < 0 ? 24 : -24;
    const baseWidth =
      window.innerWidth >= MIN_STICKER_WIDTH ? window.innerWidth : stickerWidthRef.current;
    const { width, height } = clampStickerDimensions(baseWidth + step);
    stickerWidthRef.current = width;
    void setOverlaySize(width, height).catch(() => {});
  };

  return (
    <div
      className={`overlay-root ${dismissArmed ? 'overlay-root--dismiss-armed' : ''} ${
        isResizing ? 'overlay-root--resizing' : ''
      }`}
      style={subtitleStyle}
      onPointerDown={handleRootPointerDown}
      onPointerMove={handleRootPointerMove}
      onPointerUp={finalizeDrag}
      onPointerCancel={finalizeDrag}
      onWheel={handleWheel}
      onContextMenu={handleContextMenu}
    >
      <div className="overlay-sprite-stage" aria-label={characterName}>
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

      <div
        className="overlay-resize-handle"
        aria-label="Kéo để thay đổi kích cỡ Sticker"
        title="Kéo để thay đổi kích cỡ Sticker (hoặc Ctrl + lăn chuột)"
        onPointerDown={handleResizePointerDown}
        onPointerMove={handleResizePointerMove}
        onPointerUp={finalizeResize}
        onPointerCancel={finalizeResize}
      />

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
          {onResetGeometry && (
            <button
              type="button"
              role="menuitem"
              className="overlay-context-item"
              onClick={() => {
                setMenuPos(null);
                onResetGeometry();
              }}
            >
              Đặt lại kích cỡ mặc định
            </button>
          )}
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
