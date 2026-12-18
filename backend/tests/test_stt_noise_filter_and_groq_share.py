"""Tests for Whisper STT hallucination/noise filter, spoken language resolution, and Groq auto-share."""

from __future__ import annotations

import base64
from dataclasses import dataclass
from pathlib import Path
from typing import Any

import httpx
import pytest

from app.core.audio_store import EphemeralAudioStore
from app.core.credential_store import InMemoryCredentialStore, build_byok_credential_ref
from app.core.session_hub import SessionHub
from app.domain.contracts import (
    AIAccessMode,
    AIAccessRouter,
    AICapability,
    AIExecutionRequest,
)
from app.orchestrator.conversation_orchestrator import ConversationOrchestrator
from app.providers.byok_strategy import ByokDirectStrategy
from app.providers.groq_stt import DEFAULT_GROQ_STT_MODEL
from app.providers.local_whisper_stt import LocalWhisperSTTProvider
from app.providers.openai_compatible_llm import GROQ_DEFAULT_BASE_URL
from app.providers.stt_noise_filter import filter_whisper_transcript, resolve_stt_language
from app.storage.database import DatabaseManager
from app.storage.migrations import run_migrations
from app.storage.repositories import ProviderProfileRecord, ProviderProfileRepository

CHARACTERS_DIR = Path(__file__).resolve().parents[1] / "app" / "resources" / "characters"


def _fake_wav_bytes() -> bytes:
    return b"RIFF$\x00\x00\x00WAVEfmt \x10\x00\x00\x00\x01\x00\x01\x00\x80>\x00\x00\x00}\x00\x00\x02\x00\x10\x00data\x00\x00\x00\x00"


@dataclass
class _FakeLocalSegment:
    text: str
    no_speech_prob: float | None = None
    avg_logprob: float | None = None
    compression_ratio: float | None = None


@dataclass
class _FakeLocalInfo:
    language: str
    language_probability: float


class TestWhisperNoiseFilter:
    """Unit tests for `filter_whisper_transcript` and `resolve_stt_language`."""

    @pytest.mark.parametrize(
        ("raw_text", "segments", "duration_ms"),
        [
            ("Okay.", [{"text": "Okay.", "no_speech_prob": 0.68, "avg_logprob": -0.4}], 1800),
            (
                "la la la la la",
                [{"text": "la la la la la", "no_speech_prob": 0.1, "compression_ratio": 2.8}],
                2000,
            ),
            (
                "hmm...",
                [{"text": "hmm...", "no_speech_prob": 0.48, "avg_logprob": -1.1}],
                1600,
            ),
            ("Thank you for watching.", None, 4000),
            ("ご視聴ありがとうございました", None, 4000),
            ("Cảm ơn các bạn đã theo dõi!", None, 3500),
            ("ん", None, 900),
            ("...", None, 900),
            ("Okay.", [{"text": "Okay.", "no_speech_prob": 0.55, "avg_logprob": -0.35}], 1500),
            (
                "I'm going to go.",
                [{"text": "I'm going to go.", "no_speech_prob": 0.55, "avg_logprob": -0.5}],
                1800,
            ),
            ("Okay.", None, 1200),
        ],
    )
    def test_drops_hallucinations_and_noise(
        self,
        raw_text: str,
        segments: list[dict[str, Any]] | None,
        duration_ms: int,
    ) -> None:
        assert (
            filter_whisper_transcript(raw_text, segments=segments, duration_ms=duration_ms) == ""
        )

    def test_preserves_clear_real_speech_including_short_ok(self) -> None:
        assert (
            filter_whisper_transcript(
                "Xin chào Miku",
                segments=[{"text": "Xin chào Miku", "no_speech_prob": 0.08, "avg_logprob": -0.2}],
                duration_ms=1400,
            )
            == "Xin chào Miku"
        )
        assert (
            filter_whisper_transcript(
                "Ok",
                segments=[{"text": "Ok", "no_speech_prob": 0.05, "avg_logprob": -0.15}],
                duration_ms=900,
            )
            == "Ok"
        )

    def test_resolve_stt_language_defaults_and_auto(self) -> None:
        assert resolve_stt_language(None, None) == "vi"
        assert resolve_stt_language(None, {"stt_language": "auto"}) is None
        assert resolve_stt_language(None, {"stt_language": "ja-JP"}) == "ja"
        assert resolve_stt_language("en-US", {"stt_language": "vi"}) == "en"


class TestProvidersAndOrchestratorNoiseFiltering:
    """Integration tests for Groq STT, Local Whisper STT, and Orchestrator noise drop."""

    async def test_groq_stt_filters_noise_and_orchestrator_skips_llm(self, tmp_path: Path) -> None:
        llm_calls = 0

        def handler(request: httpx.Request) -> httpx.Response:
            nonlocal llm_calls
            if request.url.path.endswith("/audio/transcriptions"):
                return httpx.Response(
                    200,
                    json={
                        "text": "Thank you for watching.",
                        "language": "english",
                        "segments": [
                            {
                                "text": "Thank you for watching.",
                                "no_speech_prob": 0.72,
                                "avg_logprob": -0.8,
                                "compression_ratio": 1.1,
                            }
                        ],
                    },
                )
            llm_calls += 1
            return httpx.Response(500, json={"error": {"message": "LLM should not be called"}})

        db = DatabaseManager(str(tmp_path / "noise_skip.db"))
        store = InMemoryCredentialStore()
        groq_ref = build_byok_credential_ref("groq", "llm_groq_default")
        store.set(groq_ref, "gsk_test_noise_filter_key")

        async with db.get_connection() as conn:
            await run_migrations(conn)
            repo = ProviderProfileRepository(conn)
            await repo.upsert(
                ProviderProfileRecord(
                    profile_id="llm_groq_default",
                    capability="llm",
                    provider="groq",
                    model_id="openai/gpt-oss-120b",
                    access_mode="byok_direct",
                    credential_ref=groq_ref,
                    base_url=GROQ_DEFAULT_BASE_URL,
                    status="configured",
                    disclosure_accepted=True,
                    extra_config_json={"llm_active": True},
                )
            )

        transport = httpx.MockTransport(handler)
        router = AIAccessRouter()
        router.register_strategy(
            ByokDirectStrategy(
                db_manager=db,
                credential_store=store,
                transport=transport,
                stt_transport=transport,
                resolve_dns=False,
            )
        )
        router.set_route(AICapability.LLM, AIAccessMode.BYOK_DIRECT)
        router.set_route(AICapability.STT, AIAccessMode.BYOK_DIRECT)

        orchestrator = ConversationOrchestrator(
            db_manager=db,
            ai_router=router,
            session_hub=SessionHub(),
            audio_store=EphemeralAudioStore(),
            characters_dir=CHARACTERS_DIR,
        )
        outcome = await orchestrator.handle_user_audio(
            conversation_id="conv-noise-skip",
            audio_bytes=_fake_wav_bytes(),
            mime_type="audio/wav",
            duration_ms=1600,
        )
        assert outcome.ignored_empty is True
        assert llm_calls == 0

    async def test_local_whisper_filters_hallucination_segments(self) -> None:
        class _NoiseModel:
            def transcribe(
                self,
                audio_input: Any,
                *,
                language: str | None = None,
                vad_filter: bool = True,
            ) -> tuple[list[_FakeLocalSegment], _FakeLocalInfo]:
                return (
                    [
                        _FakeLocalSegment(
                            text="Thank you for watching.",
                            no_speech_prob=0.8,
                            avg_logprob=-0.9,
                            compression_ratio=1.2,
                        )
                    ],
                    _FakeLocalInfo(language="en", language_probability=0.9),
                )

        provider = LocalWhisperSTTProvider(
            model_size="small",
            device="cpu",
            model_factory=lambda _m, _d, _c: _NoiseModel(),
        )
        result = await provider.transcribe(_fake_wav_bytes(), mime_type="audio/wav", duration_ms=1500)
        assert result.text == ""
        assert result.detected_language == "und"


class TestGroqAutoShareAndErrorMessages:
    """Verify automatic Groq key sharing, STT model override, language hint, and error messages."""

    async def test_groq_llm_profile_auto_shares_stt_with_whisper_model_and_vi_default(
        self, tmp_path: Path
    ) -> None:
        db = DatabaseManager(str(tmp_path / "groq_share.db"))
        store = InMemoryCredentialStore()
        groq_ref = build_byok_credential_ref("groq", "llm_groq_default")
        store.set(groq_ref, "gsk_auto_share_secret")

        async with db.get_connection() as conn:
            await run_migrations(conn)
            repo = ProviderProfileRepository(conn)
            await repo.upsert(
                ProviderProfileRecord(
                    profile_id="llm_groq_default",
                    capability="llm",
                    provider="groq",
                    model_id="openai/gpt-oss-120b",
                    access_mode="byok_direct",
                    credential_ref=groq_ref,
                    base_url=GROQ_DEFAULT_BASE_URL,
                    status="configured",
                    disclosure_accepted=True,
                    extra_config_json={"llm_active": True},
                )
            )

        captured_bodies: list[bytes] = []

        def stt_handler(request: httpx.Request) -> httpx.Response:
            captured_bodies.append(request.content)
            return httpx.Response(
                200,
                json={
                    "text": "Chào Miku buổi tối vui vẻ",
                    "language": "vietnamese",
                    "segments": [
                        {
                            "text": "Chào Miku buổi tối vui vẻ",
                            "no_speech_prob": 0.04,
                            "avg_logprob": -0.18,
                            "compression_ratio": 1.15,
                        }
                    ],
                },
            )

        strategy = ByokDirectStrategy(
            db_manager=db,
            credential_store=store,
            stt_transport=httpx.MockTransport(stt_handler),
            resolve_dns=False,
        )
        res = await strategy.execute(
            AIExecutionRequest(
                capability=AICapability.STT,
                action="transcribe",
                payload={
                    "audio_bytes_b64": base64.b64encode(_fake_wav_bytes()).decode("ascii"),
                    "mime_type": "audio/wav",
                    "duration_ms": 1400,
                },
            )
        )
        assert res.success is True
        assert res.data["shared_from_llm_profile"] is True
        assert res.data["model_id"] == DEFAULT_GROQ_STT_MODEL
        assert res.data["transcript"]["text"] == "Chào Miku buổi tối vui vẻ"

        body_text = captured_bodies[0].decode("utf-8", errors="ignore")
        assert DEFAULT_GROQ_STT_MODEL in body_text
        assert "openai/gpt-oss-120b" not in body_text
        assert 'name="language"' in body_text
        assert "\r\n\r\nvi\r\n" in body_text

        # When dedicated STT profile sets stt_language="auto", omit language field from multipart form
        async with db.get_connection() as conn:
            repo = ProviderProfileRepository(conn)
            await repo.upsert(
                ProviderProfileRecord(
                    profile_id="stt_groq_default",
                    capability="stt",
                    provider="groq",
                    model_id=DEFAULT_GROQ_STT_MODEL,
                    access_mode="byok_direct",
                    credential_ref=groq_ref,
                    base_url=GROQ_DEFAULT_BASE_URL,
                    status="configured",
                    disclosure_accepted=True,
                    extra_config_json={"stt_active": True, "stt_language": "auto"},
                )
            )

        res_auto = await strategy.execute(
            AIExecutionRequest(
                capability=AICapability.STT,
                action="transcribe",
                payload={
                    "audio_bytes_b64": base64.b64encode(_fake_wav_bytes()).decode("ascii"),
                    "mime_type": "audio/wav",
                    "duration_ms": 1400,
                },
            )
        )
        assert res_auto.success is True
        auto_body_text = captured_bodies[-1].decode("utf-8", errors="ignore")
        assert 'name="language"' not in auto_body_text
        assert 'name="temperature"' in auto_body_text

    async def test_explicit_groq_share_false_blocks_and_reports_accurate_errors(
        self, tmp_path: Path
    ) -> None:
        db = DatabaseManager(str(tmp_path / "groq_noshare.db"))
        store = InMemoryCredentialStore()
        groq_ref = build_byok_credential_ref("groq", "llm_groq_default")
        store.set(groq_ref, "gsk_no_share_secret")

        strategy = ByokDirectStrategy(
            db_manager=db,
            credential_store=store,
            resolve_dns=False,
        )

        # No profiles at all -> accurate multi-provider LLM message
        llm_missing = await strategy.execute(
            AIExecutionRequest(
                capability=AICapability.LLM,
                action="generate",
                payload={"prompt": "hi"},
            )
        )
        assert llm_missing.success is False
        assert llm_missing.data["error_code"] == "provider_not_configured"
        assert "Google Gemini API key" not in (llm_missing.error_message or "")
        assert "Groq / Gemini / OpenRouter / Ollama" in (llm_missing.error_message or "")

        # Groq LLM profile with explicit stt_shared_with_groq=False -> blocks STT auto-share
        async with db.get_connection() as conn:
            await run_migrations(conn)
            repo = ProviderProfileRepository(conn)
            await repo.upsert(
                ProviderProfileRecord(
                    profile_id="llm_groq_default",
                    capability="llm",
                    provider="groq",
                    model_id="openai/gpt-oss-120b",
                    access_mode="byok_direct",
                    credential_ref=groq_ref,
                    base_url=GROQ_DEFAULT_BASE_URL,
                    status="configured",
                    disclosure_accepted=True,
                    extra_config_json={"llm_active": True, "stt_shared_with_groq": False},
                )
            )

        stt_missing = await strategy.execute(
            AIExecutionRequest(
                capability=AICapability.STT,
                action="transcribe",
                payload={
                    "audio_bytes_b64": base64.b64encode(_fake_wav_bytes()).decode("ascii"),
                    "mime_type": "audio/wav",
                    "duration_ms": 1000,
                },
            )
        )
        assert stt_missing.success is False
        assert stt_missing.data["error_code"] == "provider_not_configured"
        assert "Google Gemini API key" not in (stt_missing.error_message or "")
        assert "Groq Whisper / Gemini STT / Local Whisper" in (stt_missing.error_message or "")
