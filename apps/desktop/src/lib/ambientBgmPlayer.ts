/**
 * Dedicated Ambient BGM audio engine (separate from CompanionMusicPlayer / Songbook).
 *
 * Features:
 * - Never uses native `audio.loop = true` so end-of-track transitions fade out smoothly
 *   over the final 3.0s and fade back in over 2.5s on loop/next.
 * - Independent TTS ducking (28%) and Mic ducking (18%) with smooth volume ramps.
 * - Yield/resume support for Songbook coexistence without revoking the loaded blob URL.
 * - Graceful Chromium/WebView2 Autoplay Policy handling (`'autoplay_blocked'`).
 * - Monotonic generation counter & full cleanup/URL revocation on dispose().
 */

export type AmbientPlayResult = 'playing' | 'autoplay_blocked' | 'cancelled';

export interface AmbientBgmPlayerCallbacks {
  onTrackCycleEnded?: () => void;
  onTimeUpdate?: (currentTimeS: number, durationS: number) => void;
  onPlayStateChange?: (isPlaying: boolean) => void;
  onError?: (err: unknown) => void;
}

export const AMBIENT_TTS_DUCK_FACTOR = 0.28;
export const AMBIENT_MIC_DUCK_FACTOR = 0.18;
export const AMBIENT_END_FADE_OUT_S = 3.0;
export const AMBIENT_CYCLE_FADE_IN_MS = 2500;
const MANUAL_FADE_OUT_MS = 600;
const MANUAL_FADE_IN_MS = 700;
const DUCK_FADE_MS = 220;
const MIC_DUCK_FADE_MS = 150;
const FADE_TICK_MS = 30;
const END_CYCLE_EPSILON_S = 0.08;

function clamp01(value: number): number {
  if (!Number.isFinite(value)) {
    return 0;
  }
  return Math.max(0, Math.min(1, value));
}

function smoothstep(t: number): number {
  const x = clamp01(t);
  return x * x * (3 - 2 * x);
}

export class AmbientBgmPlayer {
  private audioEl: HTMLAudioElement | null = null;
  private objectUrl: string | null = null;
  private fadeTimer: number | null = null;
  private pendingFadeResolve: (() => void) | null = null;
  private generation = 0;
  private baseVolume = 0.35;
  private ducked = false;
  private micDucked = false;
  private muted = false;
  private inEndFade = false;
  private cycleTriggered = false;
  private readonly callbacks: AmbientBgmPlayerCallbacks;

  constructor(callbacks: AmbientBgmPlayerCallbacks = {}) {
    this.callbacks = callbacks;
  }

  private finishFadeTimerOnly(): void {
    if (this.fadeTimer !== null) {
      window.clearInterval(this.fadeTimer);
      this.fadeTimer = null;
    }
  }

  private clearFadeTimer(): void {
    this.finishFadeTimerOnly();
    if (this.pendingFadeResolve !== null) {
      const resolvePending = this.pendingFadeResolve;
      this.pendingFadeResolve = null;
      resolvePending();
    }
  }

  private targetVolume(): number {
    if (this.muted) {
      return 0;
    }
    const factor = Math.min(
      this.ducked ? AMBIENT_TTS_DUCK_FACTOR : 1,
      this.micDucked ? AMBIENT_MIC_DUCK_FACTOR : 1,
    );
    return clamp01(this.baseVolume) * factor;
  }

  private startVolumeRamp(
    toVolume: number,
    durationMs: number,
    expectedGen: number,
    onDone?: () => void,
  ): void {
    this.clearFadeTimer();
    const audio = this.audioEl;
    if (!audio) {
      onDone?.();
      return;
    }
    const target = clamp01(toVolume);
    if (durationMs <= 0) {
      audio.volume = target;
      onDone?.();
      return;
    }
    const startVol = clamp01(audio.volume);
    const steps = Math.max(1, Math.round(durationMs / FADE_TICK_MS));
    let step = 0;
    this.fadeTimer = window.setInterval(() => {
      if (expectedGen !== this.generation || this.audioEl !== audio) {
        this.clearFadeTimer();
        return;
      }
      step += 1;
      const progress = Math.min(1, step / steps);
      audio.volume = clamp01(startVol + (target - startVol) * progress);
      if (progress >= 1) {
        this.finishFadeTimerOnly();
        onDone?.();
      }
    }, FADE_TICK_MS);
  }

  private cleanupElement(): void {
    this.clearFadeTimer();
    this.inEndFade = false;
    this.cycleTriggered = false;
    if (this.audioEl) {
      this.audioEl.pause();
      this.audioEl.ontimeupdate = null;
      this.audioEl.onended = null;
      this.audioEl.onerror = null;
      this.audioEl.onplay = null;
      this.audioEl.onpause = null;
      this.audioEl.src = '';
      this.audioEl = null;
    }
    if (this.objectUrl) {
      try {
        URL.revokeObjectURL(this.objectUrl);
      } catch {
        // Ignore revoke errors in test environments
      }
      this.objectUrl = null;
    }
  }

  private triggerCycleEnded(expectedGen: number): void {
    if (expectedGen !== this.generation || this.cycleTriggered) {
      return;
    }
    this.cycleTriggered = true;
    this.clearFadeTimer();
    this.callbacks.onTrackCycleEnded?.();
  }

  private wireElementEvents(audio: HTMLAudioElement, expectedGen: number): void {
    audio.onplay = () => {
      if (expectedGen === this.generation) {
        this.callbacks.onPlayStateChange?.(true);
      }
    };
    audio.onpause = () => {
      if (expectedGen === this.generation) {
        this.callbacks.onPlayStateChange?.(false);
      }
    };
    audio.ontimeupdate = () => {
      if (expectedGen !== this.generation || this.audioEl !== audio) {
        return;
      }
      const duration = Number.isFinite(audio.duration) ? audio.duration : 0;
      const current = Number.isFinite(audio.currentTime) ? audio.currentTime : 0;
      this.callbacks.onTimeUpdate?.(current, duration);

      if (duration > AMBIENT_END_FADE_OUT_S + 0.5) {
        const remaining = duration - current;
        if (remaining <= END_CYCLE_EPSILON_S) {
          audio.volume = 0;
          this.triggerCycleEnded(expectedGen);
          return;
        }
        if (remaining <= AMBIENT_END_FADE_OUT_S) {
          if (!this.inEndFade) {
            this.inEndFade = true;
            this.clearFadeTimer();
          }
          const ratio = smoothstep(remaining / AMBIENT_END_FADE_OUT_S);
          audio.volume = clamp01(this.targetVolume() * ratio);
        }
      }
    };
    audio.onended = () => {
      if (expectedGen !== this.generation) {
        return;
      }
      this.triggerCycleEnded(expectedGen);
    };
    audio.onerror = (ev) => {
      if (expectedGen === this.generation) {
        this.callbacks.onError?.(ev);
      }
    };
  }

  private isAutoplayBlockedError(err: unknown): boolean {
    if (!err || typeof err !== 'object') {
      return false;
    }
    const name = 'name' in err ? String((err as { name?: unknown }).name) : '';
    return name === 'NotAllowedError';
  }

  isPlaying(): boolean {
    return this.audioEl !== null && !this.audioEl.paused && !this.audioEl.ended;
  }

  hasLoadedTrack(): boolean {
    return this.audioEl !== null && this.objectUrl !== null;
  }

  setVolume(volume: number): void {
    this.baseVolume = clamp01(volume);
    if (this.audioEl && !this.inEndFade) {
      this.clearFadeTimer();
      this.audioEl.volume = this.targetVolume();
    }
  }

  setDucked(ducked: boolean): void {
    if (this.ducked === ducked) {
      return;
    }
    this.ducked = ducked;
    if (this.audioEl && !this.inEndFade) {
      this.startVolumeRamp(this.targetVolume(), DUCK_FADE_MS, this.generation);
    }
  }

  setMicDucked(ducked: boolean): void {
    if (this.micDucked === ducked) {
      return;
    }
    this.micDucked = ducked;
    if (this.audioEl && !this.inEndFade) {
      this.startVolumeRamp(this.targetVolume(), MIC_DUCK_FADE_MS, this.generation);
    }
  }

  setMuted(muted: boolean): void {
    if (this.muted === muted) {
      return;
    }
    this.muted = muted;
    if (this.audioEl && !this.inEndFade) {
      this.clearFadeTimer();
      this.audioEl.volume = this.targetVolume();
    }
  }

  async playBlob(
    blob: Blob,
    options?: { fadeInMs?: number; fadeOutPreviousMs?: number },
  ): Promise<AmbientPlayResult> {
    const fadeInMs = options?.fadeInMs ?? MANUAL_FADE_IN_MS;
    const prevFadeOutMs = options?.fadeOutPreviousMs ?? 0;
    const gen = ++this.generation;

    if (prevFadeOutMs > 0 && this.audioEl && !this.audioEl.paused) {
      await this.fadeOutAndPause(prevFadeOutMs, gen);
      if (gen !== this.generation) {
        return 'cancelled';
      }
    }

    this.cleanupElement();

    const objectUrl = URL.createObjectURL(blob);
    const audio = new Audio(objectUrl);
    audio.loop = false;
    audio.preload = 'auto';
    audio.volume = 0;

    this.objectUrl = objectUrl;
    this.audioEl = audio;
    this.inEndFade = false;
    this.cycleTriggered = false;
    this.wireElementEvents(audio, gen);

    try {
      await audio.play();
      if (gen !== this.generation) {
        if (this.audioEl !== audio) {
          audio.pause();
          audio.src = '';
          try {
            URL.revokeObjectURL(objectUrl);
          } catch {
            // Ignore revoke errors
          }
        }
        return 'cancelled';
      }
      this.startVolumeRamp(this.targetVolume(), fadeInMs, gen);
      return 'playing';
    } catch (err) {
      if (gen !== this.generation) {
        if (this.audioEl !== audio) {
          audio.pause();
          audio.src = '';
          try {
            URL.revokeObjectURL(objectUrl);
          } catch {
            // Ignore revoke errors
          }
        }
        return 'cancelled';
      }
      if (this.isAutoplayBlockedError(err)) {
        this.callbacks.onPlayStateChange?.(false);
        return 'autoplay_blocked';
      }
      this.callbacks.onError?.(err);
      return 'cancelled';
    }
  }

  async replayCurrent(fadeInMs = AMBIENT_CYCLE_FADE_IN_MS): Promise<AmbientPlayResult> {
    const audio = this.audioEl;
    if (!audio) {
      return 'cancelled';
    }
    const gen = this.generation;
    this.clearFadeTimer();
    this.inEndFade = false;
    this.cycleTriggered = false;
    audio.currentTime = 0;
    audio.volume = 0;
    try {
      await audio.play();
      if (gen !== this.generation) {
        return 'cancelled';
      }
      this.startVolumeRamp(this.targetVolume(), fadeInMs, gen);
      return 'playing';
    } catch (err) {
      if (gen !== this.generation) {
        return 'cancelled';
      }
      if (this.isAutoplayBlockedError(err)) {
        this.callbacks.onPlayStateChange?.(false);
        return 'autoplay_blocked';
      }
      this.callbacks.onError?.(err);
      return 'cancelled';
    }
  }

  private fadeOutAndPause(fadeOutMs: number, expectedGen: number): Promise<void> {
    this.clearFadeTimer();
    const audio = this.audioEl;
    if (!audio || audio.paused) {
      return Promise.resolve();
    }
    if (fadeOutMs <= 0) {
      audio.volume = 0;
      audio.pause();
      return Promise.resolve();
    }
    return new Promise((resolve) => {
      this.pendingFadeResolve = resolve;
      this.startVolumeRamp(0, fadeOutMs, expectedGen, () => {
        this.pendingFadeResolve = null;
        if (expectedGen === this.generation && this.audioEl === audio) {
          audio.pause();
        }
        resolve();
      });
    });
  }

  async pause(fadeOutMs = MANUAL_FADE_OUT_MS): Promise<void> {
    await this.fadeOutAndPause(fadeOutMs, this.generation);
  }

  async resume(fadeInMs = MANUAL_FADE_IN_MS): Promise<AmbientPlayResult> {
    const audio = this.audioEl;
    if (!audio) {
      return 'cancelled';
    }
    const gen = this.generation;
    this.inEndFade = false;
    audio.volume = 0;
    try {
      await audio.play();
      if (gen !== this.generation) {
        return 'cancelled';
      }
      this.startVolumeRamp(this.targetVolume(), fadeInMs, gen);
      return 'playing';
    } catch (err) {
      if (gen !== this.generation) {
        return 'cancelled';
      }
      if (this.isAutoplayBlockedError(err)) {
        this.callbacks.onPlayStateChange?.(false);
        return 'autoplay_blocked';
      }
      this.callbacks.onError?.(err);
      return 'cancelled';
    }
  }

  async yieldToSongbook(fadeOutMs = 600): Promise<void> {
    await this.fadeOutAndPause(fadeOutMs, this.generation);
  }

  async resumeFromSongbook(fadeInMs = 800): Promise<AmbientPlayResult> {
    return this.resume(fadeInMs);
  }

  async stop(fadeOutMs = MANUAL_FADE_OUT_MS): Promise<void> {
    const gen = ++this.generation;
    if (fadeOutMs > 0 && this.audioEl && !this.audioEl.paused) {
      await this.fadeOutAndPause(fadeOutMs, gen);
      if (gen !== this.generation) {
        return;
      }
    }
    this.cleanupElement();
    this.callbacks.onPlayStateChange?.(false);
    this.callbacks.onTimeUpdate?.(0, 0);
  }

  dispose(): void {
    this.generation += 1;
    this.cleanupElement();
  }
}
