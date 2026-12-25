import { act, cleanup, render, renderHook, screen, waitFor } from '@testing-library/react';
import React from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { StageSubtitleStrip } from '../components/StageSubtitleStrip';
import { useAudioOutputRoute } from '../hooks/useAudioOutputRoute';
import { useHandsFreeVoice } from '../hooks/useHandsFreeVoice';
import { useSidecarSession } from '../hooks/useSidecarSession';
import * as tauriBridge from '../lib/tauriBridge';
import type { AudioInputMuteInfo } from '../lib/types';
import { computeSpectralFeatures } from '../lib/voiceVad';
import { SidecarWsClient } from '../lib/wsClient';

describe('PR #88 Voice Reliability, OS Mic Mute UX & U2 Quiet Behavior', () => {
  afterEach(() => {
    cleanup();
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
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

    const whiteNoise = new Float32Array(binCount).fill(-30);
    const noiseFeatures = computeSpectralFeatures(whiteNoise, sampleRate, fftSize);
    expect(noiseFeatures.spectralFlatness).toBeGreaterThan(0.78);
  });

  it('does not deadlock when AudioContext.resume() stays pending under Autoplay, wakes up on pointerdown, and caps track.onended retries', async () => {
    vi.useFakeTimers();

    const makeTrack = () => ({
      muted: false,
      stop: vi.fn(),
      onmute: null as (() => void) | null,
      onunmute: null as (() => void) | null,
      onended: null as (() => void) | null,
    });

    const tracks: ReturnType<typeof makeTrack>[] = [];
    const getUserMedia = vi.fn(async () => {
      const t = makeTrack();
      tracks.push(t);
      return {
        getTracks: () => [t],
        getAudioTracks: () => [t],
      } as unknown as MediaStream;
    });

    Object.defineProperty(navigator, 'mediaDevices', {
      configurable: true,
      value: { getUserMedia },
    });

    let allowResume = false;
    const resumeMock = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          if (allowResume) {
            mockCtx.state = 'running';
            resolve();
          }
        }),
    );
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
    vi.stubGlobal('AudioContext', vi.fn(() => mockCtx));

    const { result, unmount } = renderHook(() =>
      useHandsFreeVoice({
        isSpeakingAudio: false,
        isThinking: false,
        onBargeIn: vi.fn(),
        onUtteranceReady: vi.fn(async () => {}),
      }),
    );

    // Must resolve immediately even though audioCtx.resume() stays pending!
    await act(async () => {
      await result.current.toggleHandsFree();
    });
    expect(result.current.handsFreeEnabled).toBe(true);
    expect(result.current.voiceState).toBe('listening');
    expect(resumeMock).toHaveBeenCalledTimes(1);

    // Gesture wakes up suspended AudioContext and detaches listener once running
    allowResume = true;
    await act(async () => {
      window.dispatchEvent(new Event('pointerdown'));
      await Promise.resolve();
    });
    expect(resumeMock).toHaveBeenCalledTimes(2);
    expect(mockCtx.state).toBe('running');

    // Second pointerdown should NOT call resume again (listener detached)
    await act(async () => {
      window.dispatchEvent(new Event('pointerdown'));
      await Promise.resolve();
    });
    expect(resumeMock).toHaveBeenCalledTimes(2);

    // Track muted / unmuted
    act(() => {
      tracks[0].onmute?.();
    });
    expect(result.current.isTrackMuted).toBe(true);
    act(() => {
      tracks[0].onunmute?.();
    });
    expect(result.current.isTrackMuted).toBe(false);

    // Restart #1
    act(() => {
      tracks[0].onended?.();
    });
    await act(async () => {
      vi.advanceTimersByTime(400);
    });
    expect(getUserMedia).toHaveBeenCalledTimes(2);

    // Restart #2
    act(() => {
      tracks[1].onended?.();
    });
    await act(async () => {
      vi.advanceTimersByTime(400);
    });
    expect(getUserMedia).toHaveBeenCalledTimes(3);

    // 3rd disconnect within 10s hits retry cap -> tears down cleanly and stops retrying
    act(() => {
      tracks[2].onended?.();
    });
    expect(result.current.handsFreeEnabled).toBe(false);
    expect(result.current.voiceState).toBe('error');
    expect(result.current.voiceError).toBeTruthy();

    await act(async () => {
      vi.advanceTimersByTime(1000);
    });
    expect(getUserMedia).toHaveBeenCalledTimes(3);

    unmount();
  });

  it('computes isOsMicMuted properly in useAudioOutputRoute and reacts live to listenAudioInputMuteChanged', async () => {
    let emitMute: ((info: AudioInputMuteInfo) => void) | null = null;
    vi.spyOn(tauriBridge, 'isTauriRuntime').mockReturnValue(true);
    vi.spyOn(tauriBridge, 'getAudioOutputRoute').mockResolvedValue({
      route: 'speaker',
      deviceName: 'Speakers',
      formFactor: 1,
      source: 'wasapi_form_factor',
    });
    vi.spyOn(tauriBridge, 'getAudioPreferences').mockResolvedValue({
      outputMode: 'auto',
      smartBargeInEnabled: true,
      musicDuckMode: 'auto',
    });
    vi.spyOn(tauriBridge, 'listenAudioOutputRouteChanged').mockResolvedValue(() => {});
    vi.spyOn(tauriBridge, 'getAudioInputMute').mockResolvedValue({
      muted: false,
      volumeLevel: 0,
      deviceName: null,
      source: 'fallback',
    });
    vi.spyOn(tauriBridge, 'listenAudioInputMuteChanged').mockImplementation(async (handler) => {
      emitMute = handler;
      return () => {};
    });

    const { result } = renderHook(() => useAudioOutputRoute());
    await waitFor(() => {
      expect(emitMute).not.toBeNull();
    });

    // volumeLevel 0 with source='fallback' must NOT count as muted
    expect(result.current.isOsMicMuted).toBe(false);

    // volumeLevel 0 with real WASAPI source -> muted
    act(() => {
      emitMute?.({
        muted: false,
        volumeLevel: 0,
        deviceName: 'USB Mic',
        source: 'wasapi_endpoint_volume',
      });
    });
    expect(result.current.isOsMicMuted).toBe(true);

    // muted: false, positive volume -> unmuted
    act(() => {
      emitMute?.({
        muted: false,
        volumeLevel: 0.75,
        deviceName: 'USB Mic',
        source: 'wasapi_endpoint_volume',
      });
    });
    expect(result.current.isOsMicMuted).toBe(false);

    // muted: true -> muted
    act(() => {
      emitMute?.({
        muted: true,
        volumeLevel: 0.75,
        deviceName: 'USB Mic',
        source: 'wasapi_endpoint_volume',
      });
    });
    expect(result.current.isOsMicMuted).toBe(true);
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

    FakeWebSocket.instances[1].emitClose(1008);
    vi.advanceTimersByTime(15000);
    expect(FakeWebSocket.instances).toHaveLength(2);

    client.connect();
    expect(FakeWebSocket.instances).toHaveLength(3);
    client.disconnect();
    vi.advanceTimersByTime(15000);
    expect(FakeWebSocket.instances).toHaveLength(3);
  });

  it('handles submitVoiceTurn HTTP fallback when WS disconnected, avoids duplicates when WS connected, and stays U2 quiet on ignored_empty/cancelled', async () => {
    let latestWs: FakeWs | null = null;
    class FakeWs {
      static OPEN = 1;
      readyState = 1;
      onopen: ((ev: Event) => void) | null = null;
      onmessage: ((ev: MessageEvent) => void) | null = null;
      onclose: ((ev: CloseEvent) => void) | null = null;
      onerror: ((ev: Event) => void) | null = null;
      send = vi.fn();
      close = vi.fn();
      constructor() {
        // eslint-disable-next-line @typescript-eslint/no-this-alias
        latestWs = this;
      }
      emitReady() {
        this.onmessage?.({
          data: JSON.stringify({
            schema_version: '1.0',
            event_id: 'ready-1',
            timestamp: new Date().toISOString(),
            conversation_id: 'c1',
            turn_id: null,
            type: 'session.ready',
            payload: {},
          }),
        } as MessageEvent);
      }
    }
    vi.stubGlobal('WebSocket', FakeWs);

    vi.spyOn(tauriBridge, 'getSidecarConnection').mockResolvedValue({
      host: '127.0.0.1',
      port: 18765,
      sessionToken: 'tok-voice',
      version: '0.5.0',
    });
    vi.spyOn(tauriBridge, 'getSidecarStatus').mockResolvedValue({
      state: 'ready',
      host: '127.0.0.1',
      port: 18765,
      version: '0.5.0',
      errorMessage: null,
      recentStderr: [],
    });

    let nextVoiceResponse: Record<string, unknown> = {
      conversation_id: 'c1',
      turn_id: 't-empty',
      character_id: 'miku_nakano',
      ignored_empty: true,
      cancelled: false,
      transcript_text: '',
      detected_language: 'vi-VN',
    };

    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = String(input);
      if (url.includes('/voice-turn')) {
        return new Response(JSON.stringify(nextVoiceResponse), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (url.includes('/api/v1/health')) {
        return new Response(
          JSON.stringify({
            status: 'healthy',
            version: '0.5.0',
            environment: 'test',
            uptime_seconds: 1,
            active_sessions: 1,
          }),
          { status: 200 },
        );
      }
      if (url.includes('/api/v1/config')) {
        return new Response(
          JSON.stringify({
            version: '0.5.0',
            environment: 'test',
            default_output_language: 'ja-JP',
            default_subtitle_languages: ['ja-JP', 'vi-VN'],
            ai_access_mode: 'byok_direct',
          }),
          { status: 200 },
        );
      }
      if (url.includes('/api/v1/characters') && !url.includes('/assets') && !url.includes('/songs')) {
        return new Response(
          JSON.stringify({
            characters: [
              {
                character_id: 'miku_nakano',
                display_name: 'Nakano Miku',
                render_mode: 'static',
                assets: [],
                fallback: { default_asset_id: 'miku_neutral', emotion_fallbacks: {}, state_fallbacks: {} },
              },
            ],
          }),
          { status: 200 },
        );
      }
      if (url.includes('/api/v1/conversations') && !url.includes('/messages')) {
        return new Response(JSON.stringify({ conversations: [], total: 0 }), { status: 200 });
      }
      return new Response('{}', { status: 200 });
    });

    const { result } = renderHook(() => useSidecarSession({ enableAudioPlayback: false }));
    await waitFor(() => {
      expect(result.current.isLoading).toBe(false);
    });

    const blob = new Blob(['wav'], { type: 'audio/wav' });
    const baseHistoryLen = result.current.history.length;

    // 1. ignored_empty: true -> U2 completely quiet
    await act(async () => {
      await result.current.submitVoiceTurn(blob, 500);
    });
    expect(result.current.history).toHaveLength(baseHistoryLen);
    expect(result.current.toastNotice).toBeNull();

    // 2. cancelled: true -> U2 completely quiet
    nextVoiceResponse = { ...nextVoiceResponse, ignored_empty: false, cancelled: true };
    await act(async () => {
      await result.current.submitVoiceTurn(blob, 500);
    });
    expect(result.current.history).toHaveLength(baseHistoryLen);
    expect(result.current.toastNotice).toBeNull();

    // 3. WS disconnected -> HTTP fallback updates dialogue, history & turnCompletedCount
    nextVoiceResponse = {
      conversation_id: result.current.conversationId,
      turn_id: 't-http-1',
      character_id: 'miku_nakano',
      ignored_empty: false,
      cancelled: false,
      transcript_text: 'Chào Miku',
      detected_language: 'vi-VN',
      assistant_text: 'こんにちは。',
      subtitle_translations: { 'vi-VN': 'Chào cậu.' },
      emotion: 'happy',
      asset_id: 'miku_happy',
      audio_id: null,
    };
    const prevTurnCount = result.current.turnCompletedCount;
    await act(async () => {
      await result.current.submitVoiceTurn(blob, 1200);
    });
    expect(result.current.dialogueVi).toBe('Chào cậu.');
    expect(result.current.dialogueJa).toBe('こんにちは。');
    expect(result.current.history).toHaveLength(baseHistoryLen + 2);
    expect(result.current.turnCompletedCount).toBe(prevTurnCount + 1);

    // 4. WS connected -> HTTP fallback skipped (no duplicate history)
    act(() => {
      (latestWs as FakeWs | null)?.emitReady();
    });
    expect(result.current.wsConnected).toBe(true);
    nextVoiceResponse = {
      ...nextVoiceResponse,
      turn_id: 't-ws-1',
      transcript_text: 'Nghe rõ không',
      assistant_text: 'はい。',
      subtitle_translations: { 'vi-VN': 'Có.' },
    };
    await act(async () => {
      await result.current.submitVoiceTurn(blob, 900);
    });
    expect(result.current.history).toHaveLength(baseHistoryLen + 2);
    expect(fetchSpy).toHaveBeenCalled();
  });
});
