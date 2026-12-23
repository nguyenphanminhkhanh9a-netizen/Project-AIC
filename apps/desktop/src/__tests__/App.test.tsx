import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { App } from '../App';
import * as tauriBridge from '../lib/tauriBridge';

class FakeSessionWebSocket {
  static OPEN = 1;
  static instances: FakeSessionWebSocket[] = [];

  readonly url: string;
  readyState = FakeSessionWebSocket.OPEN;
  sentFrames: string[] = [];
  onopen: ((ev: Event) => void) | null = null;
  onmessage: ((ev: MessageEvent) => void) | null = null;
  onclose: ((ev: CloseEvent) => void) | null = null;
  onerror: ((ev: Event) => void) | null = null;

  constructor(url: string) {
    this.url = url;
    FakeSessionWebSocket.instances.push(this);
    queueMicrotask(() => {
      this.onopen?.(new Event('open'));
      this.onmessage?.(
        new MessageEvent('message', {
          data: JSON.stringify({
            schema_version: '1.0',
            event_id: 'evt-ready',
            timestamp: '2026-12-08T00:00:00Z',
            conversation_id: 'm0-main-stage-session',
            turn_id: null,
            type: 'session.ready',
            payload: { status: 'ready', active_windows: 1 },
          }),
        }),
      );
    });
  }

  send(data: string): void {
    this.sentFrames.push(data);
    const parsed = JSON.parse(data);
    if (parsed.type === 'visual.state') {
      this.onmessage?.(new MessageEvent('message', { data }));
    }
  }

  close(): void {
    this.readyState = 3;
  }
}

describe('App (Velvet Sakura Dark Main Window)', () => {
  const localSetSpy = vi.fn();
  const sessionSetSpy = vi.fn();

  beforeEach(() => {
    FakeSessionWebSocket.instances = [];
    localSetSpy.mockReset();
    sessionSetSpy.mockReset();

    vi.stubGlobal('localStorage', {
      getItem: vi.fn(() => null),
      setItem: localSetSpy,
      removeItem: vi.fn(),
      clear: vi.fn(),
      length: 0,
      key: vi.fn(() => null),
    });
    vi.stubGlobal('sessionStorage', {
      getItem: vi.fn(() => null),
      setItem: sessionSetSpy,
      removeItem: vi.fn(),
      clear: vi.fn(),
      length: 0,
      key: vi.fn(() => null),
    });

    vi.spyOn(tauriBridge, 'getSidecarStatus').mockResolvedValue({
      state: 'ready',
      host: '127.0.0.1',
      port: 54321,
      version: '0.5.0',
      errorMessage: null,
      recentStderr: [],
    });

    vi.spyOn(tauriBridge, 'getSidecarConnection').mockResolvedValue({
      host: '127.0.0.1',
      port: 54321,
      sessionToken: 'ram-only-session-token',
      version: '0.5.0',
    });

    vi.spyOn(tauriBridge, 'getOverlayState').mockResolvedValue({
      visible: false,
      alwaysOnTop: true,
      clickThrough: false,
    });
    vi.spyOn(tauriBridge, 'toggleOverlay').mockResolvedValue({
      visible: true,
      alwaysOnTop: true,
      clickThrough: false,
    });
    vi.spyOn(tauriBridge, 'setOverlayAlwaysOnTop').mockResolvedValue({
      visible: true,
      alwaysOnTop: false,
      clickThrough: false,
    });
    vi.spyOn(tauriBridge, 'setOverlayClickThrough').mockResolvedValue({
      visible: true,
      alwaysOnTop: false,
      clickThrough: true,
    });

    vi.stubGlobal('WebSocket', FakeSessionWebSocket as unknown as typeof WebSocket);
    URL.createObjectURL = vi.fn(() => 'blob:mock-miku-sprite');
    URL.revokeObjectURL = vi.fn();

    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.endsWith('/api/v1/health')) {
          return new Response(
            JSON.stringify({
              status: 'healthy',
              version: '0.5.0',
              environment: 'development',
              uptime_seconds: 1.2,
              active_sessions: 1,
            }),
            { status: 200 },
          );
        }
        if (url.endsWith('/api/v1/config')) {
          return new Response(
            JSON.stringify({
              version: '0.5.0',
              environment: 'development',
              default_output_language: 'ja-JP',
              default_subtitle_languages: ['ja-JP', 'vi-VN'],
              ai_access_mode: 'byok_direct',
            }),
            { status: 200 },
          );
        }
        if (url.endsWith('/api/v1/characters')) {
          return new Response(
            JSON.stringify({
              total: 1,
              characters: [
                {
                  character_id: 'miku_nakano',
                  display_name: 'Nakano Miku',
                  schema_version: '1.0',
                  default_locale: 'ja-JP',
                  default_outfit: 'school_uniform',
                  description: 'Third sister',
                  default_asset_id: 'miku_core_idle_neutral',
                  asset_count: 5,
                  outfits: ['school_uniform'],
                  fallbacks: {
                    default_asset_id: 'miku_core_idle_neutral',
                    emotion_fallbacks: {},
                    state_fallbacks: {},
                  },
                  assets: [
                    {
                      asset_id: 'miku_core_idle_neutral',
                      path: 'assets/core/idle_neutral.webp',
                      format: 'webp',
                      state: 'idle',
                      emotion: 'neutral',
                      intensity: 0.5,
                      outfit: 'school_uniform',
                      pose: 'standing',
                      action: 'idle',
                      asset_type: 'sprite_full',
                      is_core: true,
                      status: 'ready',
                      tags: [],
                      priority: 100,
                    },
                    {
                      asset_id: 'miku_core_happy',
                      path: 'assets/core/happy.webp',
                      format: 'webp',
                      state: 'speaking',
                      emotion: 'happy',
                      intensity: 0.7,
                      outfit: 'school_uniform',
                      pose: 'standing',
                      action: 'idle',
                      asset_type: 'sprite_full',
                      is_core: true,
                      status: 'ready',
                      tags: [],
                      priority: 100,
                    },
                  ],
                },
              ],
            }),
            { status: 200 },
          );
        }
        if (url.endsWith('/api/v1/providers/profiles')) {
          return new Response(
            JSON.stringify({
              profiles: [],
              access_modes: [
                {
                  mode: 'byok_direct',
                  label: 'BYOK Direct (Tự dùng API Key)',
                  status: 'available',
                  description: 'Direct BYOK',
                },
                {
                  mode: 'local',
                  label: 'Local GPU (Chạy trên máy)',
                  status: 'opt_in_planned',
                  description: 'Local AI (Ollama / ONNX / Whisper).',
                },
                {
                  mode: 'managed_gateway',
                  label: 'Managed Gateway (Gói đám mây)',
                  status: 'disabled',
                  description: 'Tương lai · Chưa mở.',
                },
              ],
              supported_models: { gemini: ['gemini-2.5-flash', 'gemini-2.5-pro'] },
              vault_available: true,
              vault_error: null,
            }),
            { status: 200 },
          );
        }
        return new Response(new Blob([new Uint8Array([1, 2, 3])]), { status: 200 });
      }),
    );
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('hydrates live backend state, keeps token RAM-only, and syncs mood via SessionHub WS', async () => {
    const user = userEvent.setup();
    render(<App />);

    await waitFor(() => {
      expect(screen.getByText(/Đã kết nối/)).toBeInTheDocument();
    });

    expect(screen.queryByText(/ja-JP \/ vi-VN/)).not.toBeInTheDocument();
    expect(localSetSpy).not.toHaveBeenCalled();
    expect(sessionSetSpy).not.toHaveBeenCalled();

    await user.click(screen.getByRole('button', { name: /Menu/i }));
    await user.click(screen.getByRole('button', { name: /Nhân vật/i }));
    expect(screen.getByRole('heading', { name: 'Nhân vật' })).toBeInTheDocument();

    await user.click(screen.getAllByRole('button', { name: /vui vẻ/i })[0]);
    await waitFor(() => {
      expect(screen.getAllByRole('button', { name: /vui vẻ/i })[0]).toHaveAttribute(
        'aria-pressed',
        'true',
      );
    });

    expect(screen.queryByRole('button', { name: /Luôn nổi/i })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Khoá chạm/i })).not.toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: /Hiện Sticker/i }));
    await waitFor(() => {
      expect(screen.getByRole('button', { name: /Ẩn Sticker/i })).toBeInTheDocument();
    });
    expect(screen.queryByRole('button', { name: /Luôn nổi/i })).not.toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Mở tùy chọn Sticker' }));

    const pinBtn = screen.getByRole('button', { name: /Luôn nổi/i });
    expect(pinBtn).toHaveAttribute('aria-pressed', 'true');
    await user.click(pinBtn);
    await waitFor(() => {
      expect(screen.getByRole('button', { name: /Luôn nổi/i })).toHaveAttribute(
        'aria-pressed',
        'false',
      );
    });

    const lockBtn = screen.getByRole('button', { name: /Khoá chạm/i });
    expect(lockBtn).toHaveAttribute('aria-pressed', 'false');
    await user.click(lockBtn);
    await waitFor(() => {
      expect(screen.getByRole('button', { name: /Khoá chạm/i })).toHaveAttribute(
        'aria-pressed',
        'true',
      );
    });

    await user.click(screen.getByRole('button', { name: /Về Trang chủ/i }));
    expect(screen.getByLabelText('Phụ đề sân khấu')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Mở khung chat' }));
    expect(screen.getByLabelText('Khung nhắn tin với Nakano Miku')).toBeInTheDocument();
  });
});
