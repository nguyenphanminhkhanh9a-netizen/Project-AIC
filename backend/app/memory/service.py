"""Background automatic memory service for Project AIC (M4 Task 4.1).

Coordinates:
- Deterministic extraction (`RuleBasedMemoryExtractor` / `CompositeMemoryExtractor`)
- Zero-echo `SensitivityFilter` enforcement on input, output, manual edits, undo, and export
- Confidence thresholding (`< 0.65` low_confidence, `0.65..0.79` conflict, `>= 0.80` supersede)
- Content deduplication restricted to `active`/`low_confidence` rows
- User precedence immunity (`updated_by == 'user'`, including soft-deleted rows)
- Per-character `asyncio.Lock` serialization and atomic SQLite transactions
- Adaptive `relationship_profiles` XP/level tracking without ever modifying `persona.yaml`
"""

from __future__ import annotations

import asyncio
import logging
import re
import unicodedata
from collections.abc import Sequence
from dataclasses import dataclass
from datetime import UTC, datetime, timedelta
from typing import Any
from uuid import uuid4

import app.core.config as app_config
from app.memory.extractor import (
    ExtractedMemory,
    MemoryExtractor,
    RuleBasedMemoryExtractor,
    normalize_memory_content,
    normalize_memory_key,
)
from app.memory.salience_extractor import (
    SALIENCE_MAX_AUTO_WRITES_PER_HOUR,
    SALIENCE_MIN_CONFIDENCE,
    SALIENCE_MIN_IMPORTANCE,
)
from app.memory.sensitivity_filter import SensitivityFilter, SensitivityViolationError
from app.storage.database import DatabaseManager
from app.storage.migrations import run_migrations
from app.storage.repositories import (
    MemoryChangeLogRecord,
    MemoryChangeLogRepository,
    MemoryRecord,
    MemoryRepository,
    RelationshipProfileRecord,
    RelationshipProfileRepository,
)

logger = logging.getLogger("project_aic.memory.service")

ACTIVE_CONFIDENCE_THRESHOLD = 0.65
SUPERSEDE_CONFIDENCE_THRESHOLD = 0.80
DEDUP_CONFIDENCE_BOOST = 0.05
DEFAULT_RETRIEVAL_TOP_K = 6
BOND_XP_PER_TURN = 10
MAX_BOND_LEVEL = 20
_MAX_PREFERRED_TOPICS = 20


@dataclass(frozen=True)
class TurnMemoryProcessResult:
    """Summary counters and updated relationship stats produced by `process_turn`."""

    memory_enabled: bool
    extracted_count: int = 0
    created_count: int = 0
    deduplicated_count: int = 0
    superseded_count: int = 0
    conflict_count: int = 0
    low_confidence_count: int = 0
    rejected_sensitive_count: int = 0
    skipped_user_precedence_count: int = 0
    bond_level: int = 1
    bond_xp: int = 0
    total_turns: int = 0


def _normalize_search_text(text: str) -> str:
    lowered = text.lower().replace("đ", "d").replace("Đ", "d")
    decomposed = unicodedata.normalize("NFKD", lowered)
    stripped = "".join(ch for ch in decomposed if not unicodedata.combining(ch))
    return re.sub(r"\s+", " ", stripped).strip()


def _parse_iso_utc_safe(raw: str) -> datetime | None:
    normalized = (raw or "").strip()
    if not normalized:
        return None
    if normalized.endswith(("Z", "z")):
        normalized = normalized[:-1] + "+00:00"
    try:
        parsed = datetime.fromisoformat(normalized)
    except ValueError:
        return None
    if parsed.tzinfo is None:
        return parsed.replace(tzinfo=UTC)
    return parsed.astimezone(UTC)


def _advance_bond(profile: RelationshipProfileRecord) -> None:
    """Advance `total_turns`, `bond_xp` (0..100), and `bond_level` (1..MAX_BOND_LEVEL)."""
    profile.total_turns += 1
    if profile.bond_level >= MAX_BOND_LEVEL:
        profile.bond_level = MAX_BOND_LEVEL
        profile.bond_xp = min(100, profile.bond_xp + BOND_XP_PER_TURN)
        return

    next_xp = profile.bond_xp + BOND_XP_PER_TURN
    while next_xp >= 100 and profile.bond_level < MAX_BOND_LEVEL:
        next_xp -= 100
        profile.bond_level += 1

    if profile.bond_level >= MAX_BOND_LEVEL:
        profile.bond_level = MAX_BOND_LEVEL
        profile.bond_xp = min(100, next_xp)
    else:
        profile.bond_xp = next_xp


def _append_preferred_topic(topics: list[str], candidate_topic: str) -> list[str]:
    clean = " ".join(candidate_topic.split()).strip()
    if not clean:
        return topics
    existing_lower = {item.lower() for item in topics}
    if clean.lower() in existing_lower:
        return topics
    updated = [*topics, clean]
    if len(updated) > _MAX_PREFERRED_TOPICS:
        updated = updated[-_MAX_PREFERRED_TOPICS:]
    return updated


class MemoryService:
    """Thread/task-safe async service managing automatic memories and relationship profiles."""

    def __init__(
        self,
        *,
        db_manager: DatabaseManager,
        extractor: MemoryExtractor | None = None,
        sensitivity_filter: SensitivityFilter | None = None,
        forbidden_tokens: Sequence[str] | None = None,
    ) -> None:
        self._db_manager = db_manager
        self._extractor: MemoryExtractor = (
            extractor if extractor is not None else RuleBasedMemoryExtractor()
        )
        self._sensitivity_filter = (
            sensitivity_filter if sensitivity_filter is not None else SensitivityFilter()
        )
        self._forbidden_tokens = (
            tuple(tok for tok in forbidden_tokens if tok)
            if forbidden_tokens is not None
            else None
        )
        self._locks: dict[tuple[int, str, str], asyncio.Lock] = {}

    def _get_lock(self, character_id: str) -> asyncio.Lock:
        loop_id = id(asyncio.get_running_loop())
        db_key = (
            f"memory:{id(self._db_manager)}"
            if self._db_manager.is_memory
            else self._db_manager.db_path
        )
        key = (loop_id, db_key, character_id)
        lock = self._locks.get(key)
        if lock is None:
            lock = asyncio.Lock()
            self._locks[key] = lock
        return lock

    def _resolve_forbidden_tokens(
        self,
        extra_forbidden_tokens: Sequence[str] = (),
    ) -> tuple[str, ...]:
        if self._forbidden_tokens is not None:
            base = list(self._forbidden_tokens)
        else:
            active_token = getattr(app_config.settings, "session_token", "")
            base = [active_token] if isinstance(active_token, str) and active_token else []

        combined = [tok for tok in (*base, *extra_forbidden_tokens) if tok]
        return tuple(dict.fromkeys(combined))

    async def retrieve_active_memories(
        self,
        character_id: str,
        *,
        top_k: int = DEFAULT_RETRIEVAL_TOP_K,
    ) -> list[MemoryRecord]:
        """Retrieve top active non-sensitive memories for prompt injection."""
        async with self._db_manager.get_connection() as conn:
            await run_migrations(conn)
            profile = await RelationshipProfileRepository(conn).get_or_create_default(character_id)
            if not profile.memory_enabled or top_k <= 0:
                return []
            return await MemoryRepository(conn).list_active_for_retrieval(
                character_id,
                min_confidence=ACTIVE_CONFIDENCE_THRESHOLD,
                limit=top_k,
            )

    async def _persist_candidates_in_tx(
        self,
        *,
        character_id: str,
        user_text: str,
        candidates: Sequence[ExtractedMemory],
        profile: RelationshipProfileRecord,
        mem_repo: MemoryRepository,
        log_repo: MemoryChangeLogRepository,
        forbidden_tokens: tuple[str, ...],
        now_iso: str,
        update_preferred_topics: bool = True,
        max_new_creations: int | None = None,
    ) -> TurnMemoryProcessResult:
        """Persist validated memory candidates inside an active SQLite transaction."""
        extracted_count = len(candidates)
        created_count = 0
        deduplicated_count = 0
        superseded_count = 0
        conflict_count = 0
        low_confidence_count = 0
        rejected_sensitive_count = 0
        skipped_user_precedence_count = 0
        new_creations_used = 0

        def _can_create_new() -> bool:
            return max_new_creations is None or new_creations_used < max_new_creations

        for candidate in candidates:
            check = self._sensitivity_filter.check_turn_input_output(
                user_text,
                candidate.content,
                extra_forbidden_tokens=forbidden_tokens,
            )
            if not check.allowed:
                rejected_sensitive_count += 1
                logger.info(
                    "Rejected sensitive memory candidate for character=%s category=%s code=%s",
                    character_id,
                    check.matched_category,
                    check.reason_code,
                )
                continue

            if update_preferred_topics and candidate.topic:
                topic_check = self._sensitivity_filter.check_text(
                    candidate.topic,
                    extra_forbidden_tokens=forbidden_tokens,
                )
                if topic_check.allowed:
                    profile.preferred_topics_json = _append_preferred_topic(
                        profile.preferred_topics_json,
                        candidate.topic,
                    )

            if await mem_repo.has_user_owned_key(character_id, candidate.memory_key):
                skipped_user_precedence_count += 1
                continue

            existing_all = await mem_repo.list_by_key(character_id, candidate.memory_key)
            eligible = [
                row for row in existing_all if row.status in ("active", "low_confidence")
            ]
            eligible.sort(key=lambda row: 0 if row.status == "active" else 1)

            cand_norm = normalize_memory_content(candidate.content)
            matching = next(
                (
                    row
                    for row in eligible
                    if normalize_memory_content(row.content) == cand_norm
                ),
                None,
            )

            if matching is not None:
                prev_snap = matching.to_snapshot_dict()
                merged_sources = list(
                    dict.fromkeys(
                        [*matching.source_message_ids_json, *candidate.source_message_ids]
                    )
                )
                new_conf = min(1.0, matching.confidence + DEDUP_CONFIDENCE_BOOST)
                new_imp = max(matching.importance, candidate.importance)
                new_status = matching.status

                if (
                    matching.status == "low_confidence"
                    and new_conf >= ACTIVE_CONFIDENCE_THRESHOLD
                ):
                    other_active = [
                        row
                        for row in eligible
                        if row.status == "active" and row.id != matching.id
                    ]
                    if not other_active:
                        new_status = "active"
                    elif new_conf >= SUPERSEDE_CONFIDENCE_THRESHOLD:
                        for oa in other_active:
                            oa_prev = oa.to_snapshot_dict()
                            oa.status = "superseded"
                            oa.version += 1
                            oa.updated_by = "automation"
                            oa.change_reason = f"superseded_by:{matching.id}"
                            oa.updated_at = now_iso
                            saved_oa = await mem_repo.update(oa, commit=False)
                            await log_repo.append(
                                MemoryChangeLogRecord(
                                    log_id=str(uuid4()),
                                    memory_id=oa.id,
                                    action="supersede",
                                    actor="automation",
                                    version=oa.version,
                                    reason=oa.change_reason,
                                    previous_snapshot_json=oa_prev,
                                    new_snapshot_json=(saved_oa or oa).to_snapshot_dict(),
                                    created_at=now_iso,
                                ),
                                commit=False,
                            )
                            superseded_count += 1
                        new_status = "active"
                    else:
                        new_status = "conflict"

                matching.source_message_ids_json = merged_sources
                matching.confidence = new_conf
                matching.importance = new_imp
                matching.status = new_status
                matching.version += 1
                matching.updated_by = "automation"
                matching.change_reason = "deduplicated_reinforcement"
                matching.updated_at = now_iso

                saved_match = await mem_repo.update(matching, commit=False)
                await log_repo.append(
                    MemoryChangeLogRecord(
                        log_id=str(uuid4()),
                        memory_id=matching.id,
                        action="update",
                        actor="automation",
                        version=matching.version,
                        reason="deduplicated_reinforcement",
                        previous_snapshot_json=prev_snap,
                        new_snapshot_json=(saved_match or matching).to_snapshot_dict(),
                        created_at=now_iso,
                    ),
                    commit=False,
                )
                deduplicated_count += 1

            elif eligible:
                if not _can_create_new():
                    continue
                if candidate.confidence < ACTIVE_CONFIDENCE_THRESHOLD:
                    low_rec = MemoryRecord(
                        id=str(uuid4()),
                        character_id=character_id,
                        memory_type=candidate.memory_type,
                        memory_key=candidate.memory_key,
                        content=candidate.content,
                        source_message_ids_json=list(candidate.source_message_ids),
                        confidence=candidate.confidence,
                        importance=candidate.importance,
                        status="low_confidence",
                        sensitivity="non_sensitive",
                        version=1,
                        updated_by="automation",
                        change_reason=candidate.change_reason,
                        created_at=now_iso,
                        updated_at=now_iso,
                    )
                    await mem_repo.create(low_rec, commit=False)
                    await log_repo.append(
                        MemoryChangeLogRecord(
                            log_id=str(uuid4()),
                            memory_id=low_rec.id,
                            action="create",
                            actor="automation",
                            version=1,
                            reason=low_rec.change_reason,
                            previous_snapshot_json=None,
                            new_snapshot_json=low_rec.to_snapshot_dict(),
                            created_at=now_iso,
                        ),
                        commit=False,
                    )
                    low_confidence_count += 1
                    new_creations_used += 1

                elif candidate.confidence >= SUPERSEDE_CONFIDENCE_THRESHOLD:
                    new_id = str(uuid4())
                    for oa in [row for row in eligible if row.status == "active"]:
                        oa_prev = oa.to_snapshot_dict()
                        oa.status = "superseded"
                        oa.version += 1
                        oa.updated_by = "automation"
                        oa.change_reason = f"superseded_by:{new_id}"
                        oa.updated_at = now_iso
                        saved_oa = await mem_repo.update(oa, commit=False)
                        await log_repo.append(
                            MemoryChangeLogRecord(
                                log_id=str(uuid4()),
                                memory_id=oa.id,
                                action="supersede",
                                actor="automation",
                                version=oa.version,
                                reason=oa.change_reason,
                                previous_snapshot_json=oa_prev,
                                new_snapshot_json=(saved_oa or oa).to_snapshot_dict(),
                                created_at=now_iso,
                            ),
                            commit=False,
                        )
                        superseded_count += 1

                    new_rec = MemoryRecord(
                        id=new_id,
                        character_id=character_id,
                        memory_type=candidate.memory_type,
                        memory_key=candidate.memory_key,
                        content=candidate.content,
                        source_message_ids_json=list(candidate.source_message_ids),
                        confidence=candidate.confidence,
                        importance=candidate.importance,
                        status="active",
                        sensitivity="non_sensitive",
                        version=1,
                        updated_by="automation",
                        change_reason=candidate.change_reason,
                        created_at=now_iso,
                        updated_at=now_iso,
                    )
                    await mem_repo.create(new_rec, commit=False)
                    await log_repo.append(
                        MemoryChangeLogRecord(
                            log_id=str(uuid4()),
                            memory_id=new_rec.id,
                            action="create",
                            actor="automation",
                            version=1,
                            reason=new_rec.change_reason,
                            previous_snapshot_json=None,
                            new_snapshot_json=new_rec.to_snapshot_dict(),
                            created_at=now_iso,
                        ),
                        commit=False,
                    )
                    created_count += 1
                    new_creations_used += 1

                else:
                    conflict_rec = MemoryRecord(
                        id=str(uuid4()),
                        character_id=character_id,
                        memory_type=candidate.memory_type,
                        memory_key=candidate.memory_key,
                        content=candidate.content,
                        source_message_ids_json=list(candidate.source_message_ids),
                        confidence=candidate.confidence,
                        importance=candidate.importance,
                        status="conflict",
                        sensitivity="non_sensitive",
                        version=1,
                        updated_by="automation",
                        change_reason="conflict_ambiguous_confidence",
                        created_at=now_iso,
                        updated_at=now_iso,
                    )
                    await mem_repo.create(conflict_rec, commit=False)
                    await log_repo.append(
                        MemoryChangeLogRecord(
                            log_id=str(uuid4()),
                            memory_id=conflict_rec.id,
                            action="create",
                            actor="automation",
                            version=1,
                            reason="conflict_ambiguous_confidence",
                            previous_snapshot_json=None,
                            new_snapshot_json=conflict_rec.to_snapshot_dict(),
                            created_at=now_iso,
                        ),
                        commit=False,
                    )
                    conflict_count += 1
                    new_creations_used += 1

            else:
                if not _can_create_new():
                    continue
                init_status = (
                    "active"
                    if candidate.confidence >= ACTIVE_CONFIDENCE_THRESHOLD
                    else "low_confidence"
                )
                new_rec = MemoryRecord(
                    id=str(uuid4()),
                    character_id=character_id,
                    memory_type=candidate.memory_type,
                    memory_key=candidate.memory_key,
                    content=candidate.content,
                    source_message_ids_json=list(candidate.source_message_ids),
                    confidence=candidate.confidence,
                    importance=candidate.importance,
                    status=init_status,
                    sensitivity="non_sensitive",
                    version=1,
                    updated_by="automation",
                    change_reason=candidate.change_reason,
                    created_at=now_iso,
                    updated_at=now_iso,
                )
                await mem_repo.create(new_rec, commit=False)
                await log_repo.append(
                    MemoryChangeLogRecord(
                        log_id=str(uuid4()),
                        memory_id=new_rec.id,
                        action="create",
                        actor="automation",
                        version=1,
                        reason=new_rec.change_reason,
                        previous_snapshot_json=None,
                        new_snapshot_json=new_rec.to_snapshot_dict(),
                        created_at=now_iso,
                    ),
                    commit=False,
                )
                if init_status == "active":
                    created_count += 1
                else:
                    low_confidence_count += 1
                new_creations_used += 1

        return TurnMemoryProcessResult(
            memory_enabled=True,
            extracted_count=extracted_count,
            created_count=created_count,
            deduplicated_count=deduplicated_count,
            superseded_count=superseded_count,
            conflict_count=conflict_count,
            low_confidence_count=low_confidence_count,
            rejected_sensitive_count=rejected_sensitive_count,
            skipped_user_precedence_count=skipped_user_precedence_count,
            bond_level=profile.bond_level,
            bond_xp=profile.bond_xp,
            total_turns=profile.total_turns,
        )

    async def store_salient_candidates(
        self,
        *,
        character_id: str,
        user_text: str,
        candidates: Sequence[ExtractedMemory],
        max_per_hour: int = SALIENCE_MAX_AUTO_WRITES_PER_HOUR,
    ) -> TurnMemoryProcessResult:
        """Silently persist background salience-extracted memories without advancing bond XP."""
        if not candidates:
            return TurnMemoryProcessResult(memory_enabled=True)

        forbidden_tokens = self._resolve_forbidden_tokens()
        eligible_candidates = [
            c
            for c in candidates
            if c.importance >= SALIENCE_MIN_IMPORTANCE
            and c.confidence >= SALIENCE_MIN_CONFIDENCE
        ]
        if not eligible_candidates:
            return TurnMemoryProcessResult(memory_enabled=True)

        async with (
            self._get_lock(character_id),
            self._db_manager.transaction() as conn,
        ):
            await run_migrations(conn)
            prof_repo = RelationshipProfileRepository(conn)
            mem_repo = MemoryRepository(conn)
            log_repo = MemoryChangeLogRepository(conn)

            profile = await prof_repo.get_or_create_default(character_id, commit=False)
            if not profile.memory_enabled:
                return TurnMemoryProcessResult(
                    memory_enabled=False,
                    bond_level=profile.bond_level,
                    bond_xp=profile.bond_xp,
                    total_turns=profile.total_turns,
                )

            now_dt = datetime.now(UTC)
            now_iso = now_dt.isoformat()
            since_iso = (now_dt - timedelta(hours=1)).isoformat()
            recent_writes = await mem_repo.count_recent_automation_writes(
                character_id,
                since_iso,
            )
            remaining_creates = max(0, max_per_hour - recent_writes)

            topics_before = list(profile.preferred_topics_json)
            result = await self._persist_candidates_in_tx(
                character_id=character_id,
                user_text=user_text,
                candidates=eligible_candidates,
                profile=profile,
                mem_repo=mem_repo,
                log_repo=log_repo,
                forbidden_tokens=forbidden_tokens,
                now_iso=now_iso,
                update_preferred_topics=True,
                max_new_creations=remaining_creates,
            )
            if profile.preferred_topics_json != topics_before:
                profile.version += 1
                profile.updated_at = now_iso
                await prof_repo.upsert(profile, commit=False)
            return result

    async def process_turn(
        self,
        *,
        character_id: str,
        user_text: str,
        assistant_text: str | None = None,
        source_message_ids: Sequence[str] = (),
    ) -> TurnMemoryProcessResult:
        """Process a completed turn: update bond stats and extract/store safe memories."""
        forbidden_tokens = self._resolve_forbidden_tokens()

        async with (
            self._get_lock(character_id),
            self._db_manager.transaction() as conn,
        ):
            await run_migrations(conn)
            prof_repo = RelationshipProfileRepository(conn)
            mem_repo = MemoryRepository(conn)
            log_repo = MemoryChangeLogRepository(conn)

            profile = await prof_repo.get_or_create_default(character_id, commit=False)
            _advance_bond(profile)
            now_iso = datetime.now(UTC).isoformat()

            if not profile.memory_enabled:
                profile.version += 1
                profile.updated_at = now_iso
                await prof_repo.upsert(profile, commit=False)
                return TurnMemoryProcessResult(
                    memory_enabled=False,
                    bond_level=profile.bond_level,
                    bond_xp=profile.bond_xp,
                    total_turns=profile.total_turns,
                )

            candidates = await self._extractor.extract(
                character_id=character_id,
                user_text=user_text,
                assistant_text=assistant_text,
                source_message_ids=source_message_ids,
            )

            result = await self._persist_candidates_in_tx(
                character_id=character_id,
                user_text=user_text,
                candidates=candidates,
                profile=profile,
                mem_repo=mem_repo,
                log_repo=log_repo,
                forbidden_tokens=forbidden_tokens,
                now_iso=now_iso,
                update_preferred_topics=True,
                max_new_creations=None,
            )

            profile.version += 1
            profile.updated_at = now_iso
            await prof_repo.upsert(profile, commit=False)

            return result

    async def create_manual_memory(
        self,
        *,
        character_id: str,
        memory_type: str,
        content: str,
        memory_key: str | None = None,
        importance: float = 0.5,
        confidence: float = 1.0,
        status: str = "active",
        reason: str = "manual_create",
        source_message_ids: Sequence[str] = (),
    ) -> MemoryRecord:
        """Create a manual user-owned memory (`updated_by='user'`), enforcing sensitivity checks."""
        forbidden_tokens = self._resolve_forbidden_tokens()
        check = self._sensitivity_filter.check_text(
            content,
            extra_forbidden_tokens=forbidden_tokens,
        )
        if not check.allowed:
            raise SensitivityViolationError(check)

        if memory_key and memory_key.strip():
            key_check = self._sensitivity_filter.check_text(
                memory_key,
                extra_forbidden_tokens=forbidden_tokens,
            )
            if not key_check.allowed:
                raise SensitivityViolationError(key_check)

        resolved_key = normalize_memory_key(
            memory_key if memory_key and memory_key.strip() else content
        )
        new_id = str(uuid4())
        now_iso = datetime.now(UTC).isoformat()

        async with (
            self._get_lock(character_id),
            self._db_manager.transaction() as conn,
        ):
            await run_migrations(conn)
            mem_repo = MemoryRepository(conn)
            log_repo = MemoryChangeLogRepository(conn)

            if status == "active":
                existing = await mem_repo.list_by_key(character_id, resolved_key)
                for row in existing:
                    if row.status == "active":
                        prev_snap = row.to_snapshot_dict()
                        row.status = "superseded"
                        row.version += 1
                        row.updated_by = "user"
                        row.change_reason = f"superseded_by:{new_id}"
                        row.updated_at = now_iso
                        saved_old = await mem_repo.update(row, commit=False)
                        await log_repo.append(
                            MemoryChangeLogRecord(
                                log_id=str(uuid4()),
                                memory_id=row.id,
                                action="supersede",
                                actor="user",
                                version=row.version,
                                reason=row.change_reason,
                                previous_snapshot_json=prev_snap,
                                new_snapshot_json=(saved_old or row).to_snapshot_dict(),
                                created_at=now_iso,
                            ),
                            commit=False,
                        )

            record = MemoryRecord(
                id=new_id,
                character_id=character_id,
                memory_type=memory_type,
                memory_key=resolved_key,
                content=content,
                source_message_ids_json=list(source_message_ids),
                confidence=confidence,
                importance=importance,
                status=status,
                sensitivity="non_sensitive",
                version=1,
                updated_by="user",
                change_reason=reason,
                created_at=now_iso,
                updated_at=now_iso,
            )
            created = await mem_repo.create(record, commit=False)
            await log_repo.append(
                MemoryChangeLogRecord(
                    log_id=str(uuid4()),
                    memory_id=created.id,
                    action="create",
                    actor="user",
                    version=1,
                    reason=reason,
                    previous_snapshot_json=None,
                    new_snapshot_json=created.to_snapshot_dict(),
                    created_at=now_iso,
                ),
                commit=False,
            )
            return created

    async def update_memory(
        self,
        memory_id: str,
        *,
        content: str | None = None,
        status: str | None = None,
        importance: float | None = None,
        reason: str = "user_edit",
    ) -> MemoryRecord | None:
        """Update an existing memory as user (`updated_by='user'`), returning None if missing."""
        async with self._db_manager.get_connection() as conn:
            await run_migrations(conn)
            initial = await MemoryRepository(conn).get(memory_id)
            if initial is None:
                return None

        forbidden_tokens = self._resolve_forbidden_tokens()
        if content is not None:
            check = self._sensitivity_filter.check_text(
                content,
                extra_forbidden_tokens=forbidden_tokens,
            )
            if not check.allowed:
                raise SensitivityViolationError(check)

        async with (
            self._get_lock(initial.character_id),
            self._db_manager.transaction() as conn,
        ):
            await run_migrations(conn)
            mem_repo = MemoryRepository(conn)
            log_repo = MemoryChangeLogRepository(conn)

            existing = await mem_repo.get(memory_id)
            if existing is None:
                return None

            prev_snap = existing.to_snapshot_dict()
            now_iso = datetime.now(UTC).isoformat()
            target_status = status if status is not None else existing.status

            if target_status == "active" and existing.status != "active":
                same_key_rows = await mem_repo.list_by_key(
                    existing.character_id,
                    existing.memory_key,
                )
                for other in same_key_rows:
                    if other.status == "active" and other.id != existing.id:
                        other_prev = other.to_snapshot_dict()
                        other.status = "superseded"
                        other.version += 1
                        other.updated_by = "user"
                        other.change_reason = f"superseded_by:{existing.id}"
                        other.updated_at = now_iso
                        saved_other = await mem_repo.update(other, commit=False)
                        await log_repo.append(
                            MemoryChangeLogRecord(
                                log_id=str(uuid4()),
                                memory_id=other.id,
                                action="supersede",
                                actor="user",
                                version=other.version,
                                reason=other.change_reason,
                                previous_snapshot_json=other_prev,
                                new_snapshot_json=(saved_other or other).to_snapshot_dict(),
                                created_at=now_iso,
                            ),
                            commit=False,
                        )

            if content is not None:
                existing.content = content
            if status is not None:
                existing.status = status
            if importance is not None:
                existing.importance = importance
            existing.version += 1
            existing.updated_by = "user"
            existing.change_reason = reason
            existing.updated_at = now_iso

            updated = await mem_repo.update(existing, commit=False)
            if updated is None:
                return None

            await log_repo.append(
                MemoryChangeLogRecord(
                    log_id=str(uuid4()),
                    memory_id=updated.id,
                    action="update",
                    actor="user",
                    version=updated.version,
                    reason=reason,
                    previous_snapshot_json=prev_snap,
                    new_snapshot_json=updated.to_snapshot_dict(),
                    created_at=now_iso,
                ),
                commit=False,
            )
            return updated

    async def delete_memory(
        self,
        memory_id: str,
        *,
        reason: str = "user_deleted",
    ) -> MemoryRecord | None:
        """Soft-delete a memory as user (`status='deleted'`, `updated_by='user'`)."""
        async with self._db_manager.get_connection() as conn:
            await run_migrations(conn)
            initial = await MemoryRepository(conn).get(memory_id)
            if initial is None:
                return None

        async with (
            self._get_lock(initial.character_id),
            self._db_manager.transaction() as conn,
        ):
            await run_migrations(conn)
            mem_repo = MemoryRepository(conn)
            log_repo = MemoryChangeLogRepository(conn)

            existing = await mem_repo.get(memory_id)
            if existing is None:
                return None

            prev_snap = existing.to_snapshot_dict()
            now_iso = datetime.now(UTC).isoformat()
            existing.status = "deleted"
            existing.updated_by = "user"
            existing.version += 1
            existing.change_reason = reason
            existing.updated_at = now_iso

            updated = await mem_repo.update(existing, commit=False)
            if updated is None:
                return None

            await log_repo.append(
                MemoryChangeLogRecord(
                    log_id=str(uuid4()),
                    memory_id=updated.id,
                    action="delete",
                    actor="user",
                    version=updated.version,
                    reason=reason,
                    previous_snapshot_json=prev_snap,
                    new_snapshot_json=updated.to_snapshot_dict(),
                    created_at=now_iso,
                ),
                commit=False,
            )
            return updated

    async def undo_change(
        self,
        log_id: str,
        *,
        reason: str = "user_undo",
    ) -> MemoryRecord | None:
        """Undo a logged memory mutation while preserving the single-active-key invariant."""
        async with self._db_manager.get_connection() as conn:
            await run_migrations(conn)
            initial_log = await MemoryChangeLogRepository(conn).get(log_id)
            if initial_log is None:
                return None
            initial_mem = await MemoryRepository(conn).get(initial_log.memory_id)
            if initial_mem is None:
                return None

        forbidden_tokens = self._resolve_forbidden_tokens()
        if initial_log.previous_snapshot_json is not None:
            candidate_restore = MemoryRecord.from_snapshot_dict(
                initial_log.previous_snapshot_json
            )
            check = self._sensitivity_filter.check_text(
                candidate_restore.content,
                extra_forbidden_tokens=forbidden_tokens,
            )
            if not check.allowed:
                raise SensitivityViolationError(check)

        async with (
            self._get_lock(initial_mem.character_id),
            self._db_manager.transaction() as conn,
        ):
            await run_migrations(conn)
            mem_repo = MemoryRepository(conn)
            log_repo = MemoryChangeLogRepository(conn)

            log_entry = await log_repo.get(log_id)
            if log_entry is None:
                return None
            current = await mem_repo.get(log_entry.memory_id)
            if current is None:
                return None

            current_snap = current.to_snapshot_dict()
            now_iso = datetime.now(UTC).isoformat()

            if log_entry.previous_snapshot_json is not None:
                restored = MemoryRecord.from_snapshot_dict(log_entry.previous_snapshot_json)
                check = self._sensitivity_filter.check_text(
                    restored.content,
                    extra_forbidden_tokens=forbidden_tokens,
                )
                if not check.allowed:
                    raise SensitivityViolationError(check)

                if restored.status == "active":
                    same_key_rows = await mem_repo.list_by_key(
                        restored.character_id,
                        restored.memory_key,
                    )
                    for other in same_key_rows:
                        if other.status == "active" and other.id != current.id:
                            other_prev = other.to_snapshot_dict()
                            other.status = "superseded"
                            other.version += 1
                            other.updated_by = "user"
                            other.change_reason = f"superseded_by_undo:{log_id}"
                            other.updated_at = now_iso
                            saved_other = await mem_repo.update(other, commit=False)
                            await log_repo.append(
                                MemoryChangeLogRecord(
                                    log_id=str(uuid4()),
                                    memory_id=other.id,
                                    action="supersede",
                                    actor="user",
                                    version=other.version,
                                    reason=other.change_reason,
                                    previous_snapshot_json=other_prev,
                                    new_snapshot_json=(saved_other or other).to_snapshot_dict(),
                                    created_at=now_iso,
                                ),
                                commit=False,
                            )

                target = MemoryRecord(
                    id=current.id,
                    character_id=restored.character_id,
                    memory_type=restored.memory_type,
                    memory_key=restored.memory_key,
                    content=restored.content,
                    source_message_ids_json=list(restored.source_message_ids_json),
                    confidence=restored.confidence,
                    importance=restored.importance,
                    status=restored.status,
                    sensitivity="non_sensitive",
                    version=current.version + 1,
                    updated_by="user",
                    change_reason=reason,
                    created_at=current.created_at,
                    updated_at=now_iso,
                )
                saved = await mem_repo.update(target, commit=False)
            else:
                current.status = "deleted"
                current.version = current.version + 1
                current.updated_by = "user"
                current.change_reason = reason
                current.updated_at = now_iso
                saved = await mem_repo.update(current, commit=False)

            if saved is None:
                return None

            await log_repo.append(
                MemoryChangeLogRecord(
                    log_id=str(uuid4()),
                    memory_id=saved.id,
                    action="undo",
                    actor="user",
                    version=saved.version,
                    reason=reason,
                    previous_snapshot_json=current_snap,
                    new_snapshot_json=saved.to_snapshot_dict(),
                    created_at=now_iso,
                ),
                commit=False,
            )
            return saved

    async def list_memories(
        self,
        character_id: str,
        *,
        status: str | None = None,
        memory_type: str | None = None,
        limit: int = 200,
        offset: int = 0,
    ) -> list[MemoryRecord]:
        """List memories for `character_id` with optional status/type filtering."""
        async with self._db_manager.get_connection() as conn:
            await run_migrations(conn)
            return await MemoryRepository(conn).list_by_character(
                character_id,
                status=status,
                memory_type=memory_type,
                limit=limit,
                offset=offset,
            )

    async def list_changelog(
        self,
        character_id: str,
        *,
        memory_id: str | None = None,
        limit: int = 100,
        offset: int = 0,
    ) -> list[MemoryChangeLogRecord]:
        """List append-only change log entries for `character_id`."""
        async with self._db_manager.get_connection() as conn:
            await run_migrations(conn)
            return await MemoryChangeLogRepository(conn).list_by_character(
                character_id,
                memory_id=memory_id,
                limit=limit,
                offset=offset,
            )

    async def compute_companion_days(self, character_id: str) -> int:
        """Compute unified companion days from earliest message/memory timestamp."""
        async with self._db_manager.get_connection() as conn:
            await run_migrations(conn)
            profile = await RelationshipProfileRepository(conn).get(character_id)
            earliest_iso = await MemoryRepository(conn).get_earliest_activity_timestamp(
                character_id
            )
        if earliest_iso:
            earliest_dt = _parse_iso_utc_safe(earliest_iso)
            if earliest_dt is not None:
                diff_days = int((datetime.now(UTC) - earliest_dt).total_seconds() // 86_400) + 1
                return max(1, diff_days)
        return 1 if (profile is not None and profile.total_turns > 0) else 0

    async def search_memories(
        self,
        character_id: str,
        *,
        query: str | None = None,
        memory_type: str | None = None,
        min_importance: float | None = None,
        days_ago: int | None = None,
        limit: int = 15,
        offset: int = 0,
    ) -> dict[str, Any]:
        """Search, filter, rank, and paginate active non-sensitive memories for `character_id`."""
        bounded_limit = max(1, min(25, int(limit)))
        bounded_offset = max(0, int(offset))

        async with self._db_manager.get_connection() as conn:
            await run_migrations(conn)
            profile = await RelationshipProfileRepository(conn).get_or_create_default(character_id)
            if not profile.memory_enabled:
                return {
                    "memory_enabled": False,
                    "items": [],
                    "returned_count": 0,
                    "total_matching": 0,
                    "total_active": 0,
                    "remaining_count": 0,
                    "has_more": False,
                    "counts_by_type": {},
                }
            mem_repo = MemoryRepository(conn)
            active_rows: list[MemoryRecord] = []
            fetch_offset = 0
            while len(active_rows) < 2000:
                batch = await mem_repo.list_by_character(
                    character_id,
                    status="active",
                    limit=500,
                    offset=fetch_offset,
                )
                active_rows.extend(
                    row for row in batch if row.sensitivity == "non_sensitive"
                )
                if len(batch) < 500:
                    break
                fetch_offset += 500

        counts_by_type: dict[str, int] = {}
        for row in active_rows:
            counts_by_type[row.memory_type] = counts_by_type.get(row.memory_type, 0) + 1
        total_active = len(active_rows)

        filtered: list[MemoryRecord] = list(active_rows)
        clean_type = (memory_type or "").strip().lower()
        if clean_type:
            filtered = [r for r in filtered if r.memory_type == clean_type]
        if min_importance is not None:
            threshold = float(min_importance)
            filtered = [r for r in filtered if float(r.importance) >= threshold]
        if days_ago is not None and days_ago > 0:
            cutoff_dt = datetime.now(UTC) - timedelta(days=int(days_ago))
            filtered = [
                r
                for r in filtered
                if (dt := _parse_iso_utc_safe(r.created_at)) is not None and dt >= cutoff_dt
            ]

        clean_query = _normalize_search_text(query or "")
        if clean_query:
            tokens = [tok for tok in clean_query.split() if len(tok) >= 1]
            scored: list[tuple[float, MemoryRecord]] = []
            for row in filtered:
                haystack = _normalize_search_text(f"{row.content} {row.memory_type}")
                score = 0.0
                if clean_query in haystack:
                    score += 3.0
                if tokens:
                    matched = sum(1 for tok in tokens if tok in haystack)
                    score += matched / len(tokens)
                if score > 0.0:
                    scored.append((score, row))
            scored.sort(
                key=lambda item: (
                    -item[0],
                    -float(item[1].importance),
                    item[1].updated_at or "",
                )
            )
            ranked = [item[1] for item in scored]
        else:
            ranked = sorted(
                filtered,
                key=lambda r: (
                    float(r.importance),
                    r.updated_at or "",
                ),
                reverse=True,
            )

        total_matching = len(ranked)
        page = ranked[bounded_offset : bounded_offset + bounded_limit]
        remaining_count = max(0, total_matching - (bounded_offset + len(page)))
        return {
            "memory_enabled": True,
            "items": [
                {
                    "id": r.id,
                    "memory_type": r.memory_type,
                    "content": r.content,
                    "importance": round(float(r.importance), 2),
                    "created_at": r.created_at,
                }
                for r in page
            ],
            "returned_count": len(page),
            "total_matching": total_matching,
            "total_active": total_active,
            "remaining_count": remaining_count,
            "has_more": (bounded_offset + len(page)) < total_matching,
            "counts_by_type": counts_by_type,
        }

    async def get_relationship_profile(self, character_id: str) -> RelationshipProfileRecord:
        """Fetch or create default relationship profile for `character_id`."""
        async with self._db_manager.get_connection() as conn:
            await run_migrations(conn)
            return await RelationshipProfileRepository(conn).get_or_create_default(character_id)

    async def set_memory_enabled(
        self,
        character_id: str,
        enabled: bool,
    ) -> RelationshipProfileRecord:
        """Enable or disable automatic memory extraction & retrieval for `character_id`."""
        async with (
            self._get_lock(character_id),
            self._db_manager.transaction() as conn,
        ):
            await run_migrations(conn)
            return await RelationshipProfileRepository(conn).set_memory_enabled(
                character_id,
                enabled,
                commit=False,
            )

    async def export_character_data(
        self,
        character_id: str,
        *,
        extra_forbidden_tokens: Sequence[str] = (),
    ) -> dict[str, Any]:
        """Export relationship profile, all memories, and all change logs after zero-secret check."""
        forbidden_tokens = self._resolve_forbidden_tokens(extra_forbidden_tokens)

        async with self._db_manager.get_connection() as conn:
            await run_migrations(conn)
            profile = await RelationshipProfileRepository(conn).get_or_create_default(character_id)
            mem_repo = MemoryRepository(conn)
            log_repo = MemoryChangeLogRepository(conn)

            all_memories: list[MemoryRecord] = []
            offset = 0
            batch_size = 500
            while True:
                batch = await mem_repo.list_by_character(
                    character_id,
                    limit=batch_size,
                    offset=offset,
                )
                all_memories.extend(batch)
                if len(batch) < batch_size:
                    break
                offset += batch_size

            all_logs: list[MemoryChangeLogRecord] = []
            offset = 0
            while True:
                log_batch = await log_repo.list_by_character(
                    character_id,
                    limit=batch_size,
                    offset=offset,
                )
                all_logs.extend(log_batch)
                if len(log_batch) < batch_size:
                    break
                offset += batch_size

        payload: dict[str, Any] = {
            "character_id": character_id,
            "exported_at": datetime.now(UTC).isoformat(),
            "relationship_profile": {
                "character_id": profile.character_id,
                "bond_level": profile.bond_level,
                "bond_xp": profile.bond_xp,
                "total_turns": profile.total_turns,
                "companion_days": await self.compute_companion_days(character_id),
                "preferred_topics": list(profile.preferred_topics_json),
                "memory_enabled": profile.memory_enabled,
                "version": profile.version,
                "updated_at": profile.updated_at,
            },
            "memories": [m.to_snapshot_dict() for m in all_memories],
            "change_log": [
                {
                    "log_id": c.log_id,
                    "memory_id": c.memory_id,
                    "action": c.action,
                    "actor": c.actor,
                    "version": c.version,
                    "reason": c.reason,
                    "previous_snapshot_json": c.previous_snapshot_json,
                    "new_snapshot_json": c.new_snapshot_json,
                    "created_at": c.created_at,
                }
                for c in all_logs
            ],
        }

        check = self._sensitivity_filter.validate_export_payload(
            payload,
            extra_forbidden_tokens=forbidden_tokens,
        )
        if not check.allowed:
            raise SensitivityViolationError(check)

        return payload
