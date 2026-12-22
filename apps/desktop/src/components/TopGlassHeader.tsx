import React, { useEffect, useRef, useState } from 'react';
import type {
  AIAccessMode,
  AppUpdateStatus,
  HealthResponse,
  OverlayState,
  PublicConfigResponse,
  ScenePresetId,
  SidecarLifecycleState,
  VoicePipelineState,
} from '../lib/types';
import {
  IconArrowRight,
  IconDownload,
  IconMenu,
  IconMouseLock,
  IconPin,
  IconRefresh,
  IconScene,
} from './Icons';

interface TopGlassHeaderProps {
  characterName: string;
  activeScene?: ScenePresetId;
  sidecarState: SidecarLifecycleState;
  host: string | null;
  port: number | null;
  health: HealthResponse | null;
  config: PublicConfigResponse | null;
  activeLlmProvider?: string | null;
  activeLlmAccessMode?: AIAccessMode | null;
  wsConnected: boolean;
  handsFreeEnabled?: boolean;
  voiceState?: VoicePipelineState;
  overlayState: OverlayState;
  appUpdateStatus?: AppUpdateStatus | null;
  menuOpen?: boolean;
  hideMenuButton?: boolean;
  onToggleMenu?: () => void;
  menuButtonRef?: React.RefObject<HTMLButtonElement>;
  showSceneButton?: boolean;
  scenePanelOpen?: boolean;
  onToggleScenePanel?: () => void;
  sceneButtonRef?: React.RefObject<HTMLButtonElement>;
  onOpenUpdatesTab?: () => void;
  onRestartToUpdate?: () => void;
  onToggleOverlay: () => void;
  onToggleAlwaysOnTop: () => void;
  onToggleClickThrough: () => void;
}

const PROVIDER_DISPLAY_NAMES: Record<string, string> = {
  groq: 'Groq',
  openrouter: 'OpenRouter',
  ollama: 'Ollama',
  gemini: 'Gemini',
};

const SCENE_MOOD_TEXT: Record<ScenePresetId, string> = {
  default: 'tuyết rơi nhẹ',
  cozy_study: 'sương mù',
  sunset_warm: 'hoàng hôn',
};

function formatClockHHMM(date: Date): string {
  const hh = String(date.getHours()).padStart(2, '0');
  const mm = String(date.getMinutes()).padStart(2, '0');
  return `${hh}:${mm}`;
}

export const TopGlassHeader: React.FC<TopGlassHeaderProps> = ({
  characterName,
  activeScene = 'default',
  sidecarState,
  host,
  port,
  health,
  config,
  activeLlmProvider = null,
  activeLlmAccessMode = null,
  wsConnected,
  overlayState,
  appUpdateStatus = null,
  menuOpen = false,
  hideMenuButton = false,
  onToggleMenu,
  menuButtonRef,
  showSceneButton = false,
  scenePanelOpen = false,
  onToggleScenePanel,
  sceneButtonRef,
  onOpenUpdatesTab,
  onRestartToUpdate,
  onToggleOverlay,
  onToggleAlwaysOnTop,
  onToggleClickThrough,
}) => {
  const [clockText, setClockText] = useState(() => formatClockHHMM(new Date()));
  const [popoverDismissed, setPopoverDismissed] = useState(false);
  const overlayGroupRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    const timer = window.setInterval(() => {
      setClockText(formatClockHHMM(new Date()));
    }, 30_000);
    return () => window.clearInterval(timer);
  }, []);

  const showContextualStickerControls = overlayState.visible || overlayState.clickThrough;

  useEffect(() => {
    setPopoverDismissed(false);
  }, [overlayState.visible, overlayState.clickThrough]);

  useEffect(() => {
    if (!showContextualStickerControls || popoverDismissed) {
      return;
    }
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        setPopoverDismissed(true);
      }
    };
    const handleMouseDown = (event: MouseEvent) => {
      if (
        overlayGroupRef.current &&
        event.target instanceof Node &&
        !overlayGroupRef.current.contains(event.target)
      ) {
        setPopoverDismissed(true);
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    document.addEventListener('mousedown', handleMouseDown);
    return () => {
      window.removeEventListener('keydown', handleKeyDown);
      document.removeEventListener('mousedown', handleMouseDown);
    };
  }, [showContextualStickerControls, popoverDismissed]);

  const isOnline = sidecarState === 'ready' && health?.status === 'healthy';
  const pillClass = isOnline
    ? 'status-pill status-pill--online'
    : sidecarState === 'starting'
      ? 'status-pill status-pill--warn'
      : 'status-pill status-pill--error';

  const providerLabel = activeLlmProvider
    ? (PROVIDER_DISPLAY_NAMES[activeLlmProvider] ?? activeLlmProvider)
    : null;

  const statusText = isOnline
    ? providerLabel
      ? `Đã kết nối · ${providerLabel}`
      : 'Đã kết nối'
    : sidecarState === 'starting'
      ? 'Đang khởi chạy…'
      : 'Mất kết nối';

  const langParts = config
    ? Array.from(
        new Set([config.default_output_language, ...config.default_subtitle_languages]),
      )
    : ['ja-JP', 'vi-VN'];
  const effectiveMode = activeLlmAccessMode ?? config?.ai_access_mode ?? 'byok_direct';
  const technicalTooltip = `Sidecar ${host ?? '127.0.0.1'}${port ? `:${port}` : ''}${
    wsConnected ? ' · WS' : ''
  } · ${langParts.join('/')} · ${effectiveMode}`;

  return (
    <header className="top-header">
      <div className="brand-group">
        {onToggleMenu && !hideMenuButton && (
          <button
            ref={menuButtonRef}
            type="button"
            className="bh-menu-trigger"
            aria-expanded={menuOpen}
            aria-controls="bh-dashboard-drawer"
            title="Mở menu điều hướng (Ctrl+B)"
            onClick={onToggleMenu}
          >
            <IconMenu size={16} />
            <span>Menu</span>
          </button>
        )}
        <div className={pillClass} role="status" aria-live="polite" title={technicalTooltip}>
          <span className="status-dot" aria-hidden="true" />
          <span className="bh-status-text">{statusText}</span>
        </div>
        <span className="bh-header-sep" aria-hidden="true">·</span>
        <h1 className="brand-title brand-subtitle">{characterName}</h1>
        <span className="bh-header-sep" aria-hidden="true">·</span>
        <span className="bh-header-meta">{clockText}</span>
        <span className="bh-header-sep" aria-hidden="true">·</span>
        <span className="bh-header-meta">{SCENE_MOOD_TEXT[activeScene] ?? SCENE_MOOD_TEXT.default}</span>
      </div>

      <div className="header-pills">
        {appUpdateStatus?.state === 'ready_to_restart' && (
          <button
            type="button"
            className="header-update-pill header-update-pill--ready"
            title={
              appUpdateStatus.latestVersion
                ? `Khởi động lại để cập nhật lên v${appUpdateStatus.latestVersion}`
                : 'Khởi động lại để cập nhật'
            }
            onClick={() => {
              onRestartToUpdate?.();
            }}
          >
            <span>Khởi động lại để cập nhật</span>
            <IconArrowRight size={13} />
          </button>
        )}
        {appUpdateStatus?.state === 'available' && appUpdateStatus.latestVersion && (
          <button
            type="button"
            className="header-update-pill header-update-pill--available"
            onClick={() => {
              onOpenUpdatesTab?.();
            }}
          >
            <IconDownload size={13} />
            <span>Có bản mới v{appUpdateStatus.latestVersion}</span>
          </button>
        )}
        {appUpdateStatus?.state === 'downloading' && (
          <span className="header-update-pill header-update-pill--downloading" role="status">
            <IconRefresh size={13} />
            <span>Đang tải cập nhật {appUpdateStatus.percent}%</span>
          </span>
        )}

        {showSceneButton && onToggleScenePanel && (
          <button
            ref={sceneButtonRef}
            type="button"
            className={`bh-scene-trigger ${scenePanelOpen ? 'is-active' : ''}`}
            aria-label="Mở bảng không gian"
            aria-expanded={scenePanelOpen}
            title="Tùy chỉnh khung cảnh & lớp phủ"
            onClick={onToggleScenePanel}
          >
            <IconScene size={14} />
            <span>Khung cảnh</span>
          </button>
        )}

        <div
          ref={overlayGroupRef}
          className="overlay-controls-group"
          aria-label="Điều khiển Sticker Overlay"
        >
          <button
            type="button"
            className="overlay-btn bh-header-text-btn"
            aria-pressed={overlayState.visible}
            aria-expanded={showContextualStickerControls && !popoverDismissed}
            onClick={() => {
              setPopoverDismissed(false);
              onToggleOverlay();
            }}
          >
            <span>{overlayState.visible ? 'Ẩn Sticker' : 'Mở Sticker'}</span>
            {!showContextualStickerControls && (
              <span className="bh-header-caret" aria-hidden="true">▾</span>
            )}
          </button>
          {showContextualStickerControls && (
            <button
              type="button"
              className="bh-header-text-btn bh-sticker-caret-btn"
              aria-label="Mở tùy chọn Sticker"
              aria-expanded={!popoverDismissed}
              onClick={() => setPopoverDismissed((prev) => !prev)}
            >
              <span className="bh-header-caret" aria-hidden="true">▾</span>
            </button>
          )}

          {showContextualStickerControls && !popoverDismissed && (
            <div
              className="bh-sticker-popover"
              role="region"
              aria-label="Tùy chọn Sticker trên màn hình"
            >
              <div className="bh-sticker-popover-title">Sticker trên màn hình</div>

              <button
                type="button"
                className="bh-sticker-popover-row"
                aria-pressed={overlayState.visible}
                onClick={onToggleOverlay}
              >
                <span className="bh-sticker-popover-label">Hiện Sticker</span>
                <span
                  className={`bh-switch ${overlayState.visible ? 'bh-switch--on' : ''}`}
                  aria-hidden="true"
                >
                  <span className="bh-switch-thumb" />
                </span>
              </button>

              <button
                type="button"
                className={`bh-sticker-popover-row overlay-toggle-chip ${
                  overlayState.alwaysOnTop ? 'overlay-toggle-chip--active' : ''
                }`}
                aria-pressed={overlayState.alwaysOnTop}
                title="Giữ Sticker luôn nổi trên cùng"
                onClick={onToggleAlwaysOnTop}
              >
                <span className="bh-sticker-popover-row-text">
                  <IconPin size={12} />
                  <span>Luôn nổi</span>
                </span>
                <span
                  className={`bh-switch ${overlayState.alwaysOnTop ? 'bh-switch--on' : ''}`}
                  aria-hidden="true"
                >
                  <span className="bh-switch-thumb" />
                </span>
              </button>

              <button
                type="button"
                className={`bh-sticker-popover-row overlay-toggle-chip ${
                  overlayState.clickThrough ? 'overlay-toggle-chip--active' : ''
                }`}
                aria-pressed={overlayState.clickThrough}
                title="Khóa chạm xuyên chuột vào Sticker (tắt tại đây nếu muốn kéo thả lại)"
                onClick={onToggleClickThrough}
              >
                <span className="bh-sticker-popover-row-main">
                  <span className="bh-sticker-popover-row-text">
                    <IconMouseLock size={12} />
                    <span>Khóa chạm</span>
                  </span>
                  <span className="bh-sticker-popover-sub">
                    bật thì không kéo Sticker được
                  </span>
                </span>
                <span
                  className={`bh-switch ${overlayState.clickThrough ? 'bh-switch--on' : ''}`}
                  aria-hidden="true"
                >
                  <span className="bh-switch-thumb" />
                </span>
              </button>
            </div>
          )}
        </div>
      </div>
    </header>
  );
};
