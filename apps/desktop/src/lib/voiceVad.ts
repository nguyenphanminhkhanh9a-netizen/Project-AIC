export interface VadConfig {
  startThreshold?: number;
  stopThreshold?: number;
  minSpeechMs?: number;
  silenceTimeoutMs?: number;
  maxSpeechMs?: number;
}

export type VadTransition =
  | 'none'
  | 'speech_start'
  | 'speech_end'
  | 'speech_discarded'
  | 'max_duration_reached';

export interface VadStepResult {
  transition: VadTransition;
  isSpeaking: boolean;
  durationMs: number;
}

export function computeRms(samples: Float32Array): number {
  if (samples.length === 0) {
    return 0;
  }
  let sumSquares = 0;
  for (let i = 0; i < samples.length; i += 1) {
    const sample = samples[i];
    sumSquares += sample * sample;
  }
  return Math.sqrt(sumSquares / samples.length);
}

/**
 * Pure hysteresis-based Voice Activity Detector (VAD) for hands-free speech segmentation.
 */
export class VoiceActivityDetector {
  private readonly startThreshold: number;
  private readonly stopThreshold: number;
  private readonly minSpeechMs: number;
  private readonly silenceTimeoutMs: number;
  private readonly maxSpeechMs: number;

  private speaking = false;
  private speechStartMs = 0;
  private lastVoiceMs = 0;

  constructor(config: VadConfig = {}) {
    this.startThreshold = config.startThreshold ?? 0.025;
    this.stopThreshold = config.stopThreshold ?? 0.015;
    this.minSpeechMs = config.minSpeechMs ?? 300;
    this.silenceTimeoutMs = config.silenceTimeoutMs ?? 750;
    this.maxSpeechMs = config.maxSpeechMs ?? 55_000;
  }

  get isSpeaking(): boolean {
    return this.speaking;
  }

  reset(): void {
    this.speaking = false;
    this.speechStartMs = 0;
    this.lastVoiceMs = 0;
  }

  processFrame(rms: number, nowMs: number, thresholdMultiplier = 1.0): VadStepResult {
    const effectiveStartThreshold = this.startThreshold * thresholdMultiplier;
    const effectiveStopThreshold = this.stopThreshold * thresholdMultiplier;

    if (!this.speaking) {
      if (rms >= effectiveStartThreshold) {
        this.speaking = true;
        this.speechStartMs = nowMs;
        this.lastVoiceMs = nowMs;
        return { transition: 'speech_start', isSpeaking: true, durationMs: 0 };
      }
      return { transition: 'none', isSpeaking: false, durationMs: 0 };
    }

    const totalDuration = Math.max(0, nowMs - this.speechStartMs);
    if (rms >= effectiveStopThreshold) {
      this.lastVoiceMs = nowMs;
    }

    if (totalDuration >= this.maxSpeechMs) {
      this.reset();
      return {
        transition: 'max_duration_reached',
        isSpeaking: false,
        durationMs: totalDuration,
      };
    }

    const silenceDuration = Math.max(0, nowMs - this.lastVoiceMs);
    if (silenceDuration >= this.silenceTimeoutMs) {
      const spokenDuration = Math.max(0, this.lastVoiceMs - this.speechStartMs);
      this.reset();
      if (spokenDuration < this.minSpeechMs) {
        return {
          transition: 'speech_discarded',
          isSpeaking: false,
          durationMs: spokenDuration,
        };
      }
      return {
        transition: 'speech_end',
        isSpeaking: false,
        durationMs: spokenDuration,
      };
    }

    return { transition: 'none', isSpeaking: true, durationMs: totalDuration };
  }
}
