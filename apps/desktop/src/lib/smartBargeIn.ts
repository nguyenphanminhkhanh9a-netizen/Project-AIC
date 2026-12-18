import type { SpectralFrameFeatures } from './voiceVad';

export type EffectiveAudioOutputRoute = 'headphone' | 'speaker';

export type SmartBargeInTransition =
  | 'none'
  | 'soft_duck_start'
  | 'soft_duck_cancel'
  | 'hard_barge_in';

export interface SmartBargeInStepResult {
  transition: SmartBargeInTransition;
  isSoftDucked: boolean;
  startedAtMs: number;
}

const MIN_VOICE_BAND_RATIO = 0.32;
const MAX_SPECTRAL_FLATNESS = 0.78;

const HEADPHONE_SOFT_DUCK_MS = 150;
const HEADPHONE_HARD_BARGE_IN_MS = 300;
const SPEAKER_SOFT_DUCK_MS = 150;
const SPEAKER_HARD_BARGE_IN_MS = 350;
const GRACE_MISS_FRAMES = 1;

/**
 * Pure deterministic 2-stage Smart Barge-In state machine:
 * - Stage 1 (`soft_duck_start`): gently ducks assistant TTS to 22% after 150ms of
 *   sustained human speech above route-calibrated entry threshold.
 * - False-alarm recovery (`soft_duck_cancel`): restores assistant TTS to 100% if
 *   speech drops for > 1 grace frame before Stage 2 without cancelling the turn.
 * - Stage 2 (`hard_barge_in`): confirms intentional human interruption (300ms headphone /
 *   350ms speaker) and hands `startedAtMs` cleanly to `VoiceActivityDetector.forceSpeechStart`.
 */
export class SmartBargeInDetector {
  private startedAtMs: number | null = null;
  private softDucked = false;
  private missFrames = 0;

  get isSoftDucked(): boolean {
    return this.softDucked;
  }

  reset(): void {
    this.startedAtMs = null;
    this.softDucked = false;
    this.missFrames = 0;
  }

  private isSpectralVoiceLike(spectral: SpectralFrameFeatures | undefined): boolean {
    if (!spectral) {
      return true;
    }
    return (
      spectral.voiceBandRatio >= MIN_VOICE_BAND_RATIO &&
      spectral.spectralFlatness <= MAX_SPECTRAL_FLATNESS
    );
  }

  processFrame(
    rms: number,
    nowMs: number,
    baseStartThreshold: number,
    route: EffectiveAudioOutputRoute,
    spectral?: SpectralFrameFeatures,
  ): SmartBargeInStepResult {
    const spectralOk = this.isSpectralVoiceLike(spectral);

    const isHeadphone = route === 'headphone';
    const entryThreshold = isHeadphone
      ? Math.min(0.14, Math.max(0.035, baseStartThreshold * 1.35))
      : Math.min(0.24, Math.max(0.08, baseStartThreshold * 1.8 + 0.03));
    const sustainThreshold = isHeadphone
      ? Math.min(0.1, Math.max(0.022, baseStartThreshold * 1.15))
      : Math.min(0.16, Math.max(0.045, baseStartThreshold * 1.35 + 0.015));
    const softDuckMs = isHeadphone ? HEADPHONE_SOFT_DUCK_MS : SPEAKER_SOFT_DUCK_MS;
    const hardBargeInMs = isHeadphone ? HEADPHONE_HARD_BARGE_IN_MS : SPEAKER_HARD_BARGE_IN_MS;

    if (!this.softDucked) {
      if (rms >= entryThreshold && spectralOk) {
        if (this.startedAtMs === null) {
          this.startedAtMs = nowMs;
        }
        const elapsedMs = Math.max(0, nowMs - this.startedAtMs);
        if (elapsedMs >= softDuckMs) {
          this.softDucked = true;
          this.missFrames = 0;
          return {
            transition: 'soft_duck_start',
            isSoftDucked: true,
            startedAtMs: this.startedAtMs,
          };
        }
        return {
          transition: 'none',
          isSoftDucked: false,
          startedAtMs: this.startedAtMs,
        };
      }

      this.startedAtMs = null;
      this.missFrames = 0;
      return {
        transition: 'none',
        isSoftDucked: false,
        startedAtMs: 0,
      };
    }

    if (rms >= sustainThreshold && spectralOk) {
      this.missFrames = 0;
      const startRef = this.startedAtMs ?? nowMs;
      const elapsedMs = Math.max(0, nowMs - startRef);
      if (elapsedMs >= hardBargeInMs) {
        this.reset();
        return {
          transition: 'hard_barge_in',
          isSoftDucked: false,
          startedAtMs: startRef,
        };
      }
      return {
        transition: 'none',
        isSoftDucked: true,
        startedAtMs: startRef,
      };
    }

    this.missFrames += 1;
    if (this.missFrames > GRACE_MISS_FRAMES) {
      this.reset();
      return {
        transition: 'soft_duck_cancel',
        isSoftDucked: false,
        startedAtMs: 0,
      };
    }

    return {
      transition: 'none',
      isSoftDucked: true,
      startedAtMs: this.startedAtMs ?? nowMs,
    };
  }
}
