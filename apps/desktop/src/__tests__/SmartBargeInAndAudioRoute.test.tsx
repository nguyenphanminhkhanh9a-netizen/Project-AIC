import React from 'react';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ProviderSettingsPanel } from '../components/ProviderSettingsPanel';
import { useAudioOutputRoute, type UseAudioOutputRouteResult } from '../hooks/useAudioOutputRoute';
import { useHandsFreeVoice } from '../hooks/useHandsFreeVoice';
import { AudioQueuePlayer } from '../lib/audioQueue';
import { SmartBargeInDetector } from '../lib/smartBargeIn';
import { CompanionMusicPlayer } from '../lib/songPlayer';
import type {
  AudioOutputRouteInfo,
  AudioVoicePreferences,
} from '../lib/types';
import type { SpectralFrameFeatures } from '../lib/voiceVad';
import { VoiceActivityDetector } from '../lib/voiceVad';

const mockBridge = vi.hoisted(() => ({
  isTauriRuntime: vi.fn(() => true),
  getAudioOutputRoute: vi.fn<() => Promise<AudioOutputRouteInfo>>(),
  listenAudioOutputRouteChanged: vi.fn<
    (handler: (info: AudioOutputRouteInfo) => void) => Promise<() => void>
  >(),
  getAudioPreferences: vi.fn<() => Promise<AudioVoicePreferences>>(),
  setAudioPreferences: vi.fn<
    (prefs: AudioVoicePreferences) => Promise<AudioVoicePreferences>
  >(),
}));

vi.mock('../lib/tauriBridge', () => mockBridge);

class MockAudioElement {
  src: string;
  preload = '';
  loop = false;
  volume = 1;
  paused = false;
  ended = false;
  currentTime = 0;
  duration = 30;
  ontimeupdate: (() => void) | null = null;
  onended: (() => void) | null = null;
  onerror: (() => void) | null = null;
  onplay: (() => void) | null = null;
  onpause: (() => void) | null = null;

  constructor(src: string) {
    this.src = src;
    mockAudioInstances.push(this);
  }

  play = vi.fn(async () => {
    this.paused = false;
    this.onplay?.();
  });

  pause = vi.fn(() => {
    this.paused = true;
    this.onpause?.();
  });
}

const mockAudioInstances: MockAudioElement[] = [];

const VOICE_SPECTRAL: SpectralFrameFeatures = {
  voiceBandRatio: 0.72,
  spectralFlatness: 0.24,
};

const FLAT_NOISE_SPECTRAL: SpectralFrameFeatures = {
  voiceBandRatio: 0.15,
  spectralFlatness: 0.92,
};

describe('Windows Audio Output Detection, Music Policy & 2-Stage Smart Barge-In (PR #73)', () => {
  beforeEach(() => {
    mockAudioInstances.length = 0;
    mockBridge.isTauriRuntime.mockReturnValue(true);
    mockBridge.getAudioOutputRoute.mockResolvedValue({
      route: 'speaker',
      deviceName: 'Realtek Speakers',
      formFactor: 1,
      source: 'wasapi_form_factor',
    });
    mockBridge.listenAudioOutputRouteChanged.mockResolvedValue(() => {});
    mockBridge.getAudioPreferences.mockResolvedValue({
      outputMode: 'auto',
      smartBargeInEnabled: true,
      musicDuckMode: 'auto',
    });
    mockBridge.setAudioPreferences.mockImplementation(async (prefs) => ({ ...prefs }));

    vi.stubGlobal('Audio', MockAudioElement as unknown as typeof Audio);
    let urlSeq = 0;
    URL.createObjectURL = vi.fn(() => `blob:smart-barge-${++urlSeq}`);
    URL.revokeObjectURL = vi.fn();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.clearAllMocks();
  });

  it('SmartBargeInDetector (speaker): handles Vietnamese monosyllabic pauses at rms=0.065 (100ms soft-duck -> 300ms hard-barge), blocks 0.04 echo/clicks, and cancels 100ms coughs cleanly', () => {
    const detector = new SmartBargeInDetector();

    // Quiet room (baseStart = 0.025 -> entryThreshold = 0.055): speaker echo 0.04 never triggers
    for (let t = 0; t <= 400; t += 50) {
      expect(detector.processFrame(0.04, t, 0.025, 'speaker', VOICE_SPECTRAL).transition).toBe(
        'none',
      );
    }
    expect(detector.isSoftDucked).toBe(false);

    // 1-frame 50ms keyboard click followed by quiet frames resets without soft-ducking
    expect(detector.processFrame(0.25, 500, 0.025, 'speaker', VOICE_SPECTRAL).transition).toBe(
      'none',
    );
    expect(detector.processFrame(0.01, 550, 0.025, 'speaker', FLAT_NOISE_SPECTRAL).transition).toBe(
      'none',
    );
    expect(detector.processFrame(0.01, 600, 0.025, 'speaker', FLAT_NOISE_SPECTRAL).transition).toBe(
      'none',
    );
    // Sustained flat noise never triggers Stage 1
    for (let t = 650; t <= 950; t += 50) {
      expect(detector.processFrame(0.25, t, 0.025, 'speaker', FLAT_NOISE_SPECTRAL).transition).toBe(
        'none',
      );
    }
    expect(detector.isSoftDucked).toBe(false);

    // Short 100ms cough: reaches Stage 1 soft_duck_start at 100ms, then 3 quiet frames (> 2 grace) -> soft_duck_cancel
    expect(detector.processFrame(0.16, 1000, 0.083, 'speaker', VOICE_SPECTRAL).transition).toBe(
      'none',
    );
    expect(detector.processFrame(0.16, 1050, 0.083, 'speaker', VOICE_SPECTRAL).transition).toBe(
      'none',
    );
    const softStart = detector.processFrame(0.16, 1100, 0.083, 'speaker', VOICE_SPECTRAL);
    expect(softStart.transition).toBe('soft_duck_start');
    expect(softStart.isSoftDucked).toBe(true);
    expect(softStart.startedAtMs).toBe(1000);

    // Up to 2 grace miss frames (100ms) remain soft-ducked; 3rd consecutive miss cancels cleanly
    expect(detector.processFrame(0.01, 1150, 0.083, 'speaker', FLAT_NOISE_SPECTRAL).transition).toBe(
      'none',
    );
    expect(detector.processFrame(0.01, 1200, 0.083, 'speaker', FLAT_NOISE_SPECTRAL).transition).toBe(
      'none',
    );
    expect(detector.isSoftDucked).toBe(true);
    const cancel = detector.processFrame(0.01, 1250, 0.083, 'speaker', FLAT_NOISE_SPECTRAL);
    expect(cancel.transition).toBe('soft_duck_cancel');
    expect(cancel.isSoftDucked).toBe(false);

    // Vietnamese monosyllabic speech on speaker AEC/AGC (rms = 0.065, baseStart = 0.025 -> entry = 0.055):
    // 1 consonant dip frame (50ms) in Stage 1 -> soft_duck_start at 100ms,
    // 2 inter-word pause frames (100ms) in Stage 2 -> hard_barge_in at 300ms (>= 4 matched frames)
    expect(detector.processFrame(0.065, 2000, 0.025, 'speaker', VOICE_SPECTRAL).transition).toBe(
      'none',
    );
    expect(detector.processFrame(0.01, 2050, 0.025, 'speaker', FLAT_NOISE_SPECTRAL).transition).toBe(
      'none',
    );
    expect(detector.processFrame(0.065, 2100, 0.025, 'speaker', VOICE_SPECTRAL).transition).toBe(
      'soft_duck_start',
    );
    // 2 pause frames (100ms) tolerated in Stage 2
    expect(detector.processFrame(0.01, 2150, 0.025, 'speaker', FLAT_NOISE_SPECTRAL).transition).toBe(
      'none',
    );
    expect(detector.processFrame(0.01, 2200, 0.025, 'speaker', FLAT_NOISE_SPECTRAL).transition).toBe(
      'none',
    );
    expect(detector.processFrame(0.05, 2250, 0.025, 'speaker', VOICE_SPECTRAL).transition).toBe(
      'none',
    );
    const hard = detector.processFrame(0.05, 2300, 0.025, 'speaker', VOICE_SPECTRAL);
    expect(hard.transition).toBe('hard_barge_in');
    expect(hard.startedAtMs).toBe(2000);
    expect(detector.isSoftDucked).toBe(false);
  });

  it('SmartBargeInDetector (headphone): triggers soft-duck at 100ms and hard-barge at 250ms at rms=0.035 while rejecting flat noise', () => {
    const detector = new SmartBargeInDetector();

    // Flat noise rejected even on headphones
    for (let t = 0; t <= 400; t += 50) {
      expect(
        detector.processFrame(0.12, t, 0.025, 'headphone', FLAT_NOISE_SPECTRAL).transition,
      ).toBe('none');
    }

    // Gentle voice (rms = 0.035 >= 0.02875) triggers soft_duck_start at 100ms and hard_barge_in at 250ms
    expect(detector.processFrame(0.035, 0, 0.025, 'headphone', VOICE_SPECTRAL).transition).toBe(
      'none',
    );
    expect(detector.processFrame(0.035, 50, 0.025, 'headphone', VOICE_SPECTRAL).transition).toBe(
      'none',
    );
    expect(detector.processFrame(0.035, 100, 0.025, 'headphone', VOICE_SPECTRAL).transition).toBe(
      'soft_duck_start',
    );
    expect(detector.processFrame(0.028, 150, 0.025, 'headphone', VOICE_SPECTRAL).transition).toBe(
      'none',
    );
    expect(detector.processFrame(0.028, 200, 0.025, 'headphone', VOICE_SPECTRAL).transition).toBe(
      'none',
    );
    const hard = detector.processFrame(0.028, 250, 0.025, 'headphone', VOICE_SPECTRAL);
    expect(hard.transition).toBe('hard_barge_in');
    expect(hard.startedAtMs).toBe(0);
  });

  it('VoiceActivityDetector.scaleNoiseFloor(0.35) prevents truncating a short command after loud speaker music ducks to 18%', () => {
    const vad = new VoiceActivityDetector({
      startThreshold: 0.025,
      stopThreshold: 0.015,
      minSpeechMs: 300,
      silenceTimeoutMs: 750,
      confirmFrames: 3,
    });

    // Loud upbeat speaker music pushes adaptive noiseFloor up to ~0.07
    let t = 0;
    for (let i = 0; i < 10; i += 1) {
      expect(vad.processFrame(0.07, t, 1.5, FLAT_NOISE_SPECTRAL).transition).toBe('none');
      t += 50;
    }
    expect(vad.currentNoiseFloor).toBeGreaterThanOrEqual(0.065);

    // User speaks loudly above music -> speech_start triggers -> music ducks to 18% -> scaleNoiseFloor(0.35)
    expect(vad.processFrame(0.26, t, 1.5, VOICE_SPECTRAL).transition).toBe('none');
    t += 50;
    expect(vad.processFrame(0.26, t, 1.5, VOICE_SPECTRAL).transition).toBe('none');
    t += 50;
    expect(vad.processFrame(0.26, t, 1.5, VOICE_SPECTRAL).transition).toBe('speech_start');
    vad.scaleNoiseFloor(0.35);
    expect(vad.currentNoiseFloor).toBeLessThan(0.03);
    t += 50;

    // Now that speaker music ducked to 18%, normal softer voice (rms = 0.05) MUST stay above effectiveStop!
    for (let i = 0; i < 6; i += 1) {
      expect(vad.processFrame(0.05, t, 1.0, VOICE_SPECTRAL).transition).toBe('none');
      t += 50;
    }
    // Silence for 750ms -> clean speech_end with full duration (not speech_discarded!)
    let endResult = vad.processFrame(0.01, t, 1.0, FLAT_NOISE_SPECTRAL);
    for (let i = 0; i < 20 && endResult.transition === 'none'; i += 1) {
      t += 50;
      endResult = vad.processFrame(0.01, t, 1.0, FLAT_NOISE_SPECTRAL);
    }
    expect(endResult.transition).toBe('speech_end');
    expect(endResult.durationMs).toBeGreaterThanOrEqual(400);
  });

  it('AudioQueuePlayer.setSoftDucked scales volume to 0.22 across chunks, restores to 1.0, and resets on clear()', async () => {
    const queue = new AudioQueuePlayer({
      fetchAudioBlob: vi.fn(async (id: string) => new Blob([id], { type: 'audio/wav' })),
      onSpeakingChange: vi.fn(),
    });

    queue.enqueue({ turnId: 't-soft', chunkIndex: 0, audioId: 'c0', isFinal: false });
    queue.enqueue({ turnId: 't-soft', chunkIndex: 1, audioId: 'c1', isFinal: true });

    await waitFor(() => {
      expect(mockAudioInstances.length).toBe(1);
    });
    expect(mockAudioInstances[0].volume).toBe(1.0);

    queue.setSoftDucked(true);
    expect(mockAudioInstances[0].volume).toBeCloseTo(0.22, 5);

    // Chunk 1 starts while soft-ducked -> inherits 0.22 volume
    act(() => {
      mockAudioInstances[0].onended?.();
    });
    await waitFor(() => {
      expect(mockAudioInstances.length).toBe(2);
    });
    expect(mockAudioInstances[1].volume).toBeCloseTo(0.22, 5);

    queue.setSoftDucked(false);
    expect(mockAudioInstances[1].volume).toBe(1.0);

    // Clear resets soft-duck flag so future turns start at 1.0
    queue.setSoftDucked(true);
    queue.clear();
    queue.enqueue({ turnId: 't-next', chunkIndex: 0, audioId: 'c2', isFinal: true });
    await waitFor(() => {
      expect(mockAudioInstances.length).toBe(3);
    });
    expect(mockAudioInstances[2].volume).toBe(1.0);
  });

  it('useHandsFreeVoice executes 2-stage Smart Barge-In in non-popping order, preserves 400ms pre-roll WAV, and resists withinRelease cutoffs', async () => {
    vi.useFakeTimers();
    let currentRms = 0.0;
    let voiceSpectrum = true;
    let scriptCallback: ((ev: AudioProcessingEvent) => void) | null = null;

    Object.defineProperty(navigator, 'mediaDevices', {
      configurable: true,
      value: {
        getUserMedia: vi.fn().mockResolvedValue({
          getTracks: () => [{ stop: vi.fn() }],
        }),
      },
    });

    class ScriptPcmAudioContext {
      sampleRate = 16000;
      destination = {};
      createMediaStreamSource = () => ({ connect: vi.fn(), disconnect: vi.fn() });
      createAnalyser = () => ({
        fftSize: 1024,
        frequencyBinCount: 512,
        getFloatTimeDomainData: (arr: Float32Array) => {
          arr.fill(currentRms);
        },
        getFloatFrequencyData: (arr: Float32Array) => {
          if (voiceSpectrum) {
            arr.fill(-90);
            const binHz = 16000 / 1024;
            arr[Math.round(500 / binHz)] = -12;
            arr[Math.round(1000 / binHz)] = -14;
            arr[Math.round(1500 / binHz)] = -18;
          } else {
            arr.fill(-30);
          }
        },
      });
      createScriptProcessor = () => {
        const node = {
          onaudioprocess: null as ((ev: AudioProcessingEvent) => void) | null,
          connect: vi.fn(),
          disconnect: vi.fn(),
        };
        Object.defineProperty(node, 'onaudioprocess', {
          set(fn) {
            scriptCallback = fn;
          },
          get() {
            return scriptCallback;
          },
        });
        return node;
      };
      createGain = () => ({ gain: { value: 1 }, connect: vi.fn(), disconnect: vi.fn() });
      close = vi.fn().mockResolvedValue(undefined);
    }

    vi.stubGlobal('AudioContext', ScriptPcmAudioContext);

    const events: string[] = [];
    const capturedBlobs: { blob: Blob; durationMs: number }[] = [];

    const Harness: React.FC<{ isSpeakingAudio: boolean }> = ({ isSpeakingAudio }) => {
      const voice = useHandsFreeVoice({
        isSpeakingAudio,
        isThinking: false,
        isMusicPlaying: true,
        effectiveOutputRoute: 'speaker',
        smartBargeInEnabled: true,
        echoGuardEnabled: false,
        autoStart: true,
        autoStartReady: true,
        onBargeIn: () => events.push('barge_in'),
        onUserSpeechActiveChange: (active) => events.push(`mic_active:${active}`),
        onTtsSoftDuckChange: (ducked) => events.push(`soft_duck:${ducked}`),
        onUtteranceReady: async (blob, durationMs) => {
          capturedBlobs.push({ blob, durationMs });
        },
      });
      return <span data-testid="voice-state">{voice.voiceState}</span>;
    };

    const { rerender } = render(<Harness isSpeakingAudio={true} />);
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(screen.getByTestId('voice-state').textContent).toBe('listening');

    // Feed 400ms (6400 samples @ 16 kHz) pre-roll while Miku is speaking
    const pushPcm = (sampleCount: number, val: number) => {
      const samples = new Float32Array(sampleCount).fill(val);
      scriptCallback?.({
        inputBuffer: { getChannelData: () => samples },
      } as unknown as AudioProcessingEvent);
    };
    pushPcm(6400, 0.15);

    // User speaks over Miku on speaker (rms = 0.15 >= 0.055):
    // 0, 50, 100ms -> soft_duck:true; 150, 200, 250, 300ms -> hard_barge_in
    currentRms = 0.15;
    voiceSpectrum = true;
    await act(async () => {
      vi.advanceTimersByTime(150); // 3 ticks (50, 100, 150) -> soft_duck_start at 3rd tick (elapsed=100)
    });
    expect(events).toEqual(['soft_duck:true']);

    await act(async () => {
      vi.advanceTimersByTime(200); // +4 ticks -> hard_barge_in at elapsed=300ms
    });

    // Critical ordering: mic_active:true MUST happen BEFORE barge_in (no music pop to 100%)
    expect(events).toEqual([
      'soft_duck:true',
      'soft_duck:false',
      'mic_active:true',
      'barge_in',
    ]);
    expect(screen.getByTestId('voice-state').textContent).toBe('hearing_speech');

    // Simulate 1 delayed tick BEFORE React flushes isSpeakingAudio=false + push speech samples
    pushPcm(1600, 0.25);
    await act(async () => {
      vi.advanceTimersByTime(50);
    });
    expect(screen.getByTestId('voice-state').textContent).toBe('hearing_speech');

    // Now React flushes isSpeakingAudio=false -> must NOT trigger withinRelease cutoff!
    rerender(<Harness isSpeakingAudio={false} />);
    await act(async () => {
      vi.advanceTimersByTime(50);
    });
    expect(screen.getByTestId('voice-state').textContent).toBe('hearing_speech');

    // User finishes short command -> 750ms silence -> emits audio/wav with pre-roll + speech
    currentRms = 0.0;
    voiceSpectrum = false;
    await act(async () => {
      vi.advanceTimersByTime(800);
    });

    expect(capturedBlobs.length).toBe(1);
    expect(capturedBlobs[0].blob.type).toBe('audio/wav');
    expect(capturedBlobs[0].durationMs).toBeGreaterThanOrEqual(350);
    // 6400 pre-roll + 1600 speech = 8000 samples -> 44 + 16000 bytes
    expect(capturedBlobs[0].blob.size).toBe(44 + 8000 * 2);
    expect(events[events.length - 1]).toBe('mic_active:false');
  });

  it('enforces headphone=100% / speaker=18% music ducking policy with zero localStorage/sessionStorage calls', async () => {
    const getItemSpy = vi.spyOn(Storage.prototype, 'getItem');
    const setItemSpy = vi.spyOn(Storage.prototype, 'setItem');
    let routeListener: ((info: AudioOutputRouteInfo) => void) | null = null;
    mockBridge.listenAudioOutputRouteChanged.mockImplementation(async (cb) => {
      routeListener = cb;
      return () => {};
    });
    mockBridge.getAudioOutputRoute.mockResolvedValue({
      route: 'headphone',
      deviceName: 'Sony WH-1000XM5',
      formFactor: 3,
      source: 'wasapi_form_factor',
    });

    let latestHook: UseAudioOutputRouteResult | null = null;
    const HookHarness: React.FC = () => {
      latestHook = useAudioOutputRoute();
      return (
        <span data-testid="policy">
          {latestHook.effectiveOutputRoute}:{String(latestHook.shouldDuckMusicOnMic)}
        </span>
      );
    };

    render(<HookHarness />);
    await waitFor(() => {
      expect(screen.getByTestId('policy').textContent).toBe('headphone:false');
    });

    // Headphone + auto keeps music at 100% when user speaks
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(
        new Response(new Blob([new Uint8Array([1, 2, 3])], { type: 'audio/mpeg' }), { status: 200 }),
      ),
    );
    const player = new CompanionMusicPlayer();
    await player.play('http://127.0.0.1:43123/api/v1/songs/1/audio', 'tok', {
      volume: 1.0,
      fadeInMs: 0,
    });
    const musicAudio = mockAudioInstances[0];
    const applyMicSpeaking = (shouldDuck: boolean) => {
      player.setMicDucked(shouldDuck);
    };
    applyMicSpeaking(Boolean(latestHook!.shouldDuckMusicOnMic));
    expect(musicAudio.volume).toBeCloseTo(1.0, 5);

    // Hot-plug switches to speaker -> speaker + auto ducks to 18%
    await act(async () => {
      routeListener?.({
        route: 'speaker',
        deviceName: 'Realtek Speakers',
        formFactor: 1,
        source: 'wasapi_form_factor',
      });
    });
    expect(screen.getByTestId('policy').textContent).toBe('speaker:true');
    applyMicSpeaking(Boolean(latestHook!.shouldDuckMusicOnMic));
    expect(musicAudio.volume).toBeCloseTo(0.18, 5);

    // keep_full overrides speaker -> restores 100%
    await act(async () => {
      await latestHook!.updatePreferences({ musicDuckMode: 'keep_full' });
    });
    expect(screen.getByTestId('policy').textContent).toBe('speaker:false');
    applyMicSpeaking(Boolean(latestHook!.shouldDuckMusicOnMic));
    expect(musicAudio.volume).toBeCloseTo(1.0, 5);

    // always_duck overrides headphone -> ducks to 18%
    await act(async () => {
      await latestHook!.updatePreferences({ outputMode: 'headphone', musicDuckMode: 'always_duck' });
    });
    expect(screen.getByTestId('policy').textContent).toBe('headphone:true');
    applyMicSpeaking(Boolean(latestHook!.shouldDuckMusicOnMic));
    expect(musicAudio.volume).toBeCloseTo(0.18, 5);

    player.dispose();
    expect(getItemSpy).not.toHaveBeenCalled();
    expect(setItemSpy).not.toHaveBeenCalled();
  });

  it('ProviderSettingsPanel Voice & Mic tab renders Windows route status, updates all 3 preferences, and shows speaker keep_full warning', async () => {
    const updatePreferences = vi.fn(async () => {});
    const baseAudioOutput: UseAudioOutputRouteResult = {
      detectedRoute: {
        route: 'headphone',
        deviceName: 'Sony WH-1000XM5',
        formFactor: 3,
        source: 'wasapi_form_factor',
      },
      preferences: {
        outputMode: 'auto',
        smartBargeInEnabled: true,
        musicDuckMode: 'auto',
      },
      effectiveOutputRoute: 'headphone',
      shouldDuckMusicOnMic: false,
      isTauriDesktop: true,
      isSaving: false,
      refreshRoute: vi.fn(async () => {}),
      updatePreferences,
    };

    const { rerender } = render(
      <ProviderSettingsPanel
        profiles={[]}
        accessModes={[]}
        supportedModels={{}}
        config={null}
        vaultAvailable={true}
        vaultError={null}
        isLoading={false}
        isSubmitting={false}
        feedback={null}
        onSaveAndTest={vi.fn(async () => true)}
        onDeleteCredential={vi.fn(async () => true)}
        audioOutput={baseAudioOutput}
        initialTab="voice"
        onBackToStage={vi.fn()}
      />,
    );

    expect(screen.getByTestId('audio-route-status').textContent).toContain(
      'Windows đang phát hiện: Tai nghe (Sony WH-1000XM5)',
    );
    expect(screen.queryByText(/giữ 100% âm lượng nhạc có thể khiến micro nghe nhầm/i)).toBeNull();

    fireEvent.change(screen.getByLabelText('Thiết bị nghe'), { target: { value: 'speaker' } });
    expect(updatePreferences).toHaveBeenCalledWith({ outputMode: 'speaker' });

    fireEvent.change(screen.getByLabelText('Nhạc nền khi bạn nói'), {
      target: { value: 'keep_full' },
    });
    expect(updatePreferences).toHaveBeenCalledWith({ musicDuckMode: 'keep_full' });

    fireEvent.click(screen.getByRole('switch', { name: 'Ngắt lời thông minh 2 nhịp' }));
    expect(updatePreferences).toHaveBeenCalledWith({ smartBargeInEnabled: false });

    // Re-render with speaker + keep_full -> warning must appear
    rerender(
      <ProviderSettingsPanel
        profiles={[]}
        accessModes={[]}
        supportedModels={{}}
        config={null}
        vaultAvailable={true}
        vaultError={null}
        isLoading={false}
        isSubmitting={false}
        feedback={null}
        onSaveAndTest={vi.fn(async () => true)}
        onDeleteCredential={vi.fn(async () => true)}
        audioOutput={{
          ...baseAudioOutput,
          effectiveOutputRoute: 'speaker',
          preferences: {
            outputMode: 'speaker',
            musicDuckMode: 'keep_full',
            smartBargeInEnabled: false,
          },
        }}
        initialTab="voice"
        onBackToStage={vi.fn()}
      />,
    );
    expect(
      screen.getByText(/Khi dùng loa ngoài, giữ 100% âm lượng nhạc có thể khiến micro nghe nhầm lời bài hát/i),
    ).toBeTruthy();
  });

  it('disabling Smart Barge-In on headphone with echoGuardEnabled=true suppresses barge-in and clears any soft-duck during TTS playback', async () => {
    vi.useFakeTimers();
    let currentRms = 0.2;

    Object.defineProperty(navigator, 'mediaDevices', {
      configurable: true,
      value: {
        getUserMedia: vi.fn().mockResolvedValue({
          getTracks: () => [{ stop: vi.fn() }],
        }),
      },
    });

    class MinimalAudioContext {
      createMediaStreamSource = () => ({ connect: vi.fn(), disconnect: vi.fn() });
      createAnalyser = () => ({
        fftSize: 16,
        getFloatTimeDomainData: (arr: Float32Array) => {
          arr.fill(currentRms);
        },
      });
      close = vi.fn().mockResolvedValue(undefined);
    }
    vi.stubGlobal('AudioContext', MinimalAudioContext);
    class MinimalMediaRecorder {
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
        this.ondataavailable?.({
          data: new Blob([new Uint8Array([1, 2, 3, 4])], { type: 'audio/webm' }),
        });
        this.onstop?.();
      }
    }
    vi.stubGlobal('MediaRecorder', MinimalMediaRecorder);

    const onBargeIn = vi.fn();
    const onTtsSoftDuckChange = vi.fn();
    const onUtteranceReady = vi.fn(async () => {});

    const Harness: React.FC<{ smartBargeInEnabled: boolean; isSpeakingAudio: boolean }> = ({
      smartBargeInEnabled,
      isSpeakingAudio,
    }) => {
      const voice = useHandsFreeVoice({
        isSpeakingAudio,
        isThinking: false,
        effectiveOutputRoute: 'headphone',
        smartBargeInEnabled,
        echoGuardEnabled: !smartBargeInEnabled,
        autoStart: true,
        autoStartReady: true,
        onBargeIn,
        onTtsSoftDuckChange,
        onUtteranceReady,
      });
      return <span data-testid="hp-state">{voice.voiceState}</span>;
    };

    const { rerender } = render(
      <Harness smartBargeInEnabled={false} isSpeakingAudio={true} />,
    );
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    // Loud voice while Miku is speaking with Smart Barge-In OFF -> must NOT barge-in or soft-duck
    currentRms = 0.2;
    await act(async () => {
      vi.advanceTimersByTime(500);
    });
    expect(onBargeIn).not.toHaveBeenCalled();
    expect(onTtsSoftDuckChange).not.toHaveBeenCalledWith(true);

    // If user starts Stage-1 soft-duck then toggles Smart Barge-In OFF mid-TTS -> soft-duck clears immediately
    rerender(<Harness smartBargeInEnabled={true} isSpeakingAudio={true} />);
    await act(async () => {
      vi.advanceTimersByTime(200);
    });
    expect(onTtsSoftDuckChange).toHaveBeenLastCalledWith(true);

    rerender(<Harness smartBargeInEnabled={false} isSpeakingAudio={true} />);
    await act(async () => {
      vi.advanceTimersByTime(50);
    });
    expect(onTtsSoftDuckChange).toHaveBeenLastCalledWith(false);
    expect(onBargeIn).not.toHaveBeenCalled();

    // Post-TTS 0ms headphone release: speaking 50ms after TTS ends stays in hearing_speech (< 250ms) and emits utterance
    rerender(<Harness smartBargeInEnabled={false} isSpeakingAudio={false} />);
    currentRms = 0.15;
    await act(async () => {
      vi.advanceTimersByTime(50);
    });
    expect(screen.getByTestId('hp-state').textContent).toBe('hearing_speech');
    await act(async () => {
      vi.advanceTimersByTime(350);
    });
    expect(screen.getByTestId('hp-state').textContent).toBe('hearing_speech');

    currentRms = 0.0;
    await act(async () => {
      vi.advanceTimersByTime(800);
    });
    expect(onUtteranceReady).toHaveBeenCalledTimes(1);
  });
});
