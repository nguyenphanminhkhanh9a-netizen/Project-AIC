import React from 'react';
import { act, render, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useHandsFreeVoice } from '../hooks/useHandsFreeVoice';
import {
  downsampleFloat32,
  encodePcm16Wav,
  PcmRingBuffer,
} from '../lib/pcmWavEncoder';
import { CompanionMusicPlayer } from '../lib/songPlayer';
import {
  computeSpectralFeatures,
  type SpectralFrameFeatures,
  VoiceActivityDetector,
} from '../lib/voiceVad';

class MockAudioElement {
  src: string;
  preload = '';
  loop = false;
  volume = 1;
  paused = false;
  ended = false;
  currentTime = 0;
  duration = 120;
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

describe('Adaptive Spectral VAD, Pre-roll WAV Encoder & Music Mic Ducking (PR #72)', () => {
  beforeEach(() => {
    mockAudioInstances.length = 0;
    vi.stubGlobal('Audio', MockAudioElement as unknown as typeof Audio);
    URL.createObjectURL = vi.fn(() => 'blob:mock-music');
    URL.revokeObjectURL = vi.fn();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.clearAllMocks();
  });

  it('adapts noise floor in a steady noisy room (rms=0.035) and cuts speech_end cleanly at 750ms instead of hanging', () => {
    const vad = new VoiceActivityDetector({
      startThreshold: 0.025,
      stopThreshold: 0.015,
      minSpeechMs: 300,
      silenceTimeoutMs: 750,
      confirmFrames: 3,
    });

    const fanNoiseSpectral: SpectralFrameFeatures = {
      voiceBandRatio: 0.22,
      spectralFlatness: 0.91,
    };
    const voiceSpectral: SpectralFrameFeatures = {
      voiceBandRatio: 0.72,
      spectralFlatness: 0.24,
    };

    // Room has steady fan noise rms = 0.035 -> never triggers speech_start, floor tracks ~0.035
    let t = 0;
    for (let i = 0; i < 12; i += 1) {
      const step = vad.processFrame(0.035, t, 1.0, fanNoiseSpectral);
      expect(step.transition).toBe('none');
      t += 50;
    }
    expect(vad.currentNoiseFloor).toBeGreaterThanOrEqual(0.03);

    // User speaks clearly above adaptive floor (rms = 0.12)
    expect(vad.processFrame(0.12, t, 1.0, voiceSpectral).transition).toBe('none');
    t += 50;
    expect(vad.processFrame(0.12, t, 1.0, voiceSpectral).transition).toBe('none');
    t += 50;
    expect(vad.processFrame(0.12, t, 1.0, voiceSpectral).transition).toBe('speech_start');
    t += 50;

    // Sustain speech for 400ms more
    for (let i = 0; i < 8; i += 1) {
      expect(vad.processFrame(0.11, t, 1.0, voiceSpectral).transition).toBe('none');
      t += 50;
    }

    // User stops speaking; room stays at noisy rms = 0.035 -> cuts cleanly at 750ms
    let endedAtMs: number | null = null;
    const stopSpeechAt = t - 50;
    for (let i = 0; i < 20; i += 1) {
      const step = vad.processFrame(0.035, t, 1.0, fanNoiseSpectral);
      if (step.transition === 'speech_end') {
        endedAtMs = t;
        expect(step.durationMs).toBeGreaterThanOrEqual(450);
        break;
      }
      t += 50;
    }

    expect(endedAtMs).not.toBeNull();
    expect((endedAtMs as number) - stopSpeechAt).toBe(750);
  });

  it('rejects 50ms keyboard clicks and flat noise, while preserving short 350ms commands via pendingStartMs', () => {
    const vad = new VoiceActivityDetector({
      startThreshold: 0.025,
      stopThreshold: 0.015,
      minSpeechMs: 300,
      silenceTimeoutMs: 750,
      confirmFrames: 3,
    });

    const voiceSpectral: SpectralFrameFeatures = {
      voiceBandRatio: 0.68,
      spectralFlatness: 0.28,
    };
    const flatNoiseSpectral: SpectralFrameFeatures = {
      voiceBandRatio: 0.15,
      spectralFlatness: 0.92,
    };

    // Baseline quiet frame
    expect(vad.processFrame(0.005, 0, 1.0, flatNoiseSpectral).transition).toBe('none');

    // Isolated 50ms keyboard taps (1 frame loud, then quiet) must never accumulate to speech_start
    expect(vad.processFrame(0.18, 50, 1.0, voiceSpectral).transition).toBe('none');
    expect(vad.processFrame(0.005, 100, 1.0, flatNoiseSpectral).transition).toBe('none');
    expect(vad.processFrame(0.18, 150, 1.0, voiceSpectral).transition).toBe('none');
    expect(vad.processFrame(0.005, 200, 1.0, flatNoiseSpectral).transition).toBe('none');
    expect(vad.processFrame(0.18, 250, 1.0, voiceSpectral).transition).toBe('none');
    expect(vad.isSpeaking).toBe(false);

    // Continuous loud flat noise (even 5 frames) must never trigger speech_start
    for (let t = 300; t <= 500; t += 50) {
      expect(vad.processFrame(0.15, t, 1.0, flatNoiseSpectral).transition).toBe('none');
    }
    expect(vad.isSpeaking).toBe(false);

    // Short 350ms command ("Tắt nhạc") starting at t=1000ms -> t=1350ms
    expect(vad.processFrame(0.11, 1000, 1.0, voiceSpectral).transition).toBe('none');
    expect(vad.processFrame(0.11, 1050, 1.0, voiceSpectral).transition).toBe('none');
    expect(vad.processFrame(0.11, 1100, 1.0, voiceSpectral).transition).toBe('speech_start');
    for (let t = 1150; t <= 1350; t += 50) {
      expect(vad.processFrame(0.1, t, 1.0, voiceSpectral).transition).toBe('none');
    }

    // Flat noise during trailing silence must NOT reset the silence clock
    for (let t = 1400; t < 2100; t += 50) {
      expect(vad.processFrame(0.08, t, 1.0, flatNoiseSpectral).transition).toBe('none');
    }
    const endStep = vad.processFrame(0.08, 2100, 1.0, flatNoiseSpectral);
    expect(endStep.transition).toBe('speech_end');
    expect(endStep.durationMs).toBe(350);

    // Verify computeSpectralFeatures separates harmonic voice vs flat white noise
    const fftSize = 1024;
    const sampleRate = 48000;
    const flatDb = new Float32Array(fftSize / 2).fill(-30);
    const flatFeatures = computeSpectralFeatures(flatDb, sampleRate, fftSize);
    expect(flatFeatures.spectralFlatness).toBeGreaterThan(0.95);

    const voiceDb = new Float32Array(fftSize / 2).fill(-90);
    // Strong vocal harmonic peaks at ~500 Hz, 1000 Hz, 1500 Hz
    const binHz = sampleRate / fftSize;
    voiceDb[Math.round(500 / binHz)] = -12;
    voiceDb[Math.round(1000 / binHz)] = -14;
    voiceDb[Math.round(1500 / binHz)] = -18;
    const voiceFeatures = computeSpectralFeatures(voiceDb, sampleRate, fftSize);
    expect(voiceFeatures.voiceBandRatio).toBeGreaterThan(0.8);
    expect(voiceFeatures.spectralFlatness).toBeLessThan(0.2);
  });

  it('PcmRingBuffer preserves 400ms pre-roll and encodePcm16Wav creates valid 16 kHz mono RIFF/WAVE', async () => {
    const sampleRate = 48000;
    const preRollCapacity = Math.round(sampleRate * 0.4); // 19200 samples
    const ring = new PcmRingBuffer(preRollCapacity);

    // Push 30000 ascending samples in 3000-sample chunks -> wraps around ring buffer
    const totalPushed = 30000;
    for (let offset = 0; offset < totalPushed; offset += 3000) {
      const chunk = new Float32Array(3000);
      for (let i = 0; i < 3000; i += 1) {
        chunk[i] = (offset + i) / totalPushed;
      }
      ring.push(chunk);
    }

    const snap = ring.snapshot();
    expect(snap.length).toBe(preRollCapacity);
    expect(snap[0]).toBeCloseTo((totalPushed - preRollCapacity) / totalPushed, 5);
    expect(snap[snap.length - 1]).toBeCloseTo((totalPushed - 1) / totalPushed, 5);

    const downsampled = downsampleFloat32(snap, sampleRate, 16000);
    expect(downsampled.length).toBe(6400); // exact 400ms at 16 kHz

    const wavBlob = encodePcm16Wav(downsampled, 16000);
    expect(wavBlob.type).toBe('audio/wav');
    expect(wavBlob.size).toBe(44 + downsampled.length * 2);

    const wavBuffer = await new Promise<ArrayBuffer>((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(reader.result as ArrayBuffer);
      reader.onerror = () => reject(reader.error ?? new Error('FileReader failed'));
      reader.readAsArrayBuffer(wavBlob);
    });
    const bytes = new Uint8Array(wavBuffer);
    const view = new DataView(bytes.buffer);
    const ascii = (start: number, len: number) =>
      String.fromCharCode(...bytes.slice(start, start + len));

    expect(ascii(0, 4)).toBe('RIFF');
    expect(view.getUint32(4, true)).toBe(36 + downsampled.length * 2);
    expect(ascii(8, 4)).toBe('WAVE');
    expect(ascii(12, 4)).toBe('fmt ');
    expect(view.getUint16(20, true)).toBe(1); // PCM
    expect(view.getUint16(22, true)).toBe(1); // Mono
    expect(view.getUint32(24, true)).toBe(16000); // 16 kHz
    expect(view.getUint16(34, true)).toBe(16); // 16-bit
    expect(ascii(36, 4)).toBe('data');
    expect(view.getUint32(40, true)).toBe(downsampled.length * 2);
  });

  it('CompanionMusicPlayer keeps TTS duck (0.28) and Mic duck (0.18) independent across all toggle orders', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(
        new Response(new Blob([new Uint8Array([1, 2, 3, 4])], { type: 'audio/mpeg' }), {
          status: 200,
        }),
      ),
    );

    const player = new CompanionMusicPlayer();
    await player.play('http://127.0.0.1:43123/api/v1/characters/miku_nakano/songs/s1/audio', 'tok', {
      volume: 1.0,
      fadeInMs: 0,
    });

    expect(mockAudioInstances.length).toBe(1);
    const audio = mockAudioInstances[0];
    expect(audio.volume).toBeCloseTo(1.0, 5);

    // Order A: TTS on -> Mic on -> TTS off -> Mic off
    player.setDucked(true);
    expect(audio.volume).toBeCloseTo(0.28, 5);

    player.setMicDucked(true);
    expect(audio.volume).toBeCloseTo(0.18, 5);

    player.setDucked(false);
    expect(audio.volume).toBeCloseTo(0.18, 5);

    player.setMicDucked(false);
    expect(audio.volume).toBeCloseTo(1.0, 5);

    // Order B: Mic on -> TTS on -> Mic off -> TTS off
    player.setMicDucked(true);
    expect(audio.volume).toBeCloseTo(0.18, 5);

    player.setDucked(true);
    expect(audio.volume).toBeCloseTo(0.18, 5);

    player.setMicDucked(false);
    expect(audio.volume).toBeCloseTo(0.28, 5);

    player.setDucked(false);
    expect(audio.volume).toBeCloseTo(1.0, 5);

    // Scaled with non-unity baseVolume
    player.setVolume(0.5);
    player.setMicDucked(true);
    expect(audio.volume).toBeCloseTo(0.5 * 0.18, 5);

    player.dispose();
  });

  it('aborts cleanly with zero stream/AudioContext leaks or fallback mutation when cancelled during audioWorklet.addModule', async () => {
    for (const rejectMode of [false, true]) {
      const trackStop = vi.fn();
      const closeAudioCtx = vi.fn().mockResolvedValue(undefined);
      const createScriptProcessor = vi.fn();
      let settleAddModule: (() => void) | null = null;
      let rejectAddModule: ((err: Error) => void) | null = null;

      Object.defineProperty(navigator, 'mediaDevices', {
        configurable: true,
        value: {
          getUserMedia: vi.fn().mockResolvedValue({
            getTracks: () => [{ stop: trackStop }],
          }),
        },
      });

      class PendingWorkletAudioContext {
        sampleRate = 48000;
        destination = {};
        audioWorklet = {
          addModule: vi.fn(
            () =>
              new Promise<void>((resolve, reject) => {
                settleAddModule = resolve;
                rejectAddModule = reject;
              }),
          ),
        };
        createMediaStreamSource = () => ({ connect: vi.fn(), disconnect: vi.fn() });
        createAnalyser = () => ({
          fftSize: 1024,
          frequencyBinCount: 512,
          getFloatTimeDomainData: vi.fn(),
          getFloatFrequencyData: vi.fn(),
        });
        createScriptProcessor = createScriptProcessor;
        createGain = () => ({ gain: { value: 1 }, connect: vi.fn(), disconnect: vi.fn() });
        close = closeAudioCtx;
      }

      class MockAudioWorkletNode {
        port = { onmessage: null as ((ev: MessageEvent<unknown>) => void) | null };
        connect = vi.fn();
        disconnect = vi.fn();
      }

      vi.stubGlobal('AudioContext', PendingWorkletAudioContext);
      vi.stubGlobal('AudioWorkletNode', MockAudioWorkletNode);

      const Harness: React.FC = () => {
        const voice = useHandsFreeVoice({
          isSpeakingAudio: false,
          isThinking: false,
          autoStart: true,
          autoStartReady: true,
          onBargeIn: vi.fn(),
          onUtteranceReady: vi.fn(async () => {}),
        });
        return <span>{voice.voiceState}</span>;
      };

      const { unmount } = render(<Harness />);
      await waitFor(() => {
        expect(settleAddModule).not.toBeNull();
      });

      // Unmount while addModule is still pending
      unmount();
      expect(trackStop).toHaveBeenCalledTimes(1);
      expect(closeAudioCtx).toHaveBeenCalledTimes(1);

      // Settle pending addModule (resolve or reject) -> must NOT invoke ScriptProcessor fallback
      await act(async () => {
        if (rejectMode) {
          rejectAddModule?.(new Error('Context closed'));
        } else {
          settleAddModule?.();
        }
        await Promise.resolve();
      });

      expect(createScriptProcessor).not.toHaveBeenCalled();
    }
  });
});
