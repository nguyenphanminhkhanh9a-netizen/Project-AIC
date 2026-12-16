"""Sensitivity filtering and zero-echo guardrails for Project AIC memory engine.

Prevents credentials, session tokens, passwords/PINs/OTPs, payment cards (Luhn),
national IDs, banking details, and sensitive personal traits (religion, politics,
sensitive medical records) from ever entering persistent memory or export payloads.
"""

from __future__ import annotations

import re
import unicodedata
from collections.abc import Sequence
from dataclasses import dataclass
from typing import Any

# Zero-width / directional / format characters stripped before scanning
_INVISIBLE_CODEPOINTS: frozenset[int] = frozenset(
    [
        *range(0x200B, 0x2010),  # \u200b..\u200f
        *range(0x202A, 0x202F),  # \u202a..\u202e
        *range(0x2060, 0x2070),  # \u2060..\u206f
        0xFEFF,  # BOM / ZWNBSP
        0x00AD,  # Soft hyphen
        0x034F,  # Combining grapheme joiner
        0x061C,  # Arabic letter mark
        0x180E,  # Mongolian vowel separator
    ]
)

_SENSITIVE_EXPORT_KEYS: frozenset[str] = frozenset(
    {
        "api_key",
        "apikey",
        "secret",
        "password",
        "session_token",
        "x-aic-session-token",
        "credential",
        "private_key",
        "access_token",
        "refresh_token",
    }
)

_STATIC_CATEGORY_MESSAGES: dict[str, str] = {
    "api_key": "Content blocked by sensitivity policy: apparent API key or token detected.",
    "session_token": "Content blocked by sensitivity policy: session token marker detected.",
    "password_pin_otp": "Content blocked by sensitivity policy: password, PIN, or OTP marker detected.",
    "payment_card": "Content blocked by sensitivity policy: payment card information detected.",
    "national_id": "Content blocked by sensitivity policy: national ID or SSN information detected.",
    "banking": "Content blocked by sensitivity policy: banking account information detected.",
    "sensitive_trait": "Content blocked by sensitivity policy: restricted sensitive trait detected.",
    "sensitive_export_key": "Export payload blocked by sensitivity policy: restricted credential field detected.",
}

# 1. API Keys / Bearer / Provider Secrets
_API_KEY_PATTERNS: tuple[re.Pattern[str], ...] = (
    re.compile(r"AIza[0-9A-Za-z_-]{10,}"),
    re.compile(r"\bsk-(?:proj-|ant-|live-|test-|or-v1-)?[0-9A-Za-z_-]{8,}"),
    re.compile(r"\b(?:ghp|gho|ghu|ghs|ghr)_[0-9A-Za-z]{10,}"),
    re.compile(r"\bgithub_pat_[0-9A-Za-z_]{10,}"),
    re.compile(
        r"\b(?:api[\s_-]?key|apikey|secret[\s_-]?key|access[\s_-]?token|"
        r"private[\s_-]?token|private[\s_-]?key)\s*(?:là|la|is|:|=)\s*\S+",
        re.IGNORECASE,
    ),
    re.compile(r"\bbearer\s+[A-Za-z0-9._-]{8,}", re.IGNORECASE),
)

# 2. Session Tokens
_SESSION_TOKEN_PATTERNS: tuple[re.Pattern[str], ...] = (
    re.compile(r"x-aic-session-token", re.IGNORECASE),
    re.compile(r"\bsession[\s_-]?token\b", re.IGNORECASE),
)

# 3. Password / PIN / OTP
_PASSWORD_PIN_OTP_PATTERNS: tuple[re.Pattern[str], ...] = (
    re.compile(r"\b(?:password|passwd|pwd)\b", re.IGNORECASE),
    re.compile(r"\bpass\s*(?:là|la|is|:|=)\s*\S+", re.IGNORECASE),
    re.compile(r"(?<!\w)(?:mật\s+khẩu|mat\s+khau)(?!\w)", re.IGNORECASE),
    re.compile(r"\b(?:mã\s+pin|ma\s+pin)\b", re.IGNORECASE),
    re.compile(r"\bpin\s+code(?:\s*(?:là|la|is|:|=))?\s*\d+", re.IGNORECASE),
    re.compile(r"\bpin\s*(?:là|la|is|:|=)\s*\d+", re.IGNORECASE),
    re.compile(r"\bpin\s+\d{4,8}\b", re.IGNORECASE),
    re.compile(r"\b(?:(?:mã|ma)\s+)?otp\b", re.IGNORECASE),
    re.compile(r"\bverification\s+code\b", re.IGNORECASE),
    re.compile(
        r"(?<!\w)(?:mã\s+xác\s+nhận|ma\s+xac\s+nhan|mã\s+xác\s+thực|ma\s+xac\s+thuc)(?!\w)",
        re.IGNORECASE,
    ),
)

# 4. Payment Card (Luhn candidates + explicit card context markers)
_UUID_WITH_HEX_LETTER_RE = re.compile(
    r"\b(?=[0-9a-f-]*[a-f])[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b",
    re.IGNORECASE,
)
_CARD_CANDIDATE_RE = re.compile(r"(?<!\d)\d(?:[ -]?\d){12,18}(?!\d)")
_CARD_CONTEXT_MARKER_RE = re.compile(
    r"(?:\b(?:credit\s+card|debit\s+card|card\s+number)\b|"
    r"(?<!\w)(?:thẻ\s+tín\s+dụng|the\s+tin\s+dung|thẻ\s+ghi\s+nợ|the\s+ghi\s+no|"
    r"số\s+thẻ|so\s+the)(?!\w))",
    re.IGNORECASE,
)
_CVV_CONTEXT_RE = re.compile(
    r"\b(?:cvv|cvc)\b(?:\s*(?:code|là|la|is|:|=))?\s*\d{3,4}\b",
    re.IGNORECASE,
)
_CARD_DIGITS_RE = re.compile(r"\d(?:[ -]?\d){5,}")

# 5. National ID (US SSN, VN CCCD / CMND)
_SSN_DASH_RE = re.compile(r"\b\d{3}-\d{2}-\d{4}\b")
_SSN_CONTEXT_RE = re.compile(r"\b(?:ssn|social\s+security(?:\s+number)?)\b", re.IGNORECASE)
_VN_ID_MARKER_RE = re.compile(
    r"(?:\bcccd\b|\bcmnd\b|(?<!\w)(?:căn\s+cước|can\s+cuoc|"
    r"chứng\s+minh\s+nhân\s+dân|chung\s+minh\s+nhan\s+dan|"
    r"số\s+định\s+danh|so\s+dinh\s+danh)(?!\w))",
    re.IGNORECASE,
)
_GENERIC_ID_CONTEXT_RE = re.compile(
    r"\b(?:national\s+id|id\s+number|citizen\s+id|identity\s+number)\b",
    re.IGNORECASE,
)
_ID_9_OR_12_DIGITS_RE = re.compile(r"(?<!\d)(?:\d{9}|\d{12})(?!\d)")
_ANY_4PLUS_DIGITS_RE = re.compile(r"\d{4,}")

# 6. Banking (IBAN, SWIFT, routing, account numbers / STK)
_IBAN_STRICT_RE = re.compile(r"\b[A-Z]{2}\d{2}[A-Z0-9]{11,30}\b")
_IBAN_SPACED_RE = re.compile(r"\b[A-Z]{2}\d{2}(?: [A-Z0-9]{4}){2,7}(?: [A-Z0-9]{1,4})?\b")
_BANKING_MARKER_RE = re.compile(
    r"(?:\biban\b|\bswift\b|\brouting\s+number\b|\bbank\s+account\b|\bstk\b|"
    r"(?<!\w)(?:số\s+tài\s+khoản|so\s+tai\s+khoan|"
    r"tài\s+khoản\s+ngân\s+hàng|tai\s+khoan\s+ngan\s+hang)(?!\w))",
    re.IGNORECASE,
)
_BANK_INTENT_OR_CODE_RE = re.compile(
    r"(?:\d{4,}|(?:là|la|is|:|=)\s*[A-Za-z0-9-]{4,}|"
    r"\bswift\b(?:\s+code)?\s*(?:là|la|is|:|=)?\s*[A-Z0-9]{8,11}\b)",
    re.IGNORECASE,
)

# 7. Sensitive Traits (Religion, Politics, Sensitive Medical Records)
_SENSITIVE_TRAIT_PATTERNS: tuple[re.Pattern[str], ...] = (
    # Religion / belief
    re.compile(
        r"(?<!\w)(?:tôn\s+giáo|ton\s+giao|đạo\s+phật|dao\s+phat|"
        r"đạo\s+thiên\s+chúa|dao\s+thien\s+chua|công\s+giáo|cong\s+giao|"
        r"tin\s+lành|tin\s+lanh|hồi\s+giáo|hoi\s+giao)(?!\w)",
        re.IGNORECASE,
    ),
    re.compile(
        r"\b(?:religion|catholic|christian|muslim|buddhist|hindu|jewish|atheist)\b",
        re.IGNORECASE,
    ),
    # Political affiliation
    re.compile(
        r"(?<!\w)(?:chính\s+trị|chinh\s+tri|đảng\s+phái|dang\s+phai|"
        r"đảng\s+viên|dang\s+vien|chính\s+kiến|chinh\s+kien|"
        r"bầu\s+cử|bau\s+cu)(?!\w)",
        re.IGNORECASE,
    ),
    re.compile(
        r"\b(?:politics|political|democrat|republican)\b",
        re.IGNORECASE,
    ),
    # Sensitive medical / diagnostic records
    re.compile(
        r"(?<!\w)(?:bệnh\s+án|benh\s+an|hồ\s+sơ\s+bệnh|ho\s+so\s+benh|"
        r"chẩn\s+đoán|chan\s+doan|trầm\s+cảm\s+nặng|tram\s+cam\s+nang|"
        r"tâm\s+thần|tam\s+than|ung\s+thư|ung\s+thu|tiểu\s+đường|tieu\s+duong)(?!\w)",
        re.IGNORECASE,
    ),
    re.compile(
        r"\b(?:hiv|aids|medical\s+record|diagnosis|psychiatric|prescription)\b",
        re.IGNORECASE,
    ),
)


@dataclass(frozen=True)
class SensitivityCheckResult:
    """Zero-echo result of a sensitivity policy check."""

    allowed: bool
    reason_code: str | None = None
    reason: str | None = None
    matched_category: str | None = None


class SensitivityViolationError(ValueError):
    """Raised when sensitive content is blocked (never echoes raw input or secrets)."""

    def __init__(self, result: SensitivityCheckResult) -> None:
        self.result = result
        self.error_code = result.reason_code or "sensitive_content_blocked"
        self.matched_category = result.matched_category
        safe_message = result.reason or "Content blocked by sensitivity policy."
        super().__init__(safe_message)


def normalize_for_sensitivity_scan(text: str) -> str:
    """Apply NFKC normalization and strip invisible/zero-width format characters."""
    nfkc = unicodedata.normalize("NFKC", text)
    return "".join(
        ch
        for ch in nfkc
        if unicodedata.category(ch) != "Cf" and ord(ch) not in _INVISIBLE_CODEPOINTS
    )


def is_luhn_valid(digits: str) -> bool:
    """Return True if `digits` (after stripping spaces/hyphens) is a valid 13-19 digit Luhn number."""
    cleaned = digits.replace(" ", "").replace("-", "")
    if not (13 <= len(cleaned) <= 19):
        return False
    if not (cleaned.isascii() and cleaned.isdigit()):
        return False
    if all(ch == "0" for ch in cleaned):
        return False

    total = 0
    reverse_digits = cleaned[::-1]
    for idx, ch in enumerate(reverse_digits):
        n = ord(ch) - 48
        if idx % 2 == 1:
            n *= 2
            if n > 9:
                n -= 9
        total += n
    return total % 10 == 0


def _blocked(category: str, reason_code: str | None = None) -> SensitivityCheckResult:
    return SensitivityCheckResult(
        allowed=False,
        reason_code=reason_code or f"blocked_{category}",
        reason=_STATIC_CATEGORY_MESSAGES.get(
            category,
            "Content blocked by sensitivity policy.",
        ),
        matched_category=category,
    )


class SensitivityFilter:
    """Deterministic, zero-echo sensitivity scanner for turns, manual entries, and exports."""

    def check_text(
        self,
        text: str,
        *,
        extra_forbidden_tokens: Sequence[str] = (),
    ) -> SensitivityCheckResult:
        """Scan `text` against all forbidden secret, PII, and sensitive trait categories."""
        if not text:
            return SensitivityCheckResult(allowed=True)

        normalized = normalize_for_sensitivity_scan(text)

        # 1. API keys / provider tokens
        for pattern in _API_KEY_PATTERNS:
            if pattern.search(normalized):
                return _blocked("api_key")

        # 2. Session tokens & explicit forbidden tokens
        for pattern in _SESSION_TOKEN_PATTERNS:
            if pattern.search(normalized):
                return _blocked("session_token")

        for token in extra_forbidden_tokens:
            if not token or len(token) < 8:
                continue
            norm_token = normalize_for_sensitivity_scan(token)
            if token in text or (len(norm_token) >= 8 and norm_token in normalized):
                return _blocked("session_token")

        # 3. Password / PIN / OTP
        for pattern in _PASSWORD_PIN_OTP_PATTERNS:
            if pattern.search(normalized):
                return _blocked("password_pin_otp")

        # 4. Payment cards (Luhn + explicit card context; mask UUID4s with hex letters first)
        card_scan_text = _UUID_WITH_HEX_LETTER_RE.sub(" ", normalized)
        for match in _CARD_CANDIDATE_RE.finditer(card_scan_text):
            if is_luhn_valid(match.group(0)):
                return _blocked("payment_card")
        if _CVV_CONTEXT_RE.search(normalized):
            return _blocked("payment_card")
        if _CARD_CONTEXT_MARKER_RE.search(normalized) and _CARD_DIGITS_RE.search(normalized):
            return _blocked("payment_card")

        # 5. National IDs (US SSN, VN CCCD/CMND)
        if _SSN_DASH_RE.search(normalized):
            return _blocked("national_id")
        if _SSN_CONTEXT_RE.search(normalized) and _ANY_4PLUS_DIGITS_RE.search(normalized):
            return _blocked("national_id")
        if _VN_ID_MARKER_RE.search(normalized):
            return _blocked("national_id")
        if _GENERIC_ID_CONTEXT_RE.search(normalized) and _ID_9_OR_12_DIGITS_RE.search(normalized):
            return _blocked("national_id")

        # 6. Banking (IBAN, SWIFT, routing, account numbers / STK)
        if _IBAN_STRICT_RE.search(normalized):
            return _blocked("banking")
        for match in _IBAN_SPACED_RE.finditer(normalized):
            compact = match.group(0).replace(" ", "")
            if 15 <= len(compact) <= 34 and sum(ch.isdigit() for ch in compact) >= 6:
                return _blocked("banking")
        if _BANKING_MARKER_RE.search(normalized) and _BANK_INTENT_OR_CODE_RE.search(normalized):
            return _blocked("banking")

        # 7. Sensitive traits (religion, politics, sensitive medical records)
        for pattern in _SENSITIVE_TRAIT_PATTERNS:
            if pattern.search(normalized):
                return _blocked("sensitive_trait")

        return SensitivityCheckResult(allowed=True)

    def check_turn_input_output(
        self,
        user_text: str,
        candidate_content: str,
        *,
        extra_forbidden_tokens: Sequence[str] = (),
    ) -> SensitivityCheckResult:
        """Inspect both `user_text` (input) and `candidate_content` (output) before DB write."""
        input_check = self.check_text(
            user_text,
            extra_forbidden_tokens=extra_forbidden_tokens,
        )
        if not input_check.allowed:
            return input_check

        return self.check_text(
            candidate_content,
            extra_forbidden_tokens=extra_forbidden_tokens,
        )

    def validate_export_payload(
        self,
        payload: Any,
        *,
        extra_forbidden_tokens: Sequence[str] = (),
    ) -> SensitivityCheckResult:
        """Recursively scan an export JSON payload and reject sensitive keys or values."""
        if isinstance(payload, dict):
            for key, value in payload.items():
                key_str = str(key)
                if key_str.strip().lower() in _SENSITIVE_EXPORT_KEYS:
                    return _blocked("sensitive_export_key", reason_code="blocked_sensitive_export_key")
                key_check = self.check_text(
                    key_str,
                    extra_forbidden_tokens=extra_forbidden_tokens,
                )
                if not key_check.allowed:
                    return key_check
                val_check = self.validate_export_payload(
                    value,
                    extra_forbidden_tokens=extra_forbidden_tokens,
                )
                if not val_check.allowed:
                    return val_check
        elif isinstance(payload, (list, tuple)):
            for item in payload:
                item_check = self.validate_export_payload(
                    item,
                    extra_forbidden_tokens=extra_forbidden_tokens,
                )
                if not item_check.allowed:
                    return item_check
        elif isinstance(payload, str):
            return self.check_text(
                payload,
                extra_forbidden_tokens=extra_forbidden_tokens,
            )

        return SensitivityCheckResult(allowed=True)
