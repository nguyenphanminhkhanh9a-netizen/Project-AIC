export interface SpectralFrameFeatures {
  voiceBandRatio: number;
  spectralFlatness: number;
}

export interface VadConfig {
  startThreshold?: number;
  stopThreshold?: number;
  minSpeechMs?: number;
  silenceTimeoutMs?: number;
  maxSpeechMs?: number;
  adaptiveNoiseFloor?: boolean;
  noiseFloorMin?: number;
  noiseFloorMax?: number;
  confirmFrames?: number;
  minVoiceBandRatio?: number;
  maxSpectralFlatness?: number;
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
 * Compute voice-band energy ratio (120–3400 Hz vs 80–7500 Hz) and Wiener spectral flatness
 * over linear FFT power in the human voice band (120–3400 Hz).
 */
export function computeSpectralFeatures(
  freqDb: Float32Array,
  sampleRate: number,
  fftSize: number,
): SpectralFrameFeatures {
  if (freqDb.length === 0 || sampleRate <= 0 || fftSize <= 0) {
    return { voiceBandRatio: 0, spectralFlatness: 1 };
  }

  const binHz = sampleRate / fftSize;
  const totalStartBin = Math.max(0, Math.floor(80 / binHz));
  const totalEndBin = Math.min(freqDb.length - 1, Math.ceil(7500 / binHz));
  const voiceStartBin = Math.max(totalStartBin, Math.floor(120 / binHz));
  const voiceEndBin = Math.min(totalEndBin, Math.ceil(3400 / binHz));

  let totalEnergy = 0;
  let voiceEnergy = 0;
  let voiceLogSum = 0;
  let voiceBinCount = 0;

  for (let bin = totalStartBin; bin <= totalEndBin; bin += 1) {
    const db = freqDb[bin];
    const power =
      Number.isFinite(db) && db > -120 ? Math.max(1e-12, Math.pow(10, db / 10)) : 1e-12;
    totalEnergy += power;
    if (bin >= voiceStartBin && bin <= voiceEndBin) {
      voiceEnergy += power;
      voiceLogSum += Math.log(power);
      voiceBinCount += 1;
    }
  }

  const voiceBandRatio =
    totalEnergy > 1e-11 ? Math.max(0, Math.min(1, voiceEnergy / totalEnergy)) : 0;

  let spectralFlatness = 1;
  if (voiceBinCount > 0) {
    const arithmeticMean = voiceEnergy / voiceBinCount;
    if (arithmeticMean > 1e-12) {
      const geometricMean = Math.exp(voiceLogSum / voiceBinCount);
      spectralFlatness = Math.max(0, Math.min(1, geometricMean / arithmeticMean));
    }
  }

  return { voiceBandRatio, spectralFlatness };
}

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
}

/**
 * Hysteresis + Adaptive Noise Floor + Spectral Voice Activity Detector (VAD)
 * for hands-free speech segmentation.
 */
export class VoiceActivityDetector {
  private readonly startThreshold: number;
  private readonly stopThreshold: number;
  private readonly minSpeechMs: number;
  private readonly silenceTimeoutMs: number;
  private readonly maxSpeechMs: number;
  private readonly adaptiveNoiseFloor: boolean;
  private readonly noiseFloorMin: number;
  private readonly noiseFloorMax: number;
  private readonly confirmFrames: number;
  private readonly minVoiceBandRatio: number;
  private readonly maxSpectralFlatness: number;

  private speaking = false;
  private speechStartMs = 0;
  private lastVoiceMs = 0;
  private noiseFloor: number;
  private noiseFloorInitialized = false;
  private confirmCount = 0;
  private pendingStartMs = 0;

  constructor(config: VadConfig = {}) {
    this.startThreshold = config.startThreshold ?? 0.025;
    this.stopThreshold = config.stopThreshold ?? 0.015;
    this.minSpeechMs = config.minSpeechMs ?? 300;
    this.silenceTimeoutMs = config.silenceTimeoutMs ?? 750;
    this.maxSpeechMs = config.maxSpeechMs ?? 55_000;
    this.adaptiveNoiseFloor = config.adaptiveNoiseFloor ?? true;
    this.noiseFloorMin = config.noiseFloorMin ?? 0.003;
    this.noiseFloorMax = Math.max(this.noiseFloorMin, config.noiseFloorMax ?? 0.12);
    this.confirmFrames = Math.max(1, Math.floor(config.confirmFrames ?? 1));
    this.minVoiceBandRatio = config.minVoiceBandRatio ?? 0.32;
    this.maxSpectralFlatness = config.maxSpectralFlatness ?? 0.78;
    this.noiseFloor = this.noiseFloorMin;
  }

  get isSpeaking(): boolean {
    return this.speaking;
  }

  get isCandidatePending(): boolean {
    return !this.speaking && this.confirmCount > 0;
  }

  get currentNoiseFloor(): number {
    return this.noiseFloor;
  }

  getBaseStartThreshold(): number {
    return this.adaptiveNoiseFloor
      ? Math.max(this.startThreshold, this.noiseFloor * 2.2 + 0.006)
      : this.startThreshold;
  }

  forceSpeechStart(startedAtMs: number, nowMs: number): void {
    this.speaking = true;
    this.speechStartMs = Math.min(startedAtMs, nowMs);
    this.lastVoiceMs = nowMs;
    this.confirmCount = 0;
    this.pendingStartMs = 0;
  }

  scaleNoiseFloor(factor: number): void {
    if (!this.adaptiveNoiseFloor || !Number.isFinite(factor) || factor <= 0) {
      return;
    }
    this.noiseFloor = clamp(this.noiseFloor * factor, this.noiseFloorMin, this.noiseFloorMax);
  }

  reset(): void {
    this.speaking = false;
    this.speechStartMs = 0;
    this.lastVoiceMs = 0;
    this.confirmCount = 0;
    this.pendingStartMs = 0;
  }

  private isSpectralVoiceLike(spectral: SpectralFrameFeatures | undefined): boolean {
    if (!spectral) {
      return true;
    }
    return (
      spectral.voiceBandRatio >= this.minVoiceBandRatio &&
      spectral.spectralFlatness <= this.maxSpectralFlatness
    );
  }

  private updateNoiseFloorIdle(rms: number, isNonVoiceSpectral: boolean): void {
    if (!this.adaptiveNoiseFloor) {
      return;
    }
    const clampedRms = clamp(rms, this.noiseFloorMin, this.noiseFloorMax);
    if (!this.noiseFloorInitialized) {
      this.noiseFloor = clampedRms;
      this.noiseFloorInitialized = true;
      return;
    }
    const alpha = clampedRms < this.noiseFloor ? 0.18 : isNonVoiceSpectral ? 0.06 : 0.05;
    this.noiseFloor = clamp(
      this.noiseFloor * (1 - alpha) + clampedRms * alpha,
      this.noiseFloorMin,
      this.noiseFloorMax,
    );
  }

  private updateNoiseFloorDuringSpeechNonVoice(rms: number): void {
    if (!this.adaptiveNoiseFloor) {
      return;
    }
    const clampedRms = clamp(rms, this.noiseFloorMin, this.noiseFloorMax);
    if (clampedRms > this.noiseFloor) {
      this.noiseFloor = clamp(
        this.noiseFloor * 0.92 + clampedRms * 0.08,
        this.noiseFloorMin,
        this.noiseFloorMax,
      );
    }
  }

  processFrame(
    rms: number,
    nowMs: number,
    thresholdMultiplier = 1.0,
    spectral?: SpectralFrameFeatures,
  ): VadStepResult {
    const baseStart = this.getBaseStartThreshold();
    const baseStop = this.adaptiveNoiseFloor
      ? Math.max(this.stopThreshold, this.noiseFloor * 1.45 + 0.003)
      : this.stopThreshold;

    const effectiveStartThreshold = baseStart * thresholdMultiplier;
    const effectiveStopThreshold = baseStop * thresholdMultiplier;
    const spectralVoiceLike = this.isSpectralVoiceLike(spectral);

    if (!this.speaking) {
      const isCandidateVoice = rms >= effectiveStartThreshold && spectralVoiceLike;
      if (isCandidateVoice) {
        if (this.confirmCount === 0) {
          this.pendingStartMs = nowMs;
        }
        this.confirmCount += 1;

        if (this.confirmCount >= this.confirmFrames) {
          const startedAt = this.pendingStartMs;
          this.speaking = true;
          this.speechStartMs = startedAt;
          this.lastVoiceMs = nowMs;
          this.confirmCount = 0;
          this.pendingStartMs = 0;
          return {
            transition: 'speech_start',
            isSpeaking: true,
            durationMs: Math.max(0, nowMs - startedAt),
          };
        }
        return { transition: 'none', isSpeaking: false, durationMs: 0 };
      }

      this.confirmCount = 0;
      this.pendingStartMs = 0;
      this.updateNoiseFloorIdle(rms, spectral !== undefined && !spectralVoiceLike);
      return { transition: 'none', isSpeaking: false, durationMs: 0 };
    }

    const totalDuration = Math.max(0, nowMs - this.speechStartMs);
    if (rms >= effectiveStopThreshold && spectralVoiceLike) {
      this.lastVoiceMs = nowMs;
    } else if (spectral !== undefined && !spectralVoiceLike) {
      this.updateNoiseFloorDuringSpeechNonVoice(rms);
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
