"""Character pack loader, manifest parser, and security validation.

Section 7.4 of AIC_ARCHITECTURE_v0.5.md and M0 Task 0.4.
Enforces strict path traversal defenses and magic bytes validation for WebP and PNG assets.
"""

from __future__ import annotations

import hashlib
import logging
import threading
from collections import OrderedDict
from pathlib import Path

from app.domain.character import CharacterManifest

logger = logging.getLogger(__name__)

_MANIFEST_CACHE_MAX = 16
_MANIFEST_CACHE_LOCK = threading.Lock()
_MANIFEST_CACHE: OrderedDict[
    tuple[str, bool],
    tuple[int, int, tuple[tuple[str, int, int], ...], CharacterManifest],
] = OrderedDict()

# Magic byte signatures
WEBP_RIFF_HEADER = b"RIFF"
WEBP_FORMAT_HEADER = b"WEBP"
PNG_MAGIC_BYTES = b"\x89PNG\r\n\x1a\n"


class CharacterPackLoader:
    """Safely loads and validates character packs from the local filesystem."""

    @staticmethod
    def safe_resolve_path(pack_dir: Path, relative_path: str) -> Path:
        """Resolves a relative path within pack_dir, blocking path traversal attacks.

        Raises:
            ValueError: If relative_path attempts to escape pack_dir.
        """
        pack_dir_resolved = pack_dir.resolve()
        target_path = (pack_dir / relative_path).resolve()

        if not target_path.is_relative_to(pack_dir_resolved):
            raise ValueError(
                f"Path traversal detected: '{relative_path}' escapes character pack root '{pack_dir}'"
            )

        return target_path

    @staticmethod
    def validate_image_file(path: Path) -> bool:
        """Validates that a file exists, is non-empty, and possesses valid WebP/PNG magic bytes.

        Returns:
            True if the file is a valid WebP or PNG image file, False otherwise.
        """
        if not path.is_file():
            return False

        try:
            stat = path.stat()
            if stat.st_size < 12:
                # Minimum size to verify WebP (12 bytes) or PNG (8 bytes)
                return False

            with open(path, "rb") as f:
                header = f.read(12)

            # WebP signature: RIFF....WEBP
            if header.startswith(WEBP_RIFF_HEADER) and header[8:12] == WEBP_FORMAT_HEADER:
                return True

            # PNG signature: 8 bytes
            return bool(header.startswith(PNG_MAGIC_BYTES))
        except OSError as e:
            logger.warning("Error reading file '%s' for validation: %s", path, e)
            return False

    @staticmethod
    def compute_file_sha256(path: Path) -> str:
        """Compute lowercase SHA-256 hex digest for a file."""
        digest = hashlib.sha256()
        with open(path, "rb") as f:
            while True:
                chunk = f.read(1024 * 1024)
                if not chunk:
                    break
                digest.update(chunk)
        return digest.hexdigest().lower()

    @classmethod
    def load_manifest(cls, pack_dir: Path, verify_files: bool = True) -> CharacterManifest:
        """Loads and parses manifest.json from pack_dir with optional asset integrity check.

        Args:
            pack_dir: Directory containing manifest.json and assets/.
            verify_files: If True, asserts every asset.path safely exists, has valid magic bytes,
                and matches `asset.sha256` when declared.

        Raises:
            FileNotFoundError: If manifest.json or an asset file does not exist.
            ValueError: If manifest schema is invalid, path traversal occurs, checksum mismatches,
                or image is corrupt.
        """
        manifest_path = pack_dir / "manifest.json"
        if not manifest_path.is_file():
            raise FileNotFoundError(f"manifest.json not found in character pack directory: '{pack_dir}'")

        try:
            raw_content = manifest_path.read_text(encoding="utf-8")
        except OSError as e:
            raise OSError(f"Failed to read manifest.json at '{manifest_path}': {e}") from e

        manifest = CharacterManifest.model_validate_json(raw_content)

        if verify_files:
            for asset in manifest.assets:
                resolved_path = cls.safe_resolve_path(pack_dir, asset.path)
                if not resolved_path.is_file():
                    raise FileNotFoundError(
                        f"Asset file '{asset.path}' declared for '{asset.asset_id}' does not exist at '{resolved_path}'"
                    )
                if not cls.validate_image_file(resolved_path):
                    raise ValueError(
                        f"Asset file '{asset.path}' declared for '{asset.asset_id}' has invalid magic bytes or is corrupt"
                    )
                if asset.sha256 is not None:
                    actual_sha256 = cls.compute_file_sha256(resolved_path)
                    if actual_sha256 != asset.sha256:
                        raise ValueError(
                            f"Asset file '{asset.path}' declared for '{asset.asset_id}' failed SHA-256 checksum verification"
                        )

        return manifest

    @classmethod
    def load_manifest_cached(cls, pack_dir: Path, verify_files: bool = True) -> CharacterManifest:
        """Load manifest with a lightweight stat-verified RAM cache (0 repeated SHA-256 reads).

        Keep `load_manifest()` uncached for strict integrity checks/tests.
        """
        resolved_dir = str(pack_dir.resolve())
        manifest_path = pack_dir / "manifest.json"
        cache_key = (resolved_dir, verify_files)
        try:
            m_stat = manifest_path.stat()
            m_sig = (m_stat.st_mtime_ns, m_stat.st_size)
        except OSError:
            return cls.load_manifest(pack_dir, verify_files=verify_files)

        with _MANIFEST_CACHE_LOCK:
            cached = _MANIFEST_CACHE.get(cache_key)
            if cached is not None:
                c_mtime, c_size, c_assets_sig, c_manifest = cached
                if (c_mtime, c_size) == m_sig:
                    if not verify_files:
                        _MANIFEST_CACHE.move_to_end(cache_key)
                        return c_manifest
                    valid = True
                    for rel_path, expected_mtime, expected_size in c_assets_sig:
                        try:
                            a_stat = cls.safe_resolve_path(pack_dir, rel_path).stat()
                        except (OSError, ValueError):
                            valid = False
                            break
                        if a_stat.st_mtime_ns != expected_mtime or a_stat.st_size != expected_size:
                            valid = False
                            break
                    if valid:
                        _MANIFEST_CACHE.move_to_end(cache_key)
                        return c_manifest

        manifest = cls.load_manifest(pack_dir, verify_files=verify_files)
        assets_sig: list[tuple[str, int, int]] = []
        if verify_files:
            for asset in manifest.assets:
                try:
                    a_stat = cls.safe_resolve_path(pack_dir, asset.path).stat()
                    assets_sig.append((asset.path, a_stat.st_mtime_ns, a_stat.st_size))
                except (OSError, ValueError):
                    return manifest

        with _MANIFEST_CACHE_LOCK:
            _MANIFEST_CACHE[cache_key] = (m_sig[0], m_sig[1], tuple(assets_sig), manifest)
            _MANIFEST_CACHE.move_to_end(cache_key)
            while len(_MANIFEST_CACHE) > _MANIFEST_CACHE_MAX:
                _MANIFEST_CACHE.popitem(last=False)
        return manifest

    @classmethod
    def discover_character_packs(cls, characters_dir: Path) -> dict[str, Path]:
        """Discovers valid character pack directories inside characters_dir.

        Returns:
            Dictionary mapping character_id -> pack directory Path.
        """
        discovered: dict[str, Path] = {}
        if not characters_dir.is_dir():
            return discovered

        for child in characters_dir.iterdir():
            if child.is_dir() and (child / "manifest.json").is_file():
                try:
                    manifest = cls.load_manifest(child, verify_files=False)
                    discovered[manifest.character_id] = child
                except (OSError, ValueError, KeyError) as e:
                    logger.warning("Skipping invalid character pack at '%s': %s", child, e)

        return discovered
