/**
 * Pure TypeScript PCM ring buffer, 16 kHz downsampler, and RIFF/WAVE PCM16 encoder.
 * Zero external dependencies; executes strictly in RAM.
 */

export class PcmRingBuffer {
  private readonly buffer: Float32Array;
  private readonly capacity: number;
  private writeIndex = 0;
  private filled = 0;

  constructor(maxSamples: number) {
    this.capacity = Math.max(1, Math.floor(maxSamples));
    this.buffer = new Float32Array(this.capacity);
  }

  get length(): number {
    return this.filled;
  }

  clear(): void {
    this.writeIndex = 0;
    this.filled = 0;
  }

  push(chunk: Float32Array): void {
    if (chunk.length === 0) {
      return;
    }

    if (chunk.length >= this.capacity) {
      this.buffer.set(chunk.subarray(chunk.length - this.capacity));
      this.writeIndex = 0;
      this.filled = this.capacity;
      return;
    }

    const firstPart = Math.min(chunk.length, this.capacity - this.writeIndex);
    this.buffer.set(chunk.subarray(0, firstPart), this.writeIndex);

    const remaining = chunk.length - firstPart;
    if (remaining > 0) {
      this.buffer.set(chunk.subarray(firstPart), 0);
      this.writeIndex = remaining;
    } else {
      this.writeIndex = (this.writeIndex + firstPart) % this.capacity;
    }

    this.filled = Math.min(this.capacity, this.filled + chunk.length);
  }

  snapshot(): Float32Array {
    const out = new Float32Array(this.filled);
    if (this.filled === 0) {
      return out;
    }
    if (this.filled < this.capacity) {
      out.set(this.buffer.subarray(0, this.filled));
      return out;
    }
    const tailLen = this.capacity - this.writeIndex;
    out.set(this.buffer.subarray(this.writeIndex), 0);
    if (this.writeIndex > 0) {
      out.set(this.buffer.subarray(0, this.writeIndex), tailLen);
    }
    return out;
  }
}

export function downsampleFloat32(
  samples: Float32Array,
  inputSampleRate: number,
  targetSampleRate = 16000,
): Float32Array {
  if (samples.length === 0 || inputSampleRate <= 0 || targetSampleRate <= 0) {
    return new Float32Array(0);
  }
  if (inputSampleRate === targetSampleRate) {
    return new Float32Array(samples);
  }

  const ratio = inputSampleRate / targetSampleRate;
  const outputLength = Math.max(1, Math.round(samples.length / ratio));
  const result = new Float32Array(outputLength);

  if (ratio > 1) {
    for (let i = 0; i < outputLength; i += 1) {
      const start = Math.floor(i * ratio);
      const end = Math.min(samples.length, Math.floor((i + 1) * ratio));
      if (end > start) {
        let sum = 0;
        for (let j = start; j < end; j += 1) {
          sum += samples[j];
        }
        result[i] = sum / (end - start);
      } else {
        result[i] = samples[Math.min(start, samples.length - 1)];
      }
    }
    return result;
  }

  for (let i = 0; i < outputLength; i += 1) {
    const srcPos = i * ratio;
    const idx = Math.floor(srcPos);
    const frac = srcPos - idx;
    const a = samples[Math.min(idx, samples.length - 1)];
    const b = samples[Math.min(idx + 1, samples.length - 1)];
    result[i] = a + (b - a) * frac;
  }
  return result;
}

function writeAscii(view: DataView, offset: number, text: string): void {
  for (let i = 0; i < text.length; i += 1) {
    view.setUint8(offset + i, text.charCodeAt(i));
  }
}

export function encodePcm16Wav(samples: Float32Array, sampleRate = 16000): Blob {
  const safeRate = Math.max(1, Math.round(sampleRate));
  const numChannels = 1;
  const bitsPerSample = 16;
  const blockAlign = (numChannels * bitsPerSample) / 8;
  const byteRate = safeRate * blockAlign;
  const dataSize = samples.length * 2;
  const buffer = new ArrayBuffer(44 + dataSize);
  const view = new DataView(buffer);

  writeAscii(view, 0, 'RIFF');
  view.setUint32(4, 36 + dataSize, true);
  writeAscii(view, 8, 'WAVE');
  writeAscii(view, 12, 'fmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, numChannels, true);
  view.setUint32(24, safeRate, true);
  view.setUint32(28, byteRate, true);
  view.setUint16(32, blockAlign, true);
  view.setUint16(34, bitsPerSample, true);
  writeAscii(view, 36, 'data');
  view.setUint32(40, dataSize, true);

  let offset = 44;
  for (let i = 0; i < samples.length; i += 1) {
    const clamped = Math.max(-1, Math.min(1, samples[i]));
    const int16 = clamped < 0 ? Math.round(clamped * 0x8000) : Math.round(clamped * 0x7fff);
    view.setInt16(offset, int16, true);
    offset += 2;
  }

  return new Blob([buffer], { type: 'audio/wav' });
}
