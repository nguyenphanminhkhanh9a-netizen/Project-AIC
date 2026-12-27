export interface PlayGentleReminderChimeOptions {
  signal?: AbortSignal;
}

const CHIME_DURATION_MS = 280;

/**
 * Play a soft 1-beat Web Audio reminder chime (~280ms).
 * Always cleans up oscillators and closes AudioContext in `finally`.
 * Safe no-op when AudioContext is unavailable or aborted.
 */
export async function playGentleReminderChime(
  options: PlayGentleReminderChimeOptions = {},
): Promise<void> {
  const { signal } = options;
  if (signal?.aborted) {
    return;
  }
  if (typeof window === 'undefined') {
    return;
  }
  const AudioContextCtor =
    window.AudioContext ??
    (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
  if (typeof AudioContextCtor !== 'function') {
    return;
  }

  let ctx: AudioContext | null = null;
  let primaryOsc: OscillatorNode | null = null;
  let overtoneOsc: OscillatorNode | null = null;
  let masterGain: GainNode | null = null;
  let overtoneGain: GainNode | null = null;
  let timerId: number | null = null;
  let abortListener: (() => void) | null = null;
  let oscScheduledStop = false;

  try {
    ctx = new AudioContextCtor();
    if (ctx.state === 'suspended' && typeof ctx.resume === 'function') {
      try {
        await ctx.resume();
      } catch {
        // Ignore resume failure under restricted autoplay policies
      }
    }
    if (signal?.aborted) {
      return;
    }

    const now = ctx.currentTime;
    const durationSec = CHIME_DURATION_MS / 1000;

    masterGain = ctx.createGain();
    masterGain.gain.setValueAtTime(0.0001, now);
    masterGain.gain.linearRampToValueAtTime(0.14, now + 0.015);
    masterGain.gain.exponentialRampToValueAtTime(0.0001, now + durationSec);
    masterGain.connect(ctx.destination);

    primaryOsc = ctx.createOscillator();
    primaryOsc.type = 'sine';
    primaryOsc.frequency.setValueAtTime(660, now);
    primaryOsc.connect(masterGain);

    overtoneGain = ctx.createGain();
    overtoneGain.gain.setValueAtTime(0.0001, now);
    overtoneGain.gain.linearRampToValueAtTime(0.035, now + 0.015);
    overtoneGain.gain.exponentialRampToValueAtTime(0.0001, now + 0.22);
    overtoneGain.connect(ctx.destination);

    overtoneOsc = ctx.createOscillator();
    overtoneOsc.type = 'triangle';
    overtoneOsc.frequency.setValueAtTime(1320, now);
    overtoneOsc.connect(overtoneGain);

    primaryOsc.start(now);
    overtoneOsc.start(now);
    primaryOsc.stop(now + durationSec);
    overtoneOsc.stop(now + 0.23);
    oscScheduledStop = true;

    await new Promise<void>((resolve) => {
      timerId = window.setTimeout(resolve, CHIME_DURATION_MS);
      if (signal) {
        abortListener = () => {
          resolve();
        };
        signal.addEventListener('abort', abortListener, { once: true });
      }
    });
  } catch {
    // Graceful no-op on restricted audio environments
  } finally {
    if (timerId !== null) {
      window.clearTimeout(timerId);
    }
    if (signal && abortListener) {
      signal.removeEventListener('abort', abortListener);
    }
    if (!oscScheduledStop || signal?.aborted) {
      try {
        primaryOsc?.stop();
      } catch {
        // Oscillator may already be stopped
      }
      try {
        overtoneOsc?.stop();
      } catch {
        // Oscillator may already be stopped
      }
    }
    try {
      primaryOsc?.disconnect();
      overtoneOsc?.disconnect();
      masterGain?.disconnect();
      overtoneGain?.disconnect();
    } catch {
      // Ignore disconnect errors
    }
    if (ctx && typeof ctx.close === 'function') {
      try {
        await ctx.close();
      } catch {
        // Ignore close errors
      }
    }
  }
}
