"""Offline tests for M2 Task 2.1:
- GeminiSTTProvider (`x-goog-api-key` header only, vi/en/ja transcription, empty noise, 10MB/60s caps, MIME checks, error mapping, zero key leakage)
- ByokDirectStrategy STT routing (dedicated STT profile priority, transparent shared Gemini LLM profile, zero cross-provider silent fallback)
- ConversationOrchestrator.handle_user_audio (empty noise skips LLM, valid speech broadcasts `stt.final` -> `assistant.thinking` -> `assistant.response` -> `subtitle.segment` -> `visual.state` -> `tts.audio.chunk` -> `turn.completed`)
- POST /api/v1/conversations/{id}/voice-turn (auth required, 413 >10MB, RAM-only processing)
- WebSocket `user.turn.cancel` (cancels active turn & broadcasts `status: "cancelled"`)
"""

from __future__ import annotations

import asyncio
import json
from pathlib import Path
from typing import Any

import httpx
import pytest
from fastapi.testclient import TestClient

from app.core.audio_store import EphemeralAudioStore
from app.core.config import settings
from app.core.credential_store import InMemoryCredentialStore, build_byok_credential_ref
from app.core.session_hub import SessionHub
from app.domain.contracts import AIAccessMode, AIAccessRouter, AICapability, AIExecutionRequest
from app.domain.events import EventType
from app.main import create_app
from app.orchestrator.conversation_orchestrator import ConversationOrchestrator
from app.providers.byok_strategy import ByokDirectStrategy
from app.providers.gemini import DEFAULT_GEMINI_BASE_URL
from app.providers.gemini_stt import (
    MAX_STT_AUDIO_BYTES,
    MAX_STT_DURATION_MS,
    GeminiSTTProvider,
    STTProviderError,
)
from app.providers.local_strategy import LocalAccessStrategy
from app.storage.database import DatabaseManager
from app.storage.migrations import run_migrations
from app.storage.repositories import ProviderProfileRecord, ProviderProfileRepository

TEST_FAKE_KEY = "AIzaSyTask21FakeSttKeyForOfflineTestsOnly"
CHARACTERS_DIR = Path(__file__).resolve().parents[1] / "app" / "resources" / "characters"


def _gemini_stt_response(
    *,
    text: str = "Chào Miku, hôm nay thế nào?",
    detected_language: str = "vi-VN",
    confidence: float = 0.94,
) -> httpx.Response:
    body = {
        "candidates": [
            {
                "content": {
                    "parts": [
                        {
                            "text": json.dumps(
                                {
                                    "text": text,
                                    "detected_language": detected_language,
                                    "confidence": confidence,
                                }
                            )
                        }
                    ]
                }
            }
        ]
    }
    return httpx.Response(200, json=body)


def _gemini_llm_response(
    *,
    reply_ja: str = "「こんにちは！今日も一緒に頑張ろうね。」",
    subtitle_vi: str = "“Chào cậu! Hôm nay tụi mình cùng cố gắng nhé.”",
    emotion: str = "happy",
) -> httpx.Response:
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
                                    "emotion": emotion,
                                    "intensity": 0.8,
                                }
                            )
                        }
                    ]
                }
            }
        ]
    }
    return httpx.Response(200, json=body)


def _fake_wav_bytes() -> bytes:
    return b"RIFF$\x00\x00\x00WAVEfmt \x10\x00\x00\x00\x01\x00\x01\x00\x80>\x00\x00\x00}\x00\x00\x02\x00\x10\x00data\x00\x00\x00\x00"


class TestGeminiSTTProvider:
    """Unit tests for `GeminiSTTProvider`."""

    async def test_transcribes_speech_via_header_only(self) -> None:
        captured_urls: list[str] = []
        captured_headers: dict[str, str] = {}
        captured_bodies: list[dict[str, Any]] = []

        def handler(request: httpx.Request) -> httpx.Response:
            captured_urls.append(str(request.url))
            captured_headers.update(dict(request.headers))
            captured_bodies.append(json.loads(request.content.decode("utf-8")))
            return _gemini_stt_response(
                text="Miku ơi, mở nhạc nhẹ nhé",
                detected_language="vi-VN",
                confidence=0.96,
            )

        provider = GeminiSTTProvider(
            api_key=TEST_FAKE_KEY,
            model_id="gemini-2.5-flash",
            transport=httpx.MockTransport(handler),
        )
        result = await provider.transcribe(
            _fake_wav_bytes(),
            mime_type="audio/webm;codecs=opus",
            duration_ms=1450,
        )

        assert result.text == "Miku ơi, mở nhạc nhẹ nhé"
        assert result.detected_language == "vi-VN"
        assert result.language_confidence == pytest.approx(0.96)
        assert result.duration_ms == 1450
        assert result.provider == "gemini"
        assert "?key=" not in captured_urls[0]
        assert TEST_FAKE_KEY not in captured_urls[0]
        assert captured_headers.get("x-goog-api-key") == TEST_FAKE_KEY
        inline_data = captured_bodies[0]["contents"][0]["parts"][1]["inlineData"]
        assert inline_data["mimeType"] == "audio/webm"
        assert len(inline_data["data"]) > 0

    async def test_silence_returns_empty_transcript(self) -> None:
        def handler(request: httpx.Request) -> httpx.Response:
            return _gemini_stt_response(text="   ", detected_language="und", confidence=0.0)

        provider = GeminiSTTProvider(
            api_key=TEST_FAKE_KEY,
            transport=httpx.MockTransport(handler),
        )
        result = await provider.transcribe(_fake_wav_bytes(), mime_type="audio/wav", duration_ms=500)
        assert result.text == ""
        assert result.detected_language == "und"

    async def test_rejects_oversized_overlong_and_unsupported_mime(self) -> None:
        provider = GeminiSTTProvider(api_key=TEST_FAKE_KEY)

        with pytest.raises(STTProviderError) as exc_empty:
            await provider.transcribe(b"")
        assert exc_empty.value.error_code == "empty_audio"

        with pytest.raises(STTProviderError) as exc_size:
            await provider.transcribe(b"x" * (MAX_STT_AUDIO_BYTES + 1))
        assert exc_size.value.error_code == "audio_too_large"

        with pytest.raises(STTProviderError) as exc_dur:
            await provider.transcribe(_fake_wav_bytes(), duration_ms=MAX_STT_DURATION_MS + 1)
        assert exc_dur.value.error_code == "audio_too_long"

        with pytest.raises(STTProviderError) as exc_mime:
            await provider.transcribe(_fake_wav_bytes(), mime_type="application/octet-stream")
        assert exc_mime.value.error_code == "unsupported_audio_format"

    async def test_maps_401_404_429_without_leaking_key(self) -> None:
        for status_code, expected_code in [
            (401, "invalid_api_key"),
            (404, "model_not_found"),
            (429, "quota_exceeded"),
        ]:
            provider = GeminiSTTProvider(
                api_key=TEST_FAKE_KEY,
                max_retries=0,
                transport=httpx.MockTransport(lambda req, code=status_code: httpx.Response(code)),
            )
            with pytest.raises(STTProviderError) as exc_info:
                await provider.transcribe(_fake_wav_bytes(), mime_type="audio/wav")
            assert exc_info.value.error_code == expected_code
            assert TEST_FAKE_KEY not in exc_info.value.message


class TestByokSttStrategy:
    """Verify STT routing via `ByokDirectStrategy`."""

    async def test_transparent_gemini_llm_reuse_and_dedicated_stt_priority(
        self, tmp_path: Path
    ) -> None:
        db = DatabaseManager(str(tmp_path / "stt_strategy.db"))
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

        requested_models: list[str] = []

        def stt_handler(request: httpx.Request) -> httpx.Response:
            requested_models.append(str(request.url))
            return _gemini_stt_response(text="おはようございます", detected_language="ja-JP")

        strategy = ByokDirectStrategy(
            db_manager=db,
            credential_store=store,
            stt_transport=httpx.MockTransport(stt_handler),
            resolve_dns=False,
        )

        import base64

        res = await strategy.execute(
            AIExecutionRequest(
                capability=AICapability.STT,
                action="transcribe",
                payload={
                    "audio_bytes_b64": base64.b64encode(_fake_wav_bytes()).decode("ascii"),
                    "mime_type": "audio/wav",
                    "duration_ms": 900,
                },
            )
        )
        assert res.success is True
        assert res.data["shared_from_llm_profile"] is True
        assert res.data["transcript"]["text"] == "おはようございます"

        # Now add a dedicated STT profile and verify it takes priority over shared LLM profile.
        stt_ref = build_byok_credential_ref("gemini", "stt_gemini_default")
        store.set(stt_ref, TEST_FAKE_KEY)
        async with db.get_connection() as conn:
            repo = ProviderProfileRepository(conn)
            await repo.upsert(
                ProviderProfileRecord(
                    profile_id="stt_gemini_default",
                    capability="stt",
                    provider="gemini",
                    model_id="gemini-2.5-pro",
                    access_mode="byok_direct",
                    credential_ref=stt_ref,
                    base_url=DEFAULT_GEMINI_BASE_URL,
                    status="configured",
                    disclosure_accepted=True,
                )
            )

        res_dedicated = await strategy.execute(
            AIExecutionRequest(
                capability=AICapability.STT,
                action="transcribe",
                payload={
                    "audio_bytes_b64": base64.b64encode(_fake_wav_bytes()).decode("ascii"),
                    "mime_type": "audio/wav",
                    "duration_ms": 900,
                },
            )
        )
        assert res_dedicated.success is True
        assert res_dedicated.data["shared_from_llm_profile"] is False
        assert "gemini-2.5-pro:generateContent" in requested_models[-1]


class TestVoiceTurnOrchestratorAndApi:
    """Integration tests for `handle_user_audio`, `/voice-turn`, and WS `user.turn.cancel`."""

    async def test_empty_noise_skips_llm_and_valid_speech_runs_full_pipeline(
        self, tmp_path: Path
    ) -> None:
        db = DatabaseManager(str(tmp_path / "voice_orch.db"))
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

        llm_calls = 0
        stt_transcript = ""

        def llm_handler(request: httpx.Request) -> httpx.Response:
            nonlocal llm_calls
            llm_calls += 1
            return _gemini_llm_response()

        def stt_handler(request: httpx.Request) -> httpx.Response:
            return _gemini_stt_response(text=stt_transcript, detected_language="vi-VN")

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
                return _fake_wav_bytes()

        hub = SessionHub()
        recorded_events: list[str] = []

        class _FakeWs:
            async def send_json(self, data: Any, mode: str = "text") -> None:
                recorded_events.append(str(data["type"]))

            async def close(self, code: int = 1000, reason: str | None = None) -> None:
                pass

        await hub.connect("conv-voice-1", _FakeWs())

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

        # 1) Noise / empty transcript -> must skip LLM completely
        stt_transcript = ""
        noise_outcome = await orchestrator.handle_user_audio(
            "conv-voice-1",
            _fake_wav_bytes(),
            mime_type="audio/wav",
            duration_ms=450,
        )
        assert noise_outcome.ignored_empty is True
        assert llm_calls == 0
        assert recorded_events == []

        # 2) Valid speech -> full pipeline event sequence
        stt_transcript = "Chào buổi sáng Miku!"
        speech_outcome = await orchestrator.handle_user_audio(
            "conv-voice-1",
            _fake_wav_bytes(),
            mime_type="audio/wav",
            duration_ms=1200,
        )
        assert speech_outcome.ignored_empty is False
        assert speech_outcome.turn_outcome is not None
        assert speech_outcome.turn_outcome.audio_id is not None
        assert llm_calls == 1
        assert recorded_events == [
            EventType.STT_FINAL.value,
            EventType.ASSISTANT_THINKING.value,
            EventType.ASSISTANT_RESPONSE.value,
            EventType.SUBTITLE_SEGMENT.value,
            EventType.VISUAL_STATE.value,
            EventType.TTS_AUDIO_CHUNK.value,
            EventType.TTS_AUDIO_CHUNK.value,
            EventType.TTS_AUDIO_COMPLETED.value,
            EventType.TURN_COMPLETED.value,
        ]

    def test_voice_turn_endpoint_auth_upload_and_size_cap(self, tmp_path: Path) -> None:
        app = create_app()
        db = DatabaseManager(str(tmp_path / "api_voice.db"))
        store = InMemoryCredentialStore()
        llm_ref = build_byok_credential_ref("gemini", "llm_gemini_default")
        store.set(llm_ref, TEST_FAKE_KEY)

        async def _seed() -> None:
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

        asyncio.run(_seed())

        app.state.db_manager = db
        app.state.credential_store = store
        app.state.resolve_provider_dns = False
        app.state.gemini_llm_transport = httpx.MockTransport(lambda req: _gemini_llm_response())
        app.state.stt_transport = httpx.MockTransport(
            lambda req: _gemini_stt_response(text="Miku ơi", detected_language="vi-VN")
        )

        with TestClient(app) as client:
            # Missing session token -> 401
            unauth = client.post(
                "/api/v1/conversations/conv-api-1/voice-turn",
                files={"audio": ("utterance.webm", _fake_wav_bytes(), "audio/webm")},
            )
            assert unauth.status_code == 401

            headers = {"X-AIC-Session-Token": settings.session_token}
            ok_res = client.post(
                "/api/v1/conversations/conv-api-1/voice-turn",
                headers=headers,
                files={"audio": ("utterance.webm", _fake_wav_bytes(), "audio/webm")},
                data={"character_id": "miku_nakano", "duration_ms": "1100"},
            )
            assert ok_res.status_code == 200
            body = ok_res.json()
            assert body["ignored_empty"] is False
            assert body["transcript_text"] == "Miku ơi"
            assert body["assistant_text"] == "「こんにちは！今日も一緒に頑張ろうね。」"

            # Oversized upload (>10 MB) -> 413
            oversized = client.post(
                "/api/v1/conversations/conv-api-1/voice-turn",
                headers=headers,
                files={
                    "audio": (
                        "huge.webm",
                        b"a" * (MAX_STT_AUDIO_BYTES + 1024),
                        "audio/webm",
                    )
                },
            )
            assert oversized.status_code == 413

    def test_ws_user_turn_cancel_cancels_active_turn(self, tmp_path: Path) -> None:
        app = create_app()
        db = DatabaseManager(str(tmp_path / "ws_cancel.db"))
        store = InMemoryCredentialStore()
        llm_ref = build_byok_credential_ref("gemini", "llm_gemini_default")
        store.set(llm_ref, TEST_FAKE_KEY)

        async def _seed() -> None:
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

        asyncio.run(_seed())

        async def _slow_llm(request: httpx.Request) -> httpx.Response:
            await asyncio.sleep(2.0)
            return _gemini_llm_response()

        app.state.db_manager = db
        app.state.credential_store = store
        app.state.resolve_provider_dns = False
        app.state.gemini_llm_transport = httpx.MockTransport(_slow_llm)

        with (
            TestClient(app) as client,
            client.websocket_connect("/api/v1/ws/conversations/conv-cancel-1") as ws,
        ):
            ws.send_json(
                {
                    "type": "auth",
                    "token": settings.session_token,
                    "conversation_id": "conv-cancel-1",
                }
            )
            ready = ws.receive_json()
            assert ready["type"] == "session.ready"

            ws.send_json(
                {
                    "type": "user.text.submit",
                    "conversation_id": "conv-cancel-1",
                    "turn_id": "turn-slow-1",
                    "payload": {"text": "Chờ chút nhé", "character_id": "miku_nakano"},
                }
            )
            thinking = ws.receive_json()
            assert thinking["type"] == "assistant.thinking"

            ws.send_json(
                {
                    "type": "user.turn.cancel",
                    "conversation_id": "conv-cancel-1",
                    "turn_id": "turn-slow-1",
                    "payload": {"reason": "barge_in"},
                }
            )
            cancelled = ws.receive_json()
            assert cancelled["type"] == "turn.completed"
            assert cancelled["payload"]["status"] == "cancelled"
            assert cancelled["payload"]["cancelled_tasks"] >= 1
