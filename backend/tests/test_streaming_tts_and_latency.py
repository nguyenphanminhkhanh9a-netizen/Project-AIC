"""Offline tests for M2 Task 2.2:
- `split_japanese_sentences`: Japanese sentence splitting, closing brackets, short fragment merging
- Sentence-level streaming TTS in `ConversationOrchestrator` (ordered `tts.audio.chunk`s, `tts.audio.completed`, ADR-003 ja-JP only)
- Mid-stream barge-in cancellation (`user.turn.cancel` / `SessionHub.cancel_active_turns`) stops synthesis before remaining sentences
- Non-fatal TTS error degradation (NFR-05)
- NFR-03 latency fields in `turn.completed` (`stt_latency_ms`, `llm_latency_ms`, `tts_first_audio_ms`, `end_to_end_ms`)
"""

from __future__ import annotations

import asyncio
import json
from pathlib import Path
from typing import Any

import httpx
import pytest

from app.core.audio_store import EphemeralAudioStore
from app.core.credential_store import InMemoryCredentialStore, build_byok_credential_ref
from app.core.session_hub import SessionHub
from app.domain.contracts import AIAccessMode, AIAccessRouter, AICapability
from app.domain.events import EventType
from app.orchestrator.conversation_orchestrator import ConversationOrchestrator
from app.orchestrator.sentence_splitter import split_japanese_sentences
from app.providers.byok_strategy import ByokDirectStrategy
from app.providers.gemini import DEFAULT_GEMINI_BASE_URL
from app.providers.local_strategy import LocalAccessStrategy
from app.storage.database import DatabaseManager
from app.storage.migrations import run_migrations
from app.storage.repositories import ProviderProfileRecord, ProviderProfileRepository

TEST_FAKE_KEY = "AIzaSyTask22FakeStreamingKeyForOfflineOnly"
CHARACTERS_DIR = Path(__file__).resolve().parents[1] / "app" / "resources" / "characters"


def _fake_wav_bytes() -> bytes:
    return b"RIFF$\x00\x00\x00WAVEfmt \x10\x00\x00\x00\x01\x00\x01\x00\x80>\x00\x00\x00}\x00\x00\x02\x00\x10\x00data\x00\x00\x00\x00"


def _gemini_llm_response(reply_ja: str, subtitle_vi: str = "Phụ đề tiếng Việt.") -> httpx.Response:
    body = {
        "candidates": [
            {
                "content": {
                    "parts": [
                        {
                            "text": json.dumps(
                                {
                                    "reply_ja": reply_ja,
                                    "subtitle_vi": subtitle_vi,
                                    "emotion": "happy",
                                    "intensity": 0.75,
                                }
                            )
                        }
                    ]
                }
            }
        ]
    }
    return httpx.Response(200, json=body)


def _gemini_stt_response(text: str = "Miku ơi, kể chuyện đi") -> httpx.Response:
    body = {
        "candidates": [
            {
                "content": {
                    "parts": [
                        {
                            "text": json.dumps(
                                {
                                    "text": text,
                                    "detected_language": "vi-VN",
                                    "confidence": 0.95,
                                }
                            )
                        }
                    ]
                }
            }
        ]
    }
    return httpx.Response(200, json=body)


class TestJapaneseSentenceSplitter:
    """Unit tests for `split_japanese_sentences`."""

    def test_splits_sentences_keeps_brackets_and_merges_short_fragments(self) -> None:
        text = "「うん…今日はいい天気だね！一緒に散歩しようか？」"
        chunks = split_japanese_sentences(text)
        # "「うん…" (<6 chars) merges into "今日はいい天気だね！"
        assert chunks == [
            "「うん…今日はいい天気だね！",
            "一緒に散歩しようか？」",
        ]

    def test_merges_trailing_short_fragment_into_previous(self) -> None:
        text = "今日は本当に楽しかったね。うん！"
        chunks = split_japanese_sentences(text)
        assert chunks == ["今日は本当に楽しかったね。うん！"]

    def test_empty_input_returns_empty_list(self) -> None:
        assert split_japanese_sentences("   ") == []

    def test_splits_first_clause_on_natural_pause_when_first_clause_max_chars_set(self) -> None:
        text = "うーん、どんな姿勢がいいかな…例えば、左足を少し前に出して、手は胸の前で軽く組むと落ち着きますよ。"
        chunks = split_japanese_sentences(text, first_clause_max_chars=18)
        assert len(chunks) >= 2
        assert len(chunks[0]) <= 18
        assert "".join(chunks) == text
        # Default behavior without first_clause_max_chars remains single sentence
        assert split_japanese_sentences(text) == [text]


class TestStreamingTtsAndLatency:
    """Integration tests for sentence-level streaming TTS, barge-in cancel, and NFR-03."""

    async def _seed_db(self, tmp_path: Path) -> tuple[DatabaseManager, InMemoryCredentialStore]:
        db = DatabaseManager(str(tmp_path / "streaming_tts.db"))
        store = InMemoryCredentialStore()
        llm_ref = build_byok_credential_ref("gemini", "llm_gemini_default")
        store.set(llm_ref, TEST_FAKE_KEY)
        async with db.get_connection() as conn:
            await run_migrations(conn)
            repo = ProviderProfileRepository(conn)
            await repo.upsert(
                ProviderProfileRecord(
                    profile_id="llm_gemini_default",
                    capability="llm",
                    provider="gemini",
                    model_id="gemini-2.5-flash",
                    access_mode="byok_direct",
                    credential_ref=llm_ref,
                    base_url=DEFAULT_GEMINI_BASE_URL,
                    status="configured",
                    disclosure_accepted=True,
                )
            )
            await repo.upsert(
                ProviderProfileRecord(
                    profile_id="tts_onnx_default",
                    capability="tts",
                    provider="onnx_sbv2",
                    model_id="style-bert-vits2-onnx",
                    access_mode="local",
                    credential_ref="byok:onnx_sbv2:tts_onnx_default",
                    base_url="local://onnx-sbv2",
                    status="configured",
                    disclosure_accepted=True,
                    extra_config_json={
                        "tts_enabled": True,
                        "character_id": "miku_nakano",
                        "sync_first_audio_with_text": False,
                    },
                )
            )
        return db, store

    async def test_streams_chunks_in_order_and_reports_nfr03_latency(self, tmp_path: Path) -> None:
        db, store = await self._seed_db(tmp_path)
        tts_inputs: list[str] = []

        def llm_handler(request: httpx.Request) -> httpx.Response:
            return _gemini_llm_response(
                "おかえりなさい！今日も一日お疲れさま。ゆっくり休んでね。",
                subtitle_vi="Chào mừng về nhà! Hôm nay cậu vất vả rồi. Nghỉ ngơi đi nhé.",
            )

        def stt_handler(request: httpx.Request) -> httpx.Response:
            return _gemini_stt_response()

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
                tts_inputs.append(text)
                return _fake_wav_bytes()

        hub = SessionHub()
        events: list[dict[str, Any]] = []

        class _FakeWs:
            async def send_json(self, data: Any, mode: str = "text") -> None:
                events.append(dict(data))

            async def close(self, code: int = 1000, reason: str | None = None) -> None:
                pass

        await hub.connect("conv-stream-1", _FakeWs())

        router = AIAccessRouter()
        router.register_strategy(
            ByokDirectStrategy(
                db_manager=db,
                credential_store=store,
                transport=httpx.MockTransport(llm_handler),
                stt_transport=httpx.MockTransport(stt_handler),
                resolve_dns=False,
            )
        )
        router.register_strategy(
            LocalAccessStrategy(
                db_manager=db,
                characters_dir=CHARACTERS_DIR,
                onnx_tts_cache={"miku_nakano": _FakeOnnxProvider()},  # type: ignore[dict-item]
            )
        )
        router.set_route(AICapability.TTS, AIAccessMode.LOCAL)

        orchestrator = ConversationOrchestrator(
            db_manager=db,
            ai_router=router,
            session_hub=hub,
            characters_dir=CHARACTERS_DIR,
            audio_store=EphemeralAudioStore(),
        )

        outcome = await orchestrator.handle_user_audio(
            "conv-stream-1",
            _fake_wav_bytes(),
            mime_type="audio/wav",
            duration_ms=900,
        )
        assert outcome.turn_outcome is not None
        assert tts_inputs == [
            "おかえりなさい！",
            "今日も一日お疲れさま。",
            "ゆっくり休んでね。",
        ]
        # ADR-003: Vietnamese subtitle never enters TTS
        assert all("Chào mừng" not in text for text in tts_inputs)

        chunk_events = [e for e in events if e["type"] == EventType.TTS_AUDIO_CHUNK.value]
        assert len(chunk_events) == 3
        assert [c["payload"]["chunk_index"] for c in chunk_events] == [0, 1, 2]
        assert [c["payload"]["total_chunks"] for c in chunk_events] == [3, 3, 3]
        assert [c["payload"]["is_final"] for c in chunk_events] == [False, False, True]
        assert chunk_events[0]["payload"]["tts_first_audio_ms"] >= 0

        tts_done = next(e for e in events if e["type"] == EventType.TTS_AUDIO_COMPLETED.value)
        assert tts_done["payload"]["total_chunks"] == 3
        assert tts_done["payload"]["tts_first_audio_ms"] >= 0
        assert tts_done["payload"]["tts_total_ms"] >= 0

        turn_done = next(e for e in events if e["type"] == EventType.TURN_COMPLETED.value)
        assert turn_done["payload"]["stt_latency_ms"] >= 0
        assert turn_done["payload"]["llm_latency_ms"] >= 0
        assert turn_done["payload"]["tts_first_audio_ms"] >= 0
        assert turn_done["payload"]["end_to_end_ms"] >= 0

    async def test_mid_stream_barge_in_cancels_remaining_tts_chunks(self, tmp_path: Path) -> None:
        db, store = await self._seed_db(tmp_path)
        tts_calls = 0
        hub = SessionHub()
        events: list[dict[str, Any]] = []
        turn_id = "turn-barge-mid-1"

        class _FakeWs:
            async def send_json(self, data: Any, mode: str = "text") -> None:
                events.append(dict(data))

            async def close(self, code: int = 1000, reason: str | None = None) -> None:
                pass

        await hub.connect("conv-barge-1", _FakeWs())

        def llm_handler(request: httpx.Request) -> httpx.Response:
            return _gemini_llm_response(
                "一文目ですよ！二文目も続きますよ！三文目もありますよ！",
            )

        class _BargeOnnxProvider:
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
                    # Simulate user interrupting right as chunk 0 completes
                    hub.cancel_active_turns("conv-barge-1", turn_id=turn_id)
                return _fake_wav_bytes()

        router = AIAccessRouter()
        router.register_strategy(
            ByokDirectStrategy(
                db_manager=db,
                credential_store=store,
                transport=httpx.MockTransport(llm_handler),
                resolve_dns=False,
            )
        )
        router.register_strategy(
            LocalAccessStrategy(
                db_manager=db,
                characters_dir=CHARACTERS_DIR,
                onnx_tts_cache={"miku_nakano": _BargeOnnxProvider()},  # type: ignore[dict-item]
            )
        )
        router.set_route(AICapability.TTS, AIAccessMode.LOCAL)

        orchestrator = ConversationOrchestrator(
            db_manager=db,
            ai_router=router,
            session_hub=hub,
            characters_dir=CHARACTERS_DIR,
            audio_store=EphemeralAudioStore(),
        )

        with pytest.raises(asyncio.CancelledError):
            await orchestrator.handle_user_text(
                "conv-barge-1",
                "話して",
                turn_id=turn_id,
            )

        # Must stop after chunk 0 without synthesizing sentence 2 or 3!
        assert tts_calls == 1
        assert not any(e["type"] == EventType.TTS_AUDIO_CHUNK.value for e in events)
        assert not any(e["type"] == EventType.TTS_AUDIO_COMPLETED.value for e in events)

    async def test_partial_tts_failure_keeps_chunk_index_contiguous(self, tmp_path: Path) -> None:
        db, store = await self._seed_db(tmp_path)
        tts_calls = 0
        hub = SessionHub()
        events: list[dict[str, Any]] = []

        class _FakeWs:
            async def send_json(self, data: Any, mode: str = "text") -> None:
                events.append(dict(data))

            async def close(self, code: int = 1000, reason: str | None = None) -> None:
                pass

        await hub.connect("conv-partial-1", _FakeWs())

        def llm_handler(request: httpx.Request) -> httpx.Response:
            return _gemini_llm_response("一文目は失敗します！二文目は成功しますよ！")

        from app.providers.tts_errors import TTSProviderError

        class _PartialFailOnnxProvider:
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
                    raise TTSProviderError("invalid_audio_output", "tts error")
                return _fake_wav_bytes()

        router = AIAccessRouter()
        router.register_strategy(
            ByokDirectStrategy(
                db_manager=db,
                credential_store=store,
                transport=httpx.MockTransport(llm_handler),
                resolve_dns=False,
            )
        )
        router.register_strategy(
            LocalAccessStrategy(
                db_manager=db,
                characters_dir=CHARACTERS_DIR,
                onnx_tts_cache={"miku_nakano": _PartialFailOnnxProvider()},  # type: ignore[dict-item]
            )
        )
        router.set_route(AICapability.TTS, AIAccessMode.LOCAL)

        orchestrator = ConversationOrchestrator(
            db_manager=db,
            ai_router=router,
            session_hub=hub,
            characters_dir=CHARACTERS_DIR,
            audio_store=EphemeralAudioStore(),
        )

        outcome = await orchestrator.handle_user_text("conv-partial-1", "テスト")
        assert outcome.audio_id is not None
        chunk_events = [e for e in events if e["type"] == EventType.TTS_AUDIO_CHUNK.value]
        assert len(chunk_events) == 1
        assert chunk_events[0]["payload"]["chunk_index"] == 0
        assert any(
            e["type"] == EventType.ERROR.value and e["payload"].get("non_fatal") is True
            for e in events
        )

    async def test_onnx_sbv2_syncs_first_clause_with_max_42_chars_by_default(
        self, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        db = DatabaseManager(db_path=str(tmp_path / "onnx_clause.db"))
        store = InMemoryCredentialStore()
        async with db.get_connection() as conn:
            await run_migrations(conn)
            repo = ProviderProfileRepository(conn)
            await repo.upsert(
                ProviderProfileRecord(
                    profile_id="llm_gemini_default",
                    capability=AICapability.LLM.value,
                    provider="gemini",
                    model_id="gemini-2.5-flash",
                    access_mode=AIAccessMode.BYOK_DIRECT.value,
                    credential_ref=build_byok_credential_ref("gemini", "llm_gemini_default"),
                    base_url=DEFAULT_GEMINI_BASE_URL,
                    status="configured",
                    disclosure_accepted=True,
                    extra_config_json={"llm_active": True},
                )
            )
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
                    extra_config_json={"tts_enabled": True, "character_id": "miku_nakano"},
                )
            )
        store.set(build_byok_credential_ref("gemini", "llm_gemini_default"), "AIza-fake-key-123456789")

        hub = SessionHub()
        events: list[dict[str, Any]] = []

        class _FakeWs:
            async def send_json(self, data: Any, mode: str = "text") -> None:
                events.append(dict(data))

            async def close(self, code: int = 1000, reason: str | None = None) -> None:
                pass

        await hub.connect("conv-onnx-clause-1", _FakeWs())

        # Sentence 1 is 28 chars with '…' and '、' (kept whole <= 42 chars for DeBERTa context).
        # Sentence 2 is > 42 chars so it still splits safely.
        def llm_handler(_request: httpx.Request) -> httpx.Response:
            return _gemini_llm_response(
                "えっと…そんなに見つめられると、ちょっと恥ずかしいかも！"
                "おはようございます、今日はとてもいい天気ですね、一緒に頑張りましょうね！",
            )

        synthesized_chunks: list[str] = []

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
                synthesized_chunks.append(text)
                return _fake_wav_bytes()

        router = AIAccessRouter()
        router.register_strategy(
            ByokDirectStrategy(
                db_manager=db,
                credential_store=store,
                transport=httpx.MockTransport(llm_handler),
                resolve_dns=False,
            )
        )
        router.register_strategy(
            LocalAccessStrategy(
                db_manager=db,
                characters_dir=CHARACTERS_DIR,
                onnx_tts_cache={"miku_nakano": _FakeOnnxProvider()},  # type: ignore[dict-item]
            )
        )
        router.set_route(AICapability.TTS, AIAccessMode.LOCAL)

        orchestrator = ConversationOrchestrator(
            db_manager=db,
            ai_router=router,
            session_hub=hub,
            characters_dir=CHARACTERS_DIR,
            audio_store=EphemeralAudioStore(),
        )

        outcome = await orchestrator.handle_user_text("conv-onnx-clause-1", "おはよう")
        assert outcome.audio_id is not None
        assert len(synthesized_chunks) >= 2
        assert synthesized_chunks[0] == "えっと…そんなに見つめられると、ちょっと恥ずかしいかも！"
        assert len(synthesized_chunks[0]) <= 42
        assert any(
            e["type"] == EventType.TTS_AUDIO_CHUNK.value and e["payload"].get("chunk_index") == 0
            for e in events
        )
