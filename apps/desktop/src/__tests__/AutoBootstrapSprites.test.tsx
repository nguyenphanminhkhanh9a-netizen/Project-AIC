import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import React from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import App from '../App';
import { OverlayApp } from '../OverlayApp';

vi.mock('../lib/tauriBridge', () => ({
  isTauriRuntime: () => true,
  getSidecarConnection: vi.fn(async () => ({
    host: '127.0.0.1',
    port: 8765,
    sessionToken: 'test-session-token-bootstrap',
    version: '0.5.0',
  })),
  getSidecarStatus: vi.fn(async () => ({
    state: 'ready',
    host: '127.0.0.1',
    port: 8765,
    version: '0.5.0',
    errorMessage: null,
    recentStderr: [],
  })),
  restartSidecar: vi.fn(),
  getOverlayState: vi.fn(async () => ({ visible: false, alwaysOnTop: true, clickThrough: false })),
  showOverlay: vi.fn(async () => ({ visible: true, alwaysOnTop: true, clickThrough: false })),
  hideOverlay: vi.fn(async () => ({ visible: false, alwaysOnTop: true, clickThrough: false })),
  toggleOverlay: vi.fn(async () => ({ visible: true, alwaysOnTop: true, clickThrough: false })),
  focusMainWindow: vi.fn(async () => {}),
  setOverlayAlwaysOnTop: vi.fn(async (enabled: boolean) => ({
    visible: false,
    alwaysOnTop: enabled,
    clickThrough: false,
  })),
  setOverlayClickThrough: vi.fn(async (enabled: boolean) => ({
    visible: false,
    alwaysOnTop: true,
    clickThrough: enabled,
  })),
  listenOverlayStateChanged: vi.fn(async () => () => {}),
}));

const CORE_ONLY_MIKU = {
  character_id: 'miku_nakano',
  display_name: 'Nakano Miku',
  schema_version: '1.0',
  default_locale: 'ja-JP',
  default_outfit: 'school_uniform',
  description: 'Nhân vật đồng hành trung tâm.',
  default_asset_id: 'neutral',
  asset_count: 5,
  outfits: ['school_uniform'],
  assets: [
    {
      asset_id: 'neutral',
      path: 'assets/core/neutral.webp',
      format: 'webp',
      state: 'idle',
      emotion: 'neutral',
      intensity: 0.5,
      outfit: 'school_uniform',
      pose: 'default',
      action: 'none',
      asset_type: 'sprite',
      is_core: true,
      status: 'ready',
      tags: ['core'],
      priority: 100,
    },
  ],
  fallbacks: {
    default_asset_id: 'neutral',
    emotion_fallbacks: { neutral: 'neutral', shy: 'neutral' },
    state_fallbacks: { idle: 'neutral' },
  },
};

const ALL_CUSTOM_MIKU = {
  ...CORE_ONLY_MIKU,
  assets: ['neutral', 'happy', 'shy', 'pout', 'comforting'].map((emotion) => ({
    asset_id: `custom_${emotion}`,
    path: `custom_assets/${emotion}.webp`,
    format: 'webp',
    state: emotion === 'neutral' ? 'idle' : 'speaking',
    emotion,
    intensity: 0.7,
    outfit: 'school_uniform',
    pose: 'default',
    action: 'none',
    asset_type: 'sprite',
    is_core: false,
    status: 'ready',
    tags: ['custom', 'auto_discovered'],
    priority: 200,
  })),
};

class MockWebSocket {
  static instances: MockWebSocket[] = [];
  static OPEN = 1;
  static CLOSED = 3;
  readyState = MockWebSocket.OPEN;
  onopen: (() => void) | null = null;
  onmessage: ((event: MessageEvent) => void) | null = null;
  onclose: ((event: CloseEvent) => void) | null = null;
  onerror: (() => void) | null = null;
  sent: string[] = [];

  constructor() {
    MockWebSocket.instances.push(this);
    window.setTimeout(() => {
      this.onopen?.();
    }, 0);
  }

  send(data: string) {
    this.sent.push(data);
    try {
      const parsed = JSON.parse(data) as { type?: string };
      if (parsed.type === 'auth') {
        this.onmessage?.(
          new MessageEvent('message', {
            data: JSON.stringify({ type: 'session.ready', payload: {} }),
          }),
        );
      }
    } catch {
      // Ignore
    }
  }

  emitEvent(envelope: Record<string, unknown>) {
    this.onmessage?.(
      new MessageEvent('message', {
        data: JSON.stringify(envelope),
      }),
    );
  }

  close() {
    this.readyState = MockWebSocket.CLOSED;
  }
}

function createFetchMock(options: {
  hasAllCustom: boolean;
  historicalMessages?: Array<Record<string, unknown>>;
  includeCoreComfortingWithCustom?: boolean;
}) {
  let bootstrapCalls = 0;
  const fetchedAssetUrls: string[] = [];
  let charactersRef = options.hasAllCustom
    ? ALL_CUSTOM_MIKU
    : options.includeCoreComfortingWithCustom
      ? {
          ...CORE_ONLY_MIKU,
          assets: [
            ...CORE_ONLY_MIKU.assets,
            {
              asset_id: 'miku_core_comforting',
              path: 'assets/core/comforting.webp',
              format: 'webp',
              state: 'speaking',
              emotion: 'comforting',
              intensity: 0.65,
              outfit: 'school_uniform',
              pose: 'standing',
              action: 'none',
              asset_type: 'sprite_full',
              is_core: true,
              status: 'ready',
              tags: ['core'],
              priority: 100,
            },
            {
              asset_id: 'custom_comforting',
              path: 'custom_assets/custom_comforting.webp',
              format: 'webp',
              state: 'speaking',
              emotion: 'comforting',
              intensity: 0.7,
              outfit: 'school_uniform',
              pose: 'standing',
              action: 'none',
              asset_type: 'sprite_full',
              is_core: false,
              status: 'ready',
              tags: ['custom', 'auto_discovered'],
              priority: 200,
            },
          ],
        }
      : CORE_ONLY_MIKU;

  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const method = (init?.method ?? 'GET').toUpperCase();

    if (url.includes('/api/v1/health')) {
      return new Response(
        JSON.stringify({
          status: 'healthy',
          version: '0.5.0',
          environment: 'development',
          uptime_seconds: 5,
          active_sessions: 1,
        }),
        { status: 200 },
      );
    }
    if (url.includes('/api/v1/config')) {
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
    if (url.endsWith('/api/v1/characters/active')) {
      return new Response(
        JSON.stringify({
          character_id: 'miku_nakano',
          display_name: 'Nakano Miku',
          default_asset_id: 'neutral',
        }),
        { status: 200 },
      );
    }
    if (url.includes('/assets/auto-bootstrap') && method === 'POST') {
      bootstrapCalls += 1;
      return new Response(
        JSON.stringify({
          character_id: 'miku_nakano',
          status: options.hasAllCustom ? 'already_complete' : 'started',
          started: !options.hasAllCustom,
          missing_emotions: options.hasAllCustom
            ? []
            : ['neutral', 'happy', 'shy', 'pout', 'comforting'],
          existing_custom_emotions: options.hasAllCustom
            ? ['neutral', 'happy', 'shy', 'pout', 'comforting']
            : [],
        }),
        { status: 200 },
      );
    }
    if (url.includes('/assets/')) {
      fetchedAssetUrls.push(url);
      return new Response(new Blob(['webp-bytes'], { type: 'image/webp' }), { status: 200 });
    }
    if (url.endsWith('/api/v1/characters')) {
      return new Response(JSON.stringify({ characters: [charactersRef], total: 1 }), {
        status: 200,
      });
    }
    if (url.includes('/api/v1/providers/profiles')) {
      return new Response(
        JSON.stringify({
          profiles: [],
          access_modes: [],
          supported_models: {},
          vault_available: true,
          vault_error: null,
        }),
        { status: 200 },
      );
    }
    if (url.includes('/api/v1/memories')) {
      return new Response(
        JSON.stringify({
          memories: [],
          entries: [],
          total: 0,
          relationship_profile: {
            character_id: 'miku_nakano',
            bond_level: 1,
            bond_xp: 0,
            total_turns: 0,
            preferred_topics: [],
            memory_enabled: true,
            version: 1,
            updated_at: '2026-12-09T00:00:00Z',
          },
        }),
        { status: 200 },
      );
    }
    if (url.includes('/api/v1/proactive')) {
      return new Response(
        JSON.stringify({
          settings: {
            character_id: 'miku_nakano',
            enabled: false,
            timezone: 'Asia/Ho_Chi_Minh',
            quiet_hours_start: '23:00',
            quiet_hours_end: '07:00',
            max_messages_per_day: 2,
            cooldown_minutes: 240,
            inactivity_enabled: false,
            inactivity_minutes: 120,
            reminders_enabled: false,
            bedtime_enabled: false,
            bedtime_time: '23:00',
            updated_at: '2026-12-09T00:00:00Z',
          },
          reminders: [],
          events: [],
          total: 0,
        }),
        { status: 200 },
      );
    }
    if (url.includes('/api/v1/conversations')) {
      const hasHistory = (options.historicalMessages ?? []).length > 0;
      return new Response(
        JSON.stringify({
          conversations: hasHistory
            ? [
                {
                  id: 'm0-main-stage-session',
                  character_id: 'miku_nakano',
                  title: 'Phiên cũ cần khôi phục',
                  status: 'active',
                  created_at: '2026-12-09T10:00:00Z',
                  updated_at: '2026-12-09T10:00:00Z',
                },
              ]
            : [],
          messages: options.historicalMessages ?? [],
        }),
        { status: 200 },
      );
    }
    return new Response(JSON.stringify({}), { status: 200 });
  });

  return {
    fetchMock,
    getBootstrapCalls: () => bootstrapCalls,
    getFetchedAssetUrls: () => fetchedAssetUrls,
    upgradeToCustom: () => {
      charactersRef = ALL_CUSTOM_MIKU;
    },
  };
}

describe('Auto-Bootstrap Anime Sprites (Backend + Main Window + Overlay)', () => {
  const originalCreateObjectUrl = URL.createObjectURL;
  const originalRevokeObjectUrl = URL.revokeObjectURL;

  afterEach(() => {
    cleanup();
    MockWebSocket.instances = [];
    URL.createObjectURL = originalCreateObjectUrl;
    URL.revokeObjectURL = originalRevokeObjectUrl;
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('auto-triggers bootstrap once on startup when placeholders exist and clears pill when neutral arrives', async () => {
    const mock = createFetchMock({ hasAllCustom: false });
    vi.stubGlobal('fetch', mock.fetchMock);
    vi.stubGlobal('WebSocket', MockWebSocket as unknown as typeof WebSocket);
    URL.createObjectURL = vi.fn(() => 'blob:mock-sprite');
    URL.revokeObjectURL = vi.fn();

    render(<App />);

    await waitFor(() => {
      expect(mock.getBootstrapCalls()).toBe(1);
    });

    await waitFor(() => {
      expect(
        screen.getByText(/Đang tự động tìm & tách nền ảnh anime cho Nakano Miku/),
      ).toBeInTheDocument();
    });

    await waitFor(() => {
      expect(MockWebSocket.instances[0]?.sent.length ?? 0).toBeGreaterThan(0);
    });
    mock.upgradeToCustom();
    const ws = MockWebSocket.instances[0];
    expect(ws).toBeDefined();

    await act(async () => {
      ws.emitEvent({
        id: 'evt-bootstrap-1',
        type: 'visual.state',
        conversation_id: 'm0-main-stage-session',
        turn_id: 'auto-bootstrap',
        payload: {
          character_id: 'miku_nakano',
          asset_id: 'custom_neutral',
          emotion: 'neutral',
          intensity: 0.7,
        },
      });
    });

    await waitFor(() => {
      expect(
        screen.queryByText(/Đang tự động tìm & tách nền ảnh anime/),
      ).not.toBeInTheDocument();
    });
    expect(mock.getBootstrapCalls()).toBe(1);
  });

  it('calls auto-bootstrap once on startup when all 5 custom assets exist and stays quiet on already_complete', async () => {
    const mock = createFetchMock({ hasAllCustom: true });
    vi.stubGlobal('fetch', mock.fetchMock);
    vi.stubGlobal('WebSocket', MockWebSocket as unknown as typeof WebSocket);
    URL.createObjectURL = vi.fn(() => 'blob:mock-sprite');
    URL.revokeObjectURL = vi.fn();

    render(<App />);

    await waitFor(() => {
      expect(screen.getByText(/Sidecar Online/)).toBeInTheDocument();
    });

    await waitFor(() => {
      expect(mock.getBootstrapCalls()).toBe(1);
    });
    expect(
      screen.queryByText(/Đang tự động tìm & tách nền ảnh anime/),
    ).not.toBeInTheDocument();
  });

  it('prefers custom_comforting over historical miku_core_comforting when restoring SQLite history', async () => {
    const mock = createFetchMock({
      hasAllCustom: false,
      includeCoreComfortingWithCustom: true,
      historicalMessages: [
        {
          id: 'msg-hist-1',
          conversation_id: 'm0-main-stage-session',
          role: 'assistant',
          text: '「大丈夫だよ。」',
          metadata_json: {
            emotion: 'comforting',
            asset_id: 'miku_core_comforting',
            subtitle_vi: 'Không sao đâu mà.',
          },
          created_at: '2026-12-09T10:00:00Z',
        },
      ],
    });
    vi.stubGlobal('fetch', mock.fetchMock);
    vi.stubGlobal('WebSocket', MockWebSocket as unknown as typeof WebSocket);
    URL.createObjectURL = vi.fn(() => 'blob:mock-custom-comforting');
    URL.revokeObjectURL = vi.fn();

    render(<App />);

    // Open Lịch sử and resume the historical conversation to verify custom_comforting overrides miku_core_comforting
    await waitFor(() => {
      expect(screen.getByRole('button', { name: 'Lịch sử' })).toBeInTheDocument();
    });
    screen.getByRole('button', { name: 'Lịch sử' }).click();
    const savedSessionBtn = await screen.findByRole('button', { name: /^Phiên cũ cần khôi phục/i });
    savedSessionBtn.click();

    await waitFor(() => {
      expect(
        mock.getFetchedAssetUrls().some((u) => u.includes('/assets/custom_comforting')),
      ).toBe(true);
    });
    expect(
      mock.getFetchedAssetUrls().some((u) => u.includes('/assets/miku_core_comforting')),
    ).toBe(false);
  });

  it('OverlayApp NEVER triggers auto-bootstrap and NEVER displays bootstrap loading pill', async () => {
    const mock = createFetchMock({ hasAllCustom: false });
    vi.stubGlobal('fetch', mock.fetchMock);
    vi.stubGlobal('WebSocket', MockWebSocket as unknown as typeof WebSocket);
    URL.createObjectURL = vi.fn(() => 'blob:mock-overlay');
    URL.revokeObjectURL = vi.fn();

    render(<OverlayApp />);

    await waitFor(() => {
      expect(MockWebSocket.instances.length).toBeGreaterThanOrEqual(1);
    });

    expect(mock.getBootstrapCalls()).toBe(0);
    expect(
      screen.queryByText(/Đang tự động tìm & tách nền ảnh anime/),
    ).not.toBeInTheDocument();
  });
});
