import { act, cleanup, render, renderHook, screen } from '@testing-library/react';
import React from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { StageSubtitleStrip } from '../components/StageSubtitleStrip';
import { useHandsFreeVoice } from '../hooks/useHandsFreeVoice';
import { computeSpectralFeatures } from '../lib/voiceVad';
import { SidecarWsClient } from '../lib/wsClient';

describe('PR #88 Voice Reliability, OS Mic Mute UX & U2 Quiet Behavior', () => {
  afterEach(() => {
    cleanup();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('shows muted warning in StageSubtitleStrip (fullscreen & chat open), suppresses pulse pill, and restores listening state', () => {
    const { container, rerender } = render(
      <StageSubtitleStrip
        characterDisplayName="Nakano Miku"
        emotionLabel="Bình tĩnh"
        dialogueVi="Mình đang nghe đây."
        handsFreeEnabled={true}
        isSystemMicMuted={true}
        chatCollapsed={true}
        onToggleHandsFree={vi.fn()}
      />,
    );

    const micBtn = screen.getByRole('button', { name: 'Micro máy tính đang tắt tiếng' });
    expect(micBtn).toHaveClass('handsfree-btn--os-muted');
    expect(micBtn).not.toHaveClass('is-pulsing');
    expect(micBtn).toHaveAttribute('data-morph-state', 'rest');
    expect(container.querySelector('.bh-vf-ring-2')).toBeNull();
    expect(container.querySelector('.bh-vf-ring-1')).not.toBeNull();
    expect(container.querySelector('.bh-vf-mic-core.is-os-muted')).not.toBeNull();
    expect(screen.getByText('Micro máy tính đang tắt tiếng')).toBeInTheDocument();
    expect(
      screen.getByText(/Bấm phím mở micro trên bàn phím hoặc Sound Settings/),
    ).toBeInTheDocument();

    // Unmute -> recovers cleanly to listening state
    rerender(
      <StageSubtitleStrip
        characterDisplayName="Nakano Miku"
        emotionLabel="Bình tĩnh"
        dialogueVi="Mình đang nghe đây."
        handsFreeEnabled={true}
        isSystemMicMuted={false}
        chatCollapsed={true}
        onToggleHandsFree={vi.fn()}
      />,
    );
    expect(screen.queryByText('Micro máy tính đang tắt tiếng')).not.toBeInTheDocument();
    expect(screen.getByText('đang lắng nghe')).toBeInTheDocument();

    // Chat open mode
    rerender(
      <StageSubtitleStrip
        characterDisplayName="Nakano Miku"
        emotionLabel="Bình tĩnh"
        dialogueVi="Mình đang nghe đây."
        handsFreeEnabled={true}
        isSystemMicMuted={true}
        chatCollapsed={false}
        onToggleHandsFree={vi.fn()}
      />,
    );
    expect(screen.getByRole('button', { name: 'Micro máy đang tắt tiếng' })).toHaveClass(
      'handsfree-btn--os-muted',
    );
    expect(container.querySelector('.bh-chat-mic-badge.is-os-muted')).not.toBeNull();
  });

  it('passes male baritone voice (120–260 Hz) while rejecting flat noise in computeSpectralFeatures', () => {
    const sampleRate = 16000;
    const fftSize = 1024;
    const binCount = fftSize / 2;
    const binHz = sampleRate / fftSize;

    // Male baritone concentrated at 120-260 Hz
    const baritone = new Float32Array(binCount).fill(-95);
    for (let bin = 0; bin < binCount; bin += 1) {
      const hz = bin * binHz;
      if (hz >= 120 && hz <= 260) {
        baritone[bin] = -18;
      }
    }
    const voiceFeatures = computeSpectralFeatures(baritone, sampleRate, fftSize);
    expect(voiceFeatures.voiceBandRatio).toBeGreaterThanOrEqual(0.32);
    expect(voiceFeatures.spectralFlatness).toBeLessThan(0.78);

    // Flat white/fan noise across all bins
    const whiteNoise = new Float32Array(binCount).fill(-30);
    const noiseFeatures = computeSpectralFeatures(whiteNoise, sampleRate, fftSize);
    expect(noiseFeatures.spectralFlatness).toBeGreaterThan(0.78);
  });

  it('resumes suspended AudioContext, tracks track mute/unmute, and retries once on unexpected track.onended (but never after disableHandsFree)', async () => {
    vi.useFakeTimers();

    const makeTrack = () => ({
      muted: false,
      stop: vi.fn(),
      onmute: null as (() => void) | null,
      onunmute: null as (() => void) | null,
      onended: null as (() => void) | null,
    });

    const track1 = makeTrack();
    const track2 = makeTrack();
    const tracks = [track1, track2];
    let gupCalls = 0;

    const getUserMedia = vi.fn(async () => {
      const activeTrack = tracks[Math.min(gupCalls, tracks.length - 1)];
      gupCalls += 1;
      return {
        getTracks: () => [activeTrack],
        getAudioTracks: () => [activeTrack],
      } as unknown as MediaStream;
    });

    Object.defineProperty(navigator, 'mediaDevices', {
      configurable: true,
      value: { getUserMedia },
    });

    const resumeMock = vi.fn(async () => {
      mockCtx.state = 'running';
    });
    const mockCtx = {
      state: 'suspended' as AudioContextState,
      sampleRate: 16000,
      resume: resumeMock,
      close: vi.fn(async () => {}),
      onstatechange: null as (() => void) | null,
      createMediaStreamSource: vi.fn(() => ({ connect: vi.fn(), disconnect: vi.fn() })),
      createAnalyser: vi.fn(() => ({
        fftSize: 1024,
        frequencyBinCount: 512,
        connect: vi.fn(),
        getFloatTimeDomainData: vi.fn(),
        getFloatFrequencyData: vi.fn(),
      })),
    };

    const FakeAudioContext = vi.fn(() => mockCtx);
    vi.stubGlobal('AudioContext', FakeAudioContext);

    const { result, unmount } = renderHook(() =>
      useHandsFreeVoice({
        isSpeakingAudio: false,
        isThinking: false,
        onBargeIn: vi.fn(),
        onUtteranceReady: vi.fn(async () => {}),
      }),
    );

    await act(async () => {
      await result.current.toggleHandsFree();
    });

    expect(resumeMock).toHaveBeenCalledTimes(1);
    expect(result.current.handsFreeEnabled).toBe(true);
    expect(result.current.isTrackMuted).toBe(false);

    // Track muted / unmuted
    act(() => {
      track1.onmute?.();
    });
    expect(result.current.isTrackMuted).toBe(true);
    act(() => {
      track1.onunmute?.();
    });
    expect(result.current.isTrackMuted).toBe(false);

    // Unexpected track ended -> auto-restarts after 350ms
    act(() => {
      track1.onended?.();
    });
    await act(async () => {
      vi.advanceTimersByTime(400);
    });
    expect(getUserMedia).toHaveBeenCalledTimes(2);

    // disableHandsFree detaches handlers and does NOT restart
    act(() => {
      result.current.disableHandsFree();
    });
    expect(track2.onended).toBeNull();
    await act(async () => {
      vi.advanceTimersByTime(1000);
    });
    expect(getUserMedia).toHaveBeenCalledTimes(2);

    unmount();
    vi.unstubAllGlobals();
  });

  it('reconnects SidecarWsClient on abnormal close (1006), resets after session.ready, and stops on 1000/1008/disconnect', () => {
    vi.useFakeTimers();

    class FakeWebSocket {
      static instances: FakeWebSocket[] = [];
      static OPEN = 1;
      readyState = 1;
      onopen: ((ev: Event) => void) | null = null;
      onmessage: ((ev: MessageEvent) => void) | null = null;
      onclose: ((ev: CloseEvent) => void) | null = null;
      onerror: ((ev: Event) => void) | null = null;
      send = vi.fn();
      close = vi.fn();
      constructor(public url: string) {
        FakeWebSocket.instances.push(this);
      }
      emitClose(code: number) {
        this.onclose?.({ code } as CloseEvent);
      }
      emitReady() {
        this.onmessage?.({
          data: JSON.stringify({
            schema_version: '1.0',
            event_id: 'e1',
            timestamp: new Date().toISOString(),
            conversation_id: 'conv-1',
            turn_id: null,
            type: 'session.ready',
            payload: {},
          }),
        } as MessageEvent);
      }
    }
    vi.stubGlobal('WebSocket', FakeWebSocket);

    const onConnectionChange = vi.fn();
    const client = new SidecarWsClient(
      { host: '127.0.0.1', port: 18765, sessionToken: 'tok', version: '0.5.0' },
      'conv-1',
      { onConnectionChange },
    );

    client.connect();
    expect(FakeWebSocket.instances).toHaveLength(1);
    FakeWebSocket.instances[0].emitClose(1006);
    expect(onConnectionChange).toHaveBeenCalledWith(false);

    vi.advanceTimersByTime(1000);
    expect(FakeWebSocket.instances).toHaveLength(2);
    FakeWebSocket.instances[1].emitReady();
    expect(onConnectionChange).toHaveBeenCalledWith(true);

    // 1008 auth rejection must NOT reconnect
    FakeWebSocket.instances[1].emitClose(1008);
    vi.advanceTimersByTime(15000);
    expect(FakeWebSocket.instances).toHaveLength(2);

    // disconnect() must NOT reconnect
    client.connect();
    expect(FakeWebSocket.instances).toHaveLength(3);
    client.disconnect();
    vi.advanceTimersByTime(15000);
    expect(FakeWebSocket.instances).toHaveLength(3);

    vi.unstubAllGlobals();
  });
});
