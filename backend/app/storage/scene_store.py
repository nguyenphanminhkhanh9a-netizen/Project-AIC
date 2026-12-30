"""Runtime custom scene background storage (gitignored, static images & live videos).

Stores user-imported image/video backgrounds under `data/scenes/` (or `AIC_CUSTOM_SCENES_DIR`)
with strict magic-bytes validation, atomic file/manifest writes, EXIF stripping,
640x360 WebP thumbnail generation, and server-side perceived luminance calculation.
"""

from __future__ import annotations

import io
import json
import logging
import os
import re
import shutil
import subprocess
import threading
import uuid
from datetime import UTC, datetime
from pathlib import Path
from tempfile import NamedTemporaryFile
from typing import Literal

from PIL import Image, ImageOps, UnidentifiedImageError
from pydantic import BaseModel, Field, ValidationError

from app.core import config as app_config

logger = logging.getLogger(__name__)

_SAFE_ID_RE = re.compile(r"^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$")
_SAFE_TITLE_STRIP_RE = re.compile(r"[\x00-\x1f\x7f]+")

MAX_IMAGE_BYTES = 15 * 1024 * 1024
MAX_VIDEO_BYTES = 45 * 1024 * 1024
MAX_THUMB_BYTES = 2 * 1024 * 1024
MAX_CUSTOM_SCENES = 24
DEFAULT_VIDEO_FALLBACK_LUMINANCE = 0.22
THUMB_SIZE = (640, 360)
LUMINANCE_SAMPLE_SIZE = (64, 64)
DEFAULT_WINDOWS_FFMPEG_PATH = Path(
    r"D:\Tools\ffmpeg\ffmpeg-9.1-essentials_build\bin\ffmpeg.exe"
)

CustomSceneKind = Literal["image", "video"]
_LEGACY_BUILTIN_FINGERPRINTS: frozenset[tuple[str, CustomSceneKind, int]] = frozenset(
    {
        ("đêm mưa cao tầng", "video", 893385),
        ("2 giờ sáng", "video", 666160),
        ("mưa đêm new york", "video", 1856109),
    }
)
ALLOWED_MIME_TYPES: frozenset[str] = frozenset(
    {
        "image/png",
        "image/jpeg",
        "image/webp",
        "video/mp4",
        "video/webm",
    }
)


class SceneStoreError(Exception):
    """Base error for custom scene storage operations."""


class SceneValidationError(SceneStoreError):
    """Raised when input format, metadata, or identifier is invalid (HTTP 400)."""


class SceneLimitExceededError(SceneStoreError):
    """Raised when max custom scene count is reached (HTTP 400)."""


class ScenePayloadTooLargeError(SceneStoreError):
    """Raised when uploaded file exceeds size limits (HTTP 413)."""


class SceneReadOnlyError(SceneStoreError):
    """Raised when attempting to modify or delete a built-in scene (HTTP 403)."""


class SceneNotFoundError(SceneStoreError):
    """Raised when requested custom scene or thumbnail does not exist (HTTP 404)."""


class CustomSceneEntry(BaseModel):
    """Public metadata for a stored custom scene background."""

    scene_id: str
    title: str = Field(min_length=1, max_length=60)
    kind: CustomSceneKind
    mime_type: str
    file_name: str
    thumb_file_name: str | None = None
    has_thumbnail: bool = False
    luminance: float = Field(ge=0.0, le=1.0)
    width: int | None = None
    height: int | None = None
    duration_s: float | None = None
    file_size_bytes: int = Field(ge=0)
    created_at: str
    is_builtin: bool = False


class CustomSceneListResponse(BaseModel):
    """Response schema for GET /api/v1/scenes."""

    scenes: list[CustomSceneEntry] = Field(default_factory=list)


class _SceneManifestFile(BaseModel):
    """Internal manifest schema stored at `scenes/manifest.json`."""

    schema_version: str = "1.0"
    scenes: list[CustomSceneEntry] = Field(default_factory=list)


def validate_safe_identifier(value: str, label: str = "scene_id") -> str:
    """Reject empty, oversized, or path-traversal identifiers."""
    if not isinstance(value, str) or not _SAFE_ID_RE.match(value):
        raise SceneValidationError(f"Mã {label} không hợp lệ.")
    return value


def resolve_custom_scenes_dir() -> Path:
    """Resolve runtime directory for custom scene backgrounds."""
    configured = app_config.settings.custom_scenes_dir
    if configured:
        return Path(configured)
    db_path = app_config.settings.database_path
    if db_path and db_path != ":memory:":
        return Path(db_path).parent / "scenes"
    return Path("data/scenes")


def resolve_builtin_scenes_dir() -> Path:
    """Resolve packaged read-only directory for bundled built-in live scenes."""
    return Path(__file__).resolve().parents[1] / "resources" / "scenes"


def resolve_ffmpeg_executable(explicit_path: str | None = None) -> Path | None:
    """Locate ffmpeg executable if installed on this machine."""
    candidates: list[str] = []
    if explicit_path and explicit_path.strip():
        candidates.append(explicit_path.strip())
    env_path = os.environ.get("AIC_FFMPEG_PATH", "").strip()
    if env_path:
        candidates.append(env_path)
    which_path = shutil.which("ffmpeg")
    if which_path:
        candidates.append(which_path)
    candidates.append(str(DEFAULT_WINDOWS_FFMPEG_PATH))

    for raw in candidates:
        candidate = Path(raw)
        if candidate.is_file():
            return candidate
    return None


def detect_media_format(header: bytes) -> tuple[CustomSceneKind, str, str] | None:
    """Detect supported image/video format strictly from magic bytes.

    Returns `(kind, mime_type, file_ext)` or `None` if unsupported.
    """
    if header.startswith(b"\x89PNG\r\n\x1a\n"):
        return ("image", "image/png", ".png")
    if header.startswith(b"\xff\xd8\xff"):
        return ("image", "image/jpeg", ".jpg")
    if len(header) >= 12 and header[:4] == b"RIFF" and header[8:12] == b"WEBP":
        return ("image", "image/webp", ".webp")
    if len(header) >= 8 and header[4:8] == b"ftyp":
        return ("video", "video/mp4", ".mp4")
    if header.startswith(b"\x1a\x45\xdf\xa3"):
        return ("video", "video/webm", ".webm")
    return None


def sanitize_scene_title(raw_title: str | None, fallback_filename: str | None = None) -> str:
    """Normalize a user-facing scene title to 1..60 clean characters."""
    candidate = (raw_title or "").strip()
    if not candidate and fallback_filename:
        stem = Path(fallback_filename).stem
        candidate = re.sub(r"[_-]+", " ", stem).strip()
    candidate = _SAFE_TITLE_STRIP_RE.sub("", candidate).strip()
    candidate = re.sub(r"\s+", " ", candidate)
    if not candidate:
        candidate = "Hình nền mới"
    return candidate[:60]


def compute_perceived_luminance(rgb_image: Image.Image) -> float:
    """Compute Rec.709 perceived luminance (0.0..1.0) on a 64x64 RGB thumbnail."""
    sample = rgb_image.convert("RGB").resize(LUMINANCE_SAMPLE_SIZE, Image.Resampling.BILINEAR)
    raw = sample.tobytes()
    pixel_count = len(raw) // 3
    if pixel_count == 0:
        return DEFAULT_VIDEO_FALLBACK_LUMINANCE
    total = 0.0
    for idx in range(0, len(raw), 3):
        r = raw[idx]
        g = raw[idx + 1]
        b = raw[idx + 2]
        total += 0.2126 * r + 0.7152 * g + 0.0722 * b
    luminance = (total / pixel_count) / 255.0
    return round(max(0.0, min(1.0, luminance)), 3)


def _encode_thumb_and_luminance_from_image(
    img: Image.Image,
) -> tuple[bytes, float, int, int]:
    """Strip EXIF, normalize orientation, measure luminance, and encode 640x360 WebP."""
    transposed = ImageOps.exif_transpose(img)
    width, height = transposed.size
    rgb = transposed.convert("RGB").copy()
    luminance = compute_perceived_luminance(rgb)
    thumb = ImageOps.fit(
        rgb,
        THUMB_SIZE,
        method=Image.Resampling.LANCZOS,
        centering=(0.5, 0.5),
    )
    buffer = io.BytesIO()
    thumb.save(buffer, format="WEBP", quality=82, method=4)
    return buffer.getvalue(), luminance, int(width), int(height)


def _process_image_bytes(data: bytes) -> tuple[bytes, float, int, int]:
    """Validate image bytes with Pillow and build WebP thumbnail + luminance."""
    try:
        with Image.open(io.BytesIO(data)) as img:
            img.load()
            return _encode_thumb_and_luminance_from_image(img)
    except (UnidentifiedImageError, OSError, ValueError) as exc:
        raise SceneValidationError("Tệp ảnh không hợp lệ hoặc bị hỏng.") from exc


def _extract_video_frame_with_ffmpeg(
    video_path: Path,
    *,
    ffmpeg_path: Path | None = None,
) -> bytes | None:
    """Try extracting a single PNG frame from `video_path` using ffmpeg."""
    exe = ffmpeg_path if ffmpeg_path is not None else resolve_ffmpeg_executable()
    if exe is None or not exe.is_file():
        return None
    for seek_ts in ("0.5", "0.0"):
        try:
            proc = subprocess.run(
                [
                    str(exe),
                    "-hide_banner",
                    "-loglevel",
                    "error",
                    "-ss",
                    seek_ts,
                    "-i",
                    str(video_path),
                    "-frames:v",
                    "1",
                    "-f",
                    "image2pipe",
                    "-vcodec",
                    "png",
                    "pipe:1",
                ],
                capture_output=True,
                timeout=10,
                check=False,
            )
            if proc.returncode == 0 and proc.stdout:
                return proc.stdout
        except (OSError, subprocess.TimeoutExpired):
            logger.debug("ffmpeg thumbnail extraction failed at %ss for %s", seek_ts, video_path.name)
    return None


def _atomic_write_bytes(target_path: Path, data: bytes) -> None:
    """Write bytes atomically via sibling temp file + fsync + os.replace."""
    target_path.parent.mkdir(parents=True, exist_ok=True)
    tmp_path: Path | None = None
    try:
        with NamedTemporaryFile(
            mode="wb",
            dir=target_path.parent,
            prefix=f".{target_path.name}.",
            suffix=".tmp",
            delete=False,
        ) as tmp_file:
            tmp_file.write(data)
            tmp_file.flush()
            os.fsync(tmp_file.fileno())
            tmp_path = Path(tmp_file.name)
        os.replace(tmp_path, target_path)
    finally:
        if tmp_path is not None and tmp_path.exists():
            try:
                tmp_path.unlink()
            except OSError:
                pass


def _atomic_copy_file(source_path: Path, target_path: Path) -> None:
    """Copy a file atomically into `target_path` via sibling temp file + fsync + os.replace."""
    target_path.parent.mkdir(parents=True, exist_ok=True)
    tmp_path: Path | None = None
    try:
        with (
            open(source_path, "rb") as src,
            NamedTemporaryFile(
                mode="wb",
                dir=target_path.parent,
                prefix=f".{target_path.name}.",
                suffix=".tmp",
                delete=False,
            ) as tmp_file,
        ):
            shutil.copyfileobj(src, tmp_file, length=64 * 1024)
            tmp_file.flush()
            os.fsync(tmp_file.fileno())
            tmp_path = Path(tmp_file.name)
        os.replace(tmp_path, target_path)
    finally:
        if tmp_path is not None and tmp_path.exists():
            try:
                tmp_path.unlink()
            except OSError:
                pass


class SceneStore:
    """Thread-safe local storage manager for custom static and live scene backgrounds."""

    def __init__(
        self,
        scenes_root: Path | None = None,
        *,
        builtin_scenes_dir: Path | None = None,
        include_builtins: bool | None = None,
        ffmpeg_path: Path | str | None = None,
        disable_ffmpeg_probe: bool = False,
    ) -> None:
        self._scenes_root = scenes_root
        self._builtin_scenes_dir = builtin_scenes_dir
        if include_builtins is None:
            self._include_builtins = (scenes_root is None) or (builtin_scenes_dir is not None)
        else:
            self._include_builtins = include_builtins
        self._ffmpeg_path = Path(ffmpeg_path) if isinstance(ffmpeg_path, str) else ffmpeg_path
        self._disable_ffmpeg_probe = disable_ffmpeg_probe
        self._lock = threading.Lock()

    @property
    def root_dir(self) -> Path:
        return self._scenes_root if self._scenes_root is not None else resolve_custom_scenes_dir()

    @property
    def builtin_dir(self) -> Path:
        return (
            self._builtin_scenes_dir
            if self._builtin_scenes_dir is not None
            else resolve_builtin_scenes_dir()
        )

    def _safe_resolve_under(self, base_dir: Path, *parts: str) -> Path:
        root_resolved = base_dir.resolve()
        candidate = (root_resolved.joinpath(*parts)).resolve()
        if not candidate.is_relative_to(root_resolved):
            raise SceneValidationError("Đường dẫn hình nền không hợp lệ.")
        return candidate

    def _safe_resolve(self, *parts: str) -> Path:
        return self._safe_resolve_under(self.root_dir, *parts)

    def _manifest_path(self) -> Path:
        return self._safe_resolve("manifest.json")

    def _read_builtin_scenes_locked(self) -> list[CustomSceneEntry]:
        if not self._include_builtins:
            return []
        try:
            manifest_path = self._safe_resolve_under(self.builtin_dir, "manifest.json")
            if not manifest_path.is_file():
                return []
            raw = json.loads(manifest_path.read_text(encoding="utf-8"))
            parsed = _SceneManifestFile.model_validate(raw)
        except (OSError, json.JSONDecodeError, ValidationError, ValueError, SceneValidationError):
            logger.warning("Failed to read built-in scene manifest at %s.", self.builtin_dir)
            return []

        entries: list[CustomSceneEntry] = []
        for entry in parsed.scenes:
            try:
                validate_safe_identifier(entry.scene_id, "scene_id")
            except SceneValidationError:
                logger.warning("Skipping invalid built-in scene_id: %r", entry.scene_id)
                continue
            entries.append(entry.model_copy(update={"is_builtin": True}))
        return entries

    def _read_manifest_locked(self) -> _SceneManifestFile:
        manifest_path = self._manifest_path()
        if not manifest_path.is_file():
            return _SceneManifestFile()
        try:
            raw = json.loads(manifest_path.read_text(encoding="utf-8"))
            return _SceneManifestFile.model_validate(raw)
        except (OSError, json.JSONDecodeError, ValidationError, ValueError):
            logger.warning("Corrupt scene manifest at %s; returning empty list.", manifest_path)
            return _SceneManifestFile()

    def _write_manifest_locked(self, manifest: _SceneManifestFile) -> None:
        payload = json.dumps(manifest.model_dump(mode="json"), ensure_ascii=False, indent=2).encode(
            "utf-8"
        )
        _atomic_write_bytes(self._manifest_path(), payload)

    def list_scenes(self) -> list[CustomSceneEntry]:
        """Return built-in scenes followed by non-duplicate user custom scenes."""
        with self._lock:
            builtins = self._read_builtin_scenes_locked()
            builtin_fingerprints = {
                (entry.title.strip().lower(), entry.kind, entry.file_size_bytes)
                for entry in builtins
            }
            if builtins:
                builtin_fingerprints |= _LEGACY_BUILTIN_FINGERPRINTS
            user_scenes = self._read_manifest_locked().scenes
            deduped_user = [
                entry.model_copy(update={"is_builtin": False})
                for entry in user_scenes
                if (entry.title.strip().lower(), entry.kind, entry.file_size_bytes)
                not in builtin_fingerprints
            ]
            return builtins + deduped_user

    def _resolve_entry_and_base_locked(self, safe_id: str) -> tuple[CustomSceneEntry, Path]:
        for entry in self._read_builtin_scenes_locked():
            if entry.scene_id == safe_id:
                return entry, self.builtin_dir
        manifest = self._read_manifest_locked()
        for entry in manifest.scenes:
            if entry.scene_id == safe_id:
                return entry.model_copy(update={"is_builtin": False}), self.root_dir
        raise SceneNotFoundError("Không tìm thấy hình nền tuỳ chỉnh.")

    def get_scene(self, scene_id: str) -> CustomSceneEntry:
        """Fetch a single built-in or custom scene entry by safe ID."""
        safe_id = validate_safe_identifier(scene_id, "scene_id")
        with self._lock:
            entry, _ = self._resolve_entry_and_base_locked(safe_id)
            return entry

    def save_scene_from_file(
        self,
        source_path: Path,
        *,
        original_filename: str | None = None,
        title: str | None = None,
        client_thumb_bytes: bytes | None = None,
        width: int | None = None,
        height: int | None = None,
        duration_s: float | None = None,
    ) -> CustomSceneEntry:
        """Validate, generate thumbnail, measure luminance, and persist a custom scene."""
        if not source_path.is_file():
            raise SceneValidationError("Không tìm thấy tệp hình nền tải lên.")

        file_size = source_path.stat().st_size
        if file_size <= 0:
            raise SceneValidationError("Tệp hình nền rỗng.")

        with open(source_path, "rb") as fh:
            header = fh.read(32)
        detected = detect_media_format(header)
        if detected is None:
            raise SceneValidationError(
                "Định dạng không được hỗ trợ. Chỉ chấp nhận ảnh PNG, JPEG, WebP hoặc video MP4, WebM."
            )

        kind, mime_type, file_ext = detected
        max_bytes = MAX_IMAGE_BYTES if kind == "image" else MAX_VIDEO_BYTES
        if file_size > max_bytes:
            limit_mb = max_bytes // (1024 * 1024)
            label = "ảnh" if kind == "image" else "video"
            raise ScenePayloadTooLargeError(
                f"Dung lượng {label} vượt quá giới hạn {limit_mb} MB."
            )

        thumb_bytes: bytes | None = None
        luminance = DEFAULT_VIDEO_FALLBACK_LUMINANCE
        resolved_width = width if (isinstance(width, int) and 1 <= width <= 16384) else None
        resolved_height = height if (isinstance(height, int) and 1 <= height <= 16384) else None
        resolved_duration = (
            round(float(duration_s), 2)
            if (isinstance(duration_s, (int, float)) and 0.0 < duration_s <= 3600.0)
            else None
        )

        if kind == "image":
            raw_image = source_path.read_bytes()
            thumb_bytes, luminance, img_w, img_h = _process_image_bytes(raw_image)
            resolved_width = img_w
            resolved_height = img_h
            resolved_duration = None
        else:
            if client_thumb_bytes is not None:
                if len(client_thumb_bytes) > MAX_THUMB_BYTES:
                    raise ScenePayloadTooLargeError("Ảnh xem trước vượt quá giới hạn 2 MB.")
                thumb_fmt = detect_media_format(client_thumb_bytes[:32])
                if thumb_fmt is None or thumb_fmt[0] != "image":
                    raise SceneValidationError("Ảnh xem trước của video không hợp lệ.")
                thumb_bytes, luminance, _, _ = _process_image_bytes(client_thumb_bytes)
            elif not self._disable_ffmpeg_probe:
                frame_bytes = _extract_video_frame_with_ffmpeg(
                    source_path,
                    ffmpeg_path=self._ffmpeg_path,
                )
                if frame_bytes is not None:
                    try:
                        thumb_bytes, luminance, frame_w, frame_h = _process_image_bytes(frame_bytes)
                        if resolved_width is None:
                            resolved_width = frame_w
                        if resolved_height is None:
                            resolved_height = frame_h
                    except SceneValidationError:
                        thumb_bytes = None
                        luminance = DEFAULT_VIDEO_FALLBACK_LUMINANCE

        scene_id = f"scene_{uuid.uuid4().hex[:12]}"
        safe_title = sanitize_scene_title(title, original_filename or source_path.name)
        file_name = f"media{file_ext}"
        thumb_file_name = "thumb.webp" if thumb_bytes is not None else None
        created_at = datetime.now(UTC).isoformat()

        entry = CustomSceneEntry(
            scene_id=scene_id,
            title=safe_title,
            kind=kind,
            mime_type=mime_type,
            file_name=file_name,
            thumb_file_name=thumb_file_name,
            has_thumbnail=thumb_bytes is not None,
            luminance=luminance,
            width=resolved_width,
            height=resolved_height,
            duration_s=resolved_duration,
            file_size_bytes=file_size,
            created_at=created_at,
        )

        with self._lock:
            manifest = self._read_manifest_locked()
            if len(manifest.scenes) >= MAX_CUSTOM_SCENES:
                raise SceneLimitExceededError(
                    f"Đã đạt giới hạn tối đa {MAX_CUSTOM_SCENES} hình nền tuỳ chỉnh."
                )

            scene_dir = self._safe_resolve(scene_id)
            media_target = self._safe_resolve(scene_id, file_name)
            try:
                scene_dir.mkdir(parents=True, exist_ok=True)
                _atomic_copy_file(source_path, media_target)
                if thumb_bytes is not None and thumb_file_name is not None:
                    thumb_target = self._safe_resolve(scene_id, thumb_file_name)
                    _atomic_write_bytes(thumb_target, thumb_bytes)
                manifest.scenes.append(entry)
                self._write_manifest_locked(manifest)
            except Exception:
                shutil.rmtree(scene_dir, ignore_errors=True)
                raise

        return entry

    def resolve_media_path(self, scene_id: str) -> tuple[CustomSceneEntry, Path]:
        """Return `(entry, resolved_media_path)` or raise `SceneNotFoundError`."""
        safe_id = validate_safe_identifier(scene_id, "scene_id")
        with self._lock:
            entry, base_dir = self._resolve_entry_and_base_locked(safe_id)
        safe_name = Path(entry.file_name).name
        if safe_name != entry.file_name:
            raise SceneValidationError("Tên tệp hình nền không hợp lệ.")
        media_path = self._safe_resolve_under(base_dir, entry.scene_id, safe_name)
        if not media_path.is_file():
            raise SceneNotFoundError("Không tìm thấy tệp hình nền.")
        return entry, media_path

    def resolve_thumb_path(self, scene_id: str) -> Path:
        """Return resolved thumbnail path or raise `SceneNotFoundError`."""
        safe_id = validate_safe_identifier(scene_id, "scene_id")
        with self._lock:
            entry, base_dir = self._resolve_entry_and_base_locked(safe_id)
        if not entry.has_thumbnail or not entry.thumb_file_name:
            raise SceneNotFoundError("Hình nền này chưa có ảnh xem trước.")
        safe_name = Path(entry.thumb_file_name).name
        if safe_name != entry.thumb_file_name:
            raise SceneValidationError("Tên ảnh xem trước không hợp lệ.")
        thumb_path = self._safe_resolve_under(base_dir, entry.scene_id, safe_name)
        if not thumb_path.is_file():
            raise SceneNotFoundError("Không tìm thấy ảnh xem trước.")
        return thumb_path

    def delete_scene(self, scene_id: str) -> bool:
        """Delete custom scene folder and remove entry from manifest."""
        safe_id = validate_safe_identifier(scene_id, "scene_id")
        with self._lock:
            if any(entry.scene_id == safe_id for entry in self._read_builtin_scenes_locked()):
                raise SceneReadOnlyError("Không thể xoá hình nền mặc định của ứng dụng.")
            manifest = self._read_manifest_locked()
            remaining = [entry for entry in manifest.scenes if entry.scene_id != safe_id]
            if len(remaining) == len(manifest.scenes):
                raise SceneNotFoundError("Không tìm thấy hình nền tuỳ chỉnh.")
            manifest.scenes = remaining
            self._write_manifest_locked(manifest)
            scene_dir = self._safe_resolve(safe_id)
            if scene_dir.exists():
                shutil.rmtree(scene_dir, ignore_errors=True)
        return True
