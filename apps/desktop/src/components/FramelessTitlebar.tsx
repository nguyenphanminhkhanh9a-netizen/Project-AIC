import React, { useEffect, useState } from 'react';
import * as tauriBridge from '../lib/tauriBridge';

function getOptionalBridgeFn<K extends keyof typeof tauriBridge>(
  key: K,
): (typeof tauriBridge)[K] | null {
  try {
    const fn = tauriBridge[key];
    return typeof fn === 'function' ? fn : null;
  } catch {
    // Legacy Vitest mocks of '../lib/tauriBridge' may omit new window-control exports
    return null;
  }
}

export const FramelessTitlebar: React.FC = () => {
  const [isMaximized, setIsMaximized] = useState(false);

  useEffect(() => {
    let cancelled = false;
    let unlisten: (() => void) | undefined;

    const isMaxFn = getOptionalBridgeFn('isMainWindowMaximized');
    if (isMaxFn) {
      void isMaxFn().then((maximized) => {
        if (!cancelled) {
          setIsMaximized(maximized);
        }
      });
    }

    const listenFn = getOptionalBridgeFn('listenMainWindowResized');
    if (listenFn) {
      void listenFn((maximized) => {
        if (!cancelled) {
          setIsMaximized(maximized);
        }
      }).then((fn) => {
        if (cancelled) {
          fn();
        } else {
          unlisten = fn;
        }
      });
    }

    return () => {
      cancelled = true;
      unlisten?.();
    };
  }, []);

  const handleToggleMaximize = () => {
    const fn = getOptionalBridgeFn('toggleMaximizeMainWindow');
    if (fn) {
      void fn();
    }
  };

  const handleDragAreaDoubleClick = () => {
    const isTauriFn = getOptionalBridgeFn('isTauriRuntime');
    if (isTauriFn && isTauriFn()) {
      // Tauri 2 native drag.js already invokes internal_toggle_maximize on mousedown detail===2
      return;
    }
    handleToggleMaximize();
  };

  return (
    <div
      className="bh-titlebar"
      role="region"
      aria-label="Thanh tiêu đề cửa sổ"
    >
      <div
        className="bh-titlebar-drag-area"
        data-tauri-drag-region="deep"
        onDoubleClick={handleDragAreaDoubleClick}
      >
        <span className="bh-titlebar-dot" aria-hidden="true" />
        <span className="bh-titlebar-brand">Project AIC</span>
        <div className="bh-titlebar-drag-spacer" />
      </div>

      <div className="bh-titlebar-controls">
        <button
          type="button"
          className="bh-titlebar-btn"
          aria-label="Thu nhỏ cửa sổ"
          title="Thu nhỏ"
          onClick={() => {
            const fn = getOptionalBridgeFn('minimizeMainWindow');
            if (fn) {
              void fn();
            }
          }}
        >
          <svg
            width="11"
            height="11"
            viewBox="0 0 12 12"
            fill="none"
            stroke="currentColor"
            strokeWidth="1"
            aria-hidden="true"
          >
            <line x1="2" y1="6" x2="10" y2="6" />
          </svg>
        </button>

        <button
          type="button"
          className="bh-titlebar-btn"
          aria-label={isMaximized ? 'Khôi phục cửa sổ' : 'Phóng to cửa sổ'}
          title={isMaximized ? 'Khôi phục' : 'Phóng to'}
          onClick={handleToggleMaximize}
        >
          {isMaximized ? (
            <svg
              width="11"
              height="11"
              viewBox="0 0 12 12"
              fill="none"
              stroke="currentColor"
              strokeWidth="1"
              aria-hidden="true"
            >
              <rect x="2" y="4" width="6.5" height="6.5" />
              <polyline points="4,4 4,2 10.5,2 10.5,8.5 8.5,8.5" />
            </svg>
          ) : (
            <svg
              width="11"
              height="11"
              viewBox="0 0 12 12"
              fill="none"
              stroke="currentColor"
              strokeWidth="1"
              aria-hidden="true"
            >
              <rect x="2" y="2" width="8" height="8" />
            </svg>
          )}
        </button>

        <button
          type="button"
          className="bh-titlebar-btn bh-titlebar-btn--close"
          aria-label="Đóng ứng dụng"
          title="Đóng"
          onClick={() => {
            const fn = getOptionalBridgeFn('closeMainWindow');
            if (fn) {
              void fn();
            }
          }}
        >
          <svg
            width="11"
            height="11"
            viewBox="0 0 12 12"
            fill="none"
            stroke="currentColor"
            strokeWidth="1"
            strokeLinecap="round"
            aria-hidden="true"
          >
            <line x1="2.5" y1="2.5" x2="9.5" y2="9.5" />
            <line x1="9.5" y1="2.5" x2="2.5" y2="9.5" />
          </svg>
        </button>
      </div>
    </div>
  );
};
