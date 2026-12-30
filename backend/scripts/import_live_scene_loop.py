"""Import a short, seamless crossfaded live-scene loop into Project AIC SceneStore.

Supports either a local video file (`--input`) or a remote URL (`--url`, fetched via
`yt-dlp --download-sections` so long 3-hour ambience videos only download ~22 seconds).

No media files are ever committed to git; output is stored in runtime `data/scenes/`
(or `--scenes-dir`).
"""

from __future__ import annotations

import argparse
import importlib.util
import shutil
import subprocess
import sys
from pathlib import Path
from tempfile import TemporaryDirectory

_BACKEND_ROOT = Path(__file__).resolve().parents[1]
if str(_BACKEND_ROOT) not in sys.path:
    sys.path.insert(0, str(_BACKEND_ROOT))

from app.storage.scene_store import (
    SceneStore,
    resolve_custom_scenes_dir,
    resolve_ffmpeg_executable,
)


def parse_timestamp_seconds(raw: str) -> float:
    """Parse `HH:MM:SS`, `MM:SS`, or seconds string into non-negative float seconds."""
    text = raw.strip()
    if not text:
        raise ValueError("Timestamp cannot be empty.")
    parts = text.split(":")
    if len(parts) > 3:
        raise ValueError(f"Invalid timestamp format: '{raw}'")
    try:
        nums = [float(p) for p in parts]
    except ValueError as exc:
        raise ValueError(f"Invalid timestamp number: '{raw}'") from exc
    if any(n < 0 for n in nums):
        raise ValueError(f"Timestamp must be non-negative: '{raw}'")
    if len(nums) == 1:
        return nums[0]
    if len(nums) == 2:
        return nums[0] * 60.0 + nums[1]
    return nums[0] * 3600.0 + nums[1] * 60.0 + nums[2]


def format_timestamp_seconds(seconds: float) -> str:
    """Format non-negative seconds as `HH:MM:SS`."""
    total = max(0, round(seconds))
    hours = total // 3600
    minutes = (total % 3600) // 60
    secs = total % 60
    return f"{hours:02d}:{minutes:02d}:{secs:02d}"


def resolve_ytdlp_command() -> list[str] | None:
    """Locate `yt-dlp` binary, `python -m yt_dlp`, or `uvx yt-dlp`."""
    exe = shutil.which("yt-dlp")
    if exe:
        return [exe]
    if importlib.util.find_spec("yt_dlp") is not None:
        return [sys.executable, "-m", "yt_dlp"]
    uvx_exe = shutil.which("uvx")
    if uvx_exe:
        return [uvx_exe, "yt-dlp"]
    return None


def build_seamless_loop_filtergraph(duration_s: float, fade_s: float) -> str:
    """Build an ffmpeg `-filter_complex` string that creates a seamless crossfade loop.

    Takes `[0 .. duration_s + fade_s]` of input video:
      - `main`: `[fade_s .. duration_s]`
      - `tail`: `[duration_s .. duration_s + fade_s]`
      - `head`: `[0 .. fade_s]` faded in with alpha from 0 -> 1
      - `blend`: `tail` overlaid with `head`
      - output: `[main][blend]` concatenated, scaled to width <= 1920, `yuv420p`
    """
    if fade_s <= 0:
        raise ValueError("fade_s must be positive.")
    if duration_s <= fade_s * 2:
        raise ValueError("duration_s must be strictly greater than 2 * fade_s.")

    dur = f"{duration_s:.3f}"
    fade = f"{fade_s:.3f}"
    tail_end = f"{duration_s + fade_s:.3f}"
    return (
        f"[0:v]scale='min(1920,iw)':-2,setsar=1,split=3[v0][v1][v2];"
        f"[v0]trim=start={fade}:end={dur},setpts=PTS-STARTPTS[main];"
        f"[v1]trim=start={dur}:end={tail_end},setpts=PTS-STARTPTS[tail];"
        f"[v2]trim=start=0:end={fade},setpts=PTS-STARTPTS,format=rgba,"
        f"fade=t=in:st=0:d={fade}:alpha=1[head];"
        f"[tail][head]overlay=shortest=1:eof_action=pass,format=yuv420p[blend];"
        f"[main]format=yuv420p[main_fmt];"
        f"[main_fmt][blend]concat=n=2:v=1:a=0,format=yuv420p[outv]"
    )


def _download_section(
    url: str,
    dest_path: Path,
    *,
    start_s: float,
    end_s: float,
    ffmpeg_path: Path,
) -> Path:
    ytdlp_cmd = resolve_ytdlp_command()
    if ytdlp_cmd is None:
        raise RuntimeError(
            "Không tìm thấy yt-dlp. Hãy cài yt-dlp hoặc truyền --input <file_video_cục_bộ>."
        )
    section = f"*{format_timestamp_seconds(start_s)}-{format_timestamp_seconds(end_s)}"
    output_tpl = str(dest_path / "clip.%(ext)s")
    cmd = [
        *ytdlp_cmd,
        "--no-playlist",
        "--download-sections",
        section,
        "--force-keyframes-at-cuts",
        "--ffmpeg-location",
        str(ffmpeg_path.parent),
        "-f",
        "bestvideo[height<=1080][ext=mp4]/bestvideo[height<=1080]/best[height<=1080]",
        "-o",
        output_tpl,
        "--",
        url,
    ]
    proc = subprocess.run(cmd, check=False, timeout=180)
    if proc.returncode != 0:
        raise RuntimeError(f"yt-dlp thất bại với mã lỗi {proc.returncode}.")
    candidates = sorted(dest_path.glob("clip.*"))
    if not candidates:
        raise RuntimeError("yt-dlp không tạo ra tệp video đầu ra.")
    return candidates[0]


def _render_seamless_loop(
    input_path: Path,
    output_path: Path,
    *,
    ffmpeg_path: Path,
    start_offset_s: float,
    duration_s: float,
    fade_s: float,
    crf: int = 16,
) -> None:
    filtergraph = build_seamless_loop_filtergraph(duration_s, fade_s)
    cmd = [
        str(ffmpeg_path),
        "-y",
        "-hide_banner",
        "-loglevel",
        "error",
        "-ss",
        f"{max(0.0, start_offset_s):.3f}",
        "-i",
        str(input_path),
        "-filter_complex",
        filtergraph,
        "-map",
        "[outv]",
        "-an",
        "-c:v",
        "libx264",
        "-profile:v",
        "high",
        "-level:v",
        "4.1",
        "-crf",
        str(int(crf)),
        "-preset",
        "slow",
        "-x264-params",
        "ref=4:aq-mode=2:aq-strength=0.8:deblock=-1,-1:keyint=600:min-keyint=600:scenecut=0",
        "-bf",
        "2",
        "-g",
        "600",
        "-keyint_min",
        "600",
        "-sc_threshold",
        "0",
        "-pix_fmt",
        "yuv420p",
        "-movflags",
        "+faststart",
        str(output_path),
    ]
    proc = subprocess.run(cmd, check=False, timeout=300)
    if proc.returncode != 0 or not output_path.is_file():
        raise RuntimeError(f"ffmpeg render thất bại với mã lỗi {proc.returncode}.")


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(
        description="Tạo vòng lặp video mượt không giật và nhập vào kho hình nền Project AIC."
    )
    src = parser.add_mutually_exclusive_group(required=True)
    src.add_argument("--url", help="URL video nguồn (ví dụ YouTube).")
    src.add_argument("--input", help="Đường dẫn tệp video cục bộ.")
    parser.add_argument("--title", required=True, help="Tên hiển thị của hình nền.")
    parser.add_argument("--start", default="00:01:00", help="Mốc bắt đầu (HH:MM:SS).")
    parser.add_argument("--duration", type=float, default=18.0, help="Độ dài vòng lặp (giây).")
    parser.add_argument("--fade", type=float, default=2.5, help="Độ dài chuyển mờ (giây).")
    parser.add_argument("--crf", type=int, default=16, help="Chất lượng H.264 CRF (mặc định 16).")
    parser.add_argument("--scenes-dir", help="Thư mục scenes đích (mặc định data/scenes).")
    parser.add_argument("--ffmpeg", help="Đường dẫn tới ffmpeg.exe.")
    args = parser.parse_args(argv)

    ffmpeg_path = resolve_ffmpeg_executable(args.ffmpeg)
    if ffmpeg_path is None:
        print("Lỗi: không tìm thấy ffmpeg.", file=sys.stderr)
        return 1

    start_s = parse_timestamp_seconds(args.start)
    duration_s = float(args.duration)
    fade_s = float(args.fade)
    scenes_dir = Path(args.scenes_dir) if args.scenes_dir else resolve_custom_scenes_dir()

    with TemporaryDirectory(prefix="aic_live_scene_") as tmp:
        tmp_dir = Path(tmp)
        if args.url:
            end_s = start_s + duration_s + fade_s + 3.5
            clip_path = _download_section(
                args.url,
                tmp_dir,
                start_s=start_s,
                end_s=end_s,
                ffmpeg_path=ffmpeg_path,
            )
            render_offset_s = 0.0
        else:
            clip_path = Path(args.input)
            if not clip_path.is_file():
                print(f"Lỗi: không tìm thấy tệp '{clip_path}'.", file=sys.stderr)
                return 1
            render_offset_s = start_s

        output_mp4 = tmp_dir / "loop.mp4"
        _render_seamless_loop(
            clip_path,
            output_mp4,
            ffmpeg_path=ffmpeg_path,
            start_offset_s=render_offset_s,
            duration_s=duration_s,
            fade_s=fade_s,
            crf=args.crf,
        )

        store = SceneStore(scenes_dir, ffmpeg_path=ffmpeg_path)
        entry = store.save_scene_from_file(
            output_mp4,
            original_filename=f"{args.title}.mp4",
            title=args.title,
            duration_s=duration_s,
        )
        print(
            f"Đã nhập thành công: {entry.title} ({entry.scene_id}) "
            f"| {entry.file_size_bytes / (1024 * 1024):.2f} MB "
            f"| luminance={entry.luminance} "
            f"| thumb={'có' if entry.has_thumbnail else 'không'}"
        )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
