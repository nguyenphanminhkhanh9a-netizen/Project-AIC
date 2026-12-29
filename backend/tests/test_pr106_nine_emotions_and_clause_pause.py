"""Tests for PR #106: 9/9 emotions unlocked end-to-end and mid-sentence clause pause."""

from __future__ import annotations

import base64
import json
from pathlib import Path
from typing import Any

import httpx
import pytest

from app.core.audio_store import EphemeralAudioStore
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
from app.domain.events import EventEnvelope, EventType
from app.domain.songbook import MusicAction, SongbookSettings, SongEntry, parse_music_action
from app.orchestrator.conversation_orchestrator import ConversationOrchestrator
from app.orchestrator.sentence_splitter import (
    is_mid_sentence_pause_chunk,
    split_japanese_sentences,
)
from app.orchestrator.songbook_director import SongbookDirector, SongbookPreTurnContext
from app.orchestrator.visual_engine import KNOWN_EMOTIONS
from app.providers.gemini_llm import (
    ALLOWED_EMOTIONS,
    GeminiLLMProvider,
    _normalize_emotion,
)
from app.providers.openai_compatible_llm import (
    OpenAICompatibleLLMProvider,
    _recover_partial_or_plain_turn,
    parse_openai_compatible_json,
)
from app.providers.streaming_turn_parser import IncrementalTurnClauseExtractor
from app.storage.database import DatabaseManager
from app.storage.migrations import run_migrations
from app.storage.repositories import (
    CharacterRecord,
    CharacterRepository,
    ConversationRecord,
    ConversationRepository,
    ProviderProfileRecord,
    ProviderProfileRepository,
)

EXPECTED_NINE_EMOTIONS: frozenset[str] = frozenset(
    {
        "neutral",
        "happy",
        "shy",
        "pout",
        "comforting",
        "sad",
        "surprised",
        "thinking",
        "angry",
    }
)


def _fake_wav_bytes() -> bytes:
    return (
        b"RIFF$\x00\x00\x00WAVEfmt \x10\x00\x00\x00"
        b"\x01\x00\x01\x00\x80>\x00\x00\x00}\x00\x00\x02\x00\x10\x00data\x00\x00\x00\x00"
    )


def _repo_characters_dir() -> Path:
    return Path(__file__).resolve().parents[1] / "app" / "resources" / "characters"


def _make_turn(
    *,
    emotion: str,
    text: str = "大丈夫、そばにいるよ。",
    subtitle_vi: str = "Không sao đâu, em ở ngay đây.",
    music_action: MusicAction | None = None,
) -> AssistantTurn:
    return AssistantTurn(
        text=text,
        output_language="ja-JP",
        subtitle_translations={"vi-VN": subtitle_vi},
        emotion=EmotionState(label=emotion, intensity=0.75),
        scene="default",
        animation="speaking",
        effects=[],
        music_action=music_action,
    )


def _make_song(song_id: str, mood: str, title: str) -> SongEntry:
    return SongEntry(
        id=song_id,
        title=title,
        artist="Artist",
        mood=mood,  # type: ignore[arg-type]
        duration_s=180.0,
        source="local_dir",
        file_name=f"{song_id}.mp3",
    )


def test_allowed_emotions_matches_known_nine_emotions() -> None:
    assert ALLOWED_EMOTIONS == EXPECTED_NINE_EMOTIONS
    assert ALLOWED_EMOTIONS == KNOWN_EMOTIONS
    assert len(ALLOWED_EMOTIONS) == 9


@pytest.mark.parametrize("bad_emotion", ["UNKNOWN_MOOD", "calm", "assets/evil.png", None, 123])
def test_normalize_emotion_rejects_unknown_values_to_neutral(bad_emotion: Any) -> None:
    assert _normalize_emotion(bad_emotion) == "neutral"


@pytest.mark.asyncio
@pytest.mark.parametrize("emotion", ["sad", "surprised", "thinking", "angry"])
async def test_gemini_preserves_extended_emotions_and_exposes_nine_in_schema(
    emotion: str,
) -> None:
    captured_body: dict[str, Any] = {}

    def handler(request: httpx.Request) -> httpx.Response:
        captured_body.update(json.loads(request.content.decode("utf-8")))
        return httpx.Response(
            200,
            json={
                "candidates": [
                    {
                        "content": {
                            "parts": [
                                {
                                    "text": json.dumps(
                                        {
                                            "emotion": emotion,
                                            "intensity": 0.7,
                                            "reply_ja": "うん、わかったよ。",
                                            "subtitle_vi": "Ừm, em hiểu rồi.",
                                        },
                                        ensure_ascii=False,
                                    )
                                }
                            ]
                        }
                    }
                ]
            },
        )

    provider = GeminiLLMProvider(
        api_key="AIzaSyFakeKeyForPr106TestsOnly",
        model_id="gemini-2.5-flash",
        transport=httpx.MockTransport(handler),
    )
    turn = await provider.generate_turn("Hello")
    enum_vals = captured_body["generationConfig"]["responseSchema"]["properties"]["emotion"]["enum"]
    assert enum_vals == sorted(EXPECTED_NINE_EMOTIONS)
    assert turn.emotion.label == emotion


@pytest.mark.asyncio
@pytest.mark.parametrize("emotion", ["sad", "surprised", "thinking", "angry"])
async def test_openai_compatible_preserves_extended_emotions(emotion: str) -> None:
    def handler(_request: httpx.Request) -> httpx.Response:
        return httpx.Response(
            200,
            json={
                "choices": [
                    {
                        "finish_reason": "stop",
                        "message": {
                            "content": json.dumps(
                                {
                                    "emotion": emotion,
                                    "intensity": 0.72,
                                    "reply_ja": "そうだったんだね。",
                                    "subtitle_vi": "Ra là vậy à.",
                                },
                                ensure_ascii=False,
                            )
                        },
                    }
                ]
            },
        )

    provider = OpenAICompatibleLLMProvider(
        provider_id="groq",
        model_id="llama-3.3-70b-versatile",
        base_url="https://api.groq.com/openai/v1",
        api_key="gsk_fake_key_pr106",
        transport=httpx.MockTransport(handler),
    )
    turn = await provider.generate_turn("Hello")
    assert turn.emotion.label == emotion


@pytest.mark.parametrize("emotion", ["sad", "surprised", "thinking", "angry"])
def test_streaming_turn_clause_extractor_preserves_extended_emotions(emotion: str) -> None:
    captured: list[tuple[str, str, float]] = []

    def on_first_clause(clause: str, em: str, intensity: float) -> None:
        captured.append((clause, em, intensity))

    extractor = IncrementalTurnClauseExtractor(on_first_clause)
    payload = json.dumps(
        {
            "emotion": emotion,
            "intensity": 0.8,
            "reply_ja": "うん、そうだね。続きもちゃんと話すよ。",
            "subtitle_vi": "Ừm, đúng vậy đó. Em sẽ nói tiếp hết nhé.",
        },
        ensure_ascii=False,
    )
    for i in range(0, len(payload), 12):
        extractor.feed(payload[i : i + 12])

    assert len(captured) == 1
    assert captured[0][1] == emotion


def test_songbook_comfort_guard_applies_to_sad_emotion() -> None:
    director = SongbookDirector(rng=lambda: 0.0)
    settings = SongbookSettings(comfort_offer_enabled=True, music_volume=0.4)
    songs = [
        _make_song("track_upbeat", "upbeat", "Sunny Pop"),
        _make_song("track_soothing", "soothing", "Quiet Rain"),
    ]

    sad_offer = _make_turn(
        emotion="sad",
        text="寂しいね。静かな音楽を流そうか？",
        subtitle_vi="Buồn thật đó. Mình bật một bản nhạc nhẹ nhé?",
    )
    assert director._looks_like_comfort_music_offer(sad_offer) is True

    sad_no_question = _make_turn(
        emotion="sad",
        text="寂しいね。静かな音楽があるよ。",
        subtitle_vi="Buồn thật đó. Có bản nhạc nhẹ này.",
    )
    assert director._looks_like_comfort_music_offer(sad_no_question) is False

    sad_play_upbeat = _make_turn(
        emotion="sad",
        music_action=MusicAction(type="play", song_id="track_upbeat", trigger="user_request"),
    )
    pre_ctx = SongbookPreTurnContext(
        fast_stop_music=False,
        comfort_offer_allowed=True,
        recent_comfort_offer=False,
        extra_directives=[],
    )
    blocked_plan = director.resolve_post_llm_action(
        conversation_id="c-sad",
        character_id="miku_nakano",
        user_text="Hôm nay mình thấy buồn quá",
        turn=sad_play_upbeat,
        songs=songs,
        settings=settings,
        pre_context=pre_ctx,
    )
    assert blocked_plan.music_to_play is not None
    assert blocked_plan.music_to_play.id == "track_soothing"

    explicit_upbeat_plan = director.resolve_post_llm_action(
        conversation_id="c-sad-2",
        character_id="miku_nakano",
        user_text="Bật bài sôi động cho mình đi",
        turn=sad_play_upbeat,
        songs=songs,
        settings=settings,
        pre_context=pre_ctx,
    )
    assert explicit_upbeat_plan.music_to_play is not None
    assert explicit_upbeat_plan.music_to_play.id == "track_upbeat"


@pytest.mark.parametrize(
    ("chunk", "expected"),
    [
        ("永禄三年五月、圧倒的な兵力を持つ今川義元に対し、", True),
        ("えっと…", True),
        ("「それでね、」", True),
        ("テスト・", True),
        ("Wait,", True),
        ("Wait —", True),
        ("桶狭間の戦いについて詳しく話すね。", False),
        ("本当に！？", False),
        ("Hello!", False),
        ("Why?", False),
        ("", False),
        ("   ", False),
        ("」", False),
    ],
)
def test_is_mid_sentence_pause_chunk(chunk: str, expected: bool) -> None:
    assert is_mid_sentence_pause_chunk(chunk) is expected


@pytest.mark.asyncio
async def test_orchestrator_sets_pause_after_ms_zero_only_on_non_final_mid_sentence_chunks(
    tmp_path: Path,
) -> None:
    db = DatabaseManager(str(tmp_path / "pr106_orchestrator.db"))
    conv_id = "conv-pr106-pause"
    long_reply_ja = (
        "永禄三年五月、圧倒的な兵力を持つ今川義元に対し、"
        "織田信長は桶狭間の地形を活かして奇襲を仕掛けたんだよ。"
        "この勝利で歴史が大きく動いたの。"
        "そして今も語り継がれていて…"
    )
    expected_chunks = split_japanese_sentences(
        long_reply_ja,
        first_clause_max_chars=42,
        max_chunk_chars=52,
    )
    assert len(expected_chunks) >= 3
    assert is_mid_sentence_pause_chunk(expected_chunks[0]) is True
    assert expected_chunks[-1].endswith("…")
    assert any(
        not is_mid_sentence_pause_chunk(c) for c in expected_chunks[:-1]
    ), f"Expected at least one sentence-ending non-final chunk in {expected_chunks}"

    async with db.get_connection() as conn:
        await run_migrations(conn)
        await CharacterRepository(conn).create(
            CharacterRecord(
                id="miku_nakano",
                display_name="Miku Nakano",
                pack_version="1.0.0",
                config_path="characters/miku_nakano/manifest.json",
            )
        )
        await ConversationRepository(conn).create(
            ConversationRecord(
                id=conv_id,
                character_id="miku_nakano",
                title="PR106 Pause Test",
                status="active",
            )
        )
        profile_repo = ProviderProfileRepository(conn)
        await profile_repo.upsert(
            ProviderProfileRecord(
                profile_id="llm_groq_default",
                capability="llm",
                provider="groq",
                model_id="llama-3.3-70b-versatile",
                access_mode="byok_direct",
                credential_ref="cred_groq",
                base_url="https://api.groq.com/openai/v1",
                status="configured",
                disclosure_accepted=True,
                extra_config_json={"llm_active": True, "response_mode": "fast"},
            )
        )
        await profile_repo.upsert(
            ProviderProfileRecord(
                profile_id="tts_onnx_default",
                capability="tts",
                provider="onnx_sbv2",
                model_id="miku_nakano",
                access_mode="local",
                credential_ref="",
                status="configured",
                disclosure_accepted=True,
                extra_config_json={"tts_enabled": True, "sync_first_audio_with_text": True},
            )
        )

    wav_b64 = base64.b64encode(_fake_wav_bytes()).decode("ascii")

    class _FakeStrategy:
        mode = AIAccessMode.BYOK_DIRECT

        async def is_available(self, _capability: AICapability) -> bool:
            return True

        async def execute(self, request: AIExecutionRequest) -> AIExecutionResult:
            if request.capability == AICapability.LLM:
                return AIExecutionResult(
                    capability=AICapability.LLM,
                    success=True,
                    route_used=AIAccessMode.BYOK_DIRECT,
                    data={
                        "assistant_turn": {
                            "text": long_reply_ja,
                            "output_language": "ja-JP",
                            "subtitle_translations": {"vi-VN": "Kể chuyện lịch sử dài."},
                            "emotion": {"label": "thinking", "intensity": 0.65},
                            "scene": "default",
                            "animation": "speaking",
                            "effects": [],
                            "tts": {"enabled": True},
                        }
                    },
                )
            if request.capability == AICapability.TTS:
                return AIExecutionResult(
                    capability=AICapability.TTS,
                    success=True,
                    route_used=AIAccessMode.LOCAL,
                    data={"audio_bytes_b64": wav_b64, "mime_type": "audio/wav"},
                )
            return AIExecutionResult(
                capability=request.capability,
                success=False,
                route_used=AIAccessMode.BYOK_DIRECT,
            )

    hub = SessionHub()
    captured_events: list[EventEnvelope] = []
    orig_broadcast = hub.broadcast

    async def _recording_broadcast(conversation_id: str, envelope: EventEnvelope) -> int:
        captured_events.append(envelope)
        return await orig_broadcast(conversation_id, envelope)

    hub.broadcast = _recording_broadcast  # type: ignore[method-assign]

    router = AIAccessRouter()
    router.register_strategy(_FakeStrategy())  # type: ignore[arg-type]
    orchestrator = ConversationOrchestrator(
        db_manager=db,
        session_hub=hub,
        ai_router=router,
        characters_dir=_repo_characters_dir(),
        audio_store=EphemeralAudioStore(),
    )

    await orchestrator.handle_user_text(
        conversation_id=conv_id,
        text="Kể về trận Okehazama đi",
        character_id="miku_nakano",
    )

    chunk_events = [e for e in captured_events if e.type == EventType.TTS_AUDIO_CHUNK]
    assert len(chunk_events) == len(expected_chunks)

    for idx, (chunk_text, event) in enumerate(zip(expected_chunks, chunk_events, strict=True)):
        is_final = idx == len(expected_chunks) - 1
        assert event.payload["is_final"] is is_final
        if is_final:
            assert "pause_after_ms" not in event.payload
        elif is_mid_sentence_pause_chunk(chunk_text):
            assert event.payload.get("pause_after_ms") == 0
        else:
            assert "pause_after_ms" not in event.payload


def test_songbook_build_turn_context_defaults_music_action_null_and_preserves_comfort_flow() -> None:
    director = SongbookDirector(rng=lambda: 0.0)
    settings = SongbookSettings(comfort_offer_enabled=True, music_volume=0.4)
    songs = [
        _make_song("track_upbeat", "upbeat", "Sunny Pop"),
        _make_song("track_soothing", "soothing", "Quiet Rain"),
    ]

    # Turn 1: non-empty library enforces DEFAULT music_action=null and keeps Comfort Offer rule
    turn1_ctx = director.build_turn_context(
        conversation_id="c-no-autoplay",
        character_id="miku_nakano",
        user_text="Khoan đã, anh vừa trúng thưởng cặp vé đi Nhật Bản tuần sau!",
        songs=songs,
        settings=settings,
    )
    turn1_text = "\n".join(turn1_ctx.extra_directives)
    assert "DEFAULT music_action=null" in turn1_text
    assert "NEVER auto-play on exciting news, emotions, or stories" in turn1_text
    assert "Boundary Rule:" in turn1_text
    assert turn1_ctx.comfort_offer_allowed is True
    assert "Comfort Offer:" in turn1_text
    assert "music_action=null" in turn1_text

    # Record a comfort music offer on Turn 1
    offer_turn = _make_turn(
        emotion="sad",
        text="寂しいね。静かな音楽を流そうか？",
        subtitle_vi="Buồn thật đó. Mình bật một bản nhạc nhẹ nhé?",
    )
    director.resolve_post_llm_action(
        conversation_id="c-no-autoplay",
        character_id="miku_nakano",
        user_text="Hôm nay anh thấy hơi buồn",
        turn=offer_turn,
        songs=songs,
        settings=settings,
        pre_context=turn1_ctx,
    )

    # Turn 2: recent_comfort_offer=True keeps trigger=comfort_accepted directive and null default
    turn2_ctx = director.build_turn_context(
        conversation_id="c-no-autoplay",
        character_id="miku_nakano",
        user_text="Ừm bật đi",
        songs=songs,
        settings=settings,
    )
    turn2_text = "\n".join(turn2_ctx.extra_directives)
    assert "DEFAULT music_action=null" in turn2_text
    assert "NEVER auto-play on exciting news, emotions, or stories" in turn2_text
    assert turn2_ctx.comfort_offer_allowed is False
    assert turn2_ctx.recent_comfort_offer is True
    assert "Do NOT proactively offer comfort music on this turn." in turn2_text
    assert "If the user is accepting your previous offer for comforting music" in turn2_text
    assert "trigger=comfort_accepted" in turn2_text


def test_parse_music_action_accepts_params_wrapper_and_remains_fail_closed() -> None:
    wrapped = parse_music_action(
        {"type": "play", "params": {"song_id": "song_a141c857982a"}}
    )
    assert wrapped == MusicAction(
        type="play",
        song_id="song_a141c857982a",
        trigger="user_request",
    )

    namespaced_play = parse_music_action(
        {"type": "music.play", "params": {"song_id": " s_2 ", "trigger": "comfort_accepted"}}
    )
    assert namespaced_play == MusicAction(
        type="play",
        song_id="s_2",
        trigger="comfort_accepted",
    )

    namespaced_stop = parse_music_action({"type": "music.stop"})
    assert namespaced_stop == MusicAction(type="stop", song_id=None, trigger=None)

    top_level_wins = parse_music_action(
        {
            "type": "play",
            "song_id": "outer_id",
            "trigger": "comfort_accepted",
            "params": {"song_id": "inner_id", "trigger": "user_request"},
        }
    )
    assert top_level_wins == MusicAction(
        type="play",
        song_id="outer_id",
        trigger="comfort_accepted",
    )

    for invalid_payload in (
        {"type": "play", "params": {}},
        {"type": "play", "params": {"song_id": "   "}},
        {"type": "play", "params": "invalid"},
        {"type": "unknown", "params": {"song_id": "s1"}},
    ):
        assert parse_music_action(invalid_payload) is None


def test_openai_compatible_parses_and_recovers_params_wrapped_music_action() -> None:
    full_json = json.dumps(
        {
            "emotion": "happy",
            "intensity": 0.7,
            "reply_ja": "うん、明るい曲を流すね。",
            "subtitle_vi": "Vâng, em sẽ bật bài nhạc sôi động nhé.",
            "music_action": {
                "type": "play",
                "params": {"song_id": "song_a141c857982a"},
            },
        },
        ensure_ascii=False,
    )
    parsed = parse_openai_compatible_json(full_json)
    assert parsed["music_action"] == MusicAction(
        type="play",
        song_id="song_a141c857982a",
        trigger="user_request",
    )

    truncated_complete_action = (
        '{"emotion":"happy","intensity":0.7,'
        '"reply_ja":"うん、かけるね。","subtitle_vi":"Vâng, em bật nhé.",'
        '"music_action":{"type":"play","params":{"song_id":"song_a141c857982a","note":"ok}"}},'
        '"actions":[{"type":"scene.change","params":{"scene_id":"broken'
    )
    recovered = _recover_partial_or_plain_turn(truncated_complete_action, finish_reason="length")
    assert recovered is not None
    assert recovered["music_action"] == MusicAction(
        type="play",
        song_id="song_a141c857982a",
        trigger="user_request",
    )

    truncated_inside_action = (
        '{"emotion":"happy","intensity":0.7,'
        '"reply_ja":"うん、かけるね。","subtitle_vi":"Vâng, em bật nhé.",'
        '"music_action":{"type":"play","params":{"song_id":"song_a141'
    )
    recovered_unclosed = _recover_partial_or_plain_turn(
        truncated_inside_action,
        finish_reason="length",
    )
    assert recovered_unclosed is not None
    assert recovered_unclosed["music_action"] is None


def test_songbook_director_flat_format_directive_and_params_wrapped_end_to_end() -> None:
    director = SongbookDirector(rng=lambda: 0.0)
    settings = SongbookSettings(comfort_offer_enabled=True, music_volume=0.5)
    songs = [
        _make_song("song_a141c857982a", "upbeat", "Sunny Drive"),
        _make_song("track_soothing", "soothing", "Night Rain"),
    ]

    ctx = director.build_turn_context(
        conversation_id="c-r3",
        character_id="miku_nakano",
        user_text="Bật giúp anh một bài nhạc sôi động đi",
        songs=songs,
        settings=settings,
    )
    ctx_text = "\n".join(ctx.extra_directives)
    assert "flat top-level fields type=play, song_id=<exact id>, trigger=user_request (NO params wrapper)" in ctx_text
    assert "stop -> flat type=stop" in ctx_text
    assert "{" not in ctx_text
    assert "DEFAULT music_action=null" in ctx_text
    assert "NEVER auto-play on exciting news, emotions, or stories" in ctx_text

    parsed = parse_openai_compatible_json(
        json.dumps(
            {
                "emotion": "happy",
                "intensity": 0.75,
                "reply_ja": "うん、明るい曲にするね。",
                "subtitle_vi": "Vâng, em chuyển sang bài sôi động nhé.",
                "music_action": {
                    "type": "play",
                    "params": {"song_id": "song_a141c857982a"},
                },
            },
            ensure_ascii=False,
        )
    )
    play_turn = _make_turn(
        emotion="happy",
        music_action=parsed["music_action"],
    )
    plan = director.resolve_post_llm_action(
        conversation_id="c-r3",
        character_id="miku_nakano",
        user_text="Bật giúp anh một bài nhạc sôi động đi",
        turn=play_turn,
        songs=songs,
        settings=settings,
        pre_context=ctx,
    )
    assert plan.music_to_play is not None
    assert plan.music_to_play.id == "song_a141c857982a"

    # Unknown song_id wrapped in params is still rejected
    unknown_parsed = parse_openai_compatible_json(
        json.dumps(
            {
                "emotion": "happy",
                "intensity": 0.5,
                "reply_ja": "探すね。",
                "subtitle_vi": "Để em tìm nhé.",
                "music_action": {"type": "play", "params": {"song_id": "song_missing_999"}},
            },
            ensure_ascii=False,
        )
    )
    missing_plan = director.resolve_post_llm_action(
        conversation_id="c-r3",
        character_id="miku_nakano",
        user_text="Bật bài không tồn tại",
        turn=_make_turn(emotion="happy", music_action=unknown_parsed["music_action"]),
        songs=songs,
        settings=settings,
        pre_context=ctx,
    )
    assert missing_plan.music_to_play is None

    # comfort_accepted with params-wrapped upbeat track is still replaced by soothing track
    comfort_parsed = parse_openai_compatible_json(
        json.dumps(
            {
                "emotion": "comforting",
                "intensity": 0.7,
                "reply_ja": "静かな曲にするね。",
                "subtitle_vi": "Em bật nhạc nhẹ nhé.",
                "music_action": {
                    "type": "play",
                    "params": {
                        "song_id": "song_a141c857982a",
                        "trigger": "comfort_accepted",
                    },
                },
            },
            ensure_ascii=False,
        )
    )
    guarded_plan = director.resolve_post_llm_action(
        conversation_id="c-r3-comfort",
        character_id="miku_nakano",
        user_text="Ừm bật đi",
        turn=_make_turn(emotion="comforting", music_action=comfort_parsed["music_action"]),
        songs=songs,
        settings=settings,
        pre_context=ctx,
    )
    assert guarded_plan.music_to_play is not None
    assert guarded_plan.music_to_play.id == "track_soothing"


