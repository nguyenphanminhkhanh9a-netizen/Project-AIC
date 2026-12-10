import React from 'react';
import type {
  AIAccessMode,
  HealthResponse,
  OverlayState,
  PublicConfigResponse,
  SidecarLifecycleState,
  VoicePipelineState,
} from '../lib/types';

interface TopGlassHeaderProps {
  characterName: string;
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

function formatAccessMode(
  mode: string,
  provider?: string | null,
): string {
  const providerLabel = provider ? (PROVIDER_DISPLAY_NAMES[provider] ?? provider) : null;
  if (mode === 'local') {
    return providerLabel ? `Local · ${providerLabel}` : 'Local';
  }
  if (mode === 'byok_direct') {
    return providerLabel ? `Cloud BYOK · ${providerLabel}` : 'BYOK Direct';
  }
  return mode;
}

export const TopGlassHeader: React.FC<TopGlassHeaderProps> = ({
  characterName,
  sidecarState,
  host,
  port,
  health,
  config,
  activeLlmProvider = null,
  activeLlmAccessMode = null,
  wsConnected,
  handsFreeEnabled = false,
  voiceState = 'off',
  overlayState,
  onToggleOverlay,
  onToggleAlwaysOnTop,
  onToggleClickThrough,
}) => {
  const isOnline = sidecarState === 'ready' && health?.status === 'healthy';
  const pillClass = isOnline
    ? 'status-pill status-pill--online'
    : sidecarState === 'starting'
      ? 'status-pill status-pill--warn'
      : 'status-pill status-pill--error';

  const statusText = isOnline
    ? `Sidecar Online · ${host ?? '127.0.0.1'}${port ? `:${port}` : ''}${wsConnected ? ' · WS' : ''}`
    : sidecarState === 'starting'
      ? 'Đang khởi chạy Sidecar…'
      : 'Sidecar Offline';

  const langParts = config
    ? Array.from(
        new Set([config.default_output_language, ...config.default_subtitle_languages]),
      )
    : ['ja-JP', 'vi-VN'];
  const effectiveMode = activeLlmAccessMode ?? config?.ai_access_mode ?? 'byok_direct';
  const configLabel = `${langParts.join(' / ')}  |  ${formatAccessMode(effectiveMode, activeLlmProvider)}`;

  return (
    <header className="top-header">
      <div className="brand-group">
        <div className="brand-badge" aria-hidden="true">
          <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2">
            <path d="M12 3l2.2 5.8L20 11l-5.8 2.2L12 19l-2.2-5.8L4 11l5.8-2.2L12 3z" />
          </svg>
        </div>
        <div>
          <h1 className="brand-title">Project AIC</h1>
          <p className="brand-subtitle">{characterName} · Companion Stage</p>
        </div>
      </div>

      <div className="header-pills">
        <div className={pillClass} role="status" aria-live="polite">
          <span className="status-dot" aria-hidden="true" />
          <span>{statusText}</span>
        </div>

        <div className="config-pill" title="Cấu hình công khai từ GET /api/v1/config">
          {configLabel}
        </div>

        {handsFreeEnabled && (
          <div
            className={`status-pill ${voiceState === 'hearing_speech' ? 'status-pill--online' : 'status-pill--warn'}`}
            title="Micro tự động đang bật"
          >
            <span className="status-dot" aria-hidden="true" />
            <span>
              {voiceState === 'hearing_speech'
                ? 'Mic: Đang nghe…'
                : voiceState === 'transcribing'
                  ? 'Mic: Đang dịch…'
                  : 'Micro tự động: BẬT'}
            </span>
          </div>
        )}

        <div className="overlay-controls-group" aria-label="Điều khiển Character Overlay">
          <button
            type="button"
            className={`overlay-toggle-chip ${overlayState.alwaysOnTop ? 'overlay-toggle-chip--active' : ''}`}
            aria-pressed={overlayState.alwaysOnTop}
            title="Giữ cửa sổ Character Overlay luôn nổi trên cùng"
            onClick={onToggleAlwaysOnTop}
          >
            {overlayState.alwaysOnTop ? 'Ghim: BẬT' : 'Ghim: TẮT'}
          </button>

          <button
            type="button"
            className={`overlay-toggle-chip ${overlayState.clickThrough ? 'overlay-toggle-chip--active' : ''}`}
            aria-pressed={overlayState.clickThrough}
            title="Mặc định TẮT để kéo thả & chuột phải vào nhân vật; luôn tắt được từ đây"
            onClick={onToggleClickThrough}
          >
            {overlayState.clickThrough ? 'Xuyên chuột: BẬT' : 'Xuyên chuột: TẮT'}
          </button>

          <button
            type="button"
            className="overlay-btn"
            aria-pressed={overlayState.visible}
            onClick={onToggleOverlay}
          >
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
              <path d="M12 17v5" />
              <path d="M9 10.76a2 2 0 0 1-1.11 1.79l-1.78.9A2 2 0 0 0 5 15.24V16a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1v-.76a2 2 0 0 0-1.11-1.79l-1.78-.9A2 2 0 0 1 15 10.76V7a1 1 0 0 1 1-1 2 2 0 0 0 0-4H8a2 2 0 0 0 0 4 1 1 0 0 1 1 1z" />
            </svg>
            <span>{overlayState.visible ? 'Ẩn Overlay' : 'Mở Overlay'}</span>
          </button>
        </div>
      </div>
    </header>
  );
};
