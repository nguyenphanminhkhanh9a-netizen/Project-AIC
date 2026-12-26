"""Pure-NumPy RAM-only speech enhancer applied to WAV audio before STT (PR #94).

Zero external dependencies, zero disk writes, zero global state:
1. DC offset removal.
2. Zero-padded linear-phase FFT 2nd-order Butterworth high-pass filter (85 Hz).
3. Conditional consonant-clarity presence boost (+2 dB @ 2.6 kHz) when dull (centroid < 1150 Hz).
4. Active-RMS loudness normalization (-18 dBFS target, max +16 dB, silence-gated) + C1 soft limiter.

Preserves exact input `n_frames` and `sample_rate` (mono 16-bit PCM WAV).
Includes strict byte-alignment and channel-count guards so malformed/truncated WAVs bypass cleanly.
"""

from __future__ import annotations

import io
import math
import wave

import numpy as np

_ALLOWED_WAV_MIMES = frozenset({"audio/wav", "audio/x-wav"})
_MIN_SAMPLE_RATE = 8000
_MAX_SAMPLE_RATE = 96000
_MAX_CHANNELS = 8
_MAX_DURATION_SECONDS = 65
_MIN_ENHANCE_FRAMES = 512

_HPF_CUTOFF_HZ = 85.0
_CENTROID_LOW_HZ = 120.0
_CENTROID_HIGH_HZ = 6000.0
_DULL_CENTROID_THRESHOLD_HZ = 1150.0
_CLARITY_CENTER_HZ = 2600.0
_CLARITY_SIGMA_HZ = 900.0
_CLARITY_BOOST_GAIN = 10.0 ** (2.0 / 20.0) - 1.0

_TARGET_ACTIVE_RMS = 10.0 ** (-18.0 / 20.0)
_MAX_GAIN = 10.0 ** (16.0 / 20.0)
_MIN_GAIN = 0.5
_MIN_ACTIVE_RMS = 0.002
_FRAME_ACTIVE_FLOOR = 0.004
_FRAME_ACTIVE_REL_PEAK = 0.25

_LIMITER_KNEE = 0.85
_LIMITER_CEILING = 0.891  # ~ -1.0 dBFS


def _normalize_mime(raw_mime: str | None) -> str:
    if not isinstance(raw_mime, str):
        return ""
    return raw_mime.split(";", 1)[0].strip().lower()


def _decode_pcm_to_mono_float64(raw_frames: bytes, sampwidth: int, n_channels: int) -> np.ndarray | None:
    frame_bytes = sampwidth * n_channels
    if frame_bytes <= 0 or not raw_frames or len(raw_frames) % frame_bytes != 0:
        return None
    if sampwidth == 1:
        data = (np.frombuffer(raw_frames, dtype=np.uint8).astype(np.float64) - 128.0) / 128.0
    elif sampwidth == 2:
        data = np.frombuffer(raw_frames, dtype="<i2").astype(np.float64) / 32768.0
    elif sampwidth == 3:
        raw_u8 = np.frombuffer(raw_frames, dtype=np.uint8)
        if raw_u8.size % 3 != 0:
            return None
        triples = raw_u8.reshape(-1, 3).astype(np.int32)
        signed = triples[:, 0] | (triples[:, 1] << 8) | (triples[:, 2] << 16)
        signed = np.where(signed & 0x800000, signed - 0x1000000, signed)
        data = signed.astype(np.float64) / 8388608.0
    elif sampwidth == 4:
        data = np.frombuffer(raw_frames, dtype="<i4").astype(np.float64) / 2147483648.0
    else:
        return None

    if n_channels <= 1:
        return data
    usable = (data.size // n_channels) * n_channels
    if usable == 0:
        return None
    return np.mean(data[:usable].reshape(-1, n_channels), axis=1, dtype=np.float64)


def enhance_wav_for_stt(audio_bytes: bytes, mime_type: str = "audio/wav") -> bytes:
    """Enhance a mono/stereo PCM WAV clip in RAM before STT while preserving length & rate."""
    if not audio_bytes or _normalize_mime(mime_type) not in _ALLOWED_WAV_MIMES:
        return audio_bytes

    try:
        with wave.open(io.BytesIO(audio_bytes), "rb") as wf:
            n_channels = wf.getnchannels()
            sampwidth = wf.getsampwidth()
            sample_rate = wf.getframerate()
            n_frames = wf.getnframes()
            comptype = wf.getcomptype()
            if (
                comptype != "NONE"
                or n_channels < 1
                or n_channels > _MAX_CHANNELS
                or sampwidth not in (1, 2, 3, 4)
                or sample_rate < _MIN_SAMPLE_RATE
                or sample_rate > _MAX_SAMPLE_RATE
                or n_frames < _MIN_ENHANCE_FRAMES
                or n_frames > sample_rate * _MAX_DURATION_SECONDS
            ):
                return audio_bytes
            raw_frames = wf.readframes(n_frames)
            expected_bytes = n_frames * n_channels * sampwidth
            if len(raw_frames) != expected_bytes:
                return audio_bytes
    except (wave.Error, EOFError, OSError, ValueError):
        return audio_bytes

    mono = _decode_pcm_to_mono_float64(raw_frames, sampwidth, n_channels)
    if mono is None or mono.size != n_frames:
        return audio_bytes

    n_samples = int(mono.size)

    # 1. Remove DC offset
    x = mono - float(np.mean(mono, dtype=np.float64))

    # 2. Zero-padded linear-phase 2nd-order Butterworth high-pass filter @ 85 Hz
    n_fft = 1 << (n_samples + min(512, n_samples) - 1).bit_length()
    spec = np.fft.rfft(x, n=n_fft)
    freqs = np.fft.rfftfreq(n_fft, d=1.0 / float(sample_rate))
    ratio_sq = (freqs / _HPF_CUTOFF_HZ) ** 2
    h_hp = ratio_sq / np.sqrt(1.0 + ratio_sq * ratio_sq)
    h_hp[0] = 0.0
    spec_hp = spec * h_hp

    # 3. Conditional consonant clarity boost (+2 dB @ 2.6 kHz) when speech is dull
    band_hi = min(_CENTROID_HIGH_HZ, sample_rate * 0.45)
    band_mask = (freqs >= _CENTROID_LOW_HZ) & (freqs <= band_hi)
    if np.any(band_mask):
        band_power = np.abs(spec_hp[band_mask]) ** 2
        total_energy = float(np.sum(band_power))
        if total_energy > 1e-12:
            centroid_hz = float(np.sum(freqs[band_mask] * band_power) / total_energy)
            if centroid_hz < _DULL_CENTROID_THRESHOLD_HZ:
                gauss = np.exp(-0.5 * ((freqs - _CLARITY_CENTER_HZ) / _CLARITY_SIGMA_HZ) ** 2)
                h_clarity = 1.0 + _CLARITY_BOOST_GAIN * gauss
                spec_hp = spec_hp * h_clarity

    y = np.fft.irfft(spec_hp, n=n_fft)[:n_samples]

    # 4. Active-RMS normalization (-18 dBFS) with silence guard + C1 soft limiter (-1 dBFS)
    frame_len = max(1, sample_rate // 50)
    n_full_frames = n_samples // frame_len
    gain = 1.0
    if n_full_frames > 0:
        frames = y[: n_full_frames * frame_len].reshape(n_full_frames, frame_len)
        frame_rms = np.sqrt(np.mean(frames * frames, axis=1, dtype=np.float64))
        max_frame_rms = float(np.max(frame_rms))
        if math.isfinite(max_frame_rms) and max_frame_rms > 0.0:
            active_thresh = max(_FRAME_ACTIVE_FLOOR, _FRAME_ACTIVE_REL_PEAK * max_frame_rms)
            active_mask = frame_rms >= active_thresh
            if np.any(active_mask):
                active_rms = float(np.sqrt(np.mean(frame_rms[active_mask] ** 2, dtype=np.float64)))
                if math.isfinite(active_rms) and active_rms >= _MIN_ACTIVE_RMS:
                    gain = min(max(_TARGET_ACTIVE_RMS / active_rms, _MIN_GAIN), _MAX_GAIN)

    if gain != 1.0:
        y = y * gain

    abs_y = np.abs(y)
    over = abs_y > _LIMITER_KNEE
    if np.any(over):
        headroom = _LIMITER_CEILING - _LIMITER_KNEE
        y[over] = np.sign(y[over]) * (
            _LIMITER_KNEE + headroom * np.tanh((abs_y[over] - _LIMITER_KNEE) / headroom)
        )

    pcm16 = np.clip(np.round(y * 32767.0), -32768.0, 32767.0).astype("<i2")
    out_buf = io.BytesIO()
    with wave.open(out_buf, "wb") as out_wf:
        out_wf.setnchannels(1)
        out_wf.setsampwidth(2)
        out_wf.setframerate(sample_rate)
        out_wf.writeframes(pcm16.tobytes())
    return out_buf.getvalue()
