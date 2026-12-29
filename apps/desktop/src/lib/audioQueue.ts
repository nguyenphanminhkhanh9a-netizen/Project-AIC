import { LipSyncAnalyser } from './lipSyncAnalyser';
import type { MouthLevel } from './types';

export interface QueuedAudioChunkInput {
  turnId: string;
  chunkIndex: number;
  audioId: string;
  isFinal?: boolean;
  pauseAfterMs?: number;
}

export interface AudioQueuePlayerOptions {
  fetchAudioBlob: (audioId: string) => Promise<Blob>;
  onSpeakingChange: (speaking: boolean) => void;
  onMouthLevelChange?: (level: MouthLevel) => void;
  onQueueDrained?: () => void;
  interChunkPauseMs?: number;
}

interface PendingSlot {
  turnId: string;
  chunkIndex: number;
  audioId: string;
  pauseAfterMs?: number;
  blobUrl: string | null;
  failed: boolean;
  ready: boolean;
}

const SOFT_DUCK_VOLUME = 0.22;
const DEFAULT_INTER_CHUNK_PAUSE_MS = 160;
const MAX_INTER_CHUNK_PAUSE_MS = 2000;

/**
 * Single-Owner sequential audio queue player with eager background prefetching,
 * stale-turn filtering, soft-ducking, and immediate barge-in revocation of all blob URLs.
 */
export class AudioQueuePlayer {
  private readonly fetchAudioBlob: (audioId: string) => Promise<Blob>;
  private readonly onSpeakingChange: (speaking: boolean) => void;
  private readonly onMouthLevelChange?: (level: MouthLevel) => void;
  private readonly onQueueDrained?: () => void;
  private readonly interChunkPauseMs: number;
  private readonly lipSyncAnalyser = new LipSyncAnalyser();

  private generation = 0;
  private activeTurnId: string | null = null;
  private nextPlayIndex = 0;
  private isPlaying = false;
  private softDucked = false;
  private hasEnqueuedSinceDrain = false;
  private pauseTimerId: number | null = null;
  private currentAudio: HTMLAudioElement | null = null;
  private currentAudioUrl: string | null = null;
  private readonly slots = new Map<number, PendingSlot>();
  private readonly cancelledTurnIds = new Set<string>();
  private readonly createdBlobUrls = new Set<string>();

  constructor(options: AudioQueuePlayerOptions) {
    this.fetchAudioBlob = options.fetchAudioBlob;
    this.onSpeakingChange = options.onSpeakingChange;
    this.onMouthLevelChange = options.onMouthLevelChange;
    this.onQueueDrained = options.onQueueDrained;
    this.interChunkPauseMs = options.interChunkPauseMs ?? DEFAULT_INTER_CHUNK_PAUSE_MS;
  }

  enqueue(chunk: QueuedAudioChunkInput): void {
    const turnId = chunk.turnId || 'default-turn';
    if (this.cancelledTurnIds.has(turnId)) {
      return;
    }

    if (this.activeTurnId !== null && this.activeTurnId !== turnId) {
      // A newer turn arrived: clear any leftover audio from the previous turn.
      this.clear();
    }
    this.activeTurnId = turnId;
    this.hasEnqueuedSinceDrain = true;

    const existingSlot = this.slots.get(chunk.chunkIndex);
    if (existingSlot?.blobUrl) {
      URL.revokeObjectURL(existingSlot.blobUrl);
      this.createdBlobUrls.delete(existingSlot.blobUrl);
    }

    const slot: PendingSlot = {
      turnId,
      chunkIndex: chunk.chunkIndex,
      audioId: chunk.audioId,
      pauseAfterMs: chunk.pauseAfterMs,
      blobUrl: null,
      failed: false,
      ready: false,
    };
    this.slots.set(chunk.chunkIndex, slot);

    const expectedGeneration = this.generation;
    void this.fetchAudioBlob(chunk.audioId)
      .then((blob) => {
        if (
          expectedGeneration !== this.generation ||
          this.cancelledTurnIds.has(turnId) ||
          this.activeTurnId !== turnId
        ) {
          return;
        }
        const blobUrl = URL.createObjectURL(blob);
        this.createdBlobUrls.add(blobUrl);
        slot.blobUrl = blobUrl;
        slot.ready = true;
        this.pumpQueue();
      })
      .catch(() => {
        if (expectedGeneration !== this.generation || this.activeTurnId !== turnId) {
          return;
        }
        slot.failed = true;
        slot.ready = true;
        this.pumpQueue();
      });
  }

  setSoftDucked(ducked: boolean): void {
    this.softDucked = ducked;
    if (this.currentAudio) {
      this.currentAudio.volume = ducked ? SOFT_DUCK_VOLUME : 1.0;
    }
  }

  cancelTurn(turnId?: string | null): void {
    if (turnId) {
      this.cancelledTurnIds.add(turnId);
      if (this.cancelledTurnIds.size > 64) {
        const oldest = this.cancelledTurnIds.values().next().value;
        if (oldest) {
          this.cancelledTurnIds.delete(oldest);
        }
      }
    }
    this.clear();
  }

  clear(): void {
    this.generation += 1;
    this.activeTurnId = null;
    this.nextPlayIndex = 0;
    this.softDucked = false;
    this.hasEnqueuedSinceDrain = false;

    if (this.pauseTimerId !== null) {
      window.clearTimeout(this.pauseTimerId);
      this.pauseTimerId = null;
    }

    if (this.currentAudio) {
      this.currentAudio.onended = null;
      this.currentAudio.onerror = null;
      this.currentAudio.pause();
      this.currentAudio = null;
    }
    this.lipSyncAnalyser.stop();
    this.onMouthLevelChange?.(0);
    this.currentAudioUrl = null;

    for (const url of this.createdBlobUrls) {
      URL.revokeObjectURL(url);
    }
    this.createdBlobUrls.clear();
    this.slots.clear();

    if (this.isPlaying) {
      this.isPlaying = false;
      this.onSpeakingChange(false);
    }
  }

  dispose(): void {
    this.clear();
    this.lipSyncAnalyser.dispose();
  }

  private pumpQueue(): void {
    if (this.currentAudio !== null || this.pauseTimerId !== null) {
      return;
    }

    while (true) {
      const nextSlot = this.slots.get(this.nextPlayIndex);
      if (!nextSlot || !nextSlot.ready) {
        if (this.slots.size === 0 && this.currentAudio === null) {
          if (this.isPlaying) {
            this.isPlaying = false;
            this.onSpeakingChange(false);
          }
          if (this.hasEnqueuedSinceDrain) {
            this.hasEnqueuedSinceDrain = false;
            this.onQueueDrained?.();
          }
        }
        return;
      }

      this.slots.delete(this.nextPlayIndex);
      this.nextPlayIndex += 1;

      if (nextSlot.failed || !nextSlot.blobUrl) {
        continue;
      }

      const blobUrl = nextSlot.blobUrl;
      const audio = new Audio(blobUrl);
      audio.volume = this.softDucked ? SOFT_DUCK_VOLUME : 1.0;
      const expectedGeneration = this.generation;
      this.currentAudio = audio;
      this.currentAudioUrl = blobUrl;

      if (!this.isPlaying) {
        this.isPlaying = true;
        this.onSpeakingChange(true);
      }

      const advance = () => {
        if (expectedGeneration !== this.generation) {
          return;
        }
        this.lipSyncAnalyser.stop();
        this.onMouthLevelChange?.(0);
        if (this.currentAudio) {
          this.currentAudio.onended = null;
          this.currentAudio.onerror = null;
          this.currentAudio = null;
        }
        if (this.currentAudioUrl) {
          URL.revokeObjectURL(this.currentAudioUrl);
          this.createdBlobUrls.delete(this.currentAudioUrl);
          this.currentAudioUrl = null;
        }
        const effectivePauseMs =
          typeof nextSlot.pauseAfterMs === 'number' && Number.isFinite(nextSlot.pauseAfterMs)
            ? Math.max(0, Math.min(MAX_INTER_CHUNK_PAUSE_MS, Math.round(nextSlot.pauseAfterMs)))
            : this.interChunkPauseMs;

        if (this.slots.size > 0 && effectivePauseMs > 0) {
          this.pauseTimerId = window.setTimeout(() => {
            this.pauseTimerId = null;
            if (expectedGeneration !== this.generation) {
              return;
            }
            this.pumpQueue();
          }, effectivePauseMs);
          return;
        }
        this.pumpQueue();
      };

      audio.onended = advance;
      audio.onerror = advance;
      if (this.onMouthLevelChange) {
        this.lipSyncAnalyser.attach(audio, this.onMouthLevelChange);
      }
      void audio.play().catch(() => {
        advance();
      });
      return;
    }
  }
}
