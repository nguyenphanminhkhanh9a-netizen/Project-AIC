import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { App } from '../App';
import { OverlayApp } from '../OverlayApp';
import * as tauriBridge from '../lib/tauriBridge';

class LiveChatFakeWebSocket {
  static OPEN = 1;
  static instances: LiveChatFakeWebSocket[] = [];

  readonly url: string;
  readyState = LiveChatFakeWebSocket.OPEN;
  sentFrames: string[] = [];
  onopen: ((ev: Event) => void) | null = null;
  onmessage: ((ev: MessageEvent) => void) | null = null;
  onclose: ((ev: CloseEvent) => void) | null = null;
  onerror: ((ev: Event) => void) | null = null;

  constructor(url: string) {
    this.url = url;
    LiveChatFakeWebSocket.instances.push(this);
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
  }

  emitServerEnvelope(envelope: Record<string, unknown>): void {
    this.onmessage?.(new MessageEvent('message', { data: JSON.stringify(envelope) }));
  }

  close(): void {
    this.readyState = 3;
  }
}

function stubBaseApis(options?: { withHistory?: boolean; createConversationFn?: () => void }) {
  return vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url.endsWith('/api/v1/health')) {
      return new Response(
        JSON.stringify({
          status: 'healthy',
          version: '0.5.0',
          environment: 'development',
          uptime_seconds: 1.0,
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
          ],
          supported_models: { gemini: ['gemini-2.5-flash', 'gemini-2.5-pro'] },
          vault_available: true,
          vault_error: null,
        }),
        { status: 200 },
      );
    }
    if (url.includes('/api/v1/conversations/journal')) {
      return new Response(
        JSON.stringify({
          character_id: 'miku_nakano',
          messages: options?.withHistory
            ? [
                {
                  id: 'm-1',
                  conversation_id: 'm0-main-stage-session',
                  role: 'user',
                  text: 'Hôm nay cậu thế nào?',
                  locale: 'vi-VN',
                  metadata_json: {},
                  created_at: '2026-12-08T00:00:00Z',
                },
                {
                  id: 'm-2',
                  conversation_id: 'm0-main-stage-session',
                  role: 'assistant',
                  text: '「元気だよ。」',
                  locale: 'ja-JP',
                  metadata_json: {
                    subtitle_vi: '“Mình khỏe lắm.”',
                    emotion: 'happy',
                    asset_id: 'miku_core_happy',
                  },
                  created_at: '2026-12-08T00:00:01Z',
                },
              ]
            : [],
          total: options?.withHistory ? 2 : 0,
          conversation_count: options?.withHistory ? 1 : 0,
        }),
        { status: 200 },
      );
    }
    if (
      url.includes('/api/v1/conversations?') ||
      (url.endsWith('/api/v1/conversations') && init?.method !== 'POST')
    ) {
      return new Response(
        JSON.stringify({
          conversations: options?.withHistory
            ? [
                {
                  id: 'm0-main-stage-session',
                  character_id: 'miku_nakano',
                  title: 'Hôm nay cậu thế nào?',
                  status: 'active',
                  created_at: '2026-12-08T00:00:00Z',
                  updated_at: '2026-12-08T00:00:01Z',
                },
              ]
            : [],
          total: options?.withHistory ? 1 : 0,
        }),
        { status: 200 },
      );
    }
    if (url.includes('/api/v1/conversations/') && url.endsWith('/messages')) {
      if (!options?.withHistory) {
        return new Response(JSON.stringify({ detail: { error: 'conversation_not_found' } }), {
          status: 404,
        });
      }
      return new Response(
        JSON.stringify({
          conversation: {
            id: 'm0-main-stage-session',
            character_id: 'miku_nakano',
            title: 'Lịch sử',
            status: 'active',
            created_at: '2026-12-08T00:00:00Z',
            updated_at: '2026-12-08T00:01:00Z',
          },
          messages: [
            {
              id: 'msg-1',
              conversation_id: 'm0-main-stage-session',
              role: 'user',
              text: 'Hôm nay cậu thế nào?',
              locale: 'vi-VN',
              metadata_json: {},
              created_at: '2026-12-08T00:00:10Z',
            },
            {
              id: 'msg-2',
              conversation_id: 'm0-main-stage-session',
              role: 'assistant',
              text: '「元気だよ。」',
              locale: 'ja-JP',
              metadata_json: {
                subtitle_vi: '“Mình khỏe lắm.”',
                emotion: 'happy',
                asset_id: 'miku_core_happy',
              },
              created_at: '2026-12-08T00:00:12Z',
            },
          ],
          total: 2,
        }),
        { status: 200 },
      );
    }
    if (url.endsWith('/api/v1/conversations') && init?.method === 'POST') {
      options?.createConversationFn?.();
      return new Response(
        JSON.stringify({
          id: 'new-conv-uuid',
          character_id: 'miku_nakano',
          title: 'Cuộc trò chuyện mới',
          status: 'active',
          created_at: '2026-12-08T00:02:00Z',
          updated_at: '2026-12-08T00:02:00Z',
        }),
        { status: 200 },
      );
    }
    return new Response(new Blob([new Uint8Array([1, 2, 3])]), { status: 200 });
  });
}

describe('Live Chat, Overlay Sync & Journal (M1 Task 1.2)', () => {
  beforeEach(() => {
    LiveChatFakeWebSocket.instances = [];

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
      sessionToken: 'ram-only-token',
      version: '0.5.0',
    });
    vi.spyOn(tauriBridge, 'getOverlayState').mockResolvedValue({
      visible: false,
      alwaysOnTop: true,
      clickThrough: false,
    });
    vi.spyOn(tauriBridge, 'listenOverlayStateChanged').mockResolvedValue(() => {});

    vi.stubGlobal('WebSocket', LiveChatFakeWebSocket as unknown as typeof WebSocket);
    URL.createObjectURL = vi.fn(() => 'blob:mock-miku');
    URL.revokeObjectURL = vi.fn();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('sends user.text.submit, shows thinking state, updates JA/VI dialogue, and supports missing-key Settings CTA', async () => {
    vi.stubGlobal('fetch', stubBaseApis());
    const user = userEvent.setup();
    render(<App />);

    await waitFor(() => {
      expect(screen.getByText(/Đã kết nối/)).toBeInTheDocument();
    });

    await user.click(screen.getByRole('button', { name: 'Mở khung chat' }));
    const input = screen.getByLabelText('Nhập tin nhắn cho Nakano Miku') as HTMLInputElement;
    await user.type(input, 'Hôm nay Miku thích uống gì?{enter}');

    const ws = LiveChatFakeWebSocket.instances[0];
    const submitted = ws.sentFrames.find((raw) => raw.includes('user.text.submit'));
    expect(submitted).toBeDefined();

    ws.emitServerEnvelope({
      schema_version: '1.0',
      event_id: 'e1',
      timestamp: '2026-12-08T00:00:01Z',
      conversation_id: 'm0-main-stage-session',
      turn_id: 't1',
      type: 'assistant.thinking',
      payload: { character_id: 'miku_nakano', status: 'thinking' },
    });

    await waitFor(() => {
      expect(screen.getByTestId('messenger-typing-indicator')).toBeInTheDocument();
      expect(screen.getAllByText('Đang suy nghĩ…').length).toBeGreaterThanOrEqual(1);
    });

    ws.emitServerEnvelope({
      schema_version: '1.0',
      event_id: 'e2',
      timestamp: '2026-12-08T00:00:02Z',
      conversation_id: 'm0-main-stage-session',
      turn_id: 't1',
      type: 'assistant.response',
      payload: {
        turn_id: 't1',
        character_id: 'miku_nakano',
        text: '「抹茶ソーダがいいな。」',
        output_language: 'ja-JP',
        subtitle_translations: { 'vi-VN': '“Soda matcha là tuyệt nhất đấy.”' },
        emotion: { label: 'happy', intensity: 0.8 },
        asset_id: 'miku_core_happy',
      },
    });
    ws.emitServerEnvelope({
      schema_version: '1.0',
      event_id: 'e3',
      timestamp: '2026-12-08T00:00:03Z',
      conversation_id: 'm0-main-stage-session',
      turn_id: 't1',
      type: 'subtitle.segment',
      payload: {
        turn_id: 't1',
        locale: 'vi-VN',
        text: '“Soda matcha là tuyệt nhất đấy.”',
        is_final: true,
      },
    });
    ws.emitServerEnvelope({
      schema_version: '1.0',
      event_id: 'e4',
      timestamp: '2026-12-08T00:00:04Z',
      conversation_id: 'm0-main-stage-session',
      turn_id: 't1',
      type: 'visual.state',
      payload: {
        character_id: 'miku_nakano',
        state: 'speaking',
        emotion: 'happy',
        intensity: 0.8,
        scene: 'default',
        asset_id: 'miku_core_happy',
        effects: [],
        transition_ms: 250,
      },
    });

    await waitFor(() => {
      expect(screen.getByText('「抹茶ソーダがいいな。」')).toBeInTheDocument();
      expect(screen.getAllByText('“Soda matcha là tuyệt nhất đấy.”').length).toBeGreaterThanOrEqual(1);
    });
    expect(screen.queryByTestId('messenger-typing-indicator')).not.toBeInTheDocument();

    // Missing key error shows inline CTA jumping straight to Settings
    ws.emitServerEnvelope({
      schema_version: '1.0',
      event_id: 'e5',
      timestamp: '2026-12-08T00:00:05Z',
      conversation_id: 'm0-main-stage-session',
      turn_id: 't2',
      type: 'error',
      payload: {
        code: 'missing_credential',
        message: 'Chưa có API key trong Windows Credential Vault.',
      },
    });

    const settingsBtn = await screen.findByRole('button', { name: 'Mở Cài đặt API Key' });
    await user.click(settingsBtn);
    expect(screen.getByRole('heading', { name: 'Nhà cung cấp & Khóa kết nối' })).toBeInTheDocument();
  });

  it('starts with fresh empty chat on startup, restores SQLite history via Lịch sử, and starts new conversation lazily without DB junk', async () => {
    const createdSpy = vi.fn();
    vi.stubGlobal(
      'fetch',
      stubBaseApis({ withHistory: true, createConversationFn: createdSpy }),
    );
    const user = userEvent.setup();
    render(<App />);

    await waitFor(() => {
      expect(screen.getByText(/Đã kết nối/)).toBeInTheDocument();
    });
    expect(screen.queryByText('Hôm nay cậu thế nào?')).not.toBeInTheDocument();
    expect(createdSpy).not.toHaveBeenCalled();

    await user.click(screen.getByRole('button', { name: 'Mở khung chat' }));
    await user.click(screen.getByRole('button', { name: 'Lịch sử' }));
    const savedBtn = await screen.findByRole('button', { name: /^Hôm nay cậu thế nào\?/i });
    await user.click(savedBtn);

    await waitFor(() => {
      expect(screen.getByText('「元気だよ。」')).toBeInTheDocument();
    });
    expect(screen.getAllByText('Hôm nay cậu thế nào?').length).toBeGreaterThanOrEqual(1);
    expect(screen.getAllByText('“Mình khỏe lắm.”').length).toBeGreaterThanOrEqual(1);

    await user.click(screen.getByRole('button', { name: '+ Mới' }));
    await waitFor(() => {
      expect(screen.getByText('Đã bắt đầu cuộc hội thoại mới.')).toBeInTheDocument();
    });
    expect(createdSpy).not.toHaveBeenCalled();
  });

  it('syncs live Vietnamese subtitle to minimal Overlay without showing Japanese text', async () => {
    vi.stubGlobal('fetch', stubBaseApis());
    render(<OverlayApp />);

    await waitFor(() => {
      expect(LiveChatFakeWebSocket.instances.length).toBe(1);
    });

    const overlayWs = LiveChatFakeWebSocket.instances[0];
    overlayWs.emitServerEnvelope({
      schema_version: '1.0',
      event_id: 'ov-1',
      timestamp: '2026-12-08T00:00:01Z',
      conversation_id: 'm0-main-stage-session',
      turn_id: 't1',
      type: 'assistant.response',
      payload: {
        turn_id: 't1',
        character_id: 'miku_nakano',
        text: '「日本語はオーバーレイに出ないよ。」',
        output_language: 'ja-JP',
        subtitle_translations: { 'vi-VN': '“Chỉ hiện phụ đề tiếng Việt trên Overlay thôi nhé.”' },
        emotion: { label: 'happy', intensity: 0.7 },
        asset_id: 'miku_core_happy',
      },
    });
    overlayWs.emitServerEnvelope({
      schema_version: '1.0',
      event_id: 'ov-2',
      timestamp: '2026-12-08T00:00:02Z',
      conversation_id: 'm0-main-stage-session',
      turn_id: 't1',
      type: 'subtitle.segment',
      payload: {
        turn_id: 't1',
        locale: 'vi-VN',
        text: '“Chỉ hiện phụ đề tiếng Việt trên Overlay thôi nhé.”',
        is_final: true,
      },
    });

    await waitFor(() => {
      expect(
        screen.getByText('“Chỉ hiện phụ đề tiếng Việt trên Overlay thôi nhé.”'),
      ).toBeInTheDocument();
    });
    expect(screen.queryByText('「日本語はオーバーレイに出ないよ。」')).not.toBeInTheDocument();
  });
});
