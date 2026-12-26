import { act, renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useHandsFreeVoice } from '../hooks/useHandsFreeVoice';
import type {
  NativeVoiceFramePayload,
  NativeVoiceStatus,
  SidecarConnectionInfo,
} from '../lib/types';

const mockBridge = vi.hoisted(() => ({
  isTauriRuntime: vi.fn(() => true),
  startNativeVoiceCapture: vi.fn<(aecEnabled: boolean) => Promise<NativeVoiceStatus>>(),
  stopNativeVoiceCapture: vi.fn<() => Promise<void>>(),
  setNativeVoiceAecEnabled: vi.fn<(enabled: boolean) => Promise<NativeVoiceStatus>>(),
  getNativeVoiceStatus: vi.fn<() => Promise<NativeVoiceStatus>>(),
  listenNativeVoiceFrame: vi.fn<
    (handler: (frame: NativeVoiceFramePayload) => void) => Promise<() => void>
  >(),
}));

vi.mock('../lib/tauriBridge', () => mockBridge);

class MockWebSocket {
  static OPEN = 1;
  static instances: MockWebSocket[] = [];

  url: string;
  readyState = 0;
  bufferedAmount = 0;
  sent: Array<string | Uint8Array> = [];
  onopen: (() => void) | null = null;
  onmessage: ((event: MessageEvent<unknown>) => void) | null = null;
  onerror: (() => void) | null = null;
  onclose: (() => void) | null = null;

  constructor(url: string) {
    this.url = url;
    MockWebSocket.instances.push(this);
    queueMicrotask(() => {
      this.readyState = MockWebSocket.OPEN;
      this.onopen?.();
    });
  }

  send(data: string | Uint8Array) {
    this.sent.push(data);
    if (typeof data === 'string') {
      try {
        const parsed = JSON.parse(data) as { type?: string };
        if (parsed.type === 'auth') {
          queueMicrotask(() => {
            this.emitJson({
              type: 'voice_stream.ready',
              sample_rate: 16000,
              frame_samples: 512,
            });
          });
        }
      } catch {
        // Ignore
      }
    }
  }

  emitJson(payload: unknown) {
    this.onmessage?.({ data: JSON.stringify(payload) } as MessageEvent<unknown>);
  }

  close() {
    this.readyState = 3;
    this.onclose?.();
  }
}

const CONNECTION: SidecarConnectionInfo = {
  host: '127.0.0.1',
  port: 8765,
  sessionToken: 'pr95-tok',
  baseUrl: 'http://127.0.0.1:8765',
};

const RUNNING_STATUS: NativeVoiceStatus = {
  supported: true,
  running: true,
  aecEnabled: true,
  loopbackActive: true,
  sampleRate: 16000,
  frameSamples: 512,
  captureDeviceName: 'Microphone Array (Realtek)',
  errorMessage: null,
};

describe('PR #95 Native WASAPI + sonora AEC3 + Live Silero VAD pipeline', () => {
  let frameHandler: ((frame: NativeVoiceFramePayload) => void) | null = null;
  let unlistenSpy: ReturnType<typeof vi.fn>;
  let getUserMediaSpy: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    MockWebSocket.instances.length = 0;
    frameHandler = null;
    unlistenSpy = vi.fn();
    getUserMediaSpy = vi.fn(async () => {
      throw new Error('getUserMedia should not be called in native mode');
    });

    mockBridge.isTauriRuntime.mockReturnValue(true);
    mockBridge.startNativeVoiceCapture.mockResolvedValue(RUNNING_STATUS);
    mockBridge.stopNativeVoiceCapture.mockResolvedValue(undefined);
    mockBridge.setNativeVoiceAecEnabled.mockImplementation(async (enabled) => ({
      ...RUNNING_STATUS,
      aecEnabled: enabled,
      loopbackActive: enabled,
    }));
    mockBridge.listenNativeVoiceFrame.mockImplementation(async (handler) => {
      frameHandler = handler;
      return unlistenSpy;
    });

    vi.stubGlobal('WebSocket', MockWebSocket);
    Object.defineProperty(globalThis.navigator, 'mediaDevices', {
      configurable: true,
      value: { getUserMedia: getUserMediaSpy },
    });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.clearAllMocks();
  });

  it('activates native capture + voice-stream WS, forwards PCM16 frames, and dispatches utterance WAV', async () => {
    const onUtteranceReady = vi.fn(async () => {});
    const onUserSpeechActiveChange = vi.fn();

    const { result } = renderHook(() =>
      useHandsFreeVoice({
        isSpeakingAudio: false,
        isThinking: false,
        effectiveOutputRoute: 'speaker',
        smartBargeInEnabled: true,
        sidecarConnection: CONNECTION,
        onBargeIn: vi.fn(),
        onUtteranceReady,
        onUserSpeechActiveChange,
      }),
    );

    await act(async () => {
      await result.current.toggleHandsFree();
    });

    expect(mockBridge.startNativeVoiceCapture).toHaveBeenCalledWith(true);
    expect(getUserMediaSpy).not.toHaveBeenCalled();
    expect(result.current.handsFreeEnabled).toBe(true);
    expect(result.current.voiceState).toBe('listening');

    const ws = MockWebSocket.instances[0];
    expect(ws.url).toBe('ws://127.0.0.1:8765/api/v1/ws/voice-stream');
    expect(frameHandler).not.toBeNull();

    // Forward one native frame -> sent as binary Uint8Array
    act(() => {
      frameHandler?.({
        seq: 1,
        pcm16B64: window.btoa('ABCD'),
        rms: 0.05,
        aecActive: true,
        loopbackActive: true,
      });
    });
    expect(ws.sent.some((item) => item instanceof Uint8Array && item.length === 4)).toBe(true);

    // speech_start -> hearing_speech + userSpeechActive=true
    act(() => {
      ws.emitJson({ type: 'speech_start', prob: 0.91, rms: 0.02 });
    });
    expect(onUserSpeechActiveChange).toHaveBeenCalledWith(true);
    expect(result.current.voiceState).toBe('hearing_speech');

    // utterance_ready -> userSpeechActive=false + onUtteranceReady(Blob('audio/wav'), durationMs)
    act(() => {
      ws.emitJson({
        type: 'utterance_ready',
        wav_b64: window.btoa('RIFFmockwav'),
        duration_ms: 1568,
        speech_ms: 512,
        max_prob: 0.98,
      });
    });
    await waitFor(() => {
      expect(onUtteranceReady).toHaveBeenCalledTimes(1);
    });
    const [blob, durationMs, options] = onUtteranceReady.mock.calls[0] as unknown as [
      Blob,
      number,
      { vadPreverified?: boolean } | undefined,
    ];
    expect(blob.type).toBe('audio/wav');
    expect(durationMs).toBe(1568);
    expect(options).toEqual({ vadPreverified: true });
    expect(onUserSpeechActiveChange).toHaveBeenLastCalledWith(false);
  });

  it('toggles native AEC3 and syncs WS config when switching speaker -> headphone', async () => {
    const { result, rerender } = renderHook(
      (props: { route: 'speaker' | 'headphone' }) =>
        useHandsFreeVoice({
          isSpeakingAudio: false,
          isThinking: false,
          effectiveOutputRoute: props.route,
          smartBargeInEnabled: true,
          sidecarConnection: CONNECTION,
          onBargeIn: vi.fn(),
          onUtteranceReady: vi.fn(async () => {}),
        }),
      { initialProps: { route: 'speaker' as 'speaker' | 'headphone' } },
    );

    await act(async () => {
      await result.current.toggleHandsFree();
    });

    const ws = MockWebSocket.instances[0];
    rerender({ route: 'headphone' });

    await waitFor(() => {
      expect(mockBridge.setNativeVoiceAecEnabled).toHaveBeenCalledWith(false);
    });
    const configMessages = ws.sent
      .filter((item): item is string => typeof item === 'string')
      .map((s) => JSON.parse(s) as { type?: string; effective_output_route?: string })
      .filter((m) => m.type === 'config');
    expect(configMessages.at(-1)?.effective_output_route).toBe('headphone');
  });

  it('orders onUserSpeechActiveChange(true) strictly before onBargeIn() on hard_barge_in', async () => {
    const callOrder: string[] = [];
    const onBargeIn = vi.fn(() => callOrder.push('barge_in'));
    const onUserSpeechActiveChange = vi.fn((active: boolean) => {
      callOrder.push(`speech_active:${active}`);
    });
    const onTtsSoftDuckChange = vi.fn();

    const { result } = renderHook(() =>
      useHandsFreeVoice({
        isSpeakingAudio: true,
        isThinking: false,
        effectiveOutputRoute: 'speaker',
        smartBargeInEnabled: true,
        sidecarConnection: CONNECTION,
        onBargeIn,
        onUtteranceReady: vi.fn(async () => {}),
        onUserSpeechActiveChange,
        onTtsSoftDuckChange,
      }),
    );

    await act(async () => {
      await result.current.toggleHandsFree();
    });

    const ws = MockWebSocket.instances[0];
    act(() => {
      ws.emitJson({ type: 'soft_duck_start', prob: 0.56, rms: 0.02 });
    });
    expect(onTtsSoftDuckChange).toHaveBeenCalledWith(true);

    act(() => {
      ws.emitJson({ type: 'hard_barge_in', prob: 0.85, rms: 0.04 });
    });
    expect(onTtsSoftDuckChange).toHaveBeenLastCalledWith(false);
    expect(callOrder.indexOf('speech_active:true')).toBeGreaterThanOrEqual(0);
    expect(callOrder.indexOf('barge_in')).toBeGreaterThan(callOrder.indexOf('speech_active:true'));
  });

  it('falls back cleanly to getUserMedia when startNativeVoiceCapture returns unsupported', async () => {
    mockBridge.startNativeVoiceCapture.mockResolvedValue({
      ...RUNNING_STATUS,
      supported: false,
      running: false,
    });
    const track = { onmute: null, onunmute: null, onended: null, muted: false, stop: vi.fn() };
    getUserMediaSpy.mockResolvedValue({
      getTracks: () => [track],
      getAudioTracks: () => [track],
    });
    class FakeAudioContext {
      state = 'running';
      sampleRate = 16000;
      destination = {};
      createMediaStreamSource = () => ({ connect: vi.fn(), disconnect: vi.fn() });
      createAnalyser = () => ({
        fftSize: 1024,
        frequencyBinCount: 512,
        getFloatTimeDomainData: (arr: Float32Array) => arr.fill(0),
      });
      close = vi.fn(async () => {});
    }
    vi.stubGlobal('AudioContext', FakeAudioContext);

    const { result } = renderHook(() =>
      useHandsFreeVoice({
        isSpeakingAudio: false,
        isThinking: false,
        effectiveOutputRoute: 'speaker',
        smartBargeInEnabled: true,
        sidecarConnection: CONNECTION,
        onBargeIn: vi.fn(),
        onUtteranceReady: vi.fn(async () => {}),
      }),
    );

    await act(async () => {
      await result.current.toggleHandsFree();
    });

    expect(getUserMediaSpy).toHaveBeenCalledTimes(1);
    expect(result.current.voiceError).toBeNull();
    expect(result.current.handsFreeEnabled).toBe(true);
  });

  it('stops native capture, unlistens, closes WS, and resets duck flags on disable and unmount', async () => {
    const onUserSpeechActiveChange = vi.fn();
    const onTtsSoftDuckChange = vi.fn();

    const { result, unmount } = renderHook(() =>
      useHandsFreeVoice({
        isSpeakingAudio: true,
        isThinking: false,
        effectiveOutputRoute: 'speaker',
        smartBargeInEnabled: true,
        sidecarConnection: CONNECTION,
        onBargeIn: vi.fn(),
        onUtteranceReady: vi.fn(async () => {}),
        onUserSpeechActiveChange,
        onTtsSoftDuckChange,
      }),
    );

    await act(async () => {
      await result.current.toggleHandsFree();
    });

    const ws = MockWebSocket.instances[0];
    act(() => {
      ws.emitJson({ type: 'soft_duck_start', prob: 0.55, rms: 0.02 });
      ws.emitJson({ type: 'speech_start', prob: 0.85, rms: 0.03 });
    });

    act(() => {
      result.current.disableHandsFree();
    });

    expect(mockBridge.stopNativeVoiceCapture).toHaveBeenCalledTimes(1);
    expect(unlistenSpy).toHaveBeenCalledTimes(1);
    expect(ws.readyState).toBe(3);
    expect(onUserSpeechActiveChange).toHaveBeenLastCalledWith(false);
    expect(onTtsSoftDuckChange).toHaveBeenLastCalledWith(false);

    unmount();
  });

  it('re-syncs AEC3 and WS config if effectiveOutputRoute flips while startNativeVoiceCapture is pending', async () => {
    let resolveCapture!: (status: NativeVoiceStatus) => void;
    mockBridge.startNativeVoiceCapture.mockImplementation(
      () =>
        new Promise<NativeVoiceStatus>((resolve) => {
          resolveCapture = resolve;
        }),
    );

    const { result, rerender } = renderHook(
      (props: { route: 'speaker' | 'headphone' }) =>
        useHandsFreeVoice({
          isSpeakingAudio: false,
          isThinking: false,
          effectiveOutputRoute: props.route,
          smartBargeInEnabled: true,
          sidecarConnection: CONNECTION,
          onBargeIn: vi.fn(),
          onUtteranceReady: vi.fn(async () => {}),
        }),
      { initialProps: { route: 'speaker' as 'speaker' | 'headphone' } },
    );

    let enablePromise!: Promise<void>;
    act(() => {
      enablePromise = result.current.toggleHandsFree();
    });

    await waitFor(() => {
      expect(mockBridge.startNativeVoiceCapture).toHaveBeenCalledWith(true);
    });

    rerender({ route: 'headphone' });

    await act(async () => {
      resolveCapture(RUNNING_STATUS);
      await enablePromise;
    });

    expect(mockBridge.setNativeVoiceAecEnabled).toHaveBeenCalledWith(false);
    const ws = MockWebSocket.instances[0];
    const configMessages = ws.sent
      .filter((item): item is string => typeof item === 'string')
      .map((s) => JSON.parse(s) as { type?: string; effective_output_route?: string })
      .filter((m) => m.type === 'config');
    expect(configMessages.at(-1)?.effective_output_route).toBe('headphone');
  });

  it('drops native PCM16 frames when WebSocket bufferedAmount exceeds 64 KiB backpressure guard', async () => {
    const { result } = renderHook(() =>
      useHandsFreeVoice({
        isSpeakingAudio: false,
        isThinking: false,
        effectiveOutputRoute: 'speaker',
        smartBargeInEnabled: true,
        sidecarConnection: CONNECTION,
        onBargeIn: vi.fn(),
        onUtteranceReady: vi.fn(async () => {}),
      }),
    );

    await act(async () => {
      await result.current.toggleHandsFree();
    });

    const ws = MockWebSocket.instances[0];
    ws.bufferedAmount = 100_000;
    const sentBefore = ws.sent.length;

    act(() => {
      frameHandler?.({
        seq: 2,
        pcm16B64: window.btoa('EFGH'),
        rms: 0.08,
        aecActive: true,
        loopbackActive: true,
      });
    });

    expect(ws.sent.length).toBe(sentBefore);
  });
});
