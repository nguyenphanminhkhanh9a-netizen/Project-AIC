import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import React from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import App from '../App';
import { OverlayApp } from '../OverlayApp';
import { CharactersPanel } from '../components/CharactersPanel';
import type { CharacterSummary } from '../lib/types';

vi.mock('../lib/tauriBridge', () => ({
  isTauriRuntime: () => true,
  getSidecarConnection: vi.fn(async () => ({
    host: '127.0.0.1',
    port: 8765,
    sessionToken: 'test-session-token-variants',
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

const MIKU_WITH_VARIANTS: CharacterSummary = {
  character_id: 'miku_nakano',
  display_name: 'Nakano Miku',
  schema_version: '1.0',
  default_locale: 'ja-JP',
  default_outfit: 'school_uniform',
  description: 'Nhân vật đồng hành trung tâm.',
  default_asset_id: 'miku_core_idle_neutral',
  asset_count: 4,
  outfits: ['school_uniform'],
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
      tags: ['core'],
      priority: 100,
    },
    {
      asset_id: 'custom_happy',
      path: 'custom_assets/custom_happy.webp',
      format: 'webp',
      state: 'speaking',
      emotion: 'happy',
      intensity: 0.7,
      outfit: 'school_uniform',
      pose: 'standing',
      action: 'speaking',
      asset_type: 'sprite_full',
      is_core: false,
      status: 'ready',
      tags: ['custom', 'happy', 'slot:default'],
      priority: 200,
    },
    {
      asset_id: 'custom_happy_v1',
      path: 'custom_assets/custom_happy_v1.webp',
      format: 'webp',
      state: 'speaking',
      emotion: 'happy',
      intensity: 0.7,
      outfit: 'school_uniform',
      pose: 'standing',
      action: 'speaking',
      asset_type: 'sprite_full',
      is_core: false,
      status: 'ready',
      tags: ['custom', 'happy', 'variant', 'slot:v1'],
      priority: 195,
    },
    {
      asset_id: 'custom_happy_v2',
      path: 'custom_assets/custom_happy_v2.webp',
      format: 'webp',
      state: 'speaking',
      emotion: 'happy',
      intensity: 0.7,
      outfit: 'school_uniform',
      pose: 'standing',
      action: 'speaking',
      asset_type: 'sprite_full',
      is_core: false,
      status: 'ready',
      tags: ['custom', 'happy', 'variant', 'slot:v2'],
      priority: 195,
    },
  ],
  fallbacks: {
    default_asset_id: 'miku_core_idle_neutral',
    emotion_fallbacks: { neutral: 'neutral', happy: 'happy' },
    state_fallbacks: { idle: 'neutral' },
  },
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

function createFetchMock() {
  let rotateCalls = 0;
  const fetchedAssetUrls: string[] = [];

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
          default_asset_id: 'miku_core_idle_neutral',
        }),
        { status: 200 },
      );
    }
    if (url.includes('/assets/auto-bootstrap') && method === 'POST') {
      return new Response(
        JSON.stringify({
          character_id: 'miku_nakano',
          status: 'already_complete',
          started: false,
          missing_emotions: [],
          existing_custom_emotions: ['happy', 'shy', 'pout', 'comforting'],
        }),
        { status: 200 },
      );
    }
    if (url.includes('/assets/rotate-variants') && method === 'POST') {
      rotateCalls += 1;
      return new Response(
        JSON.stringify({
          character_id: 'miku_nakano',
          rotated: false,
          reason: 'variant_pool_fresh',
        }),
        { status: 200 },
      );
    }
    if (url.includes('/assets/')) {
      if (url.includes('custom_happy_unready_v9')) {
        return new Response('Not found', { status: 404 });
      }
      fetchedAssetUrls.push(url);
      return new Response(new Blob(['webp-bytes'], { type: 'image/webp' }), { status: 200 });
    }
    if (url.endsWith('/api/v1/characters')) {
      return new Response(JSON.stringify({ characters: [MIKU_WITH_VARIANTS], total: 1 }), {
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
            updated_at: '2026-12-10T00:00:00Z',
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
            updated_at: '2026-12-10T00:00:00Z',
          },
          reminders: [],
          events: [],
          total: 0,
        }),
        { status: 200 },
      );
    }
    if (url.includes('/api/v1/conversations')) {
      return new Response(JSON.stringify({ conversations: [], messages: [] }), { status: 200 });
    }
    return new Response(JSON.stringify({}), { status: 200 });
  });

  return {
    fetchMock,
    getRotateCalls: () => rotateCalls,
    getFetchedAssetUrls: () => fetchedAssetUrls,
  };
}

describe('Multi-Variant Emotion Pool (1 Default + 2 Variants)', () => {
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

  it('renders rotated variant asset from visual.state and falls back to default when variant is not ready', async () => {
    const mock = createFetchMock();
    vi.stubGlobal('fetch', mock.fetchMock);
    vi.stubGlobal('WebSocket', MockWebSocket as unknown as typeof WebSocket);
    URL.createObjectURL = vi.fn(() => 'blob:mock-variant');
    URL.revokeObjectURL = vi.fn();

    render(<App />);

    await waitFor(() => {
      expect(screen.getByText(/Đã kết nối/)).toBeInTheDocument();
      expect(MockWebSocket.instances[0]?.sent.length ?? 0).toBeGreaterThan(0);
    });

    const ws = MockWebSocket.instances[0];
    await act(async () => {
      ws.emitEvent({
        id: 'evt-var-1',
        type: 'visual.state',
        conversation_id: 'm0-main-stage-session',
        turn_id: 'turn-1',
        payload: {
          character_id: 'miku_nakano',
          emotion: 'happy',
          intensity: 0.7,
          asset_id: 'custom_happy_v1',
          effects: ['sakura_petals'],
          transition_ms: 260,
        },
      });
    });

    await waitFor(() => {
      expect(mock.getFetchedAssetUrls().some((u) => u.includes('/assets/custom_happy_v1'))).toBe(true);
    });

    await act(async () => {
      ws.emitEvent({
        id: 'evt-var-2',
        type: 'visual.state',
        conversation_id: 'm0-main-stage-session',
        turn_id: 'turn-2',
        payload: {
          character_id: 'miku_nakano',
          emotion: 'happy',
          intensity: 0.7,
          asset_id: 'custom_happy_unready_v9',
          effects: [],
          transition_ms: 260,
        },
      });
    });

    await waitFor(() => {
      expect(mock.getFetchedAssetUrls().some((u) => u.endsWith('/assets/custom_happy'))).toBe(true);
    });
    expect(mock.getFetchedAssetUrls().some((u) => u.includes('custom_happy_unready_v9'))).toBe(
      false,
    );
  });

  it('displays variant pool badge (1 mặc định + N biến thể) in CharactersPanel', () => {
    render(
      <CharactersPanel
        character={MIKU_WITH_VARIANTS}
        characters={[MIKU_WITH_VARIANTS]}
        activeCharacterId="miku_nakano"
        activeEmotion="happy"
        activeAssetId="custom_happy"
        onnxVoicePackStatus="unconfigured"
        onPreviewAsset={vi.fn()}
        onImportCustomAsset={vi.fn()}
        onAutoDiscoverAsset={vi.fn()}
        onOpenSettings={vi.fn()}
        onBackToStage={vi.fn()}
      />,
    );

    expect(screen.getByRole('tab', { name: /Vui vẻ\s*3/i })).toBeInTheDocument();
    expect(screen.getByText('Mặc định')).toBeInTheDocument();
    expect(screen.getByText('Biến thể 1')).toBeInTheDocument();
    expect(screen.getByText('Biến thể 2')).toBeInTheDocument();
  });

  it('OverlayApp NEVER calls rotate-variants and remains minimal', async () => {
    const mock = createFetchMock();
    vi.stubGlobal('fetch', mock.fetchMock);
    vi.stubGlobal('WebSocket', MockWebSocket as unknown as typeof WebSocket);
    URL.createObjectURL = vi.fn(() => 'blob:mock-overlay');
    URL.revokeObjectURL = vi.fn();

    render(<OverlayApp />);

    await waitFor(() => {
      expect(MockWebSocket.instances.length).toBeGreaterThanOrEqual(1);
    });

    expect(mock.getRotateCalls()).toBe(0);
    expect(screen.queryByText(/biến thể/i)).not.toBeInTheDocument();
  });

  it('auto-bootstrap-variant refreshes characters silently without changing active stage sprite or showing banner', async () => {
    const mock = createFetchMock();
    vi.stubGlobal('fetch', mock.fetchMock);
    vi.stubGlobal('WebSocket', MockWebSocket as unknown as typeof WebSocket);
    URL.createObjectURL = vi.fn(() => 'blob:mock-initial');
    URL.revokeObjectURL = vi.fn();

    render(<App />);

    await waitFor(() => {
      expect(screen.getByText(/Đã kết nối/)).toBeInTheDocument();
      expect(MockWebSocket.instances[0]?.sent.length ?? 0).toBeGreaterThan(0);
    });

    const charListCallsBefore = mock.fetchMock.mock.calls.filter(([u]) =>
      String(u).endsWith('/api/v1/characters'),
    ).length;
    const fetchedCountBefore = mock.getFetchedAssetUrls().length;

    const ws = MockWebSocket.instances[0];
    await act(async () => {
      ws.emitEvent({
        id: 'evt-var-bg-1',
        type: 'visual.state',
        conversation_id: 'm0-main-stage-session',
        turn_id: 'auto-bootstrap-variant',
        payload: {
          character_id: 'miku_nakano',
          emotion: 'happy',
          intensity: 0.7,
          asset_id: 'custom_happy_v1',
          effects: [],
          transition_ms: 250,
        },
      });
    });

    await waitFor(() => {
      const charListCallsAfter = mock.fetchMock.mock.calls.filter(([u]) =>
        String(u).endsWith('/api/v1/characters'),
      ).length;
      expect(charListCallsAfter).toBeGreaterThan(charListCallsBefore);
    });

    // Must NOT jump stage sprite to custom_happy_v1 or show bootstrap banner
    expect(mock.getFetchedAssetUrls().slice(fetchedCountBefore).some((u) => u.includes('custom_happy_v1'))).toBe(
      false,
    );
    expect(
      screen.queryByText(/Đang tự động tìm & tách nền ảnh anime/),
    ).not.toBeInTheDocument();
  });

  it('continues recursive idle rotation at 120s when rotated=true and backs off to 30m when variant_pool_fresh', async () => {
    vi.useFakeTimers();
    try {
      let rotateCallCount = 0;
      const baseMock = createFetchMock();
      const customFetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        const method = (init?.method ?? 'GET').toUpperCase();
        if (url.includes('/assets/rotate-variants') && method === 'POST') {
          rotateCallCount += 1;
          const rotated = rotateCallCount === 1;
          return new Response(
            JSON.stringify({
              character_id: 'miku_nakano',
              rotated,
              reason: rotated ? 'stale_variant_rotated' : 'variant_pool_fresh',
            }),
            { status: 200 },
          );
        }
        return baseMock.fetchMock(input, init);
      });
      vi.stubGlobal('fetch', customFetch);
      vi.stubGlobal('WebSocket', MockWebSocket as unknown as typeof WebSocket);
      URL.createObjectURL = vi.fn(() => 'blob:mock-variant');
      URL.revokeObjectURL = vi.fn();

      render(<App />);

      // Flush initial async hydration & MockWebSocket auto-open + session.ready
      await act(async () => {
        await vi.advanceTimersByTimeAsync(200);
      });

      const ws = MockWebSocket.instances[0];
      expect(ws).toBeDefined();
      expect(ws.sent.length).toBeGreaterThan(0);

      // 1. First tick at 45s -> rotated: true
      await act(async () => {
        await vi.advanceTimersByTimeAsync(45_000);
      });
      expect(rotateCallCount).toBe(1);

      // 2. Continue after 120s -> returns variant_pool_fresh
      await act(async () => {
        await vi.advanceTimersByTimeAsync(120_000);
      });
      expect(rotateCallCount).toBe(2);

      // 3. Must NOT spam after another 120s when pool is fresh
      await act(async () => {
        await vi.advanceTimersByTimeAsync(120_000);
      });
      expect(rotateCallCount).toBe(2);

      // 4. Re-checks after 30 minutes (1_800_000 ms total since call #2)
      await act(async () => {
        await vi.advanceTimersByTimeAsync(1_680_000);
      });
      expect(rotateCallCount).toBe(3);
    } finally {
      vi.useRealTimers();
    }
  });

  it('PR #45: makes zero rotate-variants calls when character.auto_rotate_all is false', async () => {
    vi.useFakeTimers();
    try {
      let rotateCallCount = 0;
      const baseMock = createFetchMock();
      const pausedChar = { ...MIKU_WITH_VARIANTS, auto_rotate_all: false, paused_rotation_emotions: [] };
      const customFetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        const method = (init?.method ?? 'GET').toUpperCase();
        if (url.endsWith('/api/v1/characters')) {
          return new Response(JSON.stringify({ characters: [pausedChar], total: 1 }), {
            status: 200,
          });
        }
        if (url.includes('/assets/rotate-variants') && method === 'POST') {
          rotateCallCount += 1;
        }
        return baseMock.fetchMock(input, init);
      });
      vi.stubGlobal('fetch', customFetch);
      vi.stubGlobal('WebSocket', MockWebSocket as unknown as typeof WebSocket);
      URL.createObjectURL = vi.fn(() => 'blob:mock-variant');
      URL.revokeObjectURL = vi.fn();

      render(<App />);

      await act(async () => {
        await vi.advanceTimersByTimeAsync(200);
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(45_000 + 120_000);
      });
      expect(rotateCallCount).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });
});
