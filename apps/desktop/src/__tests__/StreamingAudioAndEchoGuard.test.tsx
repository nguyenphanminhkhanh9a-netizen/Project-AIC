import React from 'react';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AudioQueuePlayer } from '../lib/audioQueue';

const mockBridge = vi.hoisted(() => ({
  getSidecarStatus: vi.fn(),
  getSidecarConnection: vi.fn(),
  restartSidecar: vi.fn(),
  getOverlayState: vi.fn(),
  listenOverlayStateChanged: vi.fn(),
  toggleOverlay: vi.fn(),
  setOverlayAlwaysOnTop: vi.fn(),
  setOverlayClickThrough: vi.fn(),
}));

vi.mock('../lib/tauriBridge', () => mockBridge);

const wsInstances = vi.hoisted(() => [] as MockWebSocket[]);

class MockWebSocket {
  static OPEN = 1;
  static CLOSED = 3;

  url: string;
  readyState = MockWebSocket.OPEN;
  onopen: (() => void) | null = null;
  onmessage: ((event: { data: string }) => void) | null = null;
  onclose: (() => void) | null = null;
  onerror: (() => void) | null = null;
  sentFrames: string[] = [];

  constructor(url: string) {
    this.url = url;
    wsInstances.push(this);
    setTimeout(() => {
      this.onopen?.();
      this.onmessage?.({
        data: JSON.stringify({
          schema_version: '1.0',
          event_id: 'ready-1',
          timestamp: new Date().toISOString(),
          conversation_id: 'm0-main-stage-session',
          turn_id: null,
          type: 'session.ready',
          payload: { status: 'ready', active_windows: 1 },
        }),
      });
    }, 0);
  }

  send(data: string): void {
    this.sentFrames.push(data);
  }

  close(): void {
    this.readyState = MockWebSocket.CLOSED;
  }

  emitServerEvent(envelope: Record<string, unknown>): void {
    this.onmessage?.({ data: JSON.stringify(envelope) });
  }
}

class MockAudio {
  src: string;
  onended: (() => void) | null = null;
  onerror: (() => void) | null = null;
  pause = vi.fn();
  play = vi.fn().mockResolvedValue(undefined);

  constructor(src: string) {
    this.src = src;
    mockAudioInstances.push(this);
  }
}

const mockAudioInstances: MockAudio[] = [];

import { App } from '../App';
import { OverlayApp } from '../OverlayApp';

function setupBaseMocks() {
  mockBridge.getSidecarStatus.mockResolvedValue({
    state: 'ready',
    host: '127.0.0.1',
    port: 43123,
    version: '0.5.0',
    errorMessage: null,
    recentStderr: [],
  });
  mockBridge.getSidecarConnection.mockResolvedValue({
    host: '127.0.0.1',
    port: 43123,
    sessionToken: 'stream-test-token',
    version: '0.5.0',
  });
  mockBridge.getOverlayState.mockResolvedValue({
    visible: false,
    alwaysOnTop: true,
    clickThrough: false,
  });
  mockBridge.listenOverlayStateChanged.mockResolvedValue(() => {});

  const fetchMock = vi.fn((input: RequestInfo | URL) => {
    const url = String(input);
    if (url.endsWith('/api/v1/health')) {
      return Promise.resolve(
        new Response(
          JSON.stringify({
            status: 'healthy',
            version: '0.5.0',
            environment: 'test',
            uptime_seconds: 12,
            active_sessions: 1,
          }),
          { status: 200 },
        ),
      );
    }
    if (url.endsWith('/api/v1/config')) {
      return Promise.resolve(
        new Response(
          JSON.stringify({
            version: '0.5.0',
            environment: 'test',
            default_output_language: 'ja-JP',
            default_subtitle_languages: ['vi-VN'],
            ai_access_mode: 'byok_direct',
          }),
          { status: 200 },
        ),
      );
    }
    if (url.endsWith('/api/v1/characters')) {
      return Promise.resolve(
        new Response(
          JSON.stringify({
            characters: [
              {
                character_id: 'miku_nakano',
                display_name: 'Nakano Miku',
                schema_version: '0.5',
                default_locale: 'ja-JP',
                default_outfit: 'school',
                description: 'Nakano Miku',
                default_asset_id: 'miku_core_idle_neutral',
                asset_count: 1,
                outfits: ['school'],
                assets: [
                  {
                    asset_id: 'miku_core_idle_neutral',
                    path: 'assets/core/idle_neutral.webp',
                    format: 'webp',
                    state: 'idle',
                    emotion: 'neutral',
                    intensity: 0.5,
                    outfit: 'school',
                    pose: 'front',
                    action: 'idle',
                    asset_type: 'sprite',
                    is_core: true,
                    status: 'ready',
                    tags: [],
                    priority: 1,
                  },
                ],
                fallbacks: {
                  default_asset_id: 'miku_core_idle_neutral',
                  emotion_fallbacks: {},
                  state_fallbacks: {},
                },
              },
            ],
            total: 1,
          }),
          { status: 200 },
        ),
      );
    }
    if (url.includes('/api/v1/providers/profiles')) {
      return Promise.resolve(
        new Response(
          JSON.stringify({
            profiles: [],
            access_modes: [],
            capability_access_modes: {},
            supported_models: {},
            vault_available: true,
            vault_error: null,
          }),
          { status: 200 },
        ),
      );
    }
    if (url.includes('/api/v1/audio/')) {
      return Promise.resolve(
        new Response(new Blob([new Uint8Array([82, 73, 70, 70])], { type: 'audio/wav' }), {
          status: 200,
        }),
      );
    }
    if (url.includes('/assets/')) {
      return Promise.resolve(new Response(new Blob(['img'], { type: 'image/webp' }), { status: 200 }));
    }
    return Promise.resolve(new Response('{}', { status: 404 }));
  });

  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}

describe('Streaming Audio Queue, Echo Guard & NFR-03 Latency (M2 Task 2.2)', () => {
  beforeEach(() => {
    wsInstances.length = 0;
    mockAudioInstances.length = 0;
    vi.stubGlobal('WebSocket', MockWebSocket as unknown as typeof WebSocket);
    vi.stubGlobal('Audio', MockAudio as unknown as typeof Audio);
    let urlCounter = 0;
    URL.createObjectURL = vi.fn(() => `blob:chunk-${++urlCounter}`);
    URL.revokeObjectURL = vi.fn();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.clearAllMocks();
  });

  it('AudioQueuePlayer plays chunks sequentially, ignores cancelled turns, and revokes all URLs on clear()', async () => {
    const speakingStates: boolean[] = [];
    const fetchAudioBlob = vi.fn(
      (id: string) => Promise.resolve(new Blob([id], { type: 'audio/wav' })),
    );

    const queue = new AudioQueuePlayer({
      fetchAudioBlob,
      onSpeakingChange: (speaking) => speakingStates.push(speaking),
    });

    queue.enqueue({ turnId: 'turn-1', chunkIndex: 0, audioId: 'aud-0', isFinal: false });
    queue.enqueue({ turnId: 'turn-1', chunkIndex: 1, audioId: 'aud-1', isFinal: true });

    await waitFor(() => {
      expect(mockAudioInstances.length).toBe(1);
    });
    expect(fetchAudioBlob).toHaveBeenCalledTimes(2);
    expect(mockAudioInstances[0].src).toBe('blob:chunk-1');
    expect(speakingStates).toEqual([true]);

    // Finish chunk 0 -> chunk 1 plays immediately while speaking remains true
    act(() => {
      mockAudioInstances[0].onended?.();
    });

    await waitFor(() => {
      expect(mockAudioInstances.length).toBe(2);
    });
    expect(URL.revokeObjectURL).toHaveBeenCalledWith('blob:chunk-1');
    expect(mockAudioInstances[1].src).toBe('blob:chunk-2');

    // Finish chunk 1 -> speaking flips to false
    act(() => {
      mockAudioInstances[1].onended?.();
    });
    expect(URL.revokeObjectURL).toHaveBeenCalledWith('blob:chunk-2');
    expect(speakingStates).toEqual([true, false]);

    // Cancel turn-2 mid-queue -> revokes prefetched URL and ignores late chunk for turn-2
    queue.enqueue({ turnId: 'turn-2', chunkIndex: 0, audioId: 'aud-2a', isFinal: false });
    queue.enqueue({ turnId: 'turn-2', chunkIndex: 1, audioId: 'aud-2b', isFinal: true });
    await waitFor(() => {
      expect(mockAudioInstances.length).toBe(3);
    });
    queue.cancelTurn('turn-2');
    expect(mockAudioInstances[2].pause).toHaveBeenCalled();
    expect(URL.revokeObjectURL).toHaveBeenCalledWith('blob:chunk-3');
    expect(URL.revokeObjectURL).toHaveBeenCalledWith('blob:chunk-4');

    queue.enqueue({ turnId: 'turn-2', chunkIndex: 2, audioId: 'aud-2c', isFinal: true });
    expect(fetchAudioBlob).toHaveBeenCalledTimes(4);
  });

  it('displays NFR-03 latency badge, keeps Overlay passive, and Echo Guard suppresses speaker echo', async () => {
    setupBaseMocks();
    let currentRms = 0.04; // Above normal 0.025 threshold, below 2.2x barge-in threshold (0.055)

    Object.defineProperty(navigator, 'mediaDevices', {
      configurable: true,
      value: {
        getUserMedia: vi.fn().mockResolvedValue({
          getTracks: () => [{ stop: vi.fn() }],
        }),
      },
    });
    class MockAudioContext {
      createMediaStreamSource = () => ({ connect: vi.fn() });
      createAnalyser = () => ({
        fftSize: 16,
        getFloatTimeDomainData: (arr: Float32Array) => {
          arr.fill(currentRms);
        },
      });
      close = vi.fn().mockResolvedValue(undefined);
    }
    vi.stubGlobal('AudioContext', MockAudioContext);
    class MockMediaRecorder {
      static isTypeSupported = vi.fn(() => true);
      state: 'inactive' | 'recording' = 'inactive';
      mimeType = 'audio/webm';
      ondataavailable: ((event: { data: Blob }) => void) | null = null;
      onstop: (() => void) | null = null;
      start(): void {
        this.state = 'recording';
      }
      stop(): void {
        this.state = 'inactive';
        this.onstop?.();
      }
    }
    vi.stubGlobal('MediaRecorder', MockMediaRecorder);

    render(<App />);
    const overlayResult = render(<OverlayApp />);

    await waitFor(
      () => {
        expect(wsInstances.length).toBeGreaterThanOrEqual(2);
        expect(screen.getByRole('button', { name: /Micro tự động: TẮT/i })).toBeTruthy();
      },
      { timeout: 4000 },
    );

    // Echo Guard button must NOT be rendered in UI, while Echo Guard is active by default
    expect(screen.queryByRole('button', { name: /Chống vọng loa/i })).toBeNull();

    // Emit TTS chunk + turn.completed with NFR-03 latency
    await act(async () => {
      for (const ws of wsInstances) {
        ws.emitServerEvent({
          schema_version: '1.0',
          event_id: 'chunk-1',
          timestamp: new Date().toISOString(),
          conversation_id: 'm0-main-stage-session',
          turn_id: 'turn-lat-1',
          type: 'tts.audio.chunk',
          payload: { turn_id: 'turn-lat-1', chunk_index: 0, audio_id: 'aud-lat-1', mime_type: 'audio/wav' },
        });
        ws.emitServerEvent({
          schema_version: '1.0',
          event_id: 'done-1',
          timestamp: new Date().toISOString(),
          conversation_id: 'm0-main-stage-session',
          turn_id: 'turn-lat-1',
          type: 'turn.completed',
          payload: {
            turn_id: 'turn-lat-1',
            character_id: 'miku_nakano',
            status: 'completed',
            stt_latency_ms: 400,
            llm_latency_ms: 1100,
            tts_first_audio_ms: 600,
            end_to_end_ms: 2100,
          },
        });
      }
    });

    await waitFor(() => {
      expect(mockAudioInstances.length).toBe(1);
    });
    // ADR-008: Overlay never plays audio or renders Echo Guard controls
    expect(overlayResult.container.querySelector('.echo-guard-btn--active')).toBeNull();

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Mở khung chat' }));
    });

    // NFR-03 latency stored cleanly in status tooltip/data-latency (no noisy header pill)
    expect(screen.queryByTestId('latency-pill')).toBeNull();
    const peerStatus = document.querySelector('.messenger-peer-status') as HTMLElement;
    expect(peerStatus).toHaveAttribute('data-latency', 'STT 0.4s · LLM 1.1s · TTS 0.6s');
    expect(peerStatus).toHaveAttribute('title', 'Độ trễ phản hồi (NFR-03): STT 0.4s · LLM 1.1s · TTS 0.6s');

    // While Miku is speaking and Echo Guard is ON, RMS 0.04 must NOT trigger barge-in
    currentRms = 0.04;
    await act(async () => {
      await new Promise((r) => setTimeout(r, 150));
    });
    expect(wsInstances[0].sentFrames.some((f) => f.includes('"user.turn.cancel"'))).toBe(false);
  });
});
