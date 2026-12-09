"""Automatic long-term memory engine package for Project AIC (M4 Task 4.1)."""

from app.memory.extractor import (
    CompositeMemoryExtractor,
    ExtractedMemory,
    MemoryExtractor,
    RuleBasedMemoryExtractor,
    normalize_memory_content,
    normalize_memory_key,
)
from app.memory.sensitivity_filter import (
    SensitivityCheckResult,
    SensitivityFilter,
    SensitivityViolationError,
    is_luhn_valid,
    normalize_for_sensitivity_scan,
)
from app.memory.service import (
    ACTIVE_CONFIDENCE_THRESHOLD,
    BOND_XP_PER_TURN,
    DEDUP_CONFIDENCE_BOOST,
    DEFAULT_RETRIEVAL_TOP_K,
    MAX_BOND_LEVEL,
    SUPERSEDE_CONFIDENCE_THRESHOLD,
    MemoryService,
    TurnMemoryProcessResult,
)

__all__ = [
    "ACTIVE_CONFIDENCE_THRESHOLD",
    "BOND_XP_PER_TURN",
    "DEDUP_CONFIDENCE_BOOST",
    "DEFAULT_RETRIEVAL_TOP_K",
    "MAX_BOND_LEVEL",
    "SUPERSEDE_CONFIDENCE_THRESHOLD",
    "CompositeMemoryExtractor",
    "ExtractedMemory",
    "MemoryExtractor",
    "MemoryService",
    "RuleBasedMemoryExtractor",
    "SensitivityCheckResult",
    "SensitivityFilter",
    "SensitivityViolationError",
    "TurnMemoryProcessResult",
    "is_luhn_valid",
    "normalize_for_sensitivity_scan",
    "normalize_memory_content",
    "normalize_memory_key",
]
