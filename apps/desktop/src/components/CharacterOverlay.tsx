import React, { useEffect, useRef, useState } from 'react';
import type { MouthLevel, OverlayGeometry, VnRenderState } from '../lib/types';
import {
  beginOverlayDrag,
  finishOverlayDrag,
  setOverlaySize,
  updateOverlayDrag,
} from '../lib/tauriBridge';
import { AvatarStage } from './AvatarStage';

export interface CharacterOverlayProps {
  characterId?: string;
  characterName: string;
  spriteUrl: string | null;
  vnState?: VnRenderState | null;
  isSpeaking?: boolean;
  mouthLevel?: MouthLevel;
  emotionLabel: string;
  subtitleVi: string;
  subtitleVisible?: boolean;
  subtitleColor?: string;
  transitionMs?: number;
  alwaysOnTop: boolean;
  isVisible?: boolean;
  loadVnAssetBlob?: (characterId: string, relPath: string) => Promise<Blob>;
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
  beginPromise: Promise<OverlayGeometry | null>;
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
  characterId = 'miku_nakano',
  characterName,
  spriteUrl,
  vnState = null,
  isSpeaking = false,
  mouthLevel = 0,
  emotionLabel,
  subtitleVi,
  subtitleVisible = true,
  subtitleColor,
  transitionMs = 260,
  alwaysOnTop,
  isVisible = true,
  loadVnAssetBlob,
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

    const beginPromise = beginOverlayDrag().catch(() => null);
    const session: DragSession = {
      pointerId: event.pointerId,
      startScreenX: event.screenX,
      startScreenY: event.screenY,
      startWinX: 0,
      startWinY: 0,
      lastWinX: 0,
      lastWinY: 0,
      ready: false,
      beginPromise,
    };
    dragRef.current = session;

    void beginPromise.then((geo) => {
      if (!geo || dragRef.current !== session) {
        return;
      }
      stickerWidthRef.current = geo.width;
      const dx = session.lastWinX;
      const dy = session.lastWinY;
      session.startWinX = geo.x;
      session.startWinY = geo.y;
      session.lastWinX = geo.x + dx;
      session.lastWinY = geo.y + dy;
      session.ready = true;
    });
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
    if (session.ready) {
      void finishOverlayDrag(session.startWinX + dx, session.startWinY + dy).catch(() => {});
      return;
    }
    void session.beginPromise.then((geo) => {
      if (!geo) {
        return;
      }
      void finishOverlayDrag(geo.x + dx, geo.y + dy).catch(() => {});
    });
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
      } ${!isVisible ? 'overlay-root--hidden' : ''}`}
      data-overlay-visible={isVisible ? 'true' : 'false'}
      style={subtitleStyle}
      onPointerDown={handleRootPointerDown}
      onPointerMove={handleRootPointerMove}
      onPointerUp={finalizeDrag}
      onPointerCancel={finalizeDrag}
      onWheel={handleWheel}
      onContextMenu={handleContextMenu}
    >
      <div className="overlay-sprite-stage" aria-label={characterName}>
        <AvatarStage
          characterId={characterId}
          characterName={characterName}
          emotionLabel={emotionLabel}
          spriteUrl={spriteUrl}
          vnState={vnState}
          isSpeaking={isSpeaking}
          mouthLevel={mouthLevel}
          className="overlay-sprite-img"
          transitionMs={transitionMs}
          draggable={false}
          animationsPaused={!isVisible}
          loadVnAssetBlob={loadVnAssetBlob}
          onPreviousUrlReleased={onPreviousUrlReleased}
          fallbackNode={
            <span className="overlay-sprite-minimal-fallback">
              {resolveOverlayFallbackKanji(characterName)}
            </span>
          }
        />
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
