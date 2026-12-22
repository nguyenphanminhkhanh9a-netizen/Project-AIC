import React from 'react';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { App } from '../App';
import { SoulEngineSetupModal } from '../components/SoulEngineSetupModal';
import type { OnnxBertStatus } from '../lib/types';

let capturedWsCallbacks: Record<string, (...args: unknown[]) => void> = {};

vi.mock('../lib/tauriBridge', () => ({
  getSidecarConnection: vi.fn(async () => ({
    baseUrl: 'http://127.0.0.1:18421',
    sessionToken: 'test-token',
    wsUrl: 'ws://127.0.0.1:18421/ws/v1',
    host: '127.0.0.1',
    port: 18421,
  })),
  getSidecarStatus: vi.fn(async () => ({
    state: 'ready',
    host: '127.0.0.1',
    port: 18421,
    version: '0.5.0',
    errorMessage: null,
    recentStderr: [],
  })),
  getOverlayState: vi.fn(async () => ({
    visible: false,
    alwaysOnTop: true,
    clickThrough: false,
    autoShowOnMinimize: true,
  })),
  listenOverlayStateChanged: vi.fn(async () => () => {}),
  listenStageSync: vi.fn(async () => () => {}),
  emitStageSync: vi.fn(async () => {}),
  toggleOverlay: vi.fn(async () => ({
    visible: false,
    alwaysOnTop: true,
    clickThrough: false,
  })),
  setOverlayAlwaysOnTop: vi.fn(async () => ({
    visible: false,
    alwaysOnTop: true,
    clickThrough: false,
  })),
  setOverlayClickThrough: vi.fn(async () => ({
    visible: false,
    alwaysOnTop: true,
    clickThrough: false,
  })),
  setOverlayAutoShow: vi.fn(async () => ({
    visible: false,
    alwaysOnTop: true,
    clickThrough: false,
    autoShowOnMinimize: true,
  })),
  resetOverlayGeometry: vi.fn(async () => ({
    visible: false,
    alwaysOnTop: true,
    clickThrough: false,
  })),
  restartSidecar: vi.fn(async () => {}),
  checkAppUpdate: vi.fn(async () => ({
    state: 'up_to_date',
    currentVersion: '0.5.0',
    latestVersion: null,
    releaseNotes: null,
    downloadedBytes: 0,
    totalBytes: 0,
    error: null,
  })),
  downloadAppUpdate: vi.fn(async () => {}),
  restartToUpdateApp: vi.fn(async () => {}),
}));

vi.mock('../lib/wsClient', () => ({
  SidecarWsClient: vi.fn().mockImplementation((_conn: unknown, _cid: string, cbs: Record<string, (...args: unknown[]) => void>) => {
    capturedWsCallbacks = cbs;
    return {
      connect: vi.fn(() => {
        cbs.onConnectionChange?.(true);
      }),
      disconnect: vi.fn(),
      sendUserMessage: vi.fn(),
      cancelTurn: vi.fn(),
    };
  }),
}));

vi.mock('../hooks/useHandsFreeVoice', () => ({
  useHandsFreeVoice: () => ({
    handsFreeEnabled: false,
    voiceState: 'idle',
    micLevel: 0,
    voiceError: null,
    toggleHandsFree: vi.fn(),
  }),
}));

function makeBertStatus(overrides: Partial<OnnxBertStatus> = {}): OnnxBertStatus {
  return {
    ready: false,
    source_kind: 'missing',
    state: 'idle',
    progress_percent: 0,
    downloaded_bytes: 0,
    total_bytes: 0,
    model_size_mb: 0,
    active_providers: ['CPUExecutionProvider'],
    message: 'Chưa có bộ não',
    error: null,
    ...overrides,
  };
}

function makeAppFetchMock(options: {
  dismissed?: boolean;
  bertReady?: boolean;
  soulEngineEnabled?: boolean;
}) {
  return vi.fn(async (input: RequestInfo | URL) => {
    const url = typeof input === 'string' ? input : input.toString();
    const jsonResp = (data: unknown) =>
      new Response(JSON.stringify(data), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    if (url.endsWith('/api/v1/health')) {
      return jsonResp({ status: 'ok', version: '0.5.0', active_ws_connections: 1 });
    }
    if (url.endsWith('/api/v1/config')) {
      return jsonResp({
        version: '0.5.0',
        environment: 'test',
        default_output_language: 'ja-JP',
        default_subtitle_languages: ['vi-VN'],
        ai_access_mode: 'byok_direct',
      });
    }
    if (url.includes('/api/v1/characters/active')) {
      return jsonResp({
        character_id: 'miku_nakano',
        display_name: 'Nakano Miku',
        pack_version: '1.0.0',
        default_asset_id: 'miku_neutral',
        default_emotion: 'neutral',
        render_mode: '2d_sprite',
        assets: [],
        vn_outfits: [],
        vn_schedule_enabled: false,
      });
    }
    if (url.endsWith('/api/v1/characters')) {
      return jsonResp({
        characters: [
          {
            character_id: 'miku_nakano',
            display_name: 'Nakano Miku',
            pack_version: '1.0.0',
            default_asset_id: 'miku_neutral',
            default_emotion: 'neutral',
            render_mode: '2d_sprite',
            assets: [],
            vn_outfits: [],
            vn_schedule_enabled: false,
          },
        ],
        active_character_id: 'miku_nakano',
      });
    }
    if (url.includes('/api/v1/conversations/journal')) {
      return jsonResp({ items: [] });
    }
    if (url.includes('/api/v1/conversations')) {
      return jsonResp({ items: [] });
    }
    if (url.includes('/api/v1/memories')) {
      return jsonResp({ items: [], relationship_profile: null, changelog: [] });
    }
    if (url.includes('/api/v1/proactive')) {
      return jsonResp({ settings: { enabled: false }, reminders: [], events: [] });
    }
    if (url.endsWith('/api/v1/providers/profiles')) {
      return jsonResp({
        profiles: [
          {
            profile_id: 'tts_onnx_default',
            capability: 'tts',
            provider: 'onnx_sbv2',
            model_id: 'style-bert-vits2-onnx',
            access_mode: 'local',
            base_url: 'local://onnx-sbv2',
            status: 'configured',
            has_credential: false,
            disclosure_accepted: true,
            extra_config: {
              tts_enabled: true,
              character_id: 'miku_nakano',
              soul_engine_enabled: options.soulEngineEnabled ?? true,
              prosody_mode: 'auto',
            },
            created_at: '2026-12-17T00:00:00Z',
            updated_at: '2026-12-17T00:00:00Z',
          },
        ],
        access_modes: [],
        capability_access_modes: { tts: [], stt: [] },
        supported_models: { gemini: ['gemini-2.5-flash'] },
        vault_available: true,
        vault_error: null,
      });
    }
    if (url.endsWith('/api/v1/providers/tts/onnx/catalog')) {
      return jsonResp({ items: [] });
    }
    if (url.includes('/api/v1/providers/tts/onnx/bert/status')) {
      return jsonResp(
        makeBertStatus({
          ready: options.bertReady ?? false,
          source_kind: options.bertReady ? 'managed' : 'missing',
        }),
      );
    }
    if (url.endsWith('/api/v1/providers/tts/onnx/setup-state')) {
      return jsonResp({ dismissed: options.dismissed ?? false });
    }
    return jsonResp({});
  });
}

describe('SoulEngineSetupModal & Degraded-Mode Notice', () => {
  beforeEach(() => {
    capturedWsCallbacks = {};
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('renders SoulEngineSetupModal without emojis, supports download, progress/cancel, and dismiss', () => {
    const onDownload = vi.fn();
    const onCancelDownload = vi.fn();
    const onDismiss = vi.fn();

    const { container, rerender } = render(
      <SoulEngineSetupModal
        bertStatus={makeBertStatus()}
        onDownload={onDownload}
        onCancelDownload={onCancelDownload}
        onDismiss={onDismiss}
      />,
    );

    expect(screen.getByText('Kích hoạt Giọng nói Có Hồn (DeBERTa ONNX)')).toBeInTheDocument();
    expect(/\p{Extended_Pictographic}/u.test(container.textContent ?? '')).toBe(false);

    fireEvent.click(screen.getByRole('button', { name: /Tải ngay \(Khuyên dùng\)/i }));
    expect(onDownload).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole('button', { name: /Để sau/i }));
    expect(onDismiss).toHaveBeenCalledTimes(1);

    rerender(
      <SoulEngineSetupModal
        bertStatus={makeBertStatus({
          state: 'downloading',
          progress_percent: 45,
          downloaded_bytes: 280 * 1024 * 1024,
          total_bytes: 623 * 1024 * 1024,
        })}
        onDownload={onDownload}
        onCancelDownload={onCancelDownload}
        onDismiss={onDismiss}
      />,
    );

    // Non-blocking floating card during download (no blocking dialog backdrop)
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(screen.getByRole('status')).toBeInTheDocument();
    expect(screen.getByText(/45%\s*·\s*280 MB/i)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /Hủy tải \(45%\)/i }));
    expect(onCancelDownload).toHaveBeenCalledTimes(1);
  });

  it('shows First-Run Setup modal in App when DeBERTa missing & not dismissed, and hides when ready/dismissed/disabled', async () => {
    vi.stubGlobal('fetch', makeAppFetchMock({ dismissed: false, bertReady: false }));
    const { unmount } = render(<App />);

    await waitFor(() => {
      expect(screen.getByText('Kích hoạt Giọng nói Có Hồn (DeBERTa ONNX)')).toBeInTheDocument();
    });
    unmount();

    // Hidden when dismissed=true
    vi.stubGlobal('fetch', makeAppFetchMock({ dismissed: true, bertReady: false }));
    const r2 = render(<App />);
    await waitFor(() => {
      expect(screen.queryByRole('dialog')).toBeNull();
    });
    r2.unmount();

    // Hidden when bertReady=true
    vi.stubGlobal('fetch', makeAppFetchMock({ dismissed: false, bertReady: true }));
    const r3 = render(<App />);
    await waitFor(() => {
      expect(screen.queryByRole('dialog')).toBeNull();
    });
    r3.unmount();

    // Hidden when soul_engine_enabled=false
    vi.stubGlobal(
      'fetch',
      makeAppFetchMock({ dismissed: false, bertReady: false, soulEngineEnabled: false }),
    );
    const r4 = render(<App />);
    await waitFor(() => {
      expect(screen.queryByRole('dialog')).toBeNull();
    });
    r4.unmount();
  });

  it('shows degraded notice on tts.audio.chunk soul_engine_degraded=true and navigates to voice settings tab', async () => {
    vi.stubGlobal('fetch', makeAppFetchMock({ dismissed: true, bertReady: false }));
    render(<App />);

    await waitFor(() => {
      expect(capturedWsCallbacks.onTtsAudioChunk).toBeDefined();
    });

    act(() => {
      capturedWsCallbacks.onTtsAudioChunk(
        {
          turn_id: 't1',
          audio_id: '',
          mime_type: 'audio/wav',
          soul_engine_degraded: true,
          soul_engine_degraded_reason: 'missing_model',
        },
        {
          event_type: 'tts.audio.chunk',
          conversation_id: 'conv-1',
          turn_id: 't1',
          timestamp: new Date().toISOString(),
          payload: {},
        },
      );
    });

    await waitFor(() => {
      expect(
        screen.getByText(/Bộ thổi hồn ngữ điệu tạm ngưng — giọng nói đang chạy ở chế độ cơ bản\./i),
      ).toBeInTheDocument();
    });

    fireEvent.click(screen.getByRole('button', { name: /Khôi phục trong Cài đặt/i }));

    await waitFor(() => {
      expect(screen.getByRole('tab', { name: /Giọng nói & lắng nghe/i })).toHaveAttribute(
        'aria-selected',
        'true',
      );
      expect(
        screen.queryByText(/Bộ thổi hồn ngữ điệu tạm ngưng — giọng nói đang chạy ở chế độ cơ bản\./i),
      ).toBeNull();
    });
  });
});
