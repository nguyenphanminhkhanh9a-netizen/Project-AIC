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

const MIN_VOICE_BAND_RATIO = 0.25;
const MAX_SPECTRAL_FLATNESS = 0.82;

const HEADPHONE_SOFT_DUCK_MS = 100;
const HEADPHONE_HARD_BARGE_IN_MS = 250;
const SPEAKER_SOFT_DUCK_MS = 100;
const SPEAKER_HARD_BARGE_IN_MS = 300;
const STAGE1_GRACE_MISS_FRAMES = 1;
const STAGE2_GRACE_MISS_FRAMES = 2;
const STAGE1_MIN_MATCHED_FRAMES = 2;
const STAGE2_MIN_MATCHED_FRAMES = 4;

/**
 * Pure deterministic 2-stage Smart Barge-In state machine tuned for Vietnamese
 * monosyllabic speech under Windows WebRTC AEC/AGC:
 * - Stage 1 (`soft_duck_start`): gently ducks assistant TTS to 22% after 100ms
 *   and >= 2 voice frames (tolerating 1 brief 50ms consonant dip).
 * - False-alarm recovery (`soft_duck_cancel`): restores assistant TTS to 100% if
 *   speech drops for > 2 grace frames (100ms) before Stage 2 without cancelling the turn.
 * - Stage 2 (`hard_barge_in`): confirms intentional human interruption (250ms headphone /
 *   300ms speaker and >= 4 matched frames) and hands `startedAtMs` cleanly to VAD.
 */
export class SmartBargeInDetector {
  private startedAtMs: number | null = null;
  private softDucked = false;
  private matchedFrames = 0;
  private missFrames = 0;

  get isSoftDucked(): boolean {
    return this.softDucked;
  }

  reset(): void {
    this.startedAtMs = null;
    this.softDucked = false;
    this.matchedFrames = 0;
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
      ? Math.min(0.12, Math.max(0.028, baseStartThreshold * 1.15))
      : Math.min(0.18, Math.max(0.055, baseStartThreshold * 1.55 + 0.015));
    const sustainThreshold = isHeadphone
      ? Math.min(0.08, Math.max(0.018, baseStartThreshold * 1.0))
      : Math.min(0.12, Math.max(0.032, baseStartThreshold * 1.15 + 0.008));
    const softDuckMs = isHeadphone ? HEADPHONE_SOFT_DUCK_MS : SPEAKER_SOFT_DUCK_MS;
    const hardBargeInMs = isHeadphone ? HEADPHONE_HARD_BARGE_IN_MS : SPEAKER_HARD_BARGE_IN_MS;

    if (!this.softDucked) {
      if (rms >= entryThreshold && spectralOk) {
        if (this.startedAtMs === null) {
          this.startedAtMs = nowMs;
        }
        this.matchedFrames += 1;
        this.missFrames = 0;

        const elapsedMs = Math.max(0, nowMs - this.startedAtMs);
        if (elapsedMs >= softDuckMs && this.matchedFrames >= STAGE1_MIN_MATCHED_FRAMES) {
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

      if (this.startedAtMs !== null) {
        this.missFrames += 1;
        if (this.missFrames > STAGE1_GRACE_MISS_FRAMES) {
          this.startedAtMs = null;
          this.matchedFrames = 0;
          this.missFrames = 0;
        }
      }
      return {
        transition: 'none',
        isSoftDucked: false,
        startedAtMs: this.startedAtMs ?? 0,
      };
    }

    if (rms >= sustainThreshold && spectralOk) {
      this.matchedFrames += 1;
      this.missFrames = 0;
      const startRef = this.startedAtMs ?? nowMs;
      const elapsedMs = Math.max(0, nowMs - startRef);
      if (elapsedMs >= hardBargeInMs && this.matchedFrames >= STAGE2_MIN_MATCHED_FRAMES) {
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
    if (this.missFrames > STAGE2_GRACE_MISS_FRAMES) {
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
