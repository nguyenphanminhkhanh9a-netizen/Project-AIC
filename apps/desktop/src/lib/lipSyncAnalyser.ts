import type { MouthLevel } from './types';

const THROTTLE_MS = 65;
const FALLBACK_STEP_MS = 110;

interface AudioContextLike {
  createMediaElementSource: (el: HTMLAudioElement) => {
    connect: (dest: unknown) => void;
    disconnect: () => void;
  };
  createAnalyser: () => {
    fftSize: number;
    frequencyBinCount: number;
    getByteTimeDomainData: (array: Uint8Array) => void;
    connect: (dest: unknown) => void;
    disconnect: () => void;
  };
  destination: unknown;
  state?: string;
  resume?: () => Promise<void>;
  close?: () => Promise<void>;
}

function getAudioContextConstructor(): (new () => AudioContextLike) | null {
  if (typeof window === 'undefined') {
    return null;
  }
  const win = window as unknown as {
    AudioContext?: new () => AudioContextLike;
    webkitAudioContext?: new () => AudioContextLike;
  };
  return win.AudioContext ?? win.webkitAudioContext ?? null;
}

export function mapRmsToMouthLevel(rms: number): MouthLevel {
  if (rms >= 0.085) {
    return 2;
  }
  if (rms >= 0.025) {
    return 1;
  }
  return 0;
}

/**
 * Lightweight Web Audio RMS analyser mapping `HTMLAudioElement` amplitude
 * to 3 mouth levels (`0` closed, `1` half, `2` open), with graceful fallback
 * timer when `AudioContext` is unavailable (e.g. jsdom tests).
 */
export class LipSyncAnalyser {
  private audioContext: AudioContextLike | null = null;
  private activeSource: { disconnect: () => void } | null = null;
  private activeAnalyser: {
    fftSize: number;
    frequencyBinCount: number;
    getByteTimeDomainData: (array: Uint8Array) => void;
    connect: (dest: unknown) => void;
    disconnect: () => void;
  } | null = null;
  private timerId: number | null = null;
  private onLevelCallback: ((level: MouthLevel) => void) | null = null;
  private lastEmitted: MouthLevel = 0;
  private fallbackTick = 0;

  attach(audio: HTMLAudioElement, onLevel: (level: MouthLevel) => void): void {
    this.stop();
    this.onLevelCallback = onLevel;

    const AudioCtx = getAudioContextConstructor();
    if (!AudioCtx) {
      this.startFallbackLoop();
      return;
    }

    try {
      if (!this.audioContext) {
        this.audioContext = new AudioCtx();
      }
      if (this.audioContext.state === 'suspended' && typeof this.audioContext.resume === 'function') {
        void this.audioContext.resume().catch(() => {});
      }
      const source = this.audioContext.createMediaElementSource(audio);
      const analyser = this.audioContext.createAnalyser();
      analyser.fftSize = 256;
      source.connect(analyser);
      analyser.connect(this.audioContext.destination);

      this.activeSource = source;
      this.activeAnalyser = analyser;
      const samples = new Uint8Array(analyser.frequencyBinCount || 128);

      this.timerId = window.setInterval(() => {
        if (!this.activeAnalyser || !this.onLevelCallback) {
          return;
        }
        this.activeAnalyser.getByteTimeDomainData(samples);
        let sumSq = 0;
        for (let i = 0; i < samples.length; i += 1) {
          const normalized = (samples[i] - 128) / 128;
          sumSq += normalized * normalized;
        }
        const rms = samples.length > 0 ? Math.sqrt(sumSq / samples.length) : 0;
        this.emitLevel(mapRmsToMouthLevel(rms));
      }, THROTTLE_MS);
    } catch {
      this.cleanupNodes();
      this.startFallbackLoop();
    }
  }

  stop(): void {
    if (this.timerId !== null) {
      window.clearInterval(this.timerId);
      this.timerId = null;
    }
    this.cleanupNodes();
    if (this.lastEmitted !== 0) {
      this.lastEmitted = 0;
      this.onLevelCallback?.(0);
    } else {
      this.onLevelCallback?.(0);
    }
    this.onLevelCallback = null;
    this.fallbackTick = 0;
  }

  dispose(): void {
    this.stop();
    if (this.audioContext && typeof this.audioContext.close === 'function') {
      void this.audioContext.close().catch(() => {});
    }
    this.audioContext = null;
  }

  private startFallbackLoop(): void {
    const pattern: MouthLevel[] = [1, 2, 1, 0, 2, 1];
    this.timerId = window.setInterval(() => {
      const next = pattern[this.fallbackTick % pattern.length];
      this.fallbackTick += 1;
      this.emitLevel(next);
    }, FALLBACK_STEP_MS);
  }

  private emitLevel(level: MouthLevel): void {
    if (level !== this.lastEmitted) {
      this.lastEmitted = level;
      this.onLevelCallback?.(level);
    }
  }

  private cleanupNodes(): void {
    try {
      this.activeSource?.disconnect();
    } catch {
      // Ignore disconnect errors
    }
    try {
      this.activeAnalyser?.disconnect();
    } catch {
      // Ignore disconnect errors
    }
    this.activeSource = null;
    this.activeAnalyser = null;
  }
}
