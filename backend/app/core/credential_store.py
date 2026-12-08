"""OS Credential Vault abstraction for Project AIC BYOK secrets (ADR-014 / Section 10-11).

Implements fail-closed secret storage using the host OS Credential Manager
(Windows Credential Manager `WinVaultKeyring` on Windows).
Never falls back to plaintext files, SQLite, `.env`, or JSON storage.
"""

from __future__ import annotations

import re
import sys
from typing import Any, Protocol, runtime_checkable

import keyring
from keyring.errors import KeyringError, PasswordDeleteError

BYOK_SERVICE_NAME = "project-aic"
_SEGMENT_PATTERN = re.compile(r"^[a-z0-9][a-z0-9_-]{0,63}$")
_FORBIDDEN_BACKEND_MARKERS = (
    "fail",
    "null",
    "plaintext",
    "unencrypted",
    "file",
    "json",
    "ini",
    "sqlite",
    "memory",
)


class CredentialVaultUnavailableError(RuntimeError):
    """Raised when the OS Credential Vault is unavailable or insecure (fail-closed)."""

    def __init__(
        self,
        detail: str,
        *,
        error_code: str = "credential_vault_unavailable",
    ) -> None:
        self.error_code = error_code
        self.detail = detail
        super().__init__(detail)


@runtime_checkable
class CredentialStore(Protocol):
    """Protocol for secret storage backends."""

    def set(self, ref: str, secret: str) -> None:
        """Persist a secret under `ref`."""
        ...

    def get(self, ref: str) -> str | None:
        """Retrieve a secret by `ref`, or None if absent."""
        ...

    def delete(self, ref: str) -> bool:
        """Delete a secret by `ref`. Returns True if deleted, False if absent."""
        ...

    def exists(self, ref: str) -> bool:
        """Return True if a secret exists for `ref`."""
        ...


def build_byok_credential_ref(provider: str, profile_id: str) -> str:
    """Build an isolated BYOK credential reference namespace per ADR-014.

    Format: `project-aic:byok:{provider}:{profile_id}`.
    Strictly separated from any future managed gateway credentials.
    """
    if not _SEGMENT_PATTERN.match(provider):
        raise ValueError(
            f"Invalid provider identifier '{provider}'. "
            "Must match ^[a-z0-9][a-z0-9_-]{0,63}$."
        )
    if not _SEGMENT_PATTERN.match(profile_id):
        raise ValueError(
            f"Invalid profile_id '{profile_id}'. "
            "Must match ^[a-z0-9][a-z0-9_-]{0,63}$."
        )
    return f"{BYOK_SERVICE_NAME}:byok:{provider}:{profile_id}"


def _validate_ref(ref: str) -> str:
    if not isinstance(ref, str) or not ref.strip():
        raise ValueError("Credential reference must be a non-empty string.")
    return ref.strip()


class OSKeyringCredentialStore:
    """Fail-closed OS Credential Store backed by `keyring`.

    On Windows (`win32`), strictly requires `WinVaultKeyring` (Windows Credential Manager).
    Rejects any plaintext, null, file, SQLite, or in-memory keyring backend.
    """

    def __init__(
        self,
        *,
        service_name: str = BYOK_SERVICE_NAME,
        backend: Any | None = None,
        platform_name: str | None = None,
    ) -> None:
        self._service_name = service_name
        self._injected_backend = backend
        self._platform_name = platform_name if platform_name is not None else sys.platform

    def _resolve_verified_backend(self) -> Any:
        try:
            backend = (
                self._injected_backend
                if self._injected_backend is not None
                else keyring.get_keyring()
            )
        except KeyringError as exc:
            raise CredentialVaultUnavailableError(
                f"OS Credential Vault initialization failed: {type(exc).__name__}"
            ) from exc

        if backend is None:
            raise CredentialVaultUnavailableError(
                "No OS Credential Vault backend is available. Plaintext fallback is prohibited."
            )

        cls_name = type(backend).__name__
        module_name = type(backend).__module__
        combined_id = f"{module_name}.{cls_name}".lower()

        for marker in _FORBIDDEN_BACKEND_MARKERS:
            if marker in combined_id:
                raise CredentialVaultUnavailableError(
                    f"Insecure or unsupported keyring backend '{cls_name}' rejected (fail-closed)."
                )

        if self._platform_name == "win32":
            mro_names = {cls.__name__ for cls in type(backend).__mro__}
            if "WinVaultKeyring" not in mro_names:
                raise CredentialVaultUnavailableError(
                    f"Windows requires WinVaultKeyring (Windows Credential Manager); "
                    f"got '{cls_name}'."
                )

        return backend

    def ensure_available(self) -> None:
        """Verify that the OS Credential Vault backend is active and compliant."""
        self._resolve_verified_backend()

    def set(self, ref: str, secret: str) -> None:
        """Store `secret` in the OS Credential Vault under `ref`."""
        clean_ref = _validate_ref(ref)
        if not isinstance(secret, str) or not secret.strip():
            raise ValueError("Secret value must not be empty or whitespace-only.")
        backend = self._resolve_verified_backend()
        try:
            backend.set_password(self._service_name, clean_ref, secret)
        except KeyringError as exc:
            raise CredentialVaultUnavailableError(
                f"Failed to store credential in OS Vault: {type(exc).__name__}"
            ) from exc

    def get(self, ref: str) -> str | None:
        """Retrieve `secret` from the OS Credential Vault, or None if absent."""
        clean_ref = _validate_ref(ref)
        backend = self._resolve_verified_backend()
        try:
            value = backend.get_password(self._service_name, clean_ref)
        except KeyringError as exc:
            raise CredentialVaultUnavailableError(
                f"Failed to read credential from OS Vault: {type(exc).__name__}"
            ) from exc
        if value is None:
            return None
        return str(value)

    def delete(self, ref: str) -> bool:
        """Delete `secret` from the OS Credential Vault. Returns True if deleted."""
        clean_ref = _validate_ref(ref)
        backend = self._resolve_verified_backend()
        try:
            existing = backend.get_password(self._service_name, clean_ref)
            if existing is None:
                return False
            backend.delete_password(self._service_name, clean_ref)
            return True
        except PasswordDeleteError:
            return False
        except KeyringError as exc:
            raise CredentialVaultUnavailableError(
                f"Failed to delete credential from OS Vault: {type(exc).__name__}"
            ) from exc

    def exists(self, ref: str) -> bool:
        """Return True if a non-empty secret exists for `ref`."""
        value = self.get(ref)
        return value is not None and bool(value.strip())


class InMemoryCredentialStore:
    """Isolated in-memory CredentialStore strictly for unit and API tests.

    MUST NEVER be enabled automatically in production.
    """

    def __init__(self) -> None:
        self._secrets: dict[str, str] = {}

    def set(self, ref: str, secret: str) -> None:
        clean_ref = _validate_ref(ref)
        if not isinstance(secret, str) or not secret.strip():
            raise ValueError("Secret value must not be empty or whitespace-only.")
        self._secrets[clean_ref] = secret

    def get(self, ref: str) -> str | None:
        clean_ref = _validate_ref(ref)
        return self._secrets.get(clean_ref)

    def delete(self, ref: str) -> bool:
        clean_ref = _validate_ref(ref)
        return self._secrets.pop(clean_ref, None) is not None

    def exists(self, ref: str) -> bool:
        clean_ref = _validate_ref(ref)
        value = self._secrets.get(clean_ref)
        return value is not None and bool(value.strip())
