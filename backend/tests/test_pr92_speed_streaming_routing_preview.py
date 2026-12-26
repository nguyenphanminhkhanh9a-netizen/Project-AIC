"""PR #92 tests: streaming clause parser, SSE fallback, 2-lane routing, ONNX preview cache, DB migrate cache."""

from __future__ import annotations

import asyncio
import json
from collections.abc import AsyncIterator
from pathlib import Path
from typing import Any

import httpx
import numpy as np
import pytest
from fastapi.testclient import TestClient

from app.core.audio_store import EphemeralAudioStore
from app.core.config import settings
from app.core.credential_store import InMemoryCredentialStore
from app.core.session_hub import SessionHub
from app.domain.contracts import (
    AIAccessMode,
    AICapability,
    AIExecutionRequest,
    AIExecutionResult,
)
from app.main import create_app
from app.orchestrator.conversation_orchestrator import ConversationOrchestrator
from app.providers.byok_strategy import ByokDirectStrategy
from app.providers.gemini_llm import GeminiLLMProvider
from app.providers.llm_routing import resolve_llm_execution_plan
from app.providers.onnx_sbv2_tts import PhonemeFeatures
from app.providers.openai_compatible_llm import OpenAICompatibleLLMProvider
from app.providers.streaming_turn_parser import (
    IncrementalTurnClauseExtractor,
    active_first_clause_callback,
)
from app.storage.database import DatabaseManager
from app.storage.migrations import run_migrations
from app.storage.repositories import ProviderProfileRecord, ProviderProfileRepository

# ---------------------------------------------------------------------------
# 1. IncrementalTurnClauseExtractor
# ---------------------------------------------------------------------------


def test_streaming_extractor_chunked_escapes_and_split_think() -> None:
    emitted: list[tuple[str, str, float]] = []
    ext = IncrementalTurnClauseExtractor(lambda c, e, i: emitted.append((c, e, i)))

    chunks = [
        "<thi",
        "nk>internal plan</th",
        "ink>",
        '{"emo',
        'tion":"happy","inten',
        'sity":0.85,"reply_ja":"',
        "こんに",
        "ちは！",
        "\\u4eca\\u65e5",
        'もいい一日だね。","subtitle_vi":"Xin chào!"}',
    ]
    for ch in chunks:
        ext.feed(ch)

    assert len(emitted) == 1
    clause, emotion, intensity = emitted[0]
    assert emotion == "happy"
    assert intensity == pytest.approx(0.85)
    # Short greeting `こんにちは！` is 6 chars -> fires as soon as lookahead arrives
    assert clause == "こんにちは！"


def test_streaming_extractor_does_not_fire_if_emotion_after_reply() -> None:
    emitted: list[tuple[str, str, float]] = []
    ext = IncrementalTurnClauseExtractor(lambda c, e, i: emitted.append((c, e, i)))
    ext.feed('{"reply_ja":"今日はとてもいい天気ですね。明日も晴れるかな？","emotion":"happy","intensity":0.8}')
    assert emitted == []


def test_streaming_extractor_merges_short_interjection_with_next_sentence() -> None:
    emitted: list[tuple[str, str, float]] = []
    ext = IncrementalTurnClauseExtractor(lambda c, e, i: emitted.append((c, e, i)))
    ext.feed('{"emotion":"shy","intensity":0.7,"reply_ja":"うん。今日も頑張ろうね。次の話だよ。","subtitle_vi":"Ừm."}')
    assert len(emitted) == 1
    assert emitted[0][0] == "うん。今日も頑張ろうね。"
    assert emitted[0][1] == "shy"


def test_streaming_extractor_splits_long_clause_over_42_chars() -> None:
    emitted: list[tuple[str, str, float]] = []
    ext = IncrementalTurnClauseExtractor(lambda c, e, i: emitted.append((c, e, i)))
    long_ja = "今日はとても静かな夜で、窓の外には青い光が広がっていて、ずっとこうして話していたい気持ちなんだ"
    ext.feed(f'{{"emotion":"comforting","intensity":0.75,"reply_ja":"{long_ja}","subtitle_vi":"Đêm nay yên tĩnh."}}')
    assert len(emitted) == 1
    assert emitted[0][0].endswith("、")
    assert len(emitted[0][0]) <= 50


# ---------------------------------------------------------------------------
# 2. SSE Streaming + JSON Fallback on OpenAI-compatible & Gemini
# ---------------------------------------------------------------------------


class _SSEByteStream(httpx.AsyncByteStream):
    def __init__(self, lines: list[str]) -> None:
        self._data = [line.encode("utf-8") for line in lines]

    async def __aiter__(self) -> AsyncIterator[bytes]:
        for chunk in self._data:
            yield chunk


@pytest.mark.asyncio
async def test_openai_compatible_sse_streaming_ignores_reasoning_and_fires_early() -> None:
    sse_lines = [
        'data: {"choices":[{"delta":{"reasoning_content":"secret thoughts"}}]}\n\n',
        'data: {"choices":[{"delta":{"content":"{\\"emotion\\":\\"happy\\",\\"intensity\\":0.8,\\"reply_ja\\":\\""}}]}\n\n',
        'data: {"choices":[{"delta":{"content":"お疲れさまです！今日も"}}]}\n\n',
        'data: {"choices":[{"delta":{"content":"ゆっくり休もうね。\\",\\"subtitle_vi\\":\\"Bạn vất vả rồi!\\"}"}}]}\n\n',
        'data: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\n',
        "data: [DONE]\n\n",
    ]
    captured_body: dict[str, Any] = {}

    def handler(request: httpx.Request) -> httpx.Response:
        captured_body.update(json.loads(request.content.decode("utf-8")))
        return httpx.Response(
            200,
            headers={"content-type": "text/event-stream"},
            stream=_SSEByteStream(sse_lines),
        )

    emitted: list[tuple[str, str, float]] = []
    provider = OpenAICompatibleLLMProvider(
        provider_id="groq",
        api_key="gsk_test_123",
        model_id="llama-3.3-70b-versatile",
        base_url="https://api.groq.com/openai/v1",
        transport=httpx.MockTransport(handler),
    )
    turn = await provider.generate_turn(
        prompt="chào miku",
        on_first_clause=lambda c, e, i: emitted.append((c, e, i)),
    )
    assert captured_body["stream"] is True
    assert turn.emotion.label == "happy"
    assert turn.subtitle_translations["vi-VN"] == "Bạn vất vả rồi!"
    assert emitted == [("お疲れさまです！", "happy", 0.8)]


@pytest.mark.asyncio
async def test_gemini_sse_streaming_skips_thought_parts_and_supports_thinking_budget() -> None:
    sse_lines = [
        'data: {"candidates":[{"content":{"parts":[{"thought":true,"text":"{\\"emotion\\":\\"sad\\"}"}]}}]}\n\n',
        'data: {"candidates":[{"content":{"parts":[{"text":"{\\"emotion\\":\\"comforting\\",\\"intensity\\":0.9,\\"reply_ja\\":\\"大丈夫だよ！ずっとそばにいるからね。\\",\\"subtitle_vi\\":\\"Không sao đâu!\\"}"}]}}]}\n\n',
    ]
    captured: dict[str, Any] = {}

    def handler(request: httpx.Request) -> httpx.Response:
        captured["url"] = str(request.url)
        captured["body"] = json.loads(request.content.decode("utf-8"))
        return httpx.Response(
            200,
            headers={"content-type": "text/event-stream"},
            stream=_SSEByteStream(sse_lines),
        )

    emitted: list[tuple[str, str, float]] = []
    provider = GeminiLLMProvider(
        api_key="AIzaFakeTest",
        model_id="gemini-2.5-flash",
        transport=httpx.MockTransport(handler),
    )
    turn = await provider.generate_turn(
        prompt="mình buồn quá",
        on_first_clause=lambda c, e, i: emitted.append((c, e, i)),
        thinking_budget=1024,
    )
    assert "streamGenerateContent?alt=sse" in captured["url"]
    assert captured["body"]["generationConfig"]["thinkingConfig"] == {"thinkingBudget": 1024}
    assert captured["body"]["generationConfig"]["responseSchema"]["propertyOrdering"][0] == "emotion"
    assert turn.emotion.label == "comforting"
    assert emitted == [("大丈夫だよ！", "comforting", 0.9)]


# ---------------------------------------------------------------------------
# 3. 2-Lane LLM Routing (`auto` / `fast` / `deep`) & model_not_found fallback
# ---------------------------------------------------------------------------


def test_resolve_llm_execution_plan_auto_fast_deep_and_backward_compat() -> None:
    # Existing DB storing reasoning model openai/gpt-oss-120b with default auto
    casual = resolve_llm_execution_plan(
        provider="groq",
        model_id="openai/gpt-oss-120b",
        extra_config={},
        prompt="chào miku",
    )
    assert casual.lane == "fast"
    assert casual.effective_model_id == "llama-3.3-70b-versatile"

    sad = resolve_llm_execution_plan(
        provider="groq",
        model_id="llama-3.3-70b-versatile",
        extra_config={"response_mode": "auto"},
        prompt="hôm nay mình buồn quá",
    )
    assert sad.lane == "deep"
    assert sad.effective_model_id == "openai/gpt-oss-120b"

    code = resolve_llm_execution_plan(
        provider="groq",
        model_id="llama-3.3-70b-versatile",
        extra_config={"response_mode": "auto"},
        prompt="viết hàm python sort",
    )
    assert code.lane == "deep"
    assert code.effective_model_id == "openai/gpt-oss-120b"

    forced_fast = resolve_llm_execution_plan(
        provider="groq",
        model_id="openai/gpt-oss-120b",
        extra_config={"response_mode": "fast"},
        prompt="viết hàm python sort",
    )
    assert forced_fast.lane == "fast"
    assert forced_fast.effective_model_id == "llama-3.3-70b-versatile"

    gem_fast = resolve_llm_execution_plan(
        provider="gemini",
        model_id="gemini-2.5-flash",
        extra_config={"response_mode": "auto"},
        prompt="chào em",
    )
    assert gem_fast.lane == "fast"
    assert gem_fast.thinking_budget == 0

    gem_deep = resolve_llm_execution_plan(
        provider="gemini",
        model_id="gemini-2.5-flash",
        extra_config={"response_mode": "deep"},
        prompt="chào em",
    )
    assert gem_deep.lane == "deep"
    assert gem_deep.thinking_budget == 1024


@pytest.mark.asyncio
async def test_byok_strategy_falls_back_on_secondary_model_not_found(tmp_path: Path) -> None:
    db = DatabaseManager(str(tmp_path / "fallback.db"))
    async with db.get_connection() as conn:
        await run_migrations(conn)
        repo = ProviderProfileRepository(conn)
        await repo.upsert(
            ProviderProfileRecord(
                profile_id="llm_groq_default",
                capability="llm",
                provider="groq",
                model_id="llama-3.3-70b-versatile",
                access_mode="byok_direct",
                credential_ref="byok:groq:llm_groq_default",
                base_url="https://api.groq.com/openai/v1",
                status="configured",
                disclosure_accepted=True,
                extra_config_json={
                    "llm_active": True,
                    "response_mode": "auto",
                    "deep_model_id": "nonexistent/deep-model",
                },
            )
        )
    store = InMemoryCredentialStore()
    store.set("byok:groq:llm_groq_default", "gsk_test_key")

    requested_models: list[str] = []

    def handler(request: httpx.Request) -> httpx.Response:
        body = json.loads(request.content.decode("utf-8"))
        requested_models.append(body["model"])
        if body["model"] == "nonexistent/deep-model":
            return httpx.Response(404, json={"error": {"message": "not found"}})
        return httpx.Response(
            200,
            json={
                "choices": [
                    {
                        "finish_reason": "stop",
                        "message": {
                            "content": json.dumps(
                                {
                                    "emotion": "comforting",
                                    "intensity": 0.8,
                                    "reply_ja": "大丈夫だよ。",
                                    "subtitle_vi": "Không sao đâu.",
                                }
                            )
                        },
                    }
                ]
            },
        )

    strategy = ByokDirectStrategy(
        db_manager=db,
        credential_store=store,
        transport=httpx.MockTransport(handler),
        resolve_dns=False,
    )
    res = await strategy.execute(
        AIExecutionRequest(
            capability=AICapability.LLM,
            action="generate_turn",
            payload={"prompt": "mình đang buồn lắm"},
        )
    )
    assert res.success is True
    assert requested_models == ["nonexistent/deep-model", "llama-3.3-70b-versatile"]
    assert res.data["model_id"] == "llama-3.3-70b-versatile"


# ---------------------------------------------------------------------------
# 4. Orchestrator speculative early TTS reuse & mismatch discard
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_orchestrator_reuses_early_speculative_tts_chunk_zero(tmp_path: Path) -> None:
    db = DatabaseManager(str(tmp_path / "orch.db"))
    async with db.get_connection() as conn:
        await run_migrations(conn)
        repo = ProviderProfileRepository(conn)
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
                extra_config_json={"tts_enabled": True, "character_id": "miku_nakano"},
            )
        )

    events_order: list[str] = []
    tts_texts: list[str] = []

    class _FakeRouter:
        async def execute(self, request: AIExecutionRequest) -> AIExecutionResult:
            if request.capability == AICapability.LLM:
                events_order.append("llm_start")
                cb = active_first_clause_callback.get()
                assert cb is not None
                cb("お疲れさまです！", "happy", 0.8)
                await asyncio.sleep(0.05)
                events_order.append("llm_end")
                return AIExecutionResult(
                    capability=AICapability.LLM,
                    success=True,
                    data={
                        "assistant_turn": {
                            "text": "お疲れさまです！今日も頑張ったね。",
                            "output_language": "ja-JP",
                            "subtitle_translations": {"vi-VN": "Bạn vất vả rồi!"},
                            "emotion": {"label": "happy", "intensity": 0.8},
                        },
                        "llm_lane": "fast",
                        "model_id": "llama-3.3-70b-versatile",
                    },
                    route_used=AIAccessMode.BYOK_DIRECT,
                )
            # TTS
            text = str(request.payload["text"])
            events_order.append(f"tts_start:{text}")
            tts_texts.append(text)
            await asyncio.sleep(0.01)
            return AIExecutionResult(
                capability=AICapability.TTS,
                success=True,
                data={"audio_bytes_b64": "UklGRg==", "mime_type": "audio/wav"},
                route_used=AIAccessMode.LOCAL,
            )

    chars_dir = Path(__file__).resolve().parents[1] / "app" / "resources" / "characters"
    hub = SessionHub()
    audio_store = EphemeralAudioStore()
    orch = ConversationOrchestrator(
        db_manager=db,
        ai_router=_FakeRouter(),  # type: ignore[arg-type]
        session_hub=hub,
        characters_dir=chars_dir,
        audio_store=audio_store,
    )
    outcome = await orch.handle_user_text("conv-early", "chào em", character_id="miku_nakano")
    assert outcome.audio_id is not None
    # TTS chunk 0 started BEFORE LLM ended, and was NOT synthesized twice!
    assert events_order.index("tts_start:お疲れさまです！") < events_order.index("llm_end")
    assert tts_texts == ["お疲れさまです！", "今日も頑張ったね。"]


# ---------------------------------------------------------------------------
# 5. Instant ONNX Preview warm session reuse, LRU hit & non-mutating soul flag
# ---------------------------------------------------------------------------


def test_preview_onnx_reuses_warm_session_caches_lru_and_preserves_soul_flag(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    char_dir = tmp_path / "characters" / "miku_nakano" / "voice"
    char_dir.mkdir(parents=True)
    (char_dir / "voice.onnx").write_bytes(b"fake-onnx")
    (char_dir / "config.json").write_text(
        json.dumps({"sampling_rate": 44100, "style2id": {"Neutral": 0}}),
        encoding="utf-8",
    )
    np.save(char_dir / "style_vectors.npy", np.zeros((1, 256), dtype=np.float32))

    session_loads = 0
    session_runs = 0

    class _FakeSession:
        def get_inputs(self) -> list[Any]:
            return []

        def run(self, _names: Any, _feeds: dict[str, Any]) -> list[np.ndarray]:
            nonlocal session_runs
            session_runs += 1
            return [np.zeros((1, 2205), dtype=np.float32)]

    def _factory(_path: Path) -> _FakeSession:
        nonlocal session_loads
        session_loads += 1
        return _FakeSession()

    class _FakePhonemizer:
        def phonemize(self, _text: str, _s2i: dict[str, int]) -> PhonemeFeatures:
            return PhonemeFeatures(
                phones=np.array([[1, 2, 3]], dtype=np.int64),
                tones=np.array([[0, 0, 0]], dtype=np.int64),
                word2ph=np.ones((1, 3), dtype=np.int64),
                language_ids=np.zeros((1, 3), dtype=np.int64),
            )

    test_app = create_app()
    test_app.state.db_manager = DatabaseManager(str(tmp_path / "preview.db"))
    test_app.state.auto_warmup_onnx_on_boot = False
    test_app.state.characters_dir = tmp_path / "characters"
    test_app.state.onnx_session_factory = _factory
    test_app.state.onnx_phonemizer = _FakePhonemizer()
    monkeypatch.setattr(settings, "session_token", "preview-tok")
    monkeypatch.setattr(settings, "custom_characters_dir", str(tmp_path / "custom_chars"))

    headers = {"X-AIC-Session-Token": "preview-tok"}
    body = {
        "character_id": "miku_nakano",
        "text": "こんにちは！",
        "emotion": "neutral",
        "intensity": 0.5,
        "soul_engine_enabled": True,
    }

    with TestClient(test_app) as client:
        r1 = client.post("/api/v1/providers/tts/onnx/preview", headers=headers, json=body)
        assert r1.status_code == 200
        assert session_loads == 1
        assert session_runs == 1

        # Exact same preview -> LRU WAV cache hit (no extra session load, no extra run!)
        r2 = client.post("/api/v1/providers/tts/onnx/preview", headers=headers, json=body)
        assert r2.status_code == 200
        assert r2.content == r1.content
        assert session_loads == 1
        assert session_runs == 1

        # Preview with soul_engine_enabled=False does NOT mutate live cached provider flag
        live_provider = test_app.state.onnx_tts_cache["miku_nakano"]
        assert live_provider._soul_engine_enabled is True
        r3 = client.post(
            "/api/v1/providers/tts/onnx/preview",
            headers=headers,
            json={**body, "soul_engine_enabled": False},
        )
        assert r3.status_code == 200
        assert session_loads == 1
        assert session_runs == 2
        assert live_provider._soul_engine_enabled is True


# ---------------------------------------------------------------------------
# 6. DatabaseManager.ensure_migrated skips repeated migration checks
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_database_manager_ensure_migrated_skips_repeat_on_file_db(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    calls = 0
    real_run = run_migrations

    async def _counted(conn: Any) -> int:
        nonlocal calls
        calls += 1
        return await real_run(conn)

    import app.storage.database as db_mod

    monkeypatch.setattr(db_mod, "run_migrations", _counted)

    file_db = DatabaseManager(str(tmp_path / "cached.db"))
    async with file_db.get_connection() as conn:
        await file_db.ensure_migrated(conn)
    async with file_db.get_connection() as conn:
        await file_db.ensure_migrated(conn)
    assert calls == 1

    # Write a real record and close connection to trigger WAL auto-checkpoint
    async with file_db.get_connection() as conn:
        await conn.execute(
            "INSERT OR REPLACE INTO app_settings (key, value, updated_at) VALUES (?, ?, ?)",
            ("pr92_wal_check", '{"ok":true}', "2026-12-25T00:00:00Z"),
        )
        await conn.commit()
    async with file_db.get_connection() as conn:
        await file_db.ensure_migrated(conn)
    assert calls == 1

    mem_db = DatabaseManager(":memory:")
    async with mem_db.get_connection() as conn:
        await mem_db.ensure_migrated(conn)
        await mem_db.ensure_migrated(conn)
    assert calls == 3


# ---------------------------------------------------------------------------
# 7. Round 2 regression tests: surrogate pairs, SSE 503 retry, DeBERTa cache
# ---------------------------------------------------------------------------


def test_streaming_extractor_decodes_split_utf16_surrogate_pair() -> None:
    emitted: list[tuple[str, str, float]] = []
    ext = IncrementalTurnClauseExtractor(lambda c, e, i: emitted.append((c, e, i)))

    payload = (
        '{"emotion":"happy","intensity":0.85,'
        '"reply_ja":"嬉しいよ\\uD83D\\uDE0A！",'
        '"subtitle_vi":"Vui lắm!"}'
    )
    split_at = payload.index("\\uDE0A")
    ext.feed(payload[:split_at])
    ext.feed(payload[split_at:])

    expected_text = json.loads(payload)["reply_ja"]
    assert expected_text == "嬉しいよ😊！"
    assert len(emitted) == 1
    clause, emotion, intensity = emitted[0]
    assert clause == expected_text
    assert "\U0001f60a" in clause
    assert not any(0xD800 <= ord(ch) <= 0xDFFF for ch in clause)
    assert emotion == "happy"
    assert intensity == pytest.approx(0.85)


@pytest.mark.asyncio
async def test_openai_compatible_sse_retries_transient_503_once() -> None:
    attempts = 0
    emitted: list[tuple[str, str, float]] = []

    class _StreamBody(httpx.AsyncByteStream):
        def __init__(self, lines: list[str]) -> None:
            self._lines = lines

        async def __aiter__(self) -> AsyncIterator[bytes]:
            for line in self._lines:
                yield line.encode("utf-8")

    def handler(request: httpx.Request) -> httpx.Response:
        nonlocal attempts
        attempts += 1
        if attempts == 1:
            return httpx.Response(503, json={"error": {"message": "busy"}})
        chunk = json.dumps(
            {
                "choices": [
                    {
                        "delta": {
                            "content": (
                                '{"emotion":"happy","intensity":0.8,'
                                '"reply_ja":"大丈夫だよ！今日もよろしくね。",'
                                '"subtitle_vi":"Ổn mà!"}'
                            )
                        },
                        "finish_reason": "stop",
                    }
                ]
            },
            ensure_ascii=False,
        )
        return httpx.Response(
            200,
            headers={"content-type": "text/event-stream"},
            stream=_StreamBody([f"data: {chunk}\n\n", "data: [DONE]\n\n"]),
        )

    provider = OpenAICompatibleLLMProvider(
        provider_id="groq",
        base_url="https://api.groq.com/openai/v1",
        api_key="gsk_test_retry",
        model_id="llama-3.3-70b-versatile",
        transport=httpx.MockTransport(handler),
    )
    turn = await provider.generate_turn(
        prompt="chào em",
        on_first_clause=lambda c, e, i: emitted.append((c, e, i)),
    )
    assert attempts == 2
    assert turn.emotion.label == "happy"
    assert len(emitted) == 1
    assert emitted[0][0] == "大丈夫だよ！"


@pytest.mark.asyncio
async def test_gemini_sse_retries_transient_503_once() -> None:
    attempts = 0
    emitted: list[tuple[str, str, float]] = []

    class _StreamBody(httpx.AsyncByteStream):
        def __init__(self, lines: list[str]) -> None:
            self._lines = lines

        async def __aiter__(self) -> AsyncIterator[bytes]:
            for line in self._lines:
                yield line.encode("utf-8")

    def handler(request: httpx.Request) -> httpx.Response:
        nonlocal attempts
        attempts += 1
        if attempts == 1:
            return httpx.Response(503, json={"error": {"message": "unavailable"}})
        chunk = json.dumps(
            {
                "candidates": [
                    {
                        "content": {
                            "parts": [
                                {
                                    "text": (
                                        '{"emotion":"comforting","intensity":0.9,'
                                        '"reply_ja":"大丈夫だよ！いつでも話してね。",'
                                        '"subtitle_vi":"Ổn mà!"}'
                                    )
                                }
                            ]
                        }
                    }
                ]
            },
            ensure_ascii=False,
        )
        return httpx.Response(
            200,
            headers={"content-type": "text/event-stream"},
            stream=_StreamBody([f"data: {chunk}\n\n", "data: [DONE]\n\n"]),
        )

    provider = GeminiLLMProvider(
        api_key="AIzaFakeRetry",
        model_id="gemini-2.5-flash",
        transport=httpx.MockTransport(handler),
    )
    turn = await provider.generate_turn(
        prompt="mình buồn quá",
        on_first_clause=lambda c, e, i: emitted.append((c, e, i)),
    )
    assert attempts == 2
    assert turn.emotion.label == "comforting"
    assert len(emitted) == 1
    assert emitted[0][0] == "大丈夫だよ！"


def test_onnx_preview_invalidates_wav_cache_when_deberta_appears_and_protects_live_bert(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from app.providers.onnx_jp_bert import (
        DEBERTA_ONNX_MODEL_FILENAME,
        DEBERTA_ONNX_VOCAB_FILENAME,
        OnnxJapaneseDebertaEngine,
    )

    pack_dir = tmp_path / "characters" / "miku_nakano" / "voice"
    pack_dir.mkdir(parents=True)
    (pack_dir / "voice.onnx").write_bytes(b"fake-onnx")
    (pack_dir / "config.json").write_text(
        json.dumps({"sampling_rate": 44100, "style2id": {"Neutral": 0}}),
        encoding="utf-8",
    )
    np.save(pack_dir / "style_vectors.npy", np.zeros((1, 256), dtype=np.float32))

    managed_bert = tmp_path / "managed_bert"
    dir_a = tmp_path / "bert_a"
    dir_b = tmp_path / "bert_b"
    for d in (dir_a, dir_b):
        d.mkdir(parents=True)
        (d / DEBERTA_ONNX_MODEL_FILENAME).write_bytes(b"fake-bert-model")
        (d / DEBERTA_ONNX_VOCAB_FILENAME).write_text("[PAD]\n[UNK]\n[CLS]\n[SEP]\nあ\n", encoding="utf-8")

    session_runs = 0

    class _FakeSession:
        def get_inputs(self) -> list[Any]:
            return []

        def run(self, _outputs: Any, _feeds: dict[str, Any]) -> list[np.ndarray]:
            nonlocal session_runs
            session_runs += 1
            return [np.zeros((1, 2205), dtype=np.float32)]

    class _FakePhonemizer:
        def phonemize(self, _text: str, _s2i: dict[str, int]) -> PhonemeFeatures:
            return PhonemeFeatures(
                phones=np.array([[1, 2, 3]], dtype=np.int64),
                tones=np.array([[0, 0, 0]], dtype=np.int64),
                word2ph=np.ones((1, 3), dtype=np.int64),
                language_ids=np.zeros((1, 3), dtype=np.int64),
            )

    class _FakeBertSession:
        def get_inputs(self) -> list[Any]:
            return []

        def run(self, _outputs: Any, feeds: dict[str, Any]) -> list[np.ndarray]:
            return [np.ones((1, int(feeds["input_ids"].shape[1]), 1024), dtype=np.float32)]

    test_app = create_app()
    test_app.state.db_manager = DatabaseManager(str(tmp_path / "preview_bert.db"))
    test_app.state.auto_warmup_onnx_on_boot = False
    test_app.state.characters_dir = tmp_path / "characters"
    test_app.state.onnx_session_factory = lambda _p: _FakeSession()
    test_app.state.onnx_phonemizer = _FakePhonemizer()
    def _bert_factory(_path: Path, _providers: list[str]) -> Any:
        return _FakeBertSession()

    test_app.state.onnx_bert_engine = OnnxJapaneseDebertaEngine(
        managed_dir=managed_bert,
        session_factory=_bert_factory,
    )
    monkeypatch.setattr(settings, "session_token", "preview-bert-tok")
    monkeypatch.setattr(settings, "custom_characters_dir", str(tmp_path / "custom_chars"))
    monkeypatch.setattr(
        "app.api.v1.providers.default_managed_deberta_dir",
        lambda: managed_bert,
    )

    headers = {"X-AIC-Session-Token": "preview-bert-tok"}
    base_body = {
        "character_id": "miku_nakano",
        "text": "こんにちは！",
        "emotion": "neutral",
        "intensity": 0.5,
        "soul_engine_enabled": True,
    }

    with TestClient(test_app) as client:
        # 1. Preview BEFORE DeBERTa exists in managed dir
        r1 = client.post("/api/v1/providers/tts/onnx/preview", headers=headers, json=base_body)
        assert r1.status_code == 200
        assert session_runs == 1

        # 2. DeBERTa model files appear -> cache miss, re-synthesizes!
        managed_bert.mkdir(parents=True, exist_ok=True)
        (managed_bert / DEBERTA_ONNX_MODEL_FILENAME).write_bytes(b"new-bert-model")
        (managed_bert / DEBERTA_ONNX_VOCAB_FILENAME).write_text(
            "[PAD]\n[UNK]\n[CLS]\n[SEP]\nあ\n", encoding="utf-8"
        )
        r2 = client.post("/api/v1/providers/tts/onnx/preview", headers=headers, json=base_body)
        assert r2.status_code == 200
        assert session_runs == 2

        # 3. Preview with dir_b while live_bert is loaded with dir_a does NOT unload live_bert
        live_bert: OnnxJapaneseDebertaEngine = test_app.state.onnx_bert_engine
        live_bert.configure_dir(external_dir=str(dir_a), managed_dir=managed_bert)
        live_bert._session = _FakeBertSession()
        live_bert._loaded_dir = dir_a.resolve()
        assert live_bert.is_loaded is True

        r3 = client.post(
            "/api/v1/providers/tts/onnx/preview",
            headers=headers,
            json={**base_body, "bert_model_dir": str(dir_b)},
        )
        assert r3.status_code == 200
        assert live_bert.is_loaded is True
        assert live_bert._loaded_dir == dir_a.resolve()


# ---------------------------------------------------------------------------
# 8. Round 3 real-world fixes: default phonemizer reuse, math G2P, long split
# ---------------------------------------------------------------------------


def test_onnx_preview_reuses_warm_live_session_when_default_phonemizer_is_none(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from app.providers.onnx_sbv2_tts import OpenJTalkPhonemizer

    pack_dir = tmp_path / "characters" / "miku_nakano" / "voice"
    pack_dir.mkdir(parents=True)
    (pack_dir / "voice.onnx").write_bytes(b"fake-onnx")
    (pack_dir / "config.json").write_text(
        json.dumps({"sampling_rate": 44100, "style2id": {"Neutral": 0}}),
        encoding="utf-8",
    )
    np.save(pack_dir / "style_vectors.npy", np.zeros((1, 256), dtype=np.float32))

    session_loads = 0
    session_runs = 0

    class _FakeSession:
        def get_inputs(self) -> list[Any]:
            return []

        def run(self, _outputs: Any, _feeds: dict[str, Any]) -> list[np.ndarray]:
            nonlocal session_runs
            session_runs += 1
            return [np.zeros((1, 2205), dtype=np.float32)]

    def _factory(_path: Path) -> _FakeSession:
        nonlocal session_loads
        session_loads += 1
        return _FakeSession()

    def _fake_phonemize(
        self: OpenJTalkPhonemizer,
        _text: str,
        _s2i: dict[str, int],
        *,
        add_blank: bool = True,
    ) -> PhonemeFeatures:
        return PhonemeFeatures(
            phones=np.array([[1, 2, 3]], dtype=np.int64),
            tones=np.array([[0, 0, 0]], dtype=np.int64),
            word2ph=np.ones((1, 3), dtype=np.int64),
            language_ids=np.zeros((1, 3), dtype=np.int64),
        )

    monkeypatch.setattr(OpenJTalkPhonemizer, "phonemize", _fake_phonemize)

    test_app = create_app()
    test_app.state.db_manager = DatabaseManager(str(tmp_path / "default_phonemizer.db"))
    test_app.state.auto_warmup_onnx_on_boot = False
    test_app.state.characters_dir = tmp_path / "characters"
    test_app.state.onnx_session_factory = _factory
    test_app.state.onnx_phonemizer = None  # Production default!
    monkeypatch.setattr(settings, "session_token", "real-phonemizer-tok")
    monkeypatch.setattr(settings, "custom_characters_dir", str(tmp_path / "custom_chars"))

    headers = {"X-AIC-Session-Token": "real-phonemizer-tok"}
    with TestClient(test_app) as client:
        r1 = client.post(
            "/api/v1/providers/tts/onnx/preview",
            headers=headers,
            json={
                "character_id": "miku_nakano",
                "text": "こんにちは！",
                "emotion": "neutral",
                "intensity": 0.5,
                "soul_engine_enabled": False,
            },
        )
        assert r1.status_code == 200
        assert session_loads == 1
        assert session_runs == 1

        # Change emotion (WAV cache miss) -> MUST still reuse warm live session!
        r2 = client.post(
            "/api/v1/providers/tts/onnx/preview",
            headers=headers,
            json={
                "character_id": "miku_nakano",
                "text": "こんにちは！",
                "emotion": "happy",
                "intensity": 0.8,
                "soul_engine_enabled": False,
            },
        )
        assert r2.status_code == 200
        assert session_loads == 1
        assert session_runs == 2


def test_math_expression_g2p_and_english_song_preservation() -> None:
    import re

    from app.providers.onnx_jp_g2p import (
        PUNCTUATION_SET,
        g2p_jp_sbv2,
        normalize_math_expressions_for_jp,
    )

    sample = "一次方程式 ax＋b＝0 で、係数 a が 0 で b が 0 でないとき"
    converted = normalize_math_expressions_for_jp(sample)
    for token in ("エー", "エックス", "プラス", "ビー", "イコール"):
        assert token in converted, converted
    assert not re.search(r"[A-Za-z]", converted), converted
    assert "アクスブ" not in converted

    # Song titles and proper names must stay untouched
    song = "「Under your spell」を流すね！"
    assert normalize_math_expressions_for_jp(song) == song
    assert normalize_math_expressions_for_jp("Mikuだよ！") == "Mikuだよ！"

    def _hira_to_kata(text: str) -> str:
        return "".join(
            chr(ord(ch) + 0x60) if 0x3041 <= ord(ch) <= 0x3096 else ch
            for ch in text
        )

    class _FakeOpenJTalk:
        def run_frontend(self, text: str) -> list[dict[str, str]]:
            tokens = re.findall(r"[!?,.']+|[^\s!?,.']+", text)
            return [
                {
                    "string": tok,
                    "pron": tok if set(tok).issubset(PUNCTUATION_SET) else _hira_to_kata(tok),
                }
                for tok in tokens
            ]

        def make_label(self, parsed: list[dict[str, str]]) -> list[str]:
            labels = ["sil"]
            for part in parsed:
                for ch in part["pron"]:
                    if ch in ("ア", "イ", "ウ", "エ", "オ"):
                        labels.append("x^x-a+x=x/A:0+1+1/F:2_0")
            labels.append("sil")
            return labels

    clean_text, phones, tones, word2ph = g2p_jp_sbv2(sample, _FakeOpenJTalk())
    assert "エー" in clean_text
    assert "エックス" in clean_text
    assert "プラス" in clean_text
    assert "ビー" in clean_text
    assert "イコール" in clean_text
    assert "アクスブ" not in clean_text
    assert not re.search(r"[A-Za-z]", clean_text)
    assert len(phones) == len(tones) == sum(word2ph)
    assert len(word2ph) == len(clean_text) + 2


def test_split_japanese_sentences_max_chunk_chars_splits_long_second_chunk() -> None:
    from app.orchestrator.sentence_splitter import split_japanese_sentences

    chunk0 = "まずは基本を確認しようね！"
    long_chunk1 = (
        "一次方程式の解き方はまず左辺に文字の項をすべて集めて、"
        "次に右辺に定数項をまとめて移項してから、"
        "最後に係数で両辺を丁寧に割るのがコツだよ。"
    )
    assert len(long_chunk1) > 52
    text = f"{chunk0}{long_chunk1}"

    without_cap = split_japanese_sentences(text, first_clause_max_chars=42)
    with_cap = split_japanese_sentences(
        text,
        first_clause_max_chars=42,
        max_chunk_chars=52,
    )

    assert with_cap[0] == without_cap[0] == chunk0
    assert len(with_cap) > len(without_cap)
    for part in with_cap[1:]:
        assert len(part) <= 52, part
