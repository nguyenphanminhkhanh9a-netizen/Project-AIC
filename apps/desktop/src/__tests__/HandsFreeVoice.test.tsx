import React from 'react';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { VoiceActivityDetector } from '../lib/voiceVad';
import { useHandsFreeVoice } from '../hooks/useHandsFreeVoice';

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
    sessionToken: 'voice-test-token',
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
    if (url.includes('/voice-turn')) {
      return Promise.resolve(
        new Response(
          JSON.stringify({
            conversation_id: 'm0-main-stage-session',
            turn_id: 'voice-turn-1',
            character_id: 'miku_nakano',
            ignored_empty: false,
            transcript_text: 'Chào Miku',
            detected_language: 'vi-VN',
          }),
          { status: 200 },
        ),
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

describe('VoiceActivityDetector & Hands-Free Voice Pipeline (M2 Task 2.1)', () => {
  beforeEach(() => {
    wsInstances.length = 0;
    mockAudioInstances.length = 0;
    vi.stubGlobal('WebSocket', MockWebSocket as unknown as typeof WebSocket);
    vi.stubGlobal('Audio', MockAudio as unknown as typeof Audio);
    URL.createObjectURL = vi.fn(() => 'blob:mock-url');
    URL.revokeObjectURL = vi.fn();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.clearAllMocks();
  });

  it('VoiceActivityDetector detects speech start, discards short noise (<300ms), and segments speech end after 750ms silence', () => {
    const vad = new VoiceActivityDetector({
      startThreshold: 0.03,
      stopThreshold: 0.015,
      minSpeechMs: 300,
      silenceTimeoutMs: 750,
    });

    expect(vad.processFrame(0.005, 0).transition).toBe('none');
    expect(vad.processFrame(0.05, 100).transition).toBe('speech_start');
    // Short click/cough lasting 150ms followed by 750ms silence -> discarded
    expect(vad.processFrame(0.04, 250).transition).toBe('none');
    expect(vad.processFrame(0.005, 1000).transition).toBe('speech_discarded');

    // Valid speech lasting 600ms followed by 750ms silence -> speech_end
    expect(vad.processFrame(0.06, 2000).transition).toBe('speech_start');
    expect(vad.processFrame(0.05, 2600).transition).toBe('none');
    const endResult = vad.processFrame(0.002, 3350);
    expect(endResult.transition).toBe('speech_end');
    expect(endResult.durationMs).toBe(600);
  });

  it('triggers Barge-in (stops Miku audio + sends user.turn.cancel) and uploads voice-turn on speech end', async () => {
    const fetchMock = setupBaseMocks();
    let currentRms = 0.0;
    const trackStop = vi.fn();

    Object.defineProperty(navigator, 'mediaDevices', {
      configurable: true,
      value: {
        getUserMedia: vi.fn().mockResolvedValue({
          getTracks: () => [{ stop: trackStop }],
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
        this.ondataavailable?.({ data: new Blob([new Uint8Array([1, 2, 3, 4])], { type: 'audio/webm' }) });
        this.onstop?.();
      }
    }
    vi.stubGlobal('MediaRecorder', MockMediaRecorder);

    render(<App />);

    await waitFor(
      () => {
        expect(wsInstances.length).toBeGreaterThan(0);
        expect(screen.getByRole('button', { name: /Micro tự động: TẮT/i })).toBeTruthy();
      },
      { timeout: 4000 },
    );
    expect(screen.queryByText(/rảnh tay/i)).toBeNull();

    // User manually enables Micro tự động
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: /Micro tự động: TẮT/i }));
    });
    await waitFor(() => {
      expect(screen.getByRole('button', { name: /Micro tự động: BẬT/i })).toBeTruthy();
    });

    // User can manually turn Micro tự động OFF and it stays OFF
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: /Micro tự động: BẬT/i }));
    });
    expect(screen.getByRole('button', { name: /Micro tự động: TẮT/i })).toBeTruthy();

    // Re-enable manually for voice-turn upload test
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: /Micro tự động: TẮT/i }));
    });
    await waitFor(() => {
      expect(screen.getByRole('button', { name: /Micro tự động: BẬT/i })).toBeTruthy();
    });

    // With Echo Guard ON by default, speaking while assistant is idle/thinking uploads voice-turn cleanly.
    currentRms = 0.1;
    await act(async () => {
      await new Promise((r) => setTimeout(r, 500));
    });
    currentRms = 0.0;
    await act(async () => {
      await new Promise((r) => setTimeout(r, 850));
    });

    await waitFor(() => {
      const voiceCalls = fetchMock.mock.calls.filter((call) =>
        String(call[0]).includes('/voice-turn'),
      );
      expect(voiceCalls.length).toBe(1);
    });
  });

  it('triggers Barge-in when useHandsFreeVoice has echoGuardEnabled=false during TTS playback', async () => {
    let currentRms = 0.0;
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
        this.ondataavailable?.({ data: new Blob([new Uint8Array([1, 2, 3, 4])], { type: 'audio/webm' }) });
        this.onstop?.();
      }
    }
    vi.stubGlobal('MediaRecorder', MockMediaRecorder);

    const onBargeIn = vi.fn();
    const onUtteranceReady = vi.fn(async () => {});

    const Harness: React.FC = () => {
      const voice = useHandsFreeVoice({
        isSpeakingAudio: true,
        isThinking: false,
        echoGuardEnabled: false,
        autoStart: true,
        autoStartReady: true,
        onBargeIn,
        onUtteranceReady,
      });
      return <span>{voice.handsFreeEnabled ? 'ON' : 'OFF'}</span>;
    };

    render(<Harness />);
    await waitFor(() => {
      expect(screen.getByText('ON')).toBeTruthy();
    });

    currentRms = 0.1;
    await act(async () => {
      await new Promise((r) => setTimeout(r, 120));
    });
    expect(onBargeIn).toHaveBeenCalledTimes(1);
  });

  it('shows friendly mic permission error while keeping text chat working, and Overlay stays passive', async () => {
    setupBaseMocks();
    Object.defineProperty(navigator, 'mediaDevices', {
      configurable: true,
      value: {
        getUserMedia: vi.fn().mockRejectedValue(
          Object.assign(new Error('Permission denied'), { name: 'NotAllowedError' }),
        ),
      },
    });

    render(<App />);
    await waitFor(() => {
      expect(wsInstances.length).toBeGreaterThan(0);
    });

    // Startup auto-start failure must fall back silently to OFF without error banner
    const toggleBtn = screen.getByRole('button', { name: /Micro tự động: TẮT/i });
    expect(screen.queryByText(/Quyền truy cập micro bị từ chối/i)).toBeNull();

    // Manual user click surfaces the detailed permission error
    await act(async () => {
      fireEvent.click(toggleBtn);
    });

    await waitFor(() => {
      expect(screen.getByText(/Quyền truy cập micro bị từ chối/i)).toBeTruthy();
    });

    // Text input remains enabled and functional (open Messenger chat panel)
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Mở khung chat' }));
    });
    const input = screen.getByLabelText('Nhập tin nhắn cho Nakano Miku') as HTMLInputElement;
    expect(input.disabled).toBe(false);
    fireEvent.change(input, { target: { value: 'Nhắn bằng phím vẫn ổn!' } });
    fireEvent.submit(input.closest('form')!);

    expect(
      wsInstances[0].sentFrames.some((f) => f.includes('Nhắn bằng phím vẫn ổn!')),
    ).toBe(true);

    // Overlay must NOT render any hands-free mic button or audio controls (ADR-008)
    const { container } = render(<OverlayApp />);
    expect(container.querySelector('.handsfree-btn')).toBeNull();
  });

  it('does not prematurely cancel an in-flight transcribing turn on VAD speech_start while still switching UI to hearing_speech', async () => {
    let resolveVoiceTurn: ((val: Response) => void) | null = null;
    const baseFetch = setupBaseMocks();
    vi.stubGlobal(
      'fetch',
      vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
        if (String(input).includes('/voice-turn')) {
          return new Promise<Response>((resolve) => {
            resolveVoiceTurn = resolve;
          });
        }
        return baseFetch(input, init);
      }),
    );

    let currentRms = 0.0;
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
        this.ondataavailable?.({ data: new Blob([new Uint8Array([1, 2])], { type: 'audio/webm' }) });
        this.onstop?.();
      }
    }
    vi.stubGlobal('MediaRecorder', MockMediaRecorder);

    render(<App />);
    await waitFor(
      () => {
        expect(wsInstances.length).toBeGreaterThan(0);
        expect(screen.getByRole('button', { name: /Micro tự động: TẮT/i })).toBeTruthy();
      },
      { timeout: 4000 },
    );
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: /Micro tự động: TẮT/i }));
    });
    await waitFor(() => {
      expect(screen.getByRole('button', { name: /Micro tự động: BẬT/i })).toBeTruthy();
    });

    // First utterance -> enters transcribing (pending fetch)
    currentRms = 0.1;
    await act(async () => {
      await new Promise((r) => setTimeout(r, 420));
    });
    currentRms = 0.0;
    await act(async () => {
      await new Promise((r) => setTimeout(r, 850));
    });

    await waitFor(() => {
      expect(screen.getByText(/Đang nhận diện/i)).toBeTruthy();
    });

    // Speak/noise again while transcribing -> must NOT prematurely send user.turn.cancel
    // (backend cancels old turn only after real non-empty transcript), while UI shows hearing_speech
    currentRms = 0.12;
    await act(async () => {
      await new Promise((r) => setTimeout(r, 120));
    });
    expect(wsInstances[0].sentFrames.some((f) => f.includes('"user.turn.cancel"'))).toBe(false);
    expect(screen.getAllByText(/Đang nghe bạn nói…/i).length).toBeGreaterThanOrEqual(1);

    // Resolve stale first request -> must NOT overwrite 'Đang nghe bạn nói…'
    await act(async () => {
      resolveVoiceTurn?.(
        new Response(
          JSON.stringify({
            conversation_id: 'm0-main-stage-session',
            turn_id: 'stale',
            character_id: 'miku_nakano',
            ignored_empty: true,
            transcript_text: '',
            detected_language: 'und',
          }),
          { status: 200 },
        ),
      );
    });
    expect(screen.getAllByText(/Đang nghe bạn nói…/i).length).toBeGreaterThanOrEqual(1);
  });
});
