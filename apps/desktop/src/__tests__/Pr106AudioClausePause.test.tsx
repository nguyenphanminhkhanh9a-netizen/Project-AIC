import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AudioQueuePlayer } from '../lib/audioQueue';

class MockAudio {
  src: string;
  volume = 1;
  onended: (() => void) | null = null;
  onerror: (() => void) | null = null;
  play = vi.fn().mockResolvedValue(undefined);
  pause = vi.fn();

  constructor(src: string) {
    this.src = src;
    mockAudioInstances.push(this);
  }
}

let mockAudioInstances: MockAudio[] = [];
let urlCounter = 0;

async function flushMicrotasks(): Promise<void> {
  for (let i = 0; i < 6; i += 1) {
    await Promise.resolve();
  }
}

describe('PR #106 AudioQueuePlayer per-chunk pauseAfterMs', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    mockAudioInstances = [];
    urlCounter = 0;
    vi.stubGlobal('Audio', MockAudio);
    URL.createObjectURL = vi.fn(() => `blob:pr106-${++urlCounter}`);
    URL.revokeObjectURL = vi.fn();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.clearAllMocks();
  });

  it('plays next chunk immediately when pauseAfterMs is 0 and waits 160ms when omitted', async () => {
    const fetchAudioBlob = vi.fn(
      (id: string) => Promise.resolve(new Blob([id], { type: 'audio/wav' })),
    );
    const queue = new AudioQueuePlayer({
      fetchAudioBlob,
      onSpeakingChange: vi.fn(),
      interChunkPauseMs: 160,
    });

    queue.enqueue({ turnId: 't1', chunkIndex: 0, audioId: 'a0', pauseAfterMs: 0 });
    queue.enqueue({ turnId: 't1', chunkIndex: 1, audioId: 'a1' });
    queue.enqueue({ turnId: 't1', chunkIndex: 2, audioId: 'a2', isFinal: true });
    await flushMicrotasks();

    expect(mockAudioInstances).toHaveLength(1);

    // Chunk 0 has pauseAfterMs: 0 -> chunk 1 plays immediately without advancing timers
    mockAudioInstances[0].onended?.();
    expect(mockAudioInstances).toHaveLength(2);
    expect(URL.revokeObjectURL).toHaveBeenCalledWith('blob:pr106-1');

    // Chunk 1 omits pauseAfterMs -> uses default 160ms pause
    mockAudioInstances[1].onended?.();
    expect(mockAudioInstances).toHaveLength(2);

    vi.advanceTimersByTime(100);
    expect(mockAudioInstances).toHaveLength(2);

    vi.advanceTimersByTime(60);
    expect(mockAudioInstances).toHaveLength(3);
  });

  it('clamps negative pauseAfterMs to 0, falls back to 160ms on NaN, and clamps >2000ms to 2000ms', async () => {
    const fetchAudioBlob = vi.fn(
      (id: string) => Promise.resolve(new Blob([id], { type: 'audio/wav' })),
    );
    const queue = new AudioQueuePlayer({
      fetchAudioBlob,
      onSpeakingChange: vi.fn(),
      interChunkPauseMs: 160,
    });

    queue.enqueue({ turnId: 't2', chunkIndex: 0, audioId: 'b0', pauseAfterMs: -50 });
    queue.enqueue({ turnId: 't2', chunkIndex: 1, audioId: 'b1', pauseAfterMs: Number.NaN });
    queue.enqueue({ turnId: 't2', chunkIndex: 2, audioId: 'b2', pauseAfterMs: 99999 });
    queue.enqueue({ turnId: 't2', chunkIndex: 3, audioId: 'b3', isFinal: true });
    await flushMicrotasks();

    expect(mockAudioInstances).toHaveLength(1);

    // -50 clamps to 0 -> chunk 1 starts immediately
    mockAudioInstances[0].onended?.();
    expect(mockAudioInstances).toHaveLength(2);

    // NaN falls back to 160ms
    mockAudioInstances[1].onended?.();
    vi.advanceTimersByTime(100);
    expect(mockAudioInstances).toHaveLength(2);
    vi.advanceTimersByTime(60);
    expect(mockAudioInstances).toHaveLength(3);

    // 99999 clamps to 2000ms
    mockAudioInstances[2].onended?.();
    vi.advanceTimersByTime(1900);
    expect(mockAudioInstances).toHaveLength(3);
    vi.advanceTimersByTime(100);
    expect(mockAudioInstances).toHaveLength(4);
  });

  it('clears pending pause timer on clear() and cancelTurn() without leaking playback', async () => {
    const fetchAudioBlob = vi.fn(
      (id: string) => Promise.resolve(new Blob([id], { type: 'audio/wav' })),
    );
    const queue = new AudioQueuePlayer({
      fetchAudioBlob,
      onSpeakingChange: vi.fn(),
      interChunkPauseMs: 160,
    });

    queue.enqueue({ turnId: 't-clear', chunkIndex: 0, audioId: 'c0' });
    queue.enqueue({ turnId: 't-clear', chunkIndex: 1, audioId: 'c1', isFinal: true });
    await flushMicrotasks();

    mockAudioInstances[0].onended?.();
    expect(mockAudioInstances).toHaveLength(1);
    queue.clear();

    vi.advanceTimersByTime(500);
    expect(mockAudioInstances).toHaveLength(1);
    expect(URL.revokeObjectURL).toHaveBeenCalledWith('blob:pr106-1');
    expect(URL.revokeObjectURL).toHaveBeenCalledWith('blob:pr106-2');

    queue.enqueue({ turnId: 't-cancel', chunkIndex: 0, audioId: 'd0' });
    queue.enqueue({ turnId: 't-cancel', chunkIndex: 1, audioId: 'd1', isFinal: true });
    await flushMicrotasks();

    mockAudioInstances[1].onended?.();
    queue.cancelTurn('t-cancel');

    vi.advanceTimersByTime(500);
    expect(mockAudioInstances).toHaveLength(2);
    expect(URL.revokeObjectURL).toHaveBeenCalledWith('blob:pr106-3');
    expect(URL.revokeObjectURL).toHaveBeenCalledWith('blob:pr106-4');
  });
});
