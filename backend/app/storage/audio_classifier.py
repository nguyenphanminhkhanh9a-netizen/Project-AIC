"""Pure-Python embedded audio metadata extraction and acoustic DSP mood classifier.

This module intentionally uses only the Python standard library and NumPy.
Mood classification is strictly acoustic (BPM, RMS energy, spectral brightness, duration)
with embedded container genre fallback, and NEVER inspects filenames or song titles.
"""

from __future__ import annotations

import io
import math
import re
import struct
import wave
from dataclasses import dataclass

import numpy as np

from app.domain.songbook import MusicMood

_CONTROL_CHARS_RE = re.compile(r"[\x00-\x1f\x7f]+")
_MULTI_SPACE_RE = re.compile(r"\s+")
_ID3_NUM_PREFIX_RE = re.compile(r"^\((\d+)\)\s*(.*)$")

# Standard ID3v1 genre table (subset of common genres + full fallback safety).
_ID3V1_GENRES: dict[int, str] = {
    0: "Blues",
    1: "Classic Rock",
    2: "Country",
    3: "Dance",
    4: "Disco",
    5: "Funk",
    7: "Hip-Hop",
    8: "Jazz",
    9: "Metal",
    10: "New Age",
    13: "Pop",
    14: "R&B",
    15: "Rap",
    17: "Rock",
    18: "Techno",
    20: "Alternative",
    26: "Ambient",
    32: "Classical",
    33: "Instrumental",
    35: "House",
    43: "Punk",
    52: "Electronic",
    53: "Pop-Folk",
    80: "Folk",
    99: "Acoustic",
    116: "Ballad",
    145: "Anime",
    146: "JPop",
    147: "Synthpop",
}

_SOOTHING_GENRE_HINTS = (
    "acoustic",
    "ambient",
    "ballad",
    "classical",
    "piano",
    "sleep",
    "lullaby",
    "new age",
    "meditation",
    "instrumental",
    "folk",
)
_MELANCHOLY_GENRE_HINTS = (
    "blues",
    "sad",
    "melancholy",
    "emo",
    "dark",
    "tragic",
    "doom",
    "goth",
    "post-rock",
)
_CHILL_GENRE_HINTS = (
    "lofi",
    "lo-fi",
    "chill",
    "jazz",
    "study",
    "downtempo",
    "bossa",
    "soul",
    "r&b",
    "rnb",
    "trip-hop",
)
_UPBEAT_GENRE_HINTS = (
    "pop",
    "rock",
    "edm",
    "dance",
    "anime",
    "electronic",
    "hip-hop",
    "hip hop",
    "rap",
    "j-pop",
    "jpop",
    "k-pop",
    "kpop",
    "disco",
    "funk",
    "house",
    "techno",
    "metal",
    "punk",
    "synthpop",
)


@dataclass(frozen=True)
class EmbeddedAudioMetadata:
    """Metadata extracted from embedded container/tag headers."""

    title: str | None = None
    artist: str | None = None
    genre: str | None = None
    duration_s: float | None = None


@dataclass(frozen=True)
class AudioDspFeatures:
    """Acoustic DSP features computed from decoded audio samples."""

    bpm: float | None = None
    rms: float | None = None
    brightness_hz: float | None = None
    duration_s: float | None = None


def sanitize_music_text(value: str | None, *, max_length: int = 120) -> str | None:
    """Strip control characters and collapse whitespace for safe UI display."""
    if not value:
        return None
    cleaned = _CONTROL_CHARS_RE.sub(" ", str(value))
    cleaned = _MULTI_SPACE_RE.sub(" ", cleaned).strip()
    if not cleaned:
        return None
    return cleaned[:max_length].strip() or None


def sanitize_finite_float(
    value: float | None,
    lo: float,
    hi: float,
    *,
    strict_lo: bool = False,
) -> float | None:
    """Return `value` if finite and within `[lo, hi]` (or `(lo, hi]`), else None."""
    if value is None or not isinstance(value, (int, float)) or isinstance(value, bool):
        return None
    fval = float(value)
    if not math.isfinite(fval):
        return None
    if strict_lo:
        if not (lo < fval <= hi):
            return None
    elif not (lo <= fval <= hi):
        return None
    return fval


def _decode_id3_text(payload: bytes) -> str | None:
    """Decode an ID3v2 text frame payload (after the 1-byte encoding byte)."""
    if len(payload) < 2:
        return None
    encoding_byte = payload[0]
    raw = payload[1:]
    try:
        if encoding_byte == 0:
            text = raw.decode("latin-1", errors="ignore")
        elif encoding_byte == 1:
            text = raw.decode("utf-16", errors="ignore")
        elif encoding_byte == 2:
            text = raw.decode("utf-16-be", errors="ignore")
        elif encoding_byte == 3:
            text = raw.decode("utf-8", errors="ignore")
        else:
            text = raw.decode("utf-8", errors="ignore")
    except (UnicodeDecodeError, ValueError):
        return None
    return sanitize_music_text(text.split("\x00", 1)[0])


def _normalize_id3_genre(raw_genre: str | None) -> str | None:
    """Normalize ID3v2 `TCON` strings like `(13)` or `(13)Pop` into readable genre text."""
    cleaned = sanitize_music_text(raw_genre, max_length=80)
    if not cleaned:
        return None
    match = _ID3_NUM_PREFIX_RE.match(cleaned)
    if match:
        idx = int(match.group(1))
        rest = match.group(2).strip()
        if rest:
            return rest
        return _ID3V1_GENRES.get(idx)
    if cleaned.isdigit():
        return _ID3V1_GENRES.get(int(cleaned))
    return cleaned


def _syncsafe_int(data: bytes) -> int:
    """Decode a 4-byte ID3v2 syncsafe integer."""
    if len(data) != 4:
        return 0
    return ((data[0] & 0x7F) << 21) | ((data[1] & 0x7F) << 14) | ((data[2] & 0x7F) << 7) | (data[3] & 0x7F)


def _extract_mp3_metadata(audio_bytes: bytes) -> EmbeddedAudioMetadata:
    """Extract title/artist/genre/duration from ID3v2 or ID3v1 tags in MP3 bytes."""
    title: str | None = None
    artist: str | None = None
    genre: str | None = None
    duration_s: float | None = None

    if len(audio_bytes) >= 10 and audio_bytes[:3] == b"ID3":
        major = audio_bytes[3]
        flags = audio_bytes[5]
        tag_size = _syncsafe_int(audio_bytes[6:10])
        pos = 10
        end = min(len(audio_bytes), 10 + tag_size)
        if major == 4 and (flags & 0x40) and pos + 4 <= end:
            ext_size = _syncsafe_int(audio_bytes[pos : pos + 4])
            pos += max(4, ext_size)
        elif major == 3 and (flags & 0x40) and pos + 4 <= end:
            ext_size = struct.unpack(">I", audio_bytes[pos : pos + 4])[0]
            pos += 4 + ext_size

        while pos + 10 <= end:
            frame_id_bytes = audio_bytes[pos : pos + 4]
            if frame_id_bytes == b"\x00\x00\x00\x00":
                break
            try:
                frame_id = frame_id_bytes.decode("ascii")
            except UnicodeDecodeError:
                break
            if major >= 4:
                frame_size = _syncsafe_int(audio_bytes[pos + 4 : pos + 8])
            else:
                frame_size = struct.unpack(">I", audio_bytes[pos + 4 : pos + 8])[0]
            pos += 10
            if frame_size <= 0 or pos + frame_size > end:
                break
            frame_payload = audio_bytes[pos : pos + frame_size]
            pos += frame_size

            if frame_id == "TIT2" and title is None:
                title = _decode_id3_text(frame_payload)
            elif frame_id == "TPE1" and artist is None:
                artist = _decode_id3_text(frame_payload)
            elif frame_id == "TCON" and genre is None:
                genre = _normalize_id3_genre(_decode_id3_text(frame_payload))
            elif frame_id == "TLEN" and duration_s is None:
                tlen_str = _decode_id3_text(frame_payload)
                if tlen_str and tlen_str.isdigit():
                    ms = int(tlen_str)
                    if ms > 0:
                        duration_s = round(ms / 1000.0, 2)

    if (title is None or artist is None or genre is None) and len(audio_bytes) >= 128:
        tail = audio_bytes[-128:]
        if tail[:3] == b"TAG":
            if title is None:
                title = sanitize_music_text(tail[3:33].decode("latin-1", errors="ignore").rstrip("\x00 "))
            if artist is None:
                artist = sanitize_music_text(tail[33:63].decode("latin-1", errors="ignore").rstrip("\x00 "))
            if genre is None:
                genre = _ID3V1_GENRES.get(tail[127])

    return EmbeddedAudioMetadata(title=title, artist=artist, genre=genre, duration_s=duration_s)


def _parse_vorbis_comment_block(block: bytes) -> tuple[str | None, str | None, str | None]:
    """Parse a Vorbis comment payload for TITLE, ARTIST, and GENRE fields."""
    if len(block) < 8:
        return None, None, None
    pos = 0
    vendor_len = struct.unpack("<I", block[pos : pos + 4])[0]
    pos += 4
    if pos + vendor_len + 4 > len(block):
        return None, None, None
    pos += vendor_len
    comment_count = struct.unpack("<I", block[pos : pos + 4])[0]
    pos += 4

    title: str | None = None
    artist: str | None = None
    genre: str | None = None
    for _ in range(min(comment_count, 256)):
        if pos + 4 > len(block):
            break
        item_len = struct.unpack("<I", block[pos : pos + 4])[0]
        pos += 4
        if pos + item_len > len(block):
            break
        raw_item = block[pos : pos + item_len].decode("utf-8", errors="ignore")
        pos += item_len
        if "=" not in raw_item:
            continue
        key, val = raw_item.split("=", 1)
        upper_key = key.strip().upper()
        if upper_key == "TITLE" and title is None:
            title = sanitize_music_text(val)
        elif upper_key == "ARTIST" and artist is None:
            artist = sanitize_music_text(val)
        elif upper_key == "GENRE" and genre is None:
            genre = sanitize_music_text(val, max_length=80)
    return title, artist, genre


def _extract_flac_metadata(audio_bytes: bytes) -> EmbeddedAudioMetadata:
    """Extract STREAMINFO duration and VORBIS_COMMENT title/artist/genre from FLAC."""
    if len(audio_bytes) < 8 or audio_bytes[:4] != b"fLaC":
        return EmbeddedAudioMetadata()

    pos = 4
    title: str | None = None
    artist: str | None = None
    genre: str | None = None
    duration_s: float | None = None
    is_last = False

    while not is_last and pos + 4 <= len(audio_bytes):
        header = audio_bytes[pos]
        is_last = bool(header & 0x80)
        block_type = header & 0x7F
        block_len = int.from_bytes(audio_bytes[pos + 1 : pos + 4], "big")
        pos += 4
        if pos + block_len > len(audio_bytes):
            break
        block = audio_bytes[pos : pos + block_len]
        pos += block_len

        if block_type == 0 and len(block) >= 18 and duration_s is None:
            packed = int.from_bytes(block[10:18], "big")
            sample_rate = (packed >> 44) & 0xFFFFF
            total_samples = packed & 0xFFFFFFFFF
            if sample_rate > 0 and total_samples > 0:
                duration_s = round(total_samples / float(sample_rate), 2)
        elif block_type == 4 and (title is None or artist is None or genre is None):
            t, a, g = _parse_vorbis_comment_block(block)
            if title is None:
                title = t
            if artist is None:
                artist = a
            if genre is None:
                genre = g

    return EmbeddedAudioMetadata(title=title, artist=artist, genre=genre, duration_s=duration_s)


def _extract_ogg_metadata(audio_bytes: bytes) -> EmbeddedAudioMetadata:
    """Extract Vorbis comment title/artist/genre from Ogg pages."""
    if len(audio_bytes) < 28 or audio_bytes[:4] != b"OggS":
        return EmbeddedAudioMetadata()

    title: str | None = None
    artist: str | None = None
    genre: str | None = None

    marker = b"\x03vorbis"
    idx = audio_bytes.find(marker)
    if idx != -1:
        title, artist, genre = _parse_vorbis_comment_block(audio_bytes[idx + len(marker) :])

    return EmbeddedAudioMetadata(title=title, artist=artist, genre=genre, duration_s=None)


def _extract_wav_metadata(audio_bytes: bytes) -> EmbeddedAudioMetadata:
    """Extract WAV duration via wave module and RIFF LIST/INFO INAM/IART/IGNR chunks."""
    duration_s: float | None = None
    title: str | None = None
    artist: str | None = None
    genre: str | None = None

    try:
        with wave.open(io.BytesIO(audio_bytes), "rb") as wf:
            rate = wf.getframerate()
            frames = wf.getnframes()
            if rate > 0 and frames >= 0:
                duration_s = round(frames / float(rate), 2)
    except (wave.Error, OSError, EOFError, ValueError):
        duration_s = None

    if len(audio_bytes) >= 12 and audio_bytes[:4] == b"RIFF" and audio_bytes[8:12] == b"WAVE":
        pos = 12
        end = len(audio_bytes)
        while pos + 8 <= end:
            chunk_id = audio_bytes[pos : pos + 4]
            chunk_size = struct.unpack("<I", audio_bytes[pos + 4 : pos + 8])[0]
            pos += 8
            if pos + chunk_size > end:
                break
            chunk_data = audio_bytes[pos : pos + chunk_size]
            if chunk_id == b"LIST" and len(chunk_data) >= 4 and chunk_data[:4] == b"INFO":
                sub_pos = 4
                while sub_pos + 8 <= len(chunk_data):
                    sub_id = chunk_data[sub_pos : sub_pos + 4]
                    sub_size = struct.unpack("<I", chunk_data[sub_pos + 4 : sub_pos + 8])[0]
                    sub_pos += 8
                    if sub_pos + sub_size > len(chunk_data):
                        break
                    val_bytes = chunk_data[sub_pos : sub_pos + sub_size]
                    val = sanitize_music_text(val_bytes.decode("utf-8", errors="ignore").rstrip("\x00"))
                    if sub_id == b"INAM" and title is None:
                        title = val
                    elif sub_id == b"IART" and artist is None:
                        artist = val
                    elif sub_id == b"IGNR" and genre is None:
                        genre = val
                    sub_pos += sub_size + (sub_size % 2)
            pos += chunk_size + (chunk_size % 2)

    return EmbeddedAudioMetadata(title=title, artist=artist, genre=genre, duration_s=duration_s)


def extract_embedded_audio_metadata(audio_bytes: bytes, ext: str) -> EmbeddedAudioMetadata:
    """Best-effort metadata extraction for MP3, FLAC, OGG, and WAV bytes."""
    normalized_ext = ext.lower().strip()
    try:
        if normalized_ext == ".mp3":
            return _extract_mp3_metadata(audio_bytes)
        if normalized_ext == ".flac":
            return _extract_flac_metadata(audio_bytes)
        if normalized_ext == ".ogg":
            return _extract_ogg_metadata(audio_bytes)
        if normalized_ext == ".wav":
            return _extract_wav_metadata(audio_bytes)
    except (OSError, ValueError, struct.error, wave.Error, IndexError, EOFError):
        return EmbeddedAudioMetadata()
    return EmbeddedAudioMetadata()


def analyze_wav_dsp(audio_bytes: bytes) -> AudioDspFeatures:
    """Analyze PCM WAV bytes into BPM, RMS energy, spectral centroid, and duration."""
    try:
        with wave.open(io.BytesIO(audio_bytes), "rb") as wf:
            channels = wf.getnchannels()
            sampwidth = wf.getsampwidth()
            framerate = wf.getframerate()
            n_frames = wf.getnframes()
            if framerate <= 0 or n_frames <= 0 or channels <= 0:
                return AudioDspFeatures()
            duration_s = round(n_frames / float(framerate), 2)
            max_frames = min(n_frames, framerate * 30)
            raw_frames = wf.readframes(max_frames)
    except (wave.Error, OSError, EOFError, ValueError, struct.error):
        return AudioDspFeatures()

    if not raw_frames:
        return AudioDspFeatures(duration_s=duration_s)

    if sampwidth == 1:
        arr = (np.frombuffer(raw_frames, dtype=np.uint8).astype(np.float32) - 128.0) / 128.0
    elif sampwidth == 2:
        arr = np.frombuffer(raw_frames, dtype=np.int16).astype(np.float32) / 32768.0
    elif sampwidth == 4:
        arr = np.frombuffer(raw_frames, dtype=np.int32).astype(np.float32) / 2147483648.0
    else:
        return AudioDspFeatures(duration_s=duration_s)

    if channels > 1:
        usable = (len(arr) // channels) * channels
        if usable == 0:
            return AudioDspFeatures(duration_s=duration_s)
        arr = arr[:usable].reshape(-1, channels).mean(axis=1)

    if arr.size == 0:
        return AudioDspFeatures(duration_s=duration_s)

    rms = float(np.sqrt(np.mean(arr * arr)))

    fft_len = min(len(arr), 131072)
    spectrum = np.abs(np.fft.rfft(arr[:fft_len]))
    mag_sum = float(np.sum(spectrum))
    if mag_sum > 1e-9:
        freqs = np.fft.rfftfreq(fft_len, d=1.0 / float(framerate))
        brightness_hz = float(np.sum(freqs * spectrum) / mag_sum)
    else:
        brightness_hz = 0.0

    bpm: float | None = None
    hop = max(1, int(framerate * 0.02))
    n_hops = len(arr) // hop
    if n_hops >= 100 and rms > 1e-4:
        env = np.sqrt(np.mean(arr[: n_hops * hop].reshape(n_hops, hop) ** 2, axis=1))
        onset = np.maximum(0.0, np.diff(env, prepend=env[0]))
        onset = onset - float(np.mean(onset))
        norm = float(np.dot(onset, onset))
        if norm > 1e-9:
            env_rate = float(framerate) / float(hop)
            min_lag = max(1, round(env_rate * 60.0 / 180.0))
            max_lag = min(n_hops // 2, round(env_rate * 60.0 / 60.0))
            if max_lag > min_lag:
                best_lag = min_lag
                best_corr = -1.0
                for lag in range(min_lag, max_lag + 1):
                    corr = float(np.dot(onset[:-lag], onset[lag:]))
                    if corr > best_corr:
                        best_corr = corr
                        best_lag = lag
                if best_corr > 0.05 * norm:
                    bpm = round(60.0 * env_rate / float(best_lag), 1)

    return AudioDspFeatures(
        bpm=bpm,
        rms=round(rms, 4),
        brightness_hz=round(brightness_hz, 1),
        duration_s=duration_s,
    )


def _classify_from_genre_tag(genre: str | None) -> MusicMood:
    """Secondary fallback from embedded container genre tag (never filename/title)."""
    if not genre:
        return "chill"
    lowered = genre.strip().lower()
    if not lowered:
        return "chill"
    if any(hint in lowered for hint in _MELANCHOLY_GENRE_HINTS):
        return "melancholy"
    if any(hint in lowered for hint in _SOOTHING_GENRE_HINTS):
        return "soothing"
    if any(hint in lowered for hint in _UPBEAT_GENRE_HINTS):
        return "upbeat"
    if any(hint in lowered for hint in _CHILL_GENRE_HINTS):
        return "chill"
    return "chill"


def classify_music_mood(
    *,
    bpm: float | None = None,
    rms: float | None = None,
    brightness_hz: float | None = None,
    duration_s: float | None = None,
    genre: str | None = None,
) -> MusicMood:
    """Classify a track into one of 4 fixed moods from acoustic DSP features (with genre fallback).

    Never inspects filenames or titles.
    """
    _ = sanitize_finite_float(duration_s, 0.0, 86400.0)
    safe_bpm = sanitize_finite_float(bpm, 0.0, 300.0, strict_lo=True)
    safe_rms = sanitize_finite_float(rms, 0.0, 2.0)
    safe_brightness = sanitize_finite_float(brightness_hz, 0.0, 24000.0)

    if safe_bpm is None and safe_rms is None and safe_brightness is None:
        return _classify_from_genre_tag(genre)

    # 1. Upbeat: fast tempo / high energy / bright energetic sound
    if (
        (safe_bpm is not None and safe_bpm >= 118.0 and (safe_rms is None or safe_rms >= 0.08))
        or (safe_rms is not None and safe_rms >= 0.20 and (safe_bpm is None or safe_bpm >= 105.0))
        or (
            safe_brightness is not None
            and safe_brightness >= 2600.0
            and (safe_bpm is None or safe_bpm >= 110.0)
            and (safe_rms is None or safe_rms >= 0.12)
        )
    ):
        return "upbeat"

    # 2. Melancholy: dark spectral tone or very slow subdued tempo
    if (
        (safe_brightness is not None and safe_brightness < 1050.0 and (safe_rms is None or safe_rms < 0.16))
        or (safe_bpm is not None and safe_bpm < 78.0 and (safe_brightness is None or safe_brightness < 1750.0))
    ):
        return "melancholy"

    # 3. Soothing: gentle volume and relaxed tempo
    if (
        (safe_rms is not None and safe_rms <= 0.11 and (safe_bpm is None or safe_bpm <= 98.0))
        or (safe_bpm is not None and safe_bpm <= 94.0 and (safe_rms is None or safe_rms < 0.15))
    ):
        return "soothing"

    # 4. Chill: balanced mid-tempo / lo-fi default
    return "chill"
