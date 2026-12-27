import { act, cleanup, fireEvent, render, renderHook, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { FloatingLeftDock } from '../components/FloatingLeftDock';
import { FloatingToastBanner } from '../components/FloatingToast';
import { useSidecarSession } from '../hooks/useSidecarSession';
import * as proactiveChimeModule from '../lib/proactiveChime';
import * as tauriBridge from '../lib/tauriBridge';

class Pr100FakeWebSocket {
  static OPEN = 1;
  static instances: Pr100FakeWebSocket[] = [];

  readonly url: string;
  readyState = Pr100FakeWebSocket.OPEN;
  onopen: ((ev: Event) => void) | null = null;
  onmessage: ((ev: MessageEvent) => void) | null = null;
  onclose: ((ev: CloseEvent) => void) | null = null;
  onerror: ((ev: Event) => void) | null = null;

  constructor(url: string) {
    this.url = url;
    Pr100FakeWebSocket.instances.push(this);
    queueMicrotask(() => {
      this.onopen?.(new Event('open'));
      this.onmessage?.(
        new MessageEvent('message', {
          data: JSON.stringify({
            schema_version: '1.0',
            event_id: 'evt-ready',
            timestamp: '2026-12-27T10:00:00Z',
            conversation_id: 'm0-main-stage-session',
            turn_id: null,
            type: 'session.ready',
            payload: { status: 'ready', active_windows: 1 },
          }),
        }),
      );
    });
  }

  send(): void {
    // no-op
  }

  emitServerEnvelope(envelope: Record<string, unknown>): void {
    this.onmessage?.(new MessageEvent('message', { data: JSON.stringify(envelope) }));
  }

  close(): void {
    this.readyState = 3;
  }
}

class Pr100FakeAudio {
  static instances: Pr100FakeAudio[] = [];

  src: string;
  volume = 1;
  onended: (() => void) | null = null;
  onerror: (() => void) | null = null;
  play = vi.fn().mockResolvedValue(undefined);
  pause = vi.fn();

  constructor(src = '') {
    this.src = src;
    Pr100FakeAudio.instances.push(this);
  }
}

function installFetchStub(fetchedAudioIds: string[]) {
  return vi.fn(async (input: RequestInfo | URL) => {
    const path = new URL(String(input)).pathname;
    if (path.startsWith('/api/v1/audio/')) {
      fetchedAudioIds.push(decodeURIComponent(path.replace('/api/v1/audio/', '')));
      return new Response(new Blob([new Uint8Array([1, 2, 3])], { type: 'audio/wav' }), {
        status: 200,
      });
    }
    if (path === '/api/v1/health') {
      return new Response(
        JSON.stringify({
          status: 'healthy',
          version: '0.5.0',
          environment: 'development',
          uptime_seconds: 1,
          active_sessions: 1,
        }),
        { status: 200 },
      );
    }
    if (path === '/api/v1/config') {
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
    if (path === '/api/v1/characters') {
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
              asset_count: 1,
              outfits: ['school_uniform'],
              fallbacks: {
                default_asset_id: 'miku_core_idle_neutral',
                emotion_fallbacks: {},
              },
              assets: [
                {
                  asset_id: 'miku_core_idle_neutral',
                  emotion: 'neutral',
                  state: 'idle',
                  outfit: 'school_uniform',
                  priority: 100,
                  is_core: true,
                  tags: [],
                  status: 'ready',
                  content_url: '/api/v1/characters/miku_nakano/assets/miku_core_idle_neutral/content',
                },
              ],
            },
          ],
        }),
        { status: 200 },
      );
    }
    if (path === '/api/v1/conversations') {
      return new Response(JSON.stringify({ total: 0, conversations: [] }), { status: 200 });
    }
    if (path.endsWith('/messages')) {
      return new Response(JSON.stringify({ total: 0, messages: [] }), { status: 200 });
    }
    if (path === '/api/v1/providers' || path === '/api/v1/providers/profiles') {
      return new Response(
        JSON.stringify({
          profiles: [],
          access_modes: [],
          tts_access_modes: [],
          stt_access_modes: [],
          supported_models: {},
          vault_available: true,
          vault_error: null,
        }),
        { status: 200 },
      );
    }
    if (path === '/api/v1/memories') {
      return new Response(JSON.stringify({ memories: [], total: 0 }), { status: 200 });
    }
    if (path === '/api/v1/proactive/settings') {
      return new Response(
        JSON.stringify({
          character_id: 'miku_nakano',
          enabled: true,
          timezone: 'Asia/Ho_Chi_Minh',
          quiet_hours_enabled: false,
          quiet_hours_start: '23:00',
          quiet_hours_end: '07:00',
          max_messages_per_day: 3,
          cooldown_minutes: 60,
          inactivity_enabled: true,
          inactivity_minutes: 120,
          reminders_enabled: true,
          bedtime_enabled: false,
          bedtime_time: '23:30',
          updated_at: '2026-12-27T04:00:00Z',
        }),
        { status: 200 },
      );
    }
    if (path === '/api/v1/proactive/reminders') {
      return new Response(JSON.stringify({ reminders: [], total: 0 }), { status: 200 });
    }
    if (path === '/api/v1/proactive/events') {
      return new Response(
        JSON.stringify({ character_id: 'miku_nakano', events: [], total: 0 }),
        { status: 200 },
      );
    }
    if (path === '/api/v1/providers/tts/onnx/bert/status') {
      return new Response(
        JSON.stringify({
          ready: true,
          state: 'ready',
          progress_percent: 100,
          downloaded_bytes: 0,
          total_bytes: 0,
          message: 'Ready',
          error: null,
        }),
        { status: 200 },
      );
    }
    return new Response(JSON.stringify({}), { status: 200 });
  });
}

describe('PR #100 — Gentle proactive UX (zero chime/popup for check-ins, dot indicator)', () => {
  const originalWebSocket = globalThis.WebSocket;
  const originalAudio = globalThis.Audio;
  const originalFetch = globalThis.fetch;
  const originalCreateObjectURL = URL.createObjectURL;
  const originalRevokeObjectURL = URL.revokeObjectURL;

  beforeEach(() => {
    Pr100FakeWebSocket.instances = [];
    Pr100FakeAudio.instances = [];
    globalThis.WebSocket = Pr100FakeWebSocket as unknown as typeof WebSocket;
    globalThis.Audio = Pr100FakeAudio as unknown as typeof Audio;
    URL.createObjectURL = vi.fn(() => 'blob:pr100-audio');
    URL.revokeObjectURL = vi.fn();
    vi.spyOn(tauriBridge, 'getSidecarStatus').mockResolvedValue({
      state: 'ready',
      port: 49200,
      has_token: true,
    });
    vi.spyOn(tauriBridge, 'getSidecarConnection').mockResolvedValue({
      port: 49200,
      session_token: 'tok-pr100',
      ws_url: 'ws://127.0.0.1:49200/api/v1/ws',
    });
  });

  afterEach(() => {
    cleanup();
    globalThis.WebSocket = originalWebSocket;
    globalThis.Audio = originalAudio;
    globalThis.fetch = originalFetch;
    URL.createObjectURL = originalCreateObjectURL;
    URL.revokeObjectURL = originalRevokeObjectURL;
    vi.restoreAllMocks();
  });

  it('skips popup banner and alarm chime for inactivity & bedtime, while still updating stage and audio', async () => {
    const fetchedAudioIds: string[] = [];
    globalThis.fetch = installFetchStub(fetchedAudioIds) as unknown as typeof fetch;
    const chimeSpy = vi
      .spyOn(proactiveChimeModule, 'playGentleReminderChime')
      .mockResolvedValue(undefined);
    const onDelivered = vi.fn();

    const { result } = renderHook(() =>
      useSidecarSession({ enableAudioPlayback: true, onProactiveDelivered: onDelivered }),
    );

    await waitFor(() => {
      expect(Pr100FakeWebSocket.instances.length).toBeGreaterThan(0);
    });
    const ws = Pr100FakeWebSocket.instances[Pr100FakeWebSocket.instances.length - 1];

    await act(async () => {
      ws.emitServerEnvelope({
        schema_version: '1.0',
        event_id: 'evt-inactivity',
        timestamp: '2026-12-27T11:00:00Z',
        conversation_id: 'm0-main-stage-session',
        turn_id: null,
        type: 'proactive.message',
        payload: {
          event_id: 'evt-inactivity',
          character_id: 'miku_nakano',
          trigger_type: 'inactivity',
          reminder_id: null,
          reply_ja: 'お疲れさま。少し休もうね。',
          subtitle_vi: 'Anh nghỉ tay uống chút nước nhé.',
          emotion: 'shy',
          intensity: 0.6,
          audio_id: 'audio-inactivity-1',
        },
      });
    });

    expect(result.current.activeProactiveNotice).toBeNull();
    expect(result.current.dialogueVi).toBe('Anh nghỉ tay uống chút nước nhé.');
    expect(result.current.history.some((h) => h.id === 'proactive-evt-inactivity')).toBe(true);
    expect(onDelivered).toHaveBeenCalledTimes(1);
    expect(chimeSpy).not.toHaveBeenCalled();

    await waitFor(() => {
      expect(fetchedAudioIds).toContain('audio-inactivity-1');
    });

    // Bedtime with no audio_id -> still zero popup, zero chime
    await act(async () => {
      ws.emitServerEnvelope({
        schema_version: '1.0',
        event_id: 'evt-bedtime',
        timestamp: '2026-12-27T15:30:00Z',
        conversation_id: 'm0-main-stage-session',
        turn_id: null,
        type: 'proactive.message',
        payload: {
          event_id: 'evt-bedtime',
          character_id: 'miku_nakano',
          trigger_type: 'bedtime',
          reminder_id: null,
          reply_ja: 'おやすみ。ゆっくり休んでね。',
          subtitle_vi: 'Muộn rồi, anh nghỉ ngơi sớm nhé.',
          emotion: 'comforting',
          intensity: 0.65,
          audio_id: null,
        },
      });
    });

    expect(result.current.activeProactiveNotice).toBeNull();
    expect(result.current.dialogueVi).toBe('Muộn rồi, anh nghỉ ngơi sớm nhé.');
    expect(chimeSpy).not.toHaveBeenCalled();
  });

  it('preserves popup banner and gentle chime for reminder trigger_type (PR #99 parity)', async () => {
    const fetchedAudioIds: string[] = [];
    globalThis.fetch = installFetchStub(fetchedAudioIds) as unknown as typeof fetch;
    const chimeSpy = vi
      .spyOn(proactiveChimeModule, 'playGentleReminderChime')
      .mockResolvedValue(undefined);

    const { result } = renderHook(() => useSidecarSession({ enableAudioPlayback: true }));

    await waitFor(() => {
      expect(Pr100FakeWebSocket.instances.length).toBeGreaterThan(0);
    });
    const ws = Pr100FakeWebSocket.instances[Pr100FakeWebSocket.instances.length - 1];

    await act(async () => {
      ws.emitServerEnvelope({
        schema_version: '1.0',
        event_id: 'evt-rem',
        timestamp: '2026-12-27T12:00:00Z',
        conversation_id: 'm0-main-stage-session',
        turn_id: null,
        type: 'proactive.message',
        payload: {
          event_id: 'evt-rem',
          character_id: 'miku_nakano',
          trigger_type: 'reminder',
          reminder_id: 'rem-123',
          reply_ja: 'お水を飲む時間だよ。',
          subtitle_vi: 'Đến giờ uống nước rồi.',
          emotion: 'happy',
          intensity: 0.7,
          audio_id: 'audio-rem-1',
        },
      });
    });

    expect(result.current.activeProactiveNotice).not.toBeNull();
    expect(result.current.activeProactiveNotice?.reminder_id).toBe('rem-123');
    expect(chimeSpy).toHaveBeenCalledTimes(1);
  });

  it('renders subtle unread dot on FloatingLeftDock Trang chủ item only when hasUnreadStageNotice is true', () => {
    const onSelectTab = vi.fn();
    const { rerender } = render(
      <FloatingLeftDock
        activeTab="settings"
        onSelectTab={onSelectTab}
        isOpen={true}
        pinnedMode={true}
        hasUnreadStageNotice={true}
      />,
    );

    expect(screen.getByTestId('dock-stage-unread-dot')).toBeInTheDocument();

    rerender(
      <FloatingLeftDock
        activeTab="stage"
        onSelectTab={onSelectTab}
        isOpen={true}
        pinnedMode={true}
        hasUnreadStageNotice={false}
      />,
    );

    expect(screen.queryByTestId('dock-stage-unread-dot')).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Ký ức' }));
    expect(onSelectTab).toHaveBeenCalledWith('memory');
  });

  it('forwards memory.updated WS event silently without raising a toast', async () => {
    const fetchedAudioIds: string[] = [];
    globalThis.fetch = installFetchStub(fetchedAudioIds) as unknown as typeof fetch;
    const onMemoryUpdated = vi.fn();

    const { result } = renderHook(() =>
      useSidecarSession({ enableAudioPlayback: false, onMemoryUpdated }),
    );

    await waitFor(() => {
      expect(Pr100FakeWebSocket.instances.length).toBeGreaterThan(0);
    });
    const ws = Pr100FakeWebSocket.instances[Pr100FakeWebSocket.instances.length - 1];

    act(() => {
      ws.emitServerEnvelope({
        schema_version: '1.0',
        event_id: 'evt-mem-upd-1',
        timestamp: '2026-12-27T11:10:00Z',
        conversation_id: 'm0-main-stage-session',
        turn_id: null,
        type: 'memory.updated',
        payload: {
          character_id: 'miku_nakano',
          created_count: 1,
        },
      });
    });

    expect(onMemoryUpdated).toHaveBeenCalledWith({
      character_id: 'miku_nakano',
      created_count: 1,
    });
    expect(result.current.toastNotice).toBeNull();
  });

  it('makes clickable FloatingToastBanner navigate on card click without extra buttons, and close button does not navigate', () => {
    const onClick = vi.fn();
    const onDismiss = vi.fn();

    const { container } = render(
      <FloatingToastBanner
        toastId="rem-toast-1"
        variant="success"
        title="Đã tạo nhắc nhở"
        subtitle="Uống nước"
        durationMs={5000}
        onClick={onClick}
        onDismiss={onDismiss}
      />,
    );

    // Only the existing close button (×) should be rendered — no extra action button
    const buttons = container.querySelectorAll('button');
    expect(buttons.length).toBe(1);
    expect(buttons[0]).toHaveAttribute('aria-label', 'Đóng thông báo');

    // Clicking close button calls onDismiss ONLY, NOT onClick
    fireEvent.click(buttons[0]);
    expect(onDismiss).toHaveBeenCalledTimes(1);
    expect(onClick).not.toHaveBeenCalled();

    // Clicking the card itself calls onClick + onDismiss
    const card = screen.getByRole('status');
    expect(card.className).toContain('floating-toast--clickable');
    fireEvent.click(card);
    expect(onClick).toHaveBeenCalledTimes(1);
    expect(onDismiss).toHaveBeenCalledTimes(2);
  });

  it('wires reminder toast click in App to open Cài đặt → Nhắc nhở nhẹ nhàng showing Lời nhắc của bạn', async () => {
    const { App } = await import('../App');
    const fetchedAudioIds: string[] = [];
    globalThis.fetch = installFetchStub(fetchedAudioIds) as unknown as typeof fetch;

    render(<App />);

    await waitFor(() => {
      expect(Pr100FakeWebSocket.instances.length).toBeGreaterThan(0);
    });
    const ws = Pr100FakeWebSocket.instances[Pr100FakeWebSocket.instances.length - 1];

    act(() => {
      ws.emitServerEnvelope({
        schema_version: '1.0',
        event_id: 'evt-rem-create-1',
        timestamp: '2026-12-27T11:15:00Z',
        conversation_id: 'm0-main-stage-session',
        turn_id: 'turn-rem-1',
        type: 'app.action',
        payload: {
          action: 'reminder.create',
          reminder: {
            id: 'rem-r3-1',
            title: 'Đứng dậy vươn vai',
            due_at: '2026-12-27T12:00:00Z',
            repeat_rule: 'none',
            status: 'pending',
          },
        },
      });
    });

    const toastTitle = await screen.findByText('Đã tạo nhắc nhở');
    const toastCard = toastTitle.closest('.floating-toast');
    expect(toastCard).not.toBeNull();
    fireEvent.click(toastCard as Element);

    await waitFor(() => {
      expect(screen.getByText('Lời nhắc của bạn')).toBeInTheDocument();
    });
  });
});
