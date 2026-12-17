/**
 * Lightweight browser-side acoustic DSP analyzer for uploaded audio files.
 * Decodes via Web Audio API with a strict 4s timeout and guaranteed cleanup.
 */

export interface BrowserAudioDsp {
  bpm: number | null;
  rms: number | null;
  brightnessHz: number | null;
  durationS: number | null;
}

const EMPTY_DSP: BrowserAudioDsp = {
  bpm: null,
  rms: null,
  brightnessHz: null,
  durationS: null,
};

const DECODE_TIMEOUT_MS = 4000;

export async function analyzeAudioDsp(file: File): Promise<BrowserAudioDsp> {
  const AudioCtx =
    typeof window !== 'undefined'
      ? (window.AudioContext ||
          (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext)
      : undefined;
  if (!AudioCtx) {
    return EMPTY_DSP;
  }

  let ctx: AudioContext | null = null;
  try {
    const buffer = await file.arrayBuffer();
    ctx = new AudioCtx();

    const decoded = await Promise.race<AudioBuffer | null>([
      ctx.decodeAudioData(buffer.slice(0)),
      new Promise<null>((resolve) => {
        window.setTimeout(() => resolve(null), DECODE_TIMEOUT_MS);
      }),
    ]);

    if (!decoded || decoded.length === 0 || decoded.sampleRate <= 0) {
      return EMPTY_DSP;
    }

    const durationS = Math.round(decoded.duration * 100) / 100;
    const sampleRate = decoded.sampleRate;
    const channelData = decoded.getChannelData(0);
    const maxSamples = Math.min(channelData.length, sampleRate * 30);

    let sumSq = 0;
    let zeroCrossings = 0;
    for (let i = 0; i < maxSamples; i += 1) {
      const s = channelData[i];
      sumSq += s * s;
      if (i > 0 && ((s >= 0 && channelData[i - 1] < 0) || (s < 0 && channelData[i - 1] >= 0))) {
        zeroCrossings += 1;
      }
    }

    const rms = Math.round(Math.sqrt(sumSq / Math.max(1, maxSamples)) * 10000) / 10000;
    const zcr = zeroCrossings / Math.max(1, maxSamples - 1);
    const brightnessHz = Math.round(((zcr * sampleRate) / 2) * 10) / 10;

    // Simple 20ms hop energy-envelope autocorrelation for BPM (60..180 BPM)
    let bpm: number | null = null;
    const hop = Math.max(1, Math.floor(sampleRate * 0.02));
    const nHops = Math.floor(maxSamples / hop);
    if (nHops >= 100 && rms > 0.0001) {
      const env = new Float32Array(nHops);
      for (let h = 0; h < nHops; h += 1) {
        let e = 0;
        const base = h * hop;
        for (let k = 0; k < hop; k += 1) {
          const v = channelData[base + k];
          e += v * v;
        }
        env[h] = Math.sqrt(e / hop);
      }

      const onset = new Float32Array(nHops);
      let meanOnset = 0;
      for (let h = 1; h < nHops; h += 1) {
        const diff = Math.max(0, env[h] - env[h - 1]);
        onset[h] = diff;
        meanOnset += diff;
      }
      meanOnset /= nHops;
      let norm = 0;
      for (let h = 0; h < nHops; h += 1) {
        onset[h] -= meanOnset;
        norm += onset[h] * onset[h];
      }

      if (norm > 1e-9) {
        const envRate = sampleRate / hop;
        const minLag = Math.max(1, Math.round((envRate * 60) / 180));
        const maxLag = Math.min(Math.floor(nHops / 2), Math.round((envRate * 60) / 60));
        let bestLag = minLag;
        let bestCorr = -1;
        for (let lag = minLag; lag <= maxLag; lag += 1) {
          let corr = 0;
          for (let i = 0; i < nHops - lag; i += 1) {
            corr += onset[i] * onset[i + lag];
          }
          if (corr > bestCorr) {
            bestCorr = corr;
            bestLag = lag;
          }
        }
        if (bestCorr > 0.05 * norm) {
          bpm = Math.round(((60 * envRate) / bestLag) * 10) / 10;
        }
      }
    }

    return {
      bpm,
      rms,
      brightnessHz,
      durationS,
    };
  } catch {
    return EMPTY_DSP;
  } finally {
    if (ctx) {
      try {
        await ctx.close();
      } catch {
        // Ignore close errors
      }
    }
  }
}
