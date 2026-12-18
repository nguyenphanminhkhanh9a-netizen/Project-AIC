/**
 * Single-owner background music player for Companion Music (`Main Window` only).
 * Supports play, pause, resume, seek, smooth fade-in/out, and TTS voice ducking (28%).
 */

export interface CompanionMusicPlayerCallbacks {
  onEnded?: () => void;
  onError?: (err: unknown) => void;
  onTimeUpdate?: (currentTimeS: number, durationS: number) => void;
  onPlayStateChange?: (isPlaying: boolean) => void;
}

const DUCK_FACTOR = 0.28;
const MIC_DUCK_FACTOR = 0.18;

export class CompanionMusicPlayer {
  private audioEl: HTMLAudioElement | null = null;
  private objectUrl: string | null = null;
  private fadeTimer: number | null = null;
  private generation = 0;
  private baseVolume = 0.75;
  private ducked = false;
  private micDucked = false;
  private loopEnabled = false;
  private readonly callbacks: CompanionMusicPlayerCallbacks;

  constructor(callbacks: CompanionMusicPlayerCallbacks = {}) {
    this.callbacks = callbacks;
  }

  private clearFadeTimer(): void {
    if (this.fadeTimer !== null) {
      window.clearInterval(this.fadeTimer);
      this.fadeTimer = null;
    }
  }

  private effectiveVolume(): number {
    const clamped = Math.max(0, Math.min(1, this.baseVolume));
    const factor = Math.min(
      this.ducked ? DUCK_FACTOR : 1,
      this.micDucked ? MIC_DUCK_FACTOR : 1,
    );
    return clamped * factor;
  }

  private cleanupElement(): void {
    this.clearFadeTimer();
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
      URL.revokeObjectURL(this.objectUrl);
      this.objectUrl = null;
    }
  }

  isPlaying(): boolean {
    return this.audioEl !== null && !this.audioEl.paused && !this.audioEl.ended;
  }

  setVolume(volume: number): void {
    this.baseVolume = Math.max(0, Math.min(1, volume));
    if (this.audioEl) {
      this.clearFadeTimer();
      this.audioEl.volume = this.effectiveVolume();
    }
  }

  setDucked(ducked: boolean): void {
    if (this.ducked === ducked) {
      return;
    }
    this.ducked = ducked;
    if (this.audioEl) {
      this.clearFadeTimer();
      this.audioEl.volume = this.effectiveVolume();
    }
  }

  setMicDucked(ducked: boolean): void {
    if (this.micDucked === ducked) {
      return;
    }
    this.micDucked = ducked;
    if (this.audioEl) {
      this.clearFadeTimer();
      this.audioEl.volume = this.effectiveVolume();
    }
  }

  setLoop(loop: boolean): void {
    this.loopEnabled = loop;
    if (this.audioEl) {
      this.audioEl.loop = loop;
    }
  }

  seek(timeS: number): void {
    if (!this.audioEl || !Number.isFinite(timeS)) {
      return;
    }
    const duration = Number.isFinite(this.audioEl.duration) ? this.audioEl.duration : timeS;
    const clamped = Math.max(0, Math.min(timeS, Math.max(0, duration)));
    this.audioEl.currentTime = clamped;
    this.callbacks.onTimeUpdate?.(clamped, Number.isFinite(this.audioEl.duration) ? this.audioEl.duration : 0);
  }

  pause(): void {
    if (this.audioEl && !this.audioEl.paused) {
      this.audioEl.pause();
      this.callbacks.onPlayStateChange?.(false);
    }
  }

  async resume(): Promise<void> {
    if (this.audioEl && this.audioEl.paused) {
      try {
        await this.audioEl.play();
        this.callbacks.onPlayStateChange?.(true);
      } catch (err) {
        this.callbacks.onError?.(err);
      }
    }
  }

  async togglePause(): Promise<boolean> {
    if (!this.audioEl) {
      return false;
    }
    if (this.audioEl.paused) {
      await this.resume();
      return true;
    }
    this.pause();
    return false;
  }

  async play(
    audioUrl: string,
    sessionToken: string,
    options: { volume?: number; fadeInMs?: number; loop?: boolean } = {},
  ): Promise<void> {
    const myGen = ++this.generation;
    this.cleanupElement();

    if (typeof options.volume === 'number') {
      this.baseVolume = Math.max(0, Math.min(1, options.volume));
    }
    this.loopEnabled = Boolean(options.loop);
    const targetVolume = this.effectiveVolume();
    const fadeInMs = options.fadeInMs ?? 300;

    try {
      const response = await fetch(audioUrl, {
        method: 'GET',
        headers: {
          'X-AIC-Session-Token': sessionToken,
        },
      });
      if (myGen !== this.generation) {
        return;
      }
      if (!response.ok) {
        throw new Error(`Không thể tải tệp nhạc (${response.status})`);
      }

      const blob = await response.blob();
      if (myGen !== this.generation) {
        return;
      }

      const objUrl = URL.createObjectURL(blob);
      const audio = new Audio(objUrl);
      audio.preload = 'auto';
      audio.loop = this.loopEnabled;
      audio.volume = fadeInMs > 0 ? 0.01 : targetVolume;

      this.objectUrl = objUrl;
      this.audioEl = audio;

      audio.ontimeupdate = () => {
        if (myGen !== this.generation) return;
        const duration = Number.isFinite(audio.duration) ? audio.duration : 0;
        this.callbacks.onTimeUpdate?.(audio.currentTime, duration);
      };

      audio.onplay = () => {
        if (myGen !== this.generation) return;
        this.callbacks.onPlayStateChange?.(true);
      };

      audio.onpause = () => {
        if (myGen !== this.generation) return;
        this.callbacks.onPlayStateChange?.(false);
      };

      audio.onended = () => {
        if (myGen !== this.generation) return;
        this.cleanupElement();
        this.callbacks.onPlayStateChange?.(false);
        this.callbacks.onEnded?.();
      };

      audio.onerror = () => {
        if (myGen !== this.generation) return;
        this.cleanupElement();
        this.callbacks.onPlayStateChange?.(false);
        this.callbacks.onError?.(new Error('Không thể phát tệp nhạc này.'));
      };

      await audio.play();
      if (myGen !== this.generation) {
        this.cleanupElement();
        return;
      }

      if (fadeInMs > 0 && targetVolume > 0.01) {
        const steps = 10;
        const stepMs = Math.max(16, Math.floor(fadeInMs / steps));
        let tick = 0;
        this.fadeTimer = window.setInterval(() => {
          if (myGen !== this.generation || !this.audioEl) {
            this.clearFadeTimer();
            return;
          }
          tick += 1;
          const progress = Math.min(1, tick / steps);
          this.audioEl.volume = this.effectiveVolume() * progress;
          if (progress >= 1) {
            this.clearFadeTimer();
          }
        }, stepMs);
      }
    } catch (err) {
      if (myGen !== this.generation) {
        return;
      }
      this.cleanupElement();
      this.callbacks.onPlayStateChange?.(false);
      this.callbacks.onError?.(err);
    }
  }

  stop(fadeOutMs = 240): void {
    const myGen = ++this.generation;
    const audio = this.audioEl;
    if (!audio || fadeOutMs <= 0) {
      this.cleanupElement();
      this.callbacks.onPlayStateChange?.(false);
      return;
    }

    this.clearFadeTimer();
    const startVol = audio.volume;
    const steps = 8;
    const stepMs = Math.max(16, Math.floor(fadeOutMs / steps));
    let tick = 0;

    this.fadeTimer = window.setInterval(() => {
      if (myGen !== this.generation || !this.audioEl) {
        this.clearFadeTimer();
        return;
      }
      tick += 1;
      const remaining = Math.max(0, 1 - tick / steps);
      this.audioEl.volume = startVol * remaining;
      if (tick >= steps) {
        this.cleanupElement();
        this.callbacks.onPlayStateChange?.(false);
      }
    }, stepMs);
  }

  dispose(): void {
    this.generation += 1;
    this.cleanupElement();
  }
}
