import { act, render, renderHook, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AddressingSetupModal } from '../components/AddressingSetupModal';
import { useSidecarSession } from '../hooks/useSidecarSession';
import * as proactiveChimeModule from '../lib/proactiveChime';
import { playGentleReminderChime } from '../lib/proactiveChime';
import * as tauriBridge from '../lib/tauriBridge';

class Pr99FakeWebSocket {
  static OPEN = 1;
  static instances: Pr99FakeWebSocket[] = [];

  readonly url: string;
  readyState = Pr99FakeWebSocket.OPEN;
  onopen: ((ev: Event) => void) | null = null;
  onmessage: ((ev: MessageEvent) => void) | null = null;
  onclose: ((ev: CloseEvent) => void) | null = null;
  onerror: ((ev: Event) => void) | null = null;

  constructor(url: string) {
    this.url = url;
    Pr99FakeWebSocket.instances.push(this);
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

class Pr99FakeAudio {
  static instances: Pr99FakeAudio[] = [];

  src: string;
  volume = 1;
  onended: (() => void) | null = null;
  onerror: (() => void) | null = null;
  play = vi.fn().mockResolvedValue(undefined);
  pause = vi.fn();

  constructor(src = '') {
    this.src = src;
    Pr99FakeAudio.instances.push(this);
  }
}

function installSidecarFetchStub(fetchedAudioIds: string[]) {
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
              ],
            },
          ],
        }),
        { status: 200 },
      );
    }
    if (path.startsWith('/api/v1/conversations/') && path.endsWith('/messages')) {
      return new Response(JSON.stringify({ detail: { error: 'conversation_not_found' } }), {
        status: 404,
      });
    }
    if (path === '/api/v1/conversations') {
      return new Response(JSON.stringify({ conversations: [], total: 0 }), { status: 200 });
    }
    return new Response(new Blob([new Uint8Array([1, 2, 3])]), { status: 200 });
  });
}

describe('PR #99 — Gentle Reminder Chime & Name Placeholder Cleanup', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('playGentleReminderChime returns gracefully when AudioContext is unavailable', async () => {
    const origAudioCtx = (window as unknown as { AudioContext?: unknown }).AudioContext;
    (window as unknown as { AudioContext?: unknown }).AudioContext = undefined;
    try {
      await expect(playGentleReminderChime()).resolves.toBeUndefined();
    } finally {
      (window as unknown as { AudioContext?: unknown }).AudioContext = origAudioCtx;
    }
  });

  it('playGentleReminderChime creates oscillators and closes AudioContext in finally', async () => {
    const closeSpy = vi.fn().mockResolvedValue(undefined);
    const stopSpy = vi.fn();
    const startSpy = vi.fn();
    const disconnectSpy = vi.fn();

    class FakeAudioContext {
      state = 'running';
      currentTime = 0;
      destination = {};
      resume = vi.fn().mockResolvedValue(undefined);
      close = closeSpy;
      createGain() {
        return {
          gain: {
            setValueAtTime: vi.fn(),
            linearRampToValueAtTime: vi.fn(),
            exponentialRampToValueAtTime: vi.fn(),
          },
          connect: vi.fn(),
          disconnect: disconnectSpy,
        };
      }
      createOscillator() {
        return {
          type: 'sine',
          frequency: { setValueAtTime: vi.fn() },
          connect: vi.fn(),
          disconnect: disconnectSpy,
          start: startSpy,
          stop: stopSpy,
        };
      }
    }

    (window as unknown as { AudioContext?: unknown }).AudioContext = FakeAudioContext;
    try {
      const promise = playGentleReminderChime();
      await act(async () => {
        await vi.advanceTimersByTimeAsync(300);
      });
      await promise;
      expect(startSpy).toHaveBeenCalledTimes(2);
      expect(stopSpy).toHaveBeenCalledTimes(2);
      expect(closeSpy).toHaveBeenCalledTimes(1);
    } finally {
      (window as unknown as { AudioContext?: unknown }).AudioContext = undefined;
    }
  });

  it('playGentleReminderChime aborts immediately when signal is aborted', async () => {
    const closeSpy = vi.fn().mockResolvedValue(undefined);
    const controller = new AbortController();
    class FakeAudioContext {
      state = 'running';
      currentTime = 0;
      destination = {};
      resume = vi.fn().mockResolvedValue(undefined);
      close = closeSpy;
      createGain() {
        return {
          gain: {
            setValueAtTime: vi.fn(),
            linearRampToValueAtTime: vi.fn(),
            exponentialRampToValueAtTime: vi.fn(),
          },
          connect: vi.fn(),
          disconnect: vi.fn(),
        };
      }
      createOscillator() {
        return {
          type: 'sine',
          frequency: { setValueAtTime: vi.fn() },
          connect: vi.fn(),
          disconnect: vi.fn(),
          start: vi.fn(),
          stop: vi.fn(),
        };
      }
    }
    (window as unknown as { AudioContext?: unknown }).AudioContext = FakeAudioContext;
    try {
      const p = playGentleReminderChime({ signal: controller.signal });
      controller.abort();
      await p;
      expect(closeSpy).toHaveBeenCalledTimes(1);
    } finally {
      (window as unknown as { AudioContext?: unknown }).AudioContext = undefined;
    }
  });

  it('AddressingSetupModal uses neutral placeholder "Nhập tên của bạn"', () => {
    render(
      <AddressingSetupModal
        shortName="Miku"
        profile={{
          user_name: '',
          user_pronoun: 'cậu',
          assistant_pronoun: 'mình',
          ja_honorific: 'auto',
          has_configured: false,
        }}
        onSave={vi.fn().mockResolvedValue(true)}
        onDismiss={vi.fn()}
      />,
    );
    const nameInput = screen.getByLabelText('Tên của bạn (tùy chọn)');
    expect(nameInput).toHaveAttribute('placeholder', 'Nhập tên của bạn');
  });
});

describe('PR #99 — Proactive Audio Playback & Single-Owner Invariants', () => {
  let fetchedAudioIds: string[];

  beforeEach(() => {
    fetchedAudioIds = [];
    Pr99FakeWebSocket.instances = [];
    Pr99FakeAudio.instances = [];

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
      sessionToken: 'pr99-test-token',
      version: '0.5.0',
    });

    vi.stubGlobal('WebSocket', Pr99FakeWebSocket as unknown as typeof WebSocket);
    vi.stubGlobal('Audio', Pr99FakeAudio as unknown as typeof Audio);
    vi.stubGlobal('fetch', installSidecarFetchStub(fetchedAudioIds));
    URL.createObjectURL = vi.fn(() => 'blob:pr99-audio');
    URL.revokeObjectURL = vi.fn();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('plays chime then fetches proactive audio_id on Main Window, stays silent when muted or on Overlay', async () => {
    const chimeSpy = vi
      .spyOn(proactiveChimeModule, 'playGentleReminderChime')
      .mockResolvedValue(undefined);

    const mainHook = renderHook(() => useSidecarSession({ enableAudioPlayback: true }));
    await waitFor(() => {
      expect(Pr99FakeWebSocket.instances).toHaveLength(1);
    });
    const mainWs = Pr99FakeWebSocket.instances[0];

    act(() => {
      mainWs.emitServerEnvelope({
        schema_version: '1.0',
        event_id: 'evt-pro-audio-1',
        timestamp: '2026-12-27T10:05:00Z',
        conversation_id: 'm0-main-stage-session',
        turn_id: null,
        type: 'proactive.message',
        payload: {
          event_id: 'pro-1',
          character_id: 'miku_nakano',
          trigger_type: 'reminder',
          reminder_id: 'rem-1',
          reply_ja: 'ねえ、お水を飲む時間だよ。',
          subtitle_vi: 'Đến giờ uống nước rồi.',
          emotion: 'happy',
          intensity: 0.65,
          audio_id: 'aud-pro-1',
        },
      });
    });

    await waitFor(() => {
      expect(chimeSpy).toHaveBeenCalledTimes(1);
    });
    await waitFor(() => {
      expect(fetchedAudioIds).toContain('aud-pro-1');
    });

    // Finish playback cleanly, then mute and confirm zero chime / zero fetch
    act(() => {
      Pr99FakeAudio.instances.forEach((a) => a.onended?.());
    });
    act(() => {
      mainHook.result.current.toggleMute();
    });
    chimeSpy.mockClear();
    fetchedAudioIds.length = 0;

    act(() => {
      mainWs.emitServerEnvelope({
        schema_version: '1.0',
        event_id: 'evt-pro-audio-muted',
        timestamp: '2026-12-27T10:06:00Z',
        conversation_id: 'm0-main-stage-session',
        turn_id: null,
        type: 'proactive.message',
        payload: {
          event_id: 'pro-muted',
          character_id: 'miku_nakano',
          trigger_type: 'reminder',
          reminder_id: 'rem-2',
          reply_ja: 'ねえ、お水を飲む時間だよ。',
          subtitle_vi: 'Đến giờ uống nước rồi (im lặng).',
          emotion: 'happy',
          intensity: 0.65,
          audio_id: 'aud-pro-muted',
        },
      });
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 420));
    });
    expect(chimeSpy).not.toHaveBeenCalled();
    expect(fetchedAudioIds).not.toContain('aud-pro-muted');

    // Overlay (enableAudioPlayback: false) must remain completely silent
    const beforeOverlayCount = Pr99FakeWebSocket.instances.length;
    renderHook(() => useSidecarSession({ enableAudioPlayback: false }));
    await waitFor(() => {
      expect(Pr99FakeWebSocket.instances.length).toBeGreaterThan(beforeOverlayCount);
    });
    const overlayWs = Pr99FakeWebSocket.instances[Pr99FakeWebSocket.instances.length - 1];
    act(() => {
      overlayWs.emitServerEnvelope({
        schema_version: '1.0',
        event_id: 'evt-pro-overlay',
        timestamp: '2026-12-27T10:07:00Z',
        conversation_id: 'm0-main-stage-session',
        turn_id: null,
        type: 'proactive.message',
        payload: {
          event_id: 'pro-overlay',
          character_id: 'miku_nakano',
          trigger_type: 'reminder',
          reminder_id: 'rem-3',
          reply_ja: 'ねえ、お水を飲む時間だよ。',
          subtitle_vi: 'Overlay im lặng.',
          emotion: 'happy',
          intensity: 0.65,
          audio_id: 'aud-pro-overlay',
        },
      });
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 420));
    });
    expect(chimeSpy).not.toHaveBeenCalled();
    expect(fetchedAudioIds).not.toContain('aud-pro-overlay');
  });

  it('queues proactive.message audio while a turn is speaking and plays only after drain', async () => {
    const chimeSpy = vi
      .spyOn(proactiveChimeModule, 'playGentleReminderChime')
      .mockResolvedValue(undefined);

    renderHook(() => useSidecarSession({ enableAudioPlayback: true }));
    await waitFor(() => {
      expect(Pr99FakeWebSocket.instances).toHaveLength(1);
    });
    const ws = Pr99FakeWebSocket.instances[0];

    // Start speaking a normal turn audio chunk
    act(() => {
      ws.emitServerEnvelope({
        schema_version: '1.0',
        event_id: 'evt-tts-1',
        timestamp: '2026-12-27T10:10:00Z',
        conversation_id: 'm0-main-stage-session',
        turn_id: 'turn-active-1',
        type: 'tts.audio.chunk',
        payload: {
          turn_id: 'turn-active-1',
          chunk_index: 0,
          audio_id: 'aud-turn-1',
          is_final: true,
        },
      });
    });

    await waitFor(() => {
      expect(Pr99FakeAudio.instances).toHaveLength(1);
    });

    // Incoming proactive reminder arrives while turn-active-1 is still speaking
    act(() => {
      ws.emitServerEnvelope({
        schema_version: '1.0',
        event_id: 'evt-pro-queued',
        timestamp: '2026-12-27T10:10:01Z',
        conversation_id: 'm0-main-stage-session',
        turn_id: null,
        type: 'proactive.message',
        payload: {
          event_id: 'pro-queued',
          character_id: 'miku_nakano',
          trigger_type: 'reminder',
          reminder_id: 'rem-q',
          reply_ja: 'ねえ、少し休憩しよう？',
          subtitle_vi: 'Nghỉ một chút nhé.',
          emotion: 'comforting',
          intensity: 0.65,
          audio_id: 'aud-pro-queued',
        },
      });
    });

    // Must NOT chime or fetch proactive audio while turn audio is speaking
    expect(chimeSpy).not.toHaveBeenCalled();
    expect(fetchedAudioIds).not.toContain('aud-pro-queued');

    // Drain active turn audio -> queued proactive chime + audio must trigger
    act(() => {
      Pr99FakeAudio.instances[0].onended?.();
    });

    await waitFor(() => {
      expect(chimeSpy).toHaveBeenCalledTimes(1);
    });
    await waitFor(() => {
      expect(fetchedAudioIds).toContain('aud-pro-queued');
    });
  });
});
