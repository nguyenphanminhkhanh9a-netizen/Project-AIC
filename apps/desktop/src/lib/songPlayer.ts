import { LipSyncAnalyser } from './lipSyncAnalyser';
import type { MouthLevel, SongKind, SongLyricLine, SongTrigger } from './types';

export interface CharacterSongPlayerCallbacks {
  onPlayingChange?: (playing: boolean) => void;
  onMouthLevelChange?: (level: MouthLevel) => void;
  onLyricChange?: (lyric: string | null) => void;
  onError?: (message: string) => void;
}

export interface PlaySongInput {
  songId: string;
  title: string;
  kind: SongKind;
  trigger: SongTrigger;
  blob: Blob;
  volume: number;
  lyrics?: SongLyricLine[];
}

/**
 * Single-owner audio player for Character Songbook (`Main Window` only).
 * Drives `LipSyncAnalyser` mouth levels, synced lyrics, and smooth fade-out on barge-in.
 */
export class CharacterSongPlayer {
  private readonly callbacks: CharacterSongPlayerCallbacks;
  private readonly lipSync = new LipSyncAnalyser();
  private currentAudio: HTMLAudioElement | null = null;
  private currentObjectUrl: string | null = null;
  private fadeTimerId: number | null = null;
  private activeLyrics: SongLyricLine[] = [];
  private lastLyricText: string | null = null;
  private disposed = false;

  constructor(callbacks: CharacterSongPlayerCallbacks = {}) {
    this.callbacks = callbacks;
  }

  get isPlaying(): boolean {
    return this.currentAudio !== null;
  }

  private clearFadeTimer(): void {
    if (this.fadeTimerId !== null) {
      window.clearInterval(this.fadeTimerId);
      this.fadeTimerId = null;
    }
  }

  private cleanupAudioElement(emitStopped = true): void {
    const hadActivePlayback = this.currentAudio !== null || this.currentObjectUrl !== null;
    this.clearFadeTimer();
    this.lipSync.stop();
    if (this.currentAudio) {
      this.currentAudio.onended = null;
      this.currentAudio.onerror = null;
      this.currentAudio.ontimeupdate = null;
      try {
        this.currentAudio.pause();
        this.currentAudio.src = '';
      } catch {
        // Ignore teardown errors in headless environments
      }
      this.currentAudio = null;
    }
    if (this.currentObjectUrl) {
      URL.revokeObjectURL(this.currentObjectUrl);
      this.currentObjectUrl = null;
    }
    this.activeLyrics = [];
    if (this.lastLyricText !== null) {
      this.lastLyricText = null;
      this.callbacks.onLyricChange?.(null);
    }
    this.callbacks.onMouthLevelChange?.(0);
    if (emitStopped && hadActivePlayback) {
      this.callbacks.onPlayingChange?.(false);
    }
  }

  private emitCurrentLyric(currentTimeSec: number): void {
    if (this.activeLyrics.length === 0) {
      return;
    }
    let matched: SongLyricLine | null = null;
    for (const line of this.activeLyrics) {
      if (line.time_s <= currentTimeSec) {
        matched = line;
      } else {
        break;
      }
    }
    const nextText = matched
      ? matched.text_vi.trim() || matched.text_ja.trim() || null
      : null;
    if (nextText !== this.lastLyricText) {
      this.lastLyricText = nextText;
      this.callbacks.onLyricChange?.(nextText);
    }
  }

  async play(input: PlaySongInput): Promise<void> {
    if (this.disposed) {
      return;
    }
    this.cleanupAudioElement(false);

    const objectUrl = URL.createObjectURL(input.blob);
    const audio = new Audio(objectUrl);
    const clampedVol = Math.max(0.05, Math.min(1.0, Number.isFinite(input.volume) ? input.volume : 0.75));
    audio.volume = clampedVol;

    this.currentAudio = audio;
    this.currentObjectUrl = objectUrl;
    this.activeLyrics = [...(input.lyrics ?? [])].sort((a, b) => a.time_s - b.time_s);
    this.lastLyricText = null;
    this.callbacks.onPlayingChange?.(true);

    audio.ontimeupdate = () => {
      if (this.currentAudio === audio) {
        this.emitCurrentLyric(audio.currentTime || 0);
      }
    };
    audio.onended = () => {
      if (this.currentAudio === audio) {
        this.cleanupAudioElement();
      }
    };
    audio.onerror = () => {
      if (this.currentAudio === audio) {
        this.cleanupAudioElement();
        this.callbacks.onError?.('Không thể phát tệp nhạc của nhân vật.');
      }
    };

    this.lipSync.attach(audio, (level) => {
      if (this.currentAudio === audio) {
        this.callbacks.onMouthLevelChange?.(level);
      }
    });

    try {
      await audio.play();
    } catch {
      if (this.currentAudio === audio) {
        this.cleanupAudioElement();
        this.callbacks.onError?.('Trình duyệt chặn tự phát âm thanh hoặc tệp nhạc không hợp lệ.');
      }
    }
  }

  stop(options: { fadeOutMs?: number } = {}): void {
    const audio = this.currentAudio;
    if (!audio) {
      return;
    }
    const fadeOutMs = Math.max(0, options.fadeOutMs ?? 280);
    if (fadeOutMs <= 0 || this.disposed) {
      this.cleanupAudioElement();
      return;
    }

    this.clearFadeTimer();
    const startVol = audio.volume;
    const steps = 7;
    const stepMs = Math.max(15, Math.floor(fadeOutMs / steps));
    let currentStep = 0;

    this.fadeTimerId = window.setInterval(() => {
      if (this.currentAudio !== audio || this.disposed) {
        this.clearFadeTimer();
        return;
      }
      currentStep += 1;
      const ratio = Math.max(0, 1 - currentStep / steps);
      try {
        audio.volume = Math.max(0, Math.min(1, startVol * ratio));
      } catch {
        // Ignore read-only volume mocks
      }
      if (currentStep >= steps) {
        this.cleanupAudioElement();
      }
    }, stepMs);
  }

  dispose(): void {
    this.disposed = true;
    this.cleanupAudioElement();
    this.lipSync.dispose();
  }
}
