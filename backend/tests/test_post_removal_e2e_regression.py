"""PR #71: Comprehensive post-removal E2E regression & zero-residue hardening suite.

Verifies all 6 critical invariants after unifying TTS solely on ONNX Style-Bert-VITS2
+ DeBERTa Soul Engine (PR #69 & PR #70):
1. Automated repo-wide zero-residue guard across Backend, Frontend, and Rust sources.
2. SQLite Migration V7 -> V8 upgrade, app boot, and full blocking of legacy TTS routes/providers.
3. Full conversation flow: Chat + PR #68 pronunciation map + ONNX TTS + Ephemeral Audio + NFR-05.
4. Full conversation flow: PR #67 Music Companion + ONNX TTS coexistence (play & stop).
5. Multi-character isolation (miku_nakano <-> sora_kurosaki) + Ollama SSRF guard + LLM/STT CRUD.
6. Barge-in turn cancellation mid-stream during multi-sentence ONNX TTS synthesis.

All tests run 100% offline, isolated in `tmp_path` with `InMemoryCredentialStore`, and
never touch `backend/data/aic.db`, OS Credential Manager, or user runtime folders.
"""

from __future__ import annotations

import asyncio
import io
import json
import re
import wave
from pathlib import Path
from typing import Any

import numpy as np
import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from app.api.v1.orchestrator_deps import resolve_characters_dir
from app.core.audio_store import EphemeralAudioStore
from app.core.config import settings
from app.core.credential_store import InMemoryCredentialStore
from app.core.session_hub import SessionHub
from app.domain.contracts import (
    AIAccessMode,
    AIAccessRouter,
    AICapability,
    AIExecutionRequest,
    AIExecutionResult,
    AssistantTurn,
    EmotionState,
)
from app.domain.events import EventType
from app.domain.songbook import MusicAction
from app.main import create_app
from app.orchestrator.conversation_orchestrator import ConversationOrchestrator
from app.orchestrator.prompt_composer import PromptComposer
from app.orchestrator.songbook_director import SongbookDirector
from app.pipeline.security.ssrf_guard import SSRFSecurityError, validate_local_loopback_url
from app.providers.local_strategy import LocalAccessStrategy
from app.providers.tts_errors import TTSProviderError
from app.storage.database import DatabaseManager
from app.storage.migrations import MIGRATIONS, ensure_migrations_table, run_migrations
from app.storage.repositories import (
    MessageRepository,
    ProviderProfileRecord,
    ProviderProfileRepository,
)
from app.storage.songbook_store import SongbookStore

REPO_ROOT = Path(__file__).resolve().parents[2]
CHARACTERS_DIR = resolve_characters_dir()
TEST_SESSION_TOKEN = "pr71-isolated-e2e-session-token"


@pytest.fixture(autouse=True)
def _isolate_runtime_paths(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    """Hermetically isolate runtime DB and custom character directories for every test."""
    custom_dir = tmp_path / "custom"
    custom_dir.mkdir(parents=True, exist_ok=True)
    monkeypatch.setattr(settings, "custom_characters_dir", str(custom_dir))
    monkeypatch.setattr(settings, "database_path", str(tmp_path / "isolated_default.db"))


def _make_valid_wav_bytes(
    *,
    duration_s: float = 0.5,
    sample_rate: int = 16000,
    freq_hz: float = 440.0,
) -> bytes:
    n_samples = int(duration_s * sample_rate)
    t = np.arange(n_samples, dtype=np.float32) / float(sample_rate)
    pcm = np.clip(0.15 * np.sin(2.0 * np.pi * freq_hz * t) * 32767.0, -32768, 32767).astype(
        np.int16
    )
    buf = io.BytesIO()
    with wave.open(buf, "wb") as wf:
        wf.setnchannels(1)
        wf.setsampwidth(2)
        wf.setframerate(sample_rate)
        wf.writeframes(pcm.tobytes())
    return buf.getvalue()


def _build_isolated_app(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    *,
    db: DatabaseManager | None = None,
    audio_store: EphemeralAudioStore | None = None,
) -> tuple[FastAPI, dict[str, str], DatabaseManager]:
    """Create a FastAPI app with all 4 mandatory isolation overrides before TestClient entry."""
    db_path = tmp_path / "isolated_pr71.db"
    custom_dir = tmp_path / "custom"
    custom_dir.mkdir(parents=True, exist_ok=True)

    monkeypatch.setattr(settings, "database_path", str(db_path))
    monkeypatch.setattr(settings, "custom_characters_dir", str(custom_dir))
    monkeypatch.setattr(settings, "session_token", TEST_SESSION_TOKEN)

    db_manager = db or DatabaseManager(db_path=str(db_path))
    test_app = create_app()
    test_app.state.db_manager = db_manager
    test_app.state.credential_store = InMemoryCredentialStore()
    test_app.state.resolve_provider_dns = False
    test_app.state.auto_warmup_onnx_on_boot = False
    test_app.state.songbook_store = SongbookStore(custom_characters_dir=custom_dir)
    if audio_store is not None:
        test_app.state.audio_store = audio_store

    headers = {"X-AIC-Session-Token": TEST_SESSION_TOKEN}
    return test_app, headers, db_manager


class _SpyWs:
    def __init__(self) -> None:
        self.events: list[dict[str, Any]] = []

    async def send_json(self, data: dict[str, Any]) -> None:
        self.events.append(dict(data))

    async def close(self, code: int = 1000, reason: str | None = None) -> None:
        pass


class _ScriptedLLMStrategy:
    mode = AIAccessMode.BYOK_DIRECT

    def __init__(self, turns: list[AssistantTurn]) -> None:
        self._turns = list(turns)

    async def execute(self, request: AIExecutionRequest) -> AIExecutionResult:
        turn = self._turns.pop(0) if len(self._turns) > 1 else self._turns[0]
        return AIExecutionResult(
            capability=request.capability,
            success=True,
            data={"assistant_turn": turn.model_dump(mode="json")},
            route_used=self.mode,
        )


async def _seed_onnx_tts_profile(
    db: DatabaseManager,
    *,
    character_id: str = "miku_nakano",
    sync_first_audio_with_text: bool = False,
) -> None:
    async with db.get_connection() as conn:
        await run_migrations(conn)
        repo = ProviderProfileRepository(conn)
        await repo.upsert(
            ProviderProfileRecord(
                profile_id="tts_onnx_default",
                capability=AICapability.TTS.value,
                provider="onnx_sbv2",
                model_id="style-bert-vits2-onnx",
                access_mode=AIAccessMode.LOCAL.value,
                credential_ref="byok:onnx_sbv2:tts_onnx_default",
                base_url="local://onnx-sbv2",
                status="configured",
                disclosure_accepted=True,
                extra_config_json={
                    "tts_enabled": True,
                    "character_id": character_id,
                    "sync_first_audio_with_text": sync_first_audio_with_text,
                },
            )
        )


# ---------------------------------------------------------------------------
# Scenario 1: Automated Repo-Wide Zero-Residue Guard
# ---------------------------------------------------------------------------


def test_repo_wide_zero_residue_guard_for_removed_tts_engines() -> None:
    """Permanent regression lock ensuring zero legacy GPT-SoVITS / Cloud TTS residue."""
    allowed_exts = {".py", ".ts", ".tsx", ".css", ".rs", ".toml", ".yaml", ".yml", ".json"}
    skipped_dirs = {"__pycache__", ".pytest_cache", "dist", "target", "node_modules", "gen"}
    forbidden_re = re.compile(
        r"gpt_sovits|gpt-sovits|gptSovits|cloud_tts|cloud-tts|CloudTTS|"
        r"openai_tts|fish_audio|gemini_tts|tts_local_default|tts_cloud_default",
        re.IGNORECASE,
    )
    allowed_exception = (REPO_ROOT / "backend" / "app" / "storage" / "migrations.py").resolve()
    frontend_tests_dir = (REPO_ROOT / "apps" / "desktop" / "src" / "__tests__").resolve()

    scan_roots = [
        REPO_ROOT / "backend" / "app",
        REPO_ROOT / "apps" / "desktop" / "src",
        REPO_ROOT / "apps" / "desktop" / "src-tauri" / "src",
    ]
    violations: list[str] = []

    for root in scan_roots:
        assert root.is_dir(), f"Expected scan root to exist: {root}"
        for path in root.rglob("*"):
            if not path.is_file():
                continue
            if path.suffix.lower() not in allowed_exts:
                continue
            if any(part in skipped_dirs for part in path.parts):
                continue
            resolved = path.resolve()
            if resolved == allowed_exception:
                continue
            if frontend_tests_dir in resolved.parents:
                continue
            try:
                content = resolved.read_text(encoding="utf-8")
            except UnicodeDecodeError:
                continue
            for lineno, line in enumerate(content.splitlines(), start=1):
                match = forbidden_re.search(line)
                if match:
                    rel = resolved.relative_to(REPO_ROOT).as_posix()
                    violations.append(f"{rel}:{lineno}: matched '{match.group(0)}'")

    assert violations == [], "Legacy TTS residue detected:\n" + "\n".join(violations)


# ---------------------------------------------------------------------------
# Scenario 2: DB V7 -> V8 Upgrade + App Boot + Legacy API/Provider Rejection
# ---------------------------------------------------------------------------


async def test_e2e_v7_to_v8_migration_app_boot_and_legacy_rejection(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    db_path = tmp_path / "upgrade_v7_to_v8.db"
    db = DatabaseManager(db_path=str(db_path))

    # Build a realistic V7 SQLite DB containing user data + active ONNX + all 4 legacy TTS rows
    async with db.get_connection() as conn:
        await ensure_migrations_table(conn)
        for version, name, step in MIGRATIONS:
            if version <= 7:
                if isinstance(step, str):
                    await conn.executescript(step)
                else:
                    await step(conn)
                await conn.execute(
                    "INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?);",
                    (version, name, "2026-12-18T00:00:00Z"),
                )

        await conn.execute(
            "INSERT INTO characters (id, display_name, created_at) VALUES ('miku_nakano', 'Nakano Miku', '2026-12-18T00:00:00Z');"
        )
        await conn.execute(
            """
            INSERT INTO conversations (id, character_id, title, created_at, updated_at)
            VALUES ('conv-keep-1', 'miku_nakano', 'Cuộc trò chuyện cũ', '2026-12-18T00:00:00Z', '2026-12-18T00:00:00Z');
            """
        )
        await conn.execute(
            """
            INSERT INTO messages (id, conversation_id, role, text, created_at)
            VALUES ('msg-keep-1', 'conv-keep-1', 'user', 'Miku ơi còn nhớ mình không?', '2026-12-18T00:00:00Z');
            """
        )
        await conn.execute(
            """
            INSERT INTO relationship_profiles (character_id, bond_level, bond_xp, total_turns, updated_at)
            VALUES ('miku_nakano', 4, 65, 42, '2026-12-18T00:00:00Z');
            """
        )
        await conn.execute(
            """
            INSERT INTO app_settings (key, value, updated_at)
            VALUES ('active_character_id', 'miku_nakano', '2026-12-18T00:00:00Z');
            """
        )

        seed_profiles = [
            (
                "llm_groq_default",
                "llm",
                "groq",
                "llama-3.3-70b-versatile",
                "byok_direct",
                "project-aic:byok:groq:llm_groq_default",
                "https://api.groq.com/openai/v1",
                "configured",
                1,
                '{"llm_active": true}',
            ),
            (
                "stt_groq_default",
                "stt",
                "groq",
                "whisper-large-v3-turbo",
                "byok_direct",
                "project-aic:byok:groq:stt_groq_default",
                "https://api.groq.com/openai/v1",
                "configured",
                1,
                '{"stt_active": true}',
            ),
            (
                "tts_onnx_default",
                "tts",
                "onnx_sbv2",
                "style-bert-vits2-onnx",
                "local",
                "byok:onnx_sbv2:tts_onnx_default",
                "local://onnx-sbv2",
                "configured",
                1,
                '{"tts_enabled": true, "character_id": "miku_nakano", "prosody_mode": "auto"}',
            ),
            (
                "tts_legacy_gpt",
                "tts",
                "gpt_sovits",
                "gpt-sovits-v2",
                "local",
                "project-aic:local:gpt_sovits:tts_legacy_gpt",
                "http://127.0.0.1:9880",
                "configured",
                1,
                '{"tts_enabled": true}',
            ),
            (
                "tts_legacy_openai",
                "tts",
                "openai_tts",
                "gpt-4o-mini-tts",
                "byok_direct",
                "project-aic:byok:openai_tts:tts_legacy_openai",
                "https://api.openai.com",
                "configured",
                1,
                '{"tts_enabled": false}',
            ),
            (
                "tts_legacy_fish",
                "tts",
                "fish_audio",
                "speech-1.5",
                "byok_direct",
                "project-aic:byok:fish_audio:tts_legacy_fish",
                "https://api.fish.audio",
                "configured",
                1,
                "{}",
            ),
            (
                "tts_legacy_gemini",
                "tts",
                "gemini_tts",
                "gemini-2.5-flash-preview-tts",
                "byok_direct",
                "project-aic:byok:gemini_tts:tts_legacy_gemini",
                "https://generativelanguage.googleapis.com",
                "configured",
                1,
                "{}",
            ),
        ]
        for row in seed_profiles:
            await conn.execute(
                """
                INSERT INTO provider_profiles (
                    profile_id, capability, provider, model_id, access_mode,
                    credential_ref, base_url, status, disclosure_accepted,
                    extra_config_json, created_at, updated_at
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, '2026-12-18T00:00:00Z', '2026-12-18T00:00:00Z');
                """,
                row,
            )
        await conn.commit()

    # Boot FastAPI lifespan on the V7 DB -> runs Migration V8 automatically
    test_app, headers, _ = _build_isolated_app(tmp_path, monkeypatch, db=db)
    with TestClient(test_app) as client:
        # 1. GET /api/v1/providers/profiles exposes ONLY local ONNX for TTS
        profiles_res = client.get("/api/v1/providers/profiles", headers=headers)
        assert profiles_res.status_code == 200
        body = profiles_res.json()
        tts_modes = body["capability_access_modes"]["tts"]
        assert len(tts_modes) == 1
        assert tts_modes[0]["mode"] == "local"
        assert tts_modes[0]["status"] == "available"

        remaining_profile_ids = {p["profile_id"] for p in body["profiles"]}
        assert remaining_profile_ids == {
            "llm_groq_default",
            "stt_groq_default",
            "tts_onnx_default",
        }

        # 2. All 5 removed legacy GPT-SoVITS routes return HTTP 404
        removed_routes = [
            ("POST", "/api/v1/providers/tts/gpt-sovits/inspect-pack"),
            ("GET", "/api/v1/providers/tts/gpt-sovits/server/status"),
            ("POST", "/api/v1/providers/tts/gpt-sovits/server/start"),
            ("POST", "/api/v1/providers/tts/gpt-sovits/server/stop"),
            ("POST", "/api/v1/providers/tts/gpt-sovits/preview"),
        ]
        for method, path in removed_routes:
            resp = client.request(method, path, headers=headers)
            assert resp.status_code == 404, f"{method} {path} returned {resp.status_code}, expected 404"

        # 3. POST /api/v1/providers/profiles rejects all 4 legacy TTS providers with HTTP 400
        legacy_payloads = [
            ("tts_gpt", "gpt_sovits", "gpt-sovits-v2", "local", "http://127.0.0.1:9880"),
            ("tts_oa", "openai_tts", "gpt-4o-mini-tts", "byok_direct", "https://api.openai.com"),
            ("tts_fa", "fish_audio", "speech-1.5", "byok_direct", "https://api.fish.audio"),
            (
                "tts_gm",
                "gemini_tts",
                "gemini-2.5-flash-preview-tts",
                "byok_direct",
                "https://generativelanguage.googleapis.com",
            ),
        ]
        for pid, prov, model_id, mode, base_url in legacy_payloads:
            bad = client.post(
                "/api/v1/providers/profiles",
                headers=headers,
                json={
                    "profile_id": pid,
                    "capability": "tts",
                    "provider": prov,
                    "model_id": model_id,
                    "access_mode": mode,
                    "base_url": base_url,
                    "disclosure_accepted": True,
                },
            )
            assert bad.status_code == 400, f"Expected 400 for legacy provider {prov}, got {bad.status_code}"

        # 4. Valid ONNX SBV2 profile upsert returns HTTP 200
        ok_onnx = client.post(
            "/api/v1/providers/profiles",
            headers=headers,
            json={
                "profile_id": "tts_onnx_default",
                "capability": "tts",
                "provider": "onnx_sbv2",
                "model_id": "style-bert-vits2-onnx",
                "access_mode": "local",
                "base_url": "local://onnx-sbv2",
                "disclosure_accepted": True,
                "extra_config": {"tts_enabled": True, "character_id": "miku_nakano"},
            },
        )
        assert ok_onnx.status_code == 200

    # Verify idempotent re-run of run_migrations + 100% preservation of user data
    async with db.get_connection() as conn:
        assert await run_migrations(conn) == 8

        conv_row = await (
            await conn.execute("SELECT title FROM conversations WHERE id = 'conv-keep-1';")
        ).fetchone()
        assert conv_row is not None and conv_row[0] == "Cuộc trò chuyện cũ"

        msg_row = await (
            await conn.execute("SELECT text FROM messages WHERE id = 'msg-keep-1';")
        ).fetchone()
        assert msg_row is not None and msg_row[0] == "Miku ơi còn nhớ mình không?"

        rel_row = await (
            await conn.execute(
                "SELECT bond_level, bond_xp, total_turns FROM relationship_profiles WHERE character_id = 'miku_nakano';"
            )
        ).fetchone()
        assert rel_row is not None and tuple(rel_row) == (4, 65, 42)

        setting_row = await (
            await conn.execute("SELECT value FROM app_settings WHERE key = 'active_character_id';")
        ).fetchone()
        assert setting_row is not None and setting_row[0] == "miku_nakano"


# ---------------------------------------------------------------------------
# Scenario 3: Chat + PR #68 Pronunciation Map + ONNX TTS + Ephemeral Audio + NFR-05
# ---------------------------------------------------------------------------


async def test_e2e_chat_pronunciation_map_onnx_tts_ephemeral_audio_and_nfr05(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    db = DatabaseManager(db_path=str(tmp_path / "chat_pron_tts.db"))
    await _seed_onnx_tts_profile(db, character_id="miku_nakano", sync_first_audio_with_text=False)

    original_kanji = "私は中野三玖です。五月も五月の雨も好きです。"
    subtitle_vi = "Mình là Nakano Miku. Mình thích cả Itsuki lẫn những cơn mưa tháng 5."
    wav_bytes = _make_valid_wav_bytes()
    captured_tts_texts: list[str] = []

    class _CapturingOnnxProvider:
        voice_pack_dir = None
        mime_type = "audio/wav"

        async def synthesize(
            self,
            text: str,
            voice_profile_id: str = "default_ja_voice",
            *,
            emotion: str = "neutral",
            intensity: float = 0.5,
            **kwargs: Any,
        ) -> bytes:
            captured_tts_texts.append(text)
            return wav_bytes

    router = AIAccessRouter()
    router.register_strategy(
        _ScriptedLLMStrategy(
            [
                AssistantTurn(
                    text=original_kanji,
                    output_language="ja-JP",
                    subtitle_translations={"vi-VN": subtitle_vi},
                    emotion=EmotionState(label="shy", intensity=0.75),
                )
            ]
        )
    )
    router.register_strategy(
        LocalAccessStrategy(
            db_manager=db,
            characters_dir=CHARACTERS_DIR,
            onnx_tts_cache={"miku_nakano": _CapturingOnnxProvider()},  # type: ignore[dict-item]
        )
    )
    router.set_route(AICapability.LLM, AIAccessMode.BYOK_DIRECT)
    router.set_route(AICapability.TTS, AIAccessMode.LOCAL)

    hub = SessionHub()
    ws = _SpyWs()
    await hub.connect("conv-pron-e2e", ws)  # type: ignore[arg-type]
    audio_store = EphemeralAudioStore()

    orchestrator = ConversationOrchestrator(
        db_manager=db,
        ai_router=router,
        session_hub=hub,
        characters_dir=CHARACTERS_DIR,
        prompt_composer=PromptComposer(),
        audio_store=audio_store,
        songbook_store=SongbookStore(custom_characters_dir=tmp_path / "custom"),
    )

    outcome = await orchestrator.handle_user_text(
        "conv-pron-e2e",
        "Cậu giới thiệu tên và tháng 5 đi Miku!",
        character_id="miku_nakano",
    )

    # 1. Original Kanji preserved verbatim in assistant.response event and SQLite DB
    resp_events = [e for e in ws.events if e["type"] == EventType.ASSISTANT_RESPONSE.value]
    assert len(resp_events) == 1
    assert resp_events[0]["payload"]["text"] == original_kanji
    assert "中野三玖" in resp_events[0]["payload"]["text"]
    assert "五月の雨" in resp_events[0]["payload"]["text"]

    async with db.get_connection() as conn:
        msg_repo = MessageRepository(conn)
        recent = await msg_repo.list_recent_by_conversation("conv-pron-e2e", limit=10)
        assistant_msgs = [m for m in recent if m.role == "assistant"]
        assert len(assistant_msgs) == 1
        assert assistant_msgs[0].text == original_kanji

    # 2. ONNX TTS received PR #68 pronunciation-mapped Japanese text
    joined_tts = "".join(captured_tts_texts)
    assert "中野 みく" in joined_tts
    assert "いつき" in joined_tts
    assert "ごがつの雨" in joined_tts
    assert "いつきの" not in joined_tts
    assert "Nakano Miku" not in joined_tts

    # 3. tts.audio.chunk emitted with valid audio_id; /api/v1/audio/{id} enforces auth & no-store
    chunk_events = [e for e in ws.events if e["type"] == EventType.TTS_AUDIO_CHUNK.value]
    assert len(chunk_events) >= 1
    audio_id = str(chunk_events[0]["payload"]["audio_id"])
    assert outcome.audio_id == audio_id

    test_app, headers, _ = _build_isolated_app(
        tmp_path, monkeypatch, db=db, audio_store=audio_store
    )
    with TestClient(test_app) as client:
        unauth = client.get(f"/api/v1/audio/{audio_id}")
        assert unauth.status_code == 401

        authed = client.get(f"/api/v1/audio/{audio_id}", headers=headers)
        assert authed.status_code == 200
        assert authed.headers.get("content-type") == "audio/wav"
        assert "no-store" in (authed.headers.get("cache-control") or "").lower()
        assert authed.content == wav_bytes

    # 4. NFR-05 resilience: missing/failing ONNX pack does not fail text turn or DB persistence
    class _FailingOnnxProvider:
        voice_pack_dir = None
        mime_type = "audio/wav"

        async def synthesize(
            self,
            text: str,
            voice_profile_id: str = "default_ja_voice",
            *,
            emotion: str = "neutral",
            intensity: float = 0.5,
            **kwargs: Any,
        ) -> bytes:
            raise TTSProviderError("voice_pack_missing", "Thiếu voice.onnx")

    fail_router = AIAccessRouter()
    fail_router.register_strategy(
        _ScriptedLLMStrategy(
            [
                AssistantTurn(
                    text="大丈夫だよ、文字だけでも話せるよ。",
                    output_language="ja-JP",
                    subtitle_translations={"vi-VN": "Không sao đâu, nhắn chữ vẫn ổn mà."},
                    emotion=EmotionState(label="comforting", intensity=0.6),
                )
            ]
        )
    )
    fail_router.register_strategy(
        LocalAccessStrategy(
            db_manager=db,
            characters_dir=CHARACTERS_DIR,
            onnx_tts_cache={"miku_nakano": _FailingOnnxProvider()},  # type: ignore[dict-item]
        )
    )
    fail_router.set_route(AICapability.LLM, AIAccessMode.BYOK_DIRECT)
    fail_router.set_route(AICapability.TTS, AIAccessMode.LOCAL)

    ws_fail = _SpyWs()
    await hub.connect("conv-nfr05", ws_fail)  # type: ignore[arg-type]
    fail_orch = ConversationOrchestrator(
        db_manager=db,
        ai_router=fail_router,
        session_hub=hub,
        characters_dir=CHARACTERS_DIR,
        prompt_composer=PromptComposer(),
        audio_store=audio_store,
        songbook_store=SongbookStore(custom_characters_dir=tmp_path / "custom"),
    )
    fail_outcome = await fail_orch.handle_user_text(
        "conv-nfr05", "Miku ơi", character_id="miku_nakano"
    )
    assert fail_outcome.assistant_turn.text == "大丈夫だよ、文字だけでも話せるよ。"
    assert fail_outcome.audio_id is None
    assert any(e["type"] == EventType.ASSISTANT_RESPONSE.value for e in ws_fail.events)
    err_events = [e for e in ws_fail.events if e["type"] == EventType.ERROR.value]
    assert len(err_events) == 1
    assert err_events[0]["payload"]["non_fatal"] is True
    assert ws_fail.events[-1]["type"] == EventType.TURN_COMPLETED.value


# ---------------------------------------------------------------------------
# Scenario 4: Conversation + PR #67 Music Companion + ONNX TTS Coexistence
# ---------------------------------------------------------------------------


async def test_e2e_music_companion_and_onnx_tts_coexistence(tmp_path: Path) -> None:
    db = DatabaseManager(db_path=str(tmp_path / "music_tts_e2e.db"))
    await _seed_onnx_tts_profile(db, character_id="miku_nakano", sync_first_audio_with_text=False)

    song_store = SongbookStore(custom_characters_dir=tmp_path / "custom")
    song = await song_store.save_uploaded_song(
        character_id="miku_nakano",
        filename="sakura_lullaby.wav",
        audio_bytes=_make_valid_wav_bytes(duration_s=1.0, freq_hz=320.0),
        title="Sakura Lullaby",
        artist="Miku",
    )

    wav_bytes = _make_valid_wav_bytes()

    class _FakeOnnxProvider:
        voice_pack_dir = None
        mime_type = "audio/wav"

        async def synthesize(
            self,
            text: str,
            voice_profile_id: str = "default_ja_voice",
            *,
            emotion: str = "neutral",
            intensity: float = 0.5,
            **kwargs: Any,
        ) -> bytes:
            return wav_bytes

    router = AIAccessRouter()
    router.register_strategy(
        _ScriptedLLMStrategy(
            [
                AssistantTurn(
                    text="桜ララバイをかけるね。",
                    output_language="ja-JP",
                    subtitle_translations={"vi-VN": "Mình bật bài Sakura Lullaby nhé."},
                    emotion=EmotionState(label="happy", intensity=0.8),
                    music_action=MusicAction(
                        type="play",
                        song_id=song.id,
                        trigger="user_request",
                    ),
                ),
                AssistantTurn(
                    text="わかった、音楽を止めるね。",
                    output_language="ja-JP",
                    subtitle_translations={"vi-VN": "Ừm, mình tắt nhạc ngay đây."},
                    emotion=EmotionState(label="neutral", intensity=0.5),
                    music_action=MusicAction(type="stop"),
                ),
            ]
        )
    )
    router.register_strategy(
        LocalAccessStrategy(
            db_manager=db,
            characters_dir=CHARACTERS_DIR,
            onnx_tts_cache={"miku_nakano": _FakeOnnxProvider()},  # type: ignore[dict-item]
        )
    )
    router.set_route(AICapability.LLM, AIAccessMode.BYOK_DIRECT)
    router.set_route(AICapability.TTS, AIAccessMode.LOCAL)

    hub = SessionHub()
    ws = _SpyWs()
    await hub.connect("conv-music-tts", ws)  # type: ignore[arg-type]

    orchestrator = ConversationOrchestrator(
        db_manager=db,
        ai_router=router,
        session_hub=hub,
        characters_dir=CHARACTERS_DIR,
        prompt_composer=PromptComposer(),
        audio_store=EphemeralAudioStore(),
        songbook_store=song_store,
        songbook_director=SongbookDirector(),
    )

    # Turn 1: Play music + ONNX TTS concurrently
    await orchestrator.handle_user_text(
        "conv-music-tts", "Miku bật bài Sakura Lullaby đi", character_id="miku_nakano"
    )
    play_events = [e for e in ws.events if e["type"] == EventType.MUSIC_PLAY.value]
    tts_events = [e for e in ws.events if e["type"] == EventType.TTS_AUDIO_CHUNK.value]
    assert len(play_events) == 1
    assert play_events[0]["payload"]["song_id"] == song.id
    assert len(tts_events) >= 1

    # Turn 2: Stop music cleanly
    ws.events.clear()
    await orchestrator.handle_user_text("conv-music-tts", "tắt nhạc đi", character_id="miku_nakano")
    stop_events = [e for e in ws.events if e["type"] == EventType.MUSIC_STOP.value]
    assert len(stop_events) == 1


# ---------------------------------------------------------------------------
# Scenario 5: Multi-Character Isolation + Ollama Loopback Guard + LLM/STT Coexistence
# ---------------------------------------------------------------------------


def test_e2e_multi_character_onnx_inspect_ollama_guard_and_llm_stt_crud(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    # 1. Ollama loopback SSRF guard preserved in ssrf_guard.py
    assert validate_local_loopback_url("http://127.0.0.1:11434/v1") == "http://127.0.0.1:11434/v1"
    assert validate_local_loopback_url("http://localhost:11434/v1") == "http://localhost:11434/v1"
    with pytest.raises(SSRFSecurityError):
        validate_local_loopback_url("http://192.168.1.50:11434/v1")

    test_app, headers, _ = _build_isolated_app(tmp_path, monkeypatch)
    with TestClient(test_app) as client:
        # 2. All LLM providers (groq, gemini, openrouter, ollama) upsert cleanly with HTTP 200
        llm_cases = [
            (
                "llm_groq_default",
                "groq",
                "llama-3.3-70b-versatile",
                "byok_direct",
                "https://api.groq.com/openai/v1",
                "gsk_fake_test_key_123456",
            ),
            (
                "llm_gemini_default",
                "gemini",
                "gemini-2.5-flash",
                "byok_direct",
                "https://generativelanguage.googleapis.com",
                "AIzaFakeTestKey1234567890",
            ),
            (
                "llm_openrouter_default",
                "openrouter",
                "meta-llama/llama-3.3-70b-instruct:free",
                "byok_direct",
                "https://openrouter.ai/api/v1",
                "sk-or-v1-fake-test-key-123456",
            ),
            (
                "llm_ollama_default",
                "ollama",
                "qwen2.5:7b",
                "local",
                "http://127.0.0.1:11434/v1",
                None,
            ),
        ]
        for pid, provider, model_id, mode, base_url, api_key in llm_cases:
            payload: dict[str, Any] = {
                "profile_id": pid,
                "capability": "llm",
                "provider": provider,
                "model_id": model_id,
                "access_mode": mode,
                "base_url": base_url,
                "disclosure_accepted": True,
            }
            if api_key is not None:
                payload["api_key"] = api_key
            res = client.post("/api/v1/providers/profiles", headers=headers, json=payload)
            assert res.status_code == 200, f"LLM {provider} failed: {res.text}"

        # 3. All STT providers (groq, gemini, faster_whisper) upsert cleanly with HTTP 200
        stt_cases = [
            (
                "stt_groq_default",
                "groq",
                "whisper-large-v3-turbo",
                "byok_direct",
                "https://api.groq.com/openai/v1",
            ),
            (
                "stt_gemini_default",
                "gemini",
                "gemini-2.5-flash",
                "byok_direct",
                "https://generativelanguage.googleapis.com",
            ),
            (
                "stt_local_default",
                "faster_whisper",
                "small",
                "local",
                "local://faster-whisper",
            ),
        ]
        for pid, provider, model_id, mode, base_url in stt_cases:
            res = client.post(
                "/api/v1/providers/profiles",
                headers=headers,
                json={
                    "profile_id": pid,
                    "capability": "stt",
                    "provider": provider,
                    "model_id": model_id,
                    "access_mode": mode,
                    "base_url": base_url,
                    "disclosure_accepted": True,
                },
            )
            assert res.status_code == 200, f"STT {provider} failed: {res.text}"

        # 4. Multi-character ONNX inspect returns independent per-character results
        miku_dir = tmp_path / "miku_custom_voice"
        miku_dir.mkdir(parents=True)
        (miku_dir / "voice.onnx").write_bytes(b"fake-onnx")
        (miku_dir / "config.json").write_text(
            json.dumps({"sampling_rate": 44100, "style2id": {"Neutral": 0}}),
            encoding="utf-8",
        )
        np.save(miku_dir / "style_vectors.npy", np.zeros((1, 256), dtype=np.float32))

        miku_inspect = client.get(
            "/api/v1/providers/tts/onnx/inspect",
            params={"character_id": "miku_nakano", "voice_pack_dir": str(miku_dir)},
            headers=headers,
        )
        sora_inspect = client.get(
            "/api/v1/providers/tts/onnx/inspect",
            params={"character_id": "sora_kurosaki"},
            headers=headers,
        )
        assert miku_inspect.status_code == 200
        assert sora_inspect.status_code == 200
        miku_body = miku_inspect.json()
        sora_body = sora_inspect.json()
        assert miku_body["character_id"] == "miku_nakano"
        assert miku_body["source_kind"] == "external"
        assert miku_body["pack_folder_name"] == "miku_custom_voice"
        assert sora_body["character_id"] == "sora_kurosaki"
        assert sora_body["source_kind"] == "missing"
        assert sora_body["ready"] is False


# ---------------------------------------------------------------------------
# Scenario 6: Barge-in Turn Cancellation with Multi-Sentence ONNX TTS
# ---------------------------------------------------------------------------


async def test_e2e_barge_in_turn_cancellation_stops_remaining_onnx_tts_chunks(
    tmp_path: Path,
) -> None:
    db = DatabaseManager(db_path=str(tmp_path / "barge_in_onnx.db"))
    await _seed_onnx_tts_profile(db, character_id="miku_nakano", sync_first_audio_with_text=False)

    hub = SessionHub()
    ws = _SpyWs()
    conv_id = "conv-barge-pr71"
    turn_id = "turn-barge-pr71"
    await hub.connect(conv_id, ws)  # type: ignore[arg-type]

    tts_calls = 0
    wav_bytes = _make_valid_wav_bytes()

    class _InterruptibleOnnxProvider:
        voice_pack_dir = None
        mime_type = "audio/wav"

        async def synthesize(
            self,
            text: str,
            voice_profile_id: str = "default_ja_voice",
            *,
            emotion: str = "neutral",
            intensity: float = 0.5,
            **kwargs: Any,
        ) -> bytes:
            nonlocal tts_calls
            tts_calls += 1
            if tts_calls == 1:
                hub.cancel_active_turns(conv_id, turn_id=turn_id)
            return wav_bytes

    router = AIAccessRouter()
    router.register_strategy(
        _ScriptedLLMStrategy(
            [
                AssistantTurn(
                    text="一文目ですよ！二文目も続きますよ！三文目もありますよ！",
                    output_language="ja-JP",
                    subtitle_translations={"vi-VN": "Câu một! Câu hai! Câu ba!"},
                    emotion=EmotionState(label="happy", intensity=0.7),
                )
            ]
        )
    )
    router.register_strategy(
        LocalAccessStrategy(
            db_manager=db,
            characters_dir=CHARACTERS_DIR,
            onnx_tts_cache={"miku_nakano": _InterruptibleOnnxProvider()},  # type: ignore[dict-item]
        )
    )
    router.set_route(AICapability.LLM, AIAccessMode.BYOK_DIRECT)
    router.set_route(AICapability.TTS, AIAccessMode.LOCAL)

    orchestrator = ConversationOrchestrator(
        db_manager=db,
        ai_router=router,
        session_hub=hub,
        characters_dir=CHARACTERS_DIR,
        prompt_composer=PromptComposer(),
        audio_store=EphemeralAudioStore(),
        songbook_store=SongbookStore(custom_characters_dir=tmp_path / "custom"),
    )

    turn_task = asyncio.create_task(
        orchestrator.handle_user_text(
            conv_id,
            "Kể chuyện dài đi Miku",
            character_id="miku_nakano",
            turn_id=turn_id,
        )
    )
    hub.register_turn_task(conv_id, turn_task, turn_id=turn_id)

    with pytest.raises(asyncio.CancelledError):
        await turn_task

    # Remaining sentences MUST NOT be synthesized and no chunk/completed event leaked post-cancel
    assert tts_calls == 1
    assert hub.is_turn_cancelled(conv_id, turn_id) is True
    assert not any(e["type"] == EventType.TTS_AUDIO_CHUNK.value for e in ws.events)
    assert not any(e["type"] == EventType.TTS_AUDIO_COMPLETED.value for e in ws.events)
