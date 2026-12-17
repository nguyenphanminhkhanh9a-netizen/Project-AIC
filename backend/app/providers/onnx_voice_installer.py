"""Secure ONNX Voice Pack `.zip`/`.aicvoice` archive importer & HTTPS catalog downloader.

Implements ADR-015 / VOICE_DISTRIBUTION_SPEC_v1.0:
- Zip-Slip, POSIX symlink, Zip-Bomb streaming, extension allowlist, and `allow_pickle=False` guards.
- Staging + atomic swap + rollback with zero host-path leakage in client-facing errors.
- Allowlisted HTTPS catalog downloader with HTTP Range resume, disk-space check, per-character
  lock, SHA-256 verification, and cancellation cleanup of `.part` files.
"""

from __future__ import annotations

import asyncio
import contextlib
import json
import re
import shutil
import stat
import uuid
import zipfile
from collections.abc import Callable
from datetime import UTC, datetime
from pathlib import Path, PurePosixPath
from typing import Any, Literal, cast
from urllib.parse import urlparse

import httpx
import numpy as np
from pydantic import BaseModel, Field

from app.providers.gpt_sovits_tts import TTSProviderError
from app.providers.onnx_sbv2_tts import (
    _compute_file_sha256,
    verify_voice_pack_integrity,
)

MAX_ONNX_ARCHIVE_UPLOAD_BYTES = 350 * 1024 * 1024
MAX_ONNX_ARCHIVE_UNCOMPRESSED_BYTES = 600 * 1024 * 1024
MAX_ONNX_ARCHIVE_FILES = 64
ALLOWED_VOICE_PACK_EXTENSIONS: frozenset[str] = frozenset(
    {".onnx", ".json", ".npy", ".txt", ".md"}
)
MIN_REQUIRED_FREE_DISK_BYTES = 500 * 1024 * 1024

ALLOWED_CATALOG_DOMAINS: frozenset[str] = frozenset(
    {
        "huggingface.co",
        "cdn-lfs.huggingface.co",
        "cdn-lfs-us-1.huggingface.co",
        "cdn-lfs-eu-1.huggingface.co",
        "cas-bridge.xethub.hf.co",
        "github.com",
        "objects.githubusercontent.com",
        "release-assets.githubusercontent.com",
    }
)

_WINDOWS_DRIVE_PATH_RE = re.compile(r"[A-Za-z]:\\[^\s'\";]+")
_STAGING_DIR_RE = re.compile(r"\.onnx_voice_(?:staging|backup)_[A-Za-z0-9_-]+")


class OnnxVoiceInstallerError(TTSProviderError):
    """Structured error raised during ONNX archive import or catalog installation."""

    def __init__(self, error_code: str, message: str, *, status_code: int = 400) -> None:
        self.status_code = status_code
        super().__init__(cast(Any, error_code), message)


class OnnxCatalogEntry(BaseModel):
    """Internal catalog entry for an open-licensed ONNX voice pack."""

    character_id: str
    label: str
    version: str
    size_mb: float
    license: str
    url: str
    sha256: str


class OnnxInstallStatus(BaseModel):
    """Public download/installation progress state for a character's ONNX voice pack."""

    character_id: str
    state: Literal[
        "idle",
        "downloading",
        "verifying",
        "extracting",
        "completed",
        "cancelled",
        "error",
    ] = "idle"
    downloaded_bytes: int = 0
    total_bytes: int = 0
    percent: float = 0.0
    error: str | None = None


class OnnxCatalogEntryPublic(BaseModel):
    """Public catalog entry exposed to Desktop UI (omits internal URL details)."""

    character_id: str
    label: str
    version: str
    size_mb: float
    license: str
    installed: bool = False
    install_status: OnnxInstallStatus = Field(
        default_factory=lambda: OnnxInstallStatus(character_id="")
    )


# ADR-015: Zero copyrighted anime model URLs committed in repository by default.
OFFICIAL_ONNX_VOICE_CATALOG: tuple[OnnxCatalogEntry, ...] = ()


def sanitize_installer_error(message: str, *sensitive_roots: Path) -> str:
    """Scrub host filesystem paths and staging folder names from client-facing errors."""
    cleaned = message
    for root in sensitive_roots:
        for candidate in (str(root), str(root.resolve())):
            if candidate:
                cleaned = cleaned.replace(candidate, "<voice_pack>")
    cleaned = _STAGING_DIR_RE.sub("<staging>", cleaned)
    cleaned = _WINDOWS_DRIVE_PATH_RE.sub("<host_path>", cleaned)
    return cleaned


def validate_catalog_download_url(url: str) -> str:
    """Enforce HTTPS and strict domain allowlist to prevent SSRF."""
    clean_url = url.strip() if isinstance(url, str) else ""
    parsed = urlparse(clean_url)
    if parsed.scheme.lower() != "https" or not parsed.netloc:
        raise OnnxVoiceInstallerError(
            "invalid_catalog_url",
            "URL tải gói giọng chỉ hỗ trợ giao thức HTTPS từ máy chủ chính thức.",
        )
    if parsed.username or parsed.password:
        raise OnnxVoiceInstallerError(
            "invalid_catalog_url",
            "URL tải gói giọng không được chứa thông tin xác thực.",
        )
    hostname = (parsed.hostname or "").lower()
    if hostname not in ALLOWED_CATALOG_DOMAINS:
        raise OnnxVoiceInstallerError(
            "ssrf_blocked",
            "Tên miền tải gói giọng không nằm trong danh sách cho phép.",
        )
    return clean_url


def _validate_zip_member_parts(raw_name: str) -> tuple[str, ...]:
    if not raw_name or "\x00" in raw_name or "\\" in raw_name or ":" in raw_name:
        raise OnnxVoiceInstallerError(
            "invalid_onnx_archive",
            "Tệp nén chứa đường dẫn không hợp lệ.",
        )
    if raw_name.startswith("/"):
        raise OnnxVoiceInstallerError(
            "zip_slip_blocked",
            "Phát hiện đường dẫn tuyệt đối (Zip-Slip) trong gói giọng ONNX.",
        )
    posix_path = PurePosixPath(raw_name)
    parts = tuple(p for p in posix_path.parts if p and p != ".")
    if not parts or any(p == ".." for p in parts):
        raise OnnxVoiceInstallerError(
            "zip_slip_blocked",
            "Phát hiện đường dẫn thoát thư mục (Zip-Slip) trong gói giọng ONNX.",
        )
    return parts


def extract_and_validate_onnx_voice_pack(
    archive_path: Path,
    dest_dir: Path,
    *,
    max_uncompressed_bytes: int | None = None,
    max_files: int = MAX_ONNX_ARCHIVE_FILES,
) -> Path:
    """Safely extract `.zip`/`.aicvoice` into `dest_dir` using staging + atomic swap."""
    limit_bytes = (
        MAX_ONNX_ARCHIVE_UNCOMPRESSED_BYTES
        if max_uncompressed_bytes is None
        else max_uncompressed_bytes
    )
    if not archive_path.is_file():
        raise OnnxVoiceInstallerError(
            "archive_missing",
            "Không tìm thấy tệp gói giọng ONNX để giải nén.",
        )

    resolved_dest = dest_dir.resolve()
    dest_parent = resolved_dest.parent
    if resolved_dest == dest_parent:
        raise OnnxVoiceInstallerError(
            "invalid_target_dir",
            "Không thể giải nén trực tiếp vào thư mục gốc của ổ đĩa.",
        )
    dest_parent.mkdir(parents=True, exist_ok=True)
    staging_dir = dest_parent / f".onnx_voice_staging_{uuid.uuid4().hex[:12]}"
    backup_dir = dest_parent / f".onnx_voice_backup_{uuid.uuid4().hex[:12]}"

    try:
        try:
            zf = zipfile.ZipFile(archive_path, "r")
        except (zipfile.BadZipFile, OSError) as exc:
            raise OnnxVoiceInstallerError(
                "invalid_onnx_archive",
                "Tệp gói giọng không phải định dạng ZIP/.aicvoice hợp lệ.",
            ) from exc

        with zf:
            file_entries: list[tuple[zipfile.ZipInfo, tuple[str, ...]]] = []
            for info in zf.infolist():
                mode = (info.external_attr >> 16) & 0o170000
                if stat.S_ISLNK(mode):
                    raise OnnxVoiceInstallerError(
                        "symlink_blocked",
                        "Gói giọng ONNX không được phép chứa symbolic link.",
                    )
                if info.is_dir():
                    continue
                parts = _validate_zip_member_parts(info.filename)
                ext = Path(parts[-1]).suffix.lower()
                if ext not in ALLOWED_VOICE_PACK_EXTENSIONS:
                    raise OnnxVoiceInstallerError(
                        "disallowed_file_type",
                        f"Định dạng tệp '{ext or '(không có đuôi)'}' không được phép trong gói giọng ONNX.",
                    )
                file_entries.append((info, parts))

            if not file_entries:
                raise OnnxVoiceInstallerError(
                    "invalid_onnx_archive",
                    "Gói giọng ONNX rỗng, không có tệp hợp lệ.",
                )
            if len(file_entries) > max_files:
                raise OnnxVoiceInstallerError(
                    "too_many_files",
                    f"Gói giọng ONNX vượt quá giới hạn tối đa {max_files} tệp.",
                )

            # Support both flat root (`voice.onnx`) and single nested wrapper dir (`pack/voice.onnx`)
            first_segments = {parts[0] for _, parts in file_entries}
            strip_prefix = len(first_segments) == 1 and all(
                len(parts) >= 2 for _, parts in file_entries
            )

            staging_dir.mkdir(parents=True, exist_ok=True)
            staging_resolved = staging_dir.resolve()
            total_written = 0

            for info, parts in file_entries:
                rel_parts = parts[1:] if strip_prefix else parts
                if not rel_parts:
                    continue
                target_path = (staging_resolved / Path(*rel_parts)).resolve()
                try:
                    target_path.relative_to(staging_resolved)
                except ValueError as exc:
                    raise OnnxVoiceInstallerError(
                        "zip_slip_blocked",
                        "Đường dẫn giải nén vượt ra ngoài thư mục gói giọng ONNX.",
                    ) from exc

                target_path.parent.mkdir(parents=True, exist_ok=True)
                with zf.open(info, "r") as src, target_path.open("wb") as dst:
                    while True:
                        chunk = src.read(1024 * 1024)
                        if not chunk:
                            break
                        total_written += len(chunk)
                        if total_written > limit_bytes:
                            raise OnnxVoiceInstallerError(
                                "zip_bomb_blocked",
                                "Dung lượng giải nén gói giọng ONNX vượt quá giới hạn an toàn.",
                            )
                        dst.write(chunk)

        required = ("voice.onnx", "config.json", "style_vectors.npy")
        missing = [name for name in required if not (staging_dir / name).is_file()]
        if missing:
            raise OnnxVoiceInstallerError(
                "missing_voice_files",
                f"Gói giọng ONNX thiếu tệp bắt buộc: {', '.join(missing)}.",
            )

        try:
            cfg = json.loads((staging_dir / "config.json").read_text(encoding="utf-8"))
        except (OSError, ValueError) as exc:
            raise OnnxVoiceInstallerError(
                "invalid_voice_config",
                "Tệp config.json trong gói giọng ONNX không hợp lệ.",
            ) from exc
        if not isinstance(cfg, dict):
            raise OnnxVoiceInstallerError(
                "invalid_voice_config",
                "Tệp config.json phải là JSON object.",
            )

        try:
            sv = np.load(staging_dir / "style_vectors.npy", allow_pickle=False)
        except (OSError, ValueError) as exc:
            raise OnnxVoiceInstallerError(
                "invalid_style_vectors",
                "Không thể nạp style_vectors.npy an toàn (allow_pickle=False).",
            ) from exc
        if sv.ndim not in (1, 2) or sv.size == 0:
            raise OnnxVoiceInstallerError(
                "invalid_style_vectors",
                "style_vectors.npy phải là mảng số 1D hoặc 2D khác rỗng.",
            )

        manifest_path = staging_dir / "voice_manifest.json"
        if manifest_path.is_file():
            try:
                verify_voice_pack_integrity(staging_dir)
            except TTSProviderError as exc:
                raise OnnxVoiceInstallerError(
                    exc.error_code,
                    sanitize_installer_error(exc.message, staging_dir, dest_parent),
                ) from exc
        else:
            computed_sha = _compute_file_sha256(staging_dir / "voice.onnx")
            manifest_path.write_text(
                json.dumps(
                    {
                        "schema_version": "1.0",
                        "sha256": computed_sha,
                        "generated_at": datetime.now(UTC).isoformat(),
                    },
                    indent=2,
                ),
                encoding="utf-8",
            )

        # Atomic swap with rollback
        moved_old = False
        try:
            if resolved_dest.exists():
                shutil.move(str(resolved_dest), str(backup_dir))
                moved_old = True
            shutil.move(str(staging_dir), str(resolved_dest))
        except Exception as exc:
            if moved_old and backup_dir.exists() and not resolved_dest.exists():
                with contextlib.suppress(OSError):
                    shutil.move(str(backup_dir), str(resolved_dest))
            raise OnnxVoiceInstallerError(
                "install_swap_failed",
                "Không thể hoàn tất cài đặt gói giọng ONNX vào thư mục đích.",
            ) from exc

        return resolved_dest
    finally:
        shutil.rmtree(staging_dir, ignore_errors=True)
        shutil.rmtree(backup_dir, ignore_errors=True)


class OnnxVoiceCatalogDownloader:
    """Resumable HTTPS catalog downloader with per-character lock & SHA-256 verification."""

    def __init__(
        self,
        *,
        install_root: Path,
        catalog: tuple[OnnxCatalogEntry, ...] = OFFICIAL_ONNX_VOICE_CATALOG,
        transport: httpx.AsyncBaseTransport | None = None,
        min_free_disk_bytes: int = MIN_REQUIRED_FREE_DISK_BYTES,
        disk_free_fn: Callable[[Path], int] | None = None,
        on_install_complete: Callable[[str], None] | None = None,
    ) -> None:
        self._install_root = install_root
        self._catalog: dict[str, OnnxCatalogEntry] = {
            entry.character_id: entry for entry in catalog
        }
        self._transport = transport
        self._min_free_disk_bytes = min_free_disk_bytes
        self._disk_free_fn = disk_free_fn
        self._on_install_complete = on_install_complete
        self._locks: dict[str, asyncio.Lock] = {}
        self._tasks: dict[str, asyncio.Task[None]] = {}
        self._statuses: dict[str, OnnxInstallStatus] = {}

    def _lock_for(self, character_id: str) -> asyncio.Lock:
        lock = self._locks.get(character_id)
        if lock is None:
            lock = asyncio.Lock()
            self._locks[character_id] = lock
        return lock

    def _dest_dir_for(self, character_id: str, target_dir: str | None = None) -> Path:
        if target_dir is not None:
            if "\x00" in target_dir:
                raise OnnxVoiceInstallerError(
                    "invalid_target_dir",
                    "Thư mục đích không hợp lệ.",
                )
            clean_target = target_dir.strip()
            if clean_target:
                return Path(clean_target).expanduser().resolve() / character_id / "onnx_voice"
        return self._install_root / character_id / "onnx_voice"

    def _part_path_for(self, character_id: str) -> Path:
        return self._install_root / character_id / f".{character_id}_onnx_voice.zip.part"

    def get_status(self, character_id: str) -> OnnxInstallStatus:
        """Return the latest installation status for `character_id`."""
        return self._statuses.get(
            character_id,
            OnnxInstallStatus(character_id=character_id),
        )

    def list_catalog(self) -> list[OnnxCatalogEntryPublic]:
        """List available catalog entries with local installation status."""
        items: list[OnnxCatalogEntryPublic] = []
        for entry in self._catalog.values():
            dest_dir = self._dest_dir_for(entry.character_id)
            installed = (dest_dir / "voice.onnx").is_file()
            items.append(
                OnnxCatalogEntryPublic(
                    character_id=entry.character_id,
                    label=entry.label,
                    version=entry.version,
                    size_mb=entry.size_mb,
                    license=entry.license,
                    installed=installed,
                    install_status=self.get_status(entry.character_id),
                )
            )
        return items

    def _check_disk_space(self, target_parent: Path) -> None:
        target_parent.mkdir(parents=True, exist_ok=True)
        free_bytes = (
            self._disk_free_fn(target_parent)
            if self._disk_free_fn is not None
            else shutil.disk_usage(target_parent).free
        )
        if free_bytes < self._min_free_disk_bytes:
            raise OnnxVoiceInstallerError(
                "insufficient_disk_space",
                "Dung lượng ổ đĩa trống không đủ (cần tối thiểu 500 MB) để tải gói giọng ONNX.",
                status_code=400,
            )

    async def start_install(
        self,
        character_id: str,
        *,
        target_dir: str | None = None,
    ) -> OnnxInstallStatus:
        """Start background download & atomic install for `character_id` (single active task)."""
        entry = self._catalog.get(character_id)
        if entry is None:
            raise OnnxVoiceInstallerError(
                "catalog_entry_not_found",
                f"Không tìm thấy gói giọng ONNX chính thức cho '{character_id}' trong danh mục.",
                status_code=404,
            )

        safe_url = validate_catalog_download_url(entry.url)
        dest_dir = self._dest_dir_for(character_id, target_dir)
        self._check_disk_space(dest_dir.parent)

        existing_task = self._tasks.get(character_id)
        if existing_task is not None and not existing_task.done():
            return self.get_status(character_id)

        initial_status = OnnxInstallStatus(
            character_id=character_id,
            state="downloading",
            downloaded_bytes=0,
            total_bytes=int(entry.size_mb * 1024 * 1024),
            percent=0.0,
        )
        self._statuses[character_id] = initial_status
        task = asyncio.create_task(
            self._run_download_and_install(entry, safe_url, dest_dir)
        )
        self._tasks[character_id] = task
        return initial_status

    async def _run_download_and_install(
        self,
        entry: OnnxCatalogEntry,
        safe_url: str,
        dest_dir: Path,
    ) -> None:
        part_path = self._part_path_for(entry.character_id)
        part_path.parent.mkdir(parents=True, exist_ok=True)
        async with self._lock_for(entry.character_id):
            try:
                existing_bytes = part_path.stat().st_size if part_path.is_file() else 0
                req_headers: dict[str, str] = {}
                if existing_bytes > 0:
                    req_headers["Range"] = f"bytes={existing_bytes}-"

                async with (
                    httpx.AsyncClient(
                        timeout=httpx.Timeout(connect=15.0, read=60.0, write=15.0, pool=15.0),
                        follow_redirects=False,
                        transport=self._transport,
                    ) as client,
                    client.stream("GET", safe_url, headers=req_headers) as resp,
                ):
                    if resp.status_code >= 300:
                        raise OnnxVoiceInstallerError(
                            "catalog_download_failed",
                            f"Tải gói giọng thất bại (HTTP {resp.status_code}).",
                        )
                    append_mode = resp.status_code == 206 and existing_bytes > 0
                    downloaded = existing_bytes if append_mode else 0
                    content_length_raw = resp.headers.get("content-length")
                    content_len = (
                        int(content_length_raw)
                        if content_length_raw and content_length_raw.isdigit()
                        else 0
                    )
                    total_bytes = (
                        downloaded + content_len
                        if append_mode and content_len > 0
                        else (content_len or int(entry.size_mb * 1024 * 1024))
                    )

                    mode = "ab" if append_mode else "wb"
                    with part_path.open(mode) as fh:
                        async for chunk in resp.aiter_bytes(chunk_size=262_144):
                            fh.write(chunk)
                            downloaded += len(chunk)
                            pct = (
                                round(min(100.0, (downloaded / total_bytes) * 100.0), 1)
                                if total_bytes > 0
                                else 0.0
                            )
                            self._statuses[entry.character_id] = OnnxInstallStatus(
                                character_id=entry.character_id,
                                state="downloading",
                                downloaded_bytes=downloaded,
                                total_bytes=total_bytes,
                                percent=pct,
                            )

                self._statuses[entry.character_id] = OnnxInstallStatus(
                    character_id=entry.character_id,
                    state="verifying",
                    downloaded_bytes=downloaded,
                    total_bytes=max(total_bytes, downloaded),
                    percent=100.0,
                )
                actual_sha = await asyncio.to_thread(_compute_file_sha256, part_path)
                if actual_sha != entry.sha256.strip().lower():
                    with contextlib.suppress(OSError):
                        part_path.unlink()
                    raise OnnxVoiceInstallerError(
                        "sha256_mismatch",
                        "Kiểm tra SHA-256 gói tải về thất bại; tệp tạm đã bị xóa.",
                    )

                self._statuses[entry.character_id] = OnnxInstallStatus(
                    character_id=entry.character_id,
                    state="extracting",
                    downloaded_bytes=downloaded,
                    total_bytes=max(total_bytes, downloaded),
                    percent=100.0,
                )
                await asyncio.to_thread(
                    extract_and_validate_onnx_voice_pack,
                    part_path,
                    dest_dir,
                )
                with contextlib.suppress(OSError):
                    part_path.unlink()
                if self._on_install_complete is not None:
                    with contextlib.suppress(Exception):
                        self._on_install_complete(entry.character_id)
                self._statuses[entry.character_id] = OnnxInstallStatus(
                    character_id=entry.character_id,
                    state="completed",
                    downloaded_bytes=downloaded,
                    total_bytes=max(total_bytes, downloaded),
                    percent=100.0,
                )
            except asyncio.CancelledError:
                with contextlib.suppress(OSError):
                    part_path.unlink()
                self._statuses[entry.character_id] = OnnxInstallStatus(
                    character_id=entry.character_id,
                    state="cancelled",
                )
                raise
            except (OnnxVoiceInstallerError, httpx.HTTPError, OSError) as exc:
                msg = (
                    exc.message
                    if isinstance(exc, OnnxVoiceInstallerError)
                    else sanitize_installer_error(str(exc), self._install_root, dest_dir.parent)
                )
                self._statuses[entry.character_id] = OnnxInstallStatus(
                    character_id=entry.character_id,
                    state="error",
                    error=msg,
                )

    async def cancel_install(self, character_id: str) -> OnnxInstallStatus:
        """Cancel active download task and delete `.part` file for `character_id`."""
        task = self._tasks.get(character_id)
        if task is not None and not task.done():
            task.cancel()
            with contextlib.suppress(asyncio.CancelledError, Exception):
                await task
        part_path = self._part_path_for(character_id)
        with contextlib.suppress(OSError):
            part_path.unlink()
        status = OnnxInstallStatus(character_id=character_id, state="cancelled")
        self._statuses[character_id] = status
        return status
