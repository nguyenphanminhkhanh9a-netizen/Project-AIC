"""External 3-layer Visual Novel character pack loader & SQLite setting persistence (ADR-016)."""

from __future__ import annotations

import asyncio
import json
import logging
import shutil
import tempfile
import zipfile
from io import BytesIO
from pathlib import Path

import aiosqlite
from pydantic import ValidationError

from app.domain.vn_rig import VnOutfitConfig, VnPoseConfig, VnRigManifest
from app.storage.character_pack import CharacterPackLoader
from app.storage.database import DatabaseManager
from app.storage.migrations import run_migrations
from app.storage.repositories import AppSettingRepository

logger = logging.getLogger(__name__)

VN_PACK_SETTING_PREFIX = "vn_pack_path:"
VN_OUTFIT_PREF_PREFIX = "vn_outfit_pref:"

MAX_AICPACK_UPLOAD_BYTES = 150 * 1024 * 1024
MAX_AICPACK_UNCOMPRESSED_BYTES = 350 * 1024 * 1024
MAX_AICPACK_FILES = 1500
ALLOWED_AICPACK_EXTENSIONS: frozenset[str] = frozenset(
    {".json", ".png", ".webp", ".yaml", ".yml", ".txt", ".md"}
)


def vn_outfit_pref_key(character_id: str) -> str:
    """Return the `app_settings` key storing VN outfit & schedule preferences."""
    return f"{VN_OUTFIT_PREF_PREFIX}{character_id}"

# Cache verified VnRigManifests by (resolved_pack_root, vn_rig_mtime_ns, verify_files)
_VN_RIG_CACHE: dict[tuple[str, int, bool], VnRigManifest] = {}


def clear_vn_rig_cache(pack_root: Path | None = None) -> None:
    """Clear cached VN rig manifests globally or for a specific `pack_root`."""
    if pack_root is None:
        _VN_RIG_CACHE.clear()
        return
    resolved_str = str(pack_root.expanduser().resolve())
    for key in [k for k in _VN_RIG_CACHE if k[0] == resolved_str]:
        _VN_RIG_CACHE.pop(key, None)


def _load_vn_rig_cached(pack_root: Path, *, verify_files: bool = True) -> VnRigManifest:
    resolved_root = pack_root.expanduser().resolve()
    rig_file = resolved_root / "vn_rig.json"
    if not rig_file.is_file():
        raise FileNotFoundError(f"vn_rig.json not found in '{resolved_root}'")
    mtime_ns = rig_file.stat().st_mtime_ns
    cache_key = (str(resolved_root), mtime_ns, verify_files)
    cached = _VN_RIG_CACHE.get(cache_key)
    if cached is not None:
        return cached
    manifest = load_vn_rig(resolved_root, verify_files=verify_files)
    # Remove older mtime entries for this pack_root before caching new one
    clear_vn_rig_cache(resolved_root)
    _VN_RIG_CACHE[cache_key] = manifest
    if verify_files:
        _VN_RIG_CACHE[(str(resolved_root), mtime_ns, False)] = manifest
    return manifest


def vn_pack_setting_key(character_id: str) -> str:
    """Return the `app_settings` key storing the external VN pack folder for `character_id`."""
    return f"{VN_PACK_SETTING_PREFIX}{character_id}"


def _normalize_and_validate_rel_path(
    pack_root: Path,
    raw_path: str,
    *,
    pose_dir_rel: Path | None,
    verify_files: bool,
) -> str:
    """Resolve `raw_path` safely inside `pack_root` and normalize to POSIX path from `pack_root`."""
    clean = raw_path.strip()
    if not clean:
        raise ValueError("VN asset relative path must not be empty.")
    if Path(clean).is_absolute():
        raise ValueError(f"Absolute VN asset path is prohibited: '{raw_path}'")

    pack_root_resolved = pack_root.resolve()
    candidates: list[str] = []
    if pose_dir_rel is not None and pose_dir_rel != Path("."):
        candidates.append((pose_dir_rel / clean).as_posix())
    candidates.append(clean)

    # Always enforce path traversal safety across all candidate resolutions first.
    resolved_candidates: list[Path] = [
        CharacterPackLoader.safe_resolve_path(pack_root_resolved, candidate)
        for candidate in candidates
    ]

    if not verify_files:
        # Pick pose-relative if it exists on disk, otherwise first candidate normalized.
        chosen = next((p for p in resolved_candidates if p.is_file()), resolved_candidates[0])
        return chosen.relative_to(pack_root_resolved).as_posix()

    chosen_file = next((p for p in resolved_candidates if p.is_file()), None)
    if chosen_file is None:
        raise FileNotFoundError(
            f"VN asset file '{raw_path}' does not exist inside '{pack_root_resolved}'."
        )
    if not CharacterPackLoader.validate_image_file(chosen_file):
        raise ValueError(
            f"VN asset file '{raw_path}' has invalid PNG/WebP magic bytes or is corrupt."
        )
    return chosen_file.relative_to(pack_root_resolved).as_posix()


def load_vn_rig(pack_root: Path, verify_files: bool = True) -> VnRigManifest:
    """Load, validate, and normalize `vn_rig.json` from an external pack directory."""
    if not pack_root.is_dir():
        raise FileNotFoundError(f"VN pack directory does not exist: '{pack_root}'")

    rig_path = CharacterPackLoader.safe_resolve_path(pack_root, "vn_rig.json")
    if not rig_path.is_file():
        raise FileNotFoundError(f"vn_rig.json not found in '{pack_root}'")

    raw_json = rig_path.read_text(encoding="utf-8")
    manifest = VnRigManifest.model_validate_json(raw_json)

    normalized_outfits: dict[str, VnOutfitConfig] = {}
    for outfit_id, outfit_cfg in manifest.outfits.items():
        normalized_poses: dict[str, VnPoseConfig] = {}
        for pose_id, pose_cfg in outfit_cfg.poses.items():
            norm_body = _normalize_and_validate_rel_path(
                pack_root,
                pose_cfg.body,
                pose_dir_rel=None,
                verify_files=verify_files,
            )
            pose_dir_rel = Path(norm_body).parent

            norm_expressions = {}
            for emotion, variants in pose_cfg.expressions.items():
                norm_variants = []
                for variant in variants:
                    norm_eyes = [
                        _normalize_and_validate_rel_path(
                            pack_root,
                            eye_rel,
                            pose_dir_rel=pose_dir_rel,
                            verify_files=verify_files,
                        )
                        for eye_rel in variant.eyes
                    ]
                    norm_mouth = [
                        _normalize_and_validate_rel_path(
                            pack_root,
                            mouth_rel,
                            pose_dir_rel=pose_dir_rel,
                            verify_files=verify_files,
                        )
                        for mouth_rel in variant.mouth
                    ]
                    norm_variants.append(
                        variant.model_copy(update={"eyes": norm_eyes, "mouth": norm_mouth})
                    )
                norm_expressions[emotion] = norm_variants

            normalized_poses[pose_id] = pose_cfg.model_copy(
                update={"body": norm_body, "expressions": norm_expressions}
            )

        normalized_outfits[outfit_id] = outfit_cfg.model_copy(update={"poses": normalized_poses})

    return manifest.model_copy(update={"outfits": normalized_outfits})


async def get_configured_vn_pack_path(
    conn: aiosqlite.Connection,
    character_id: str,
) -> Path | None:
    """Return configured external VN pack directory for `character_id`, or `None`."""
    raw = await AppSettingRepository(conn).get(vn_pack_setting_key(character_id))
    if raw is None or not raw.strip():
        return None
    return Path(raw.strip())


async def set_configured_vn_pack_path(
    conn: aiosqlite.Connection,
    character_id: str,
    raw_path: str | None,
) -> tuple[Path, VnRigManifest] | None:
    """Validate and persist (or clear) the external VN pack directory for `character_id`."""
    repo = AppSettingRepository(conn)
    key = vn_pack_setting_key(character_id)

    if raw_path is None or not raw_path.strip():
        existing = await repo.get(key)
        await repo.set(key, "")
        await repo.set(vn_outfit_pref_key(character_id), "")
        if existing and existing.strip():
            clear_vn_rig_cache(Path(existing.strip()))
        return None

    pack_root = Path(raw_path.strip()).expanduser().resolve()
    clear_vn_rig_cache(pack_root)
    manifest = await asyncio.to_thread(_load_vn_rig_cached, pack_root, verify_files=True)
    await repo.set(key, str(pack_root))
    return pack_root, manifest


async def get_vn_outfit_pref(
    conn: aiosqlite.Connection,
    character_id: str,
) -> tuple[str | None, bool | None]:
    """Return `(outfit_id, schedule_enabled)` persisted for `character_id` (`None` if unset)."""
    raw = await AppSettingRepository(conn).get(vn_outfit_pref_key(character_id))
    if raw is None or not raw.strip():
        return None, None
    try:
        parsed = json.loads(raw)
    except (ValueError, TypeError):
        return None, None
    if not isinstance(parsed, dict):
        return None, None
    raw_outfit = parsed.get("outfit_id")
    outfit_id = raw_outfit.strip() if isinstance(raw_outfit, str) and raw_outfit.strip() else None
    raw_schedule = parsed.get("schedule_enabled")
    schedule_enabled = bool(raw_schedule) if isinstance(raw_schedule, bool) else None
    return outfit_id, schedule_enabled


async def set_vn_outfit_pref(
    conn: aiosqlite.Connection,
    character_id: str,
    outfit_id: str | None,
    schedule_enabled: bool | None,
) -> tuple[str | None, bool | None]:
    """Persist VN outfit override & schedule toggle into `app_settings`."""
    _cur_outfit, cur_schedule = await get_vn_outfit_pref(conn, character_id)
    next_outfit = (
        outfit_id.strip() if isinstance(outfit_id, str) and outfit_id.strip() else None
    )
    next_schedule = cur_schedule if schedule_enabled is None else bool(schedule_enabled)
    payload = json.dumps(
        {"outfit_id": next_outfit, "schedule_enabled": next_schedule},
        separators=(",", ":"),
    )
    await AppSettingRepository(conn).set(vn_outfit_pref_key(character_id), payload)
    return next_outfit, next_schedule


def _validate_zip_entry_name(raw_name: str) -> str:
    if "\x00" in raw_name:
        raise ValueError("Tên file trong gói .aicpack chứa ký tự null không hợp lệ.")
    normalized = raw_name.replace("\\", "/")
    if normalized.startswith("/") or (len(normalized) >= 2 and normalized[1] == ":"):
        raise ValueError(f"Đường dẫn tuyệt đối bị chặn trong gói .aicpack: '{raw_name}'")
    parts = [p for p in normalized.split("/") if p]
    if any(part == ".." for part in parts):
        raise ValueError(f"Phát hiện đường dẫn thoát thư mục (Zip-Slip): '{raw_name}'")
    return "/".join(parts)


def extract_and_validate_aicpack(
    zip_bytes: bytes,
    dest_root: Path,
    *,
    max_uncompressed_bytes: int | None = None,
    max_files: int | None = None,
) -> tuple[Path, VnRigManifest]:
    """Safely extract, validate, and atomically install a `.aicpack`/`.zip` VN archive."""
    effective_max_bytes = (
        MAX_AICPACK_UNCOMPRESSED_BYTES
        if max_uncompressed_bytes is None
        else max_uncompressed_bytes
    )
    effective_max_files = MAX_AICPACK_FILES if max_files is None else max_files
    if not zip_bytes:
        raise ValueError("File .aicpack rỗng.")
    if len(zip_bytes) > MAX_AICPACK_UPLOAD_BYTES:
        raise ValueError("File .aicpack vượt quá dung lượng nén tối đa 150 MB.")

    try:
        zf_ctx = zipfile.ZipFile(BytesIO(zip_bytes), mode="r")
    except zipfile.BadZipFile as exc:
        raise ValueError("File tải lên không phải định dạng ZIP/.aicpack hợp lệ.") from exc

    dest_parent = dest_root.parent
    dest_parent.mkdir(parents=True, exist_ok=True)
    staging_dir = Path(tempfile.mkdtemp(prefix=f".{dest_root.name}_staging_", dir=dest_parent))
    backup_dir: Path | None = None

    try:
        with zf_ctx as zf:
            infos = zf.infolist()
            if not infos:
                raise ValueError("Gói .aicpack không chứa tệp nào.")
            if len(infos) > effective_max_files:
                raise ValueError(
                    f"Gói .aicpack chứa quá nhiều tệp ({len(infos)} > {effective_max_files})."
                )

            total_bytes = 0
            for info in infos:
                # Reject POSIX symlinks (mode 0o120000)
                if ((info.external_attr >> 16) & 0o170000) == 0o120000:
                    raise ValueError(
                        f"Symlink bị chặn vì lý do bảo mật trong gói .aicpack: '{info.filename}'"
                    )

                rel_name = _validate_zip_entry_name(info.filename)
                if not rel_name or info.is_dir():
                    continue
                if rel_name.startswith("__MACOSX/"):
                    continue

                ext = Path(rel_name).suffix.lower()
                if ext not in ALLOWED_AICPACK_EXTENSIONS:
                    raise ValueError(
                        f"Định dạng tệp '{ext or rel_name}' không được phép trong gói .aicpack."
                    )

                target_file = CharacterPackLoader.safe_resolve_path(staging_dir, rel_name)
                target_file.parent.mkdir(parents=True, exist_ok=True)

                with zf.open(info, mode="r") as src, open(target_file, "wb") as dst:
                    while True:
                        chunk = src.read(65536)
                        if not chunk:
                            break
                        total_bytes += len(chunk)
                        if total_bytes > effective_max_bytes:
                            raise ValueError(
                                "Gói .aicpack vượt quá dung lượng giải nén tối đa (chống Zip Bomb)."
                            )
                        dst.write(chunk)

        if (staging_dir / "vn_rig.json").is_file():
            candidate_root = staging_dir
        else:
            top_dirs = [
                child
                for child in staging_dir.iterdir()
                if child.is_dir() and not child.name.startswith((".", "__MACOSX"))
            ]
            if len(top_dirs) == 1 and (top_dirs[0] / "vn_rig.json").is_file():
                candidate_root = top_dirs[0]
            else:
                raise ValueError("Không tìm thấy vn_rig.json ở thư mục gốc của gói .aicpack.")

        manifest = load_vn_rig(candidate_root, verify_files=True)

        clear_vn_rig_cache(dest_root)
        if dest_root.exists():
            backup_dir = Path(
                tempfile.mkdtemp(prefix=f".{dest_root.name}_backup_", dir=dest_parent)
            )
            shutil.rmtree(backup_dir, ignore_errors=True)
            shutil.move(str(dest_root), str(backup_dir))

        try:
            shutil.move(str(candidate_root), str(dest_root))
        except Exception:
            if backup_dir is not None and backup_dir.exists() and not dest_root.exists():
                shutil.move(str(backup_dir), str(dest_root))
            raise

        if backup_dir is not None and backup_dir.exists():
            shutil.rmtree(backup_dir, ignore_errors=True)

        return dest_root.resolve(), manifest
    finally:
        shutil.rmtree(staging_dir, ignore_errors=True)


async def try_load_character_vn_rig(
    db_manager: DatabaseManager,
    character_id: str,
    *,
    verify_files: bool = True,
    builtin_pack_dir: Path | None = None,
) -> tuple[Path, VnRigManifest] | None:
    """Load and validate configured (or built-in) VN rig for `character_id`, failing safe to `None`."""
    try:
        async with db_manager.get_connection() as conn:
            await run_migrations(conn)
            pack_root = await get_configured_vn_pack_path(conn, character_id)
    except Exception as exc:  # noqa: BLE001 - startup/chat must never crash on VN config lookup
        logger.warning(
            "Failed reading VN pack setting for character '%s'; falling back to static: %s",
            character_id,
            exc,
        )
        return None

    if pack_root is None:
        if builtin_pack_dir is not None and (builtin_pack_dir / "vn_rig.json").is_file():
            try:
                resolved_builtin = builtin_pack_dir.expanduser().resolve()
                manifest = await asyncio.to_thread(
                    _load_vn_rig_cached,
                    resolved_builtin,
                    verify_files=verify_files,
                )
                return resolved_builtin, manifest
            except (OSError, FileNotFoundError, ValueError, ValidationError) as exc:
                logger.warning(
                    "Built-in VN pack for character '%s' at '%s' is invalid; falling back to static: %s",
                    character_id,
                    builtin_pack_dir,
                    exc,
                )
                return None
        return None

    try:
        manifest = await asyncio.to_thread(_load_vn_rig_cached, pack_root, verify_files=verify_files)
        return pack_root, manifest
    except (OSError, FileNotFoundError, ValueError, ValidationError) as exc:
        logger.warning(
            "VN pack for character '%s' at '%s' is invalid or incomplete; falling back to static: %s",
            character_id,
            pack_root,
            exc,
        )
        return None
