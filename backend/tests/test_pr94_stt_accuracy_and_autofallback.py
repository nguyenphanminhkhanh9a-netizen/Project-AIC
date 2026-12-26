"""PR #94 tests: Gemini 3.1 STT, 404 model recovery, 429/timeout failover, shared key, enhancer & prompt echo."""

from __future__ import annotations

import base64
import io
import json
import wave
from pathlib import Path
from types import SimpleNamespace
from typing import Any

import httpx
import numpy as np
import pytest
from fastapi.testclient import TestClient

from app.api.v1.orchestrator_deps import build_orchestrator_from_state
from app.core.audio_store import EphemeralAudioStore
from app.core.config import settings
from app.core.credential_store import InMemoryCredentialStore, build_byok_credential_ref
from app.core.session_hub import SessionHub
from app.domain.contracts import (
    AIAccessMode,
    AIAccessRouter,
    AICapability,
    AIExecutionRequest,
    AIExecutionResult,
)
from app.main import create_app
from app.orchestrator.conversation_orchestrator import ConversationOrchestrator
from app.providers.byok_strategy import ByokDirectStrategy
from app.providers.gemini import DEFAULT_GEMINI_BASE_URL
from app.providers.gemini_stt import (
    DEFAULT_GEMINI_STT_MODEL,
    GeminiSTTProvider,
    STTProviderError,
)
from app.providers.groq_stt import DEFAULT_GROQ_STT_MODEL
from app.providers.openai_compatible_llm import GROQ_DEFAULT_BASE_URL
from app.providers.stt_audio_enhancer import enhance_wav_for_stt
from app.providers.stt_noise_filter import (
    build_stt_context_prompt,
    filter_whisper_transcript,
    resolve_stt_language,
)
from app.storage.database import DatabaseManager
from app.storage.migrations import run_migrations
from app.storage.repositories import (
    MessageRepository,
    ProviderProfileRecord,
    ProviderProfileRepository,
)

CHARACTERS_DIR = Path(__file__).resolve().parents[1] / "app" / "resources" / "characters"


def _encode_pcm16_wav(samples: np.ndarray, sample_rate: int = 16000) -> bytes:
    pcm = np.clip(np.round(samples * 32767.0), -32768.0, 32767.0).astype("<i2")
    buf = io.BytesIO()
    with wave.open(buf, "wb") as wf:
        wf.setnchannels(1)
        wf.setsampwidth(2)
        wf.setframerate(sample_rate)
        wf.writeframes(pcm.tobytes())
    return buf.getvalue()


def _decode_pcm16_wav(wav_bytes: bytes) -> tuple[np.ndarray, int, int]:
    with wave.open(io.BytesIO(wav_bytes), "rb") as wf:
        sr = wf.getframerate()
        n_frames = wf.getnframes()
        raw = wf.readframes(n_frames)
    return np.frombuffer(raw, dtype="<i2").astype(np.float64) / 32768.0, sr, n_frames


def _gemini_stt_ok(text: str = "thời tiết hôm nay", lang: str = "vi-VN") -> httpx.Response:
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
                                        "text": text,
                                        "detected_language": lang,
                                        "confidence": 0.96,
                                    }
                                )
                            }
                        ]
                    }
                }
            ]
        },
    )


# ---------------------------------------------------------------------------
# 1. GeminiSTTProvider: thinkingLevel minimal, 400 fallback, 404 preserved
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_gemini_stt_thinking_minimal_and_400_fallback() -> None:
    seen_bodies: list[dict[str, Any]] = []

    def handler(request: httpx.Request) -> httpx.Response:
        body = json.loads(request.content.decode("utf-8"))
        seen_bodies.append(body)
        if len(seen_bodies) == 1:
            return httpx.Response(400, json={"error": {"message": "Unknown field thinkingLevel"}})
        return _gemini_stt_ok("hello world", "en-US")

    wav = _encode_pcm16_wav(np.zeros(1024, dtype=np.float64))
    p3 = GeminiSTTProvider(
        api_key="AIzaFakeTest",
        model_id=DEFAULT_GEMINI_STT_MODEL,
        transport=httpx.MockTransport(handler),
    )
    res = await p3.transcribe(wav, language=None, mime_type="audio/wav", duration_ms=1000)
    assert res.text == "hello world"
    assert res.detected_language == "en-US"
    assert len(seen_bodies) == 2
    assert seen_bodies[0]["generationConfig"]["thinkingConfig"] == {"thinkingLevel": "minimal"}
    assert "thinkingConfig" not in seen_bodies[1]["generationConfig"]

    # Non-gemini-3 model must NOT send thinkingConfig
    seen_v2: list[dict[str, Any]] = []

    def handler_v2(request: httpx.Request) -> httpx.Response:
        seen_v2.append(json.loads(request.content.decode("utf-8")))
        return _gemini_stt_ok("ok", "en-US")

    p2 = GeminiSTTProvider(
        api_key="AIzaFakeTest",
        model_id="gemini-2.5-flash",
        transport=httpx.MockTransport(handler_v2),
    )
    await p2.transcribe(wav, language="en", mime_type="audio/wav", duration_ms=1000)
    assert "thinkingConfig" not in seen_v2[0]["generationConfig"]

    # HTTP 404 still raises STTProviderError("model_not_found")
    p404 = GeminiSTTProvider(
        api_key="AIzaFakeTest",
        model_id="gemini-2.5-flash",
        transport=httpx.MockTransport(lambda _r: httpx.Response(404, json={"error": "not found"})),
    )
    with pytest.raises(STTProviderError) as exc_info:
        await p404.transcribe(wav, language="vi", mime_type="audio/wav", duration_ms=1000)
    assert exc_info.value.error_code == "model_not_found"

    # Timeout during HTTP 400 thinkingConfig fallback maps cleanly to STTProviderError("network_error")
    fb_calls = 0

    def handler_fb_timeout(_request: httpx.Request) -> httpx.Response:
        nonlocal fb_calls
        fb_calls += 1
        if fb_calls == 1:
            return httpx.Response(400, json={"error": {"message": "Unknown field thinkingLevel"}})
        raise httpx.ReadTimeout("fallback timeout")

    p_fb_timeout = GeminiSTTProvider(
        api_key="AIzaFakeTest",
        model_id=DEFAULT_GEMINI_STT_MODEL,
        transport=httpx.MockTransport(handler_fb_timeout),
    )
    with pytest.raises(STTProviderError) as fb_exc:
        await p_fb_timeout.transcribe(wav, language=None, mime_type="audio/wav", duration_ms=1000)
    assert fb_exc.value.error_code == "network_error"
    assert fb_calls == 2


# ---------------------------------------------------------------------------
# 2. ByokDirectStrategy: 404 recovery, shared Gemini key, 429/timeout failover
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_byok_gemini_404_model_recovery_shared_key_and_auto_lang(tmp_path: Path) -> None:
    db = DatabaseManager(str(tmp_path / "gemini_404.db"))
    store = InMemoryCredentialStore()
    gem_llm_ref = build_byok_credential_ref("gemini", "llm_gemini_default")
    store.set(gem_llm_ref, "AIzaFakeSharedKey")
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
                credential_ref=gem_llm_ref,
                base_url=DEFAULT_GEMINI_BASE_URL,
                status="configured",
                disclosure_accepted=True,
                extra_config_json={"llm_active": True},
            )
        )
        await repo.upsert(
            ProviderProfileRecord(
                profile_id="stt_gemini_default",
                capability="stt",
                provider="gemini",
                model_id="gemini-2.5-flash",
                access_mode="byok_direct",
                credential_ref=build_byok_credential_ref("gemini", "stt_gemini_default"),
                base_url=DEFAULT_GEMINI_BASE_URL,
                status="configured",
                disclosure_accepted=True,
                extra_config_json={"stt_active": True, "stt_shared_with_gemini": True},
            )
        )

    called_urls: list[str] = []
    seen_texts: list[str] = []

    def handler(request: httpx.Request) -> httpx.Response:
        called_urls.append(str(request.url))
        body = json.loads(request.content.decode("utf-8"))
        seen_texts.append(body["contents"][0]["parts"][0]["text"])
        if "gemini-2.5-flash" in str(request.url):
            return httpx.Response(404, json={"error": "deprecated"})
        return _gemini_stt_ok("こんにちは", "ja-JP")

    strategy = ByokDirectStrategy(
        db_manager=db,
        credential_store=store,
        stt_transport=httpx.MockTransport(handler),
        resolve_dns=False,
    )
    wav_b64 = base64.b64encode(_encode_pcm16_wav(np.zeros(1024, dtype=np.float64))).decode("ascii")
    res = await strategy.execute(
        AIExecutionRequest(
            capability=AICapability.STT,
            action="transcribe",
            payload={"audio_bytes_b64": wav_b64, "mime_type": "audio/wav", "duration_ms": 1000},
        )
    )
    assert res.success is True
    assert res.data["model_id"] == DEFAULT_GEMINI_STT_MODEL
    assert res.data["shared_from_llm_profile"] is True
    assert "Auto-detect" in seen_texts[0]
    assert any("gemini-2.5-flash" in u for u in called_urls)
    assert any(DEFAULT_GEMINI_STT_MODEL in u for u in called_urls)


@pytest.mark.asyncio
async def test_byok_cross_provider_failover_on_429_timeout_and_respects_disable_flag(
    tmp_path: Path,
) -> None:
    db = DatabaseManager(str(tmp_path / "failover.db"))
    store = InMemoryCredentialStore()
    gem_ref = build_byok_credential_ref("gemini", "stt_gemini_default")
    groq_ref = build_byok_credential_ref("groq", "llm_groq_default")
    store.set(gem_ref, "AIzaFakePrimary")
    store.set(groq_ref, "gsk_fake_secondary")

    async with db.get_connection() as conn:
        await run_migrations(conn)
        repo = ProviderProfileRepository(conn)
        await repo.upsert(
            ProviderProfileRecord(
                profile_id="stt_gemini_default",
                capability="stt",
                provider="gemini",
                model_id=DEFAULT_GEMINI_STT_MODEL,
                access_mode="byok_direct",
                credential_ref=gem_ref,
                base_url=DEFAULT_GEMINI_BASE_URL,
                status="configured",
                disclosure_accepted=True,
                extra_config_json={"stt_active": True, "stt_language": "vi"},
            )
        )
        await repo.upsert(
            ProviderProfileRecord(
                profile_id="llm_groq_default",
                capability="llm",
                provider="groq",
                model_id="llama-3.3-70b-versatile",
                access_mode="byok_direct",
                credential_ref=groq_ref,
                base_url=GROQ_DEFAULT_BASE_URL,
                status="configured",
                disclosure_accepted=True,
                extra_config_json={"llm_active": True, "stt_shared_with_groq": True},
            )
        )

    mode = {"gemini": "429"}

    def handler(request: httpx.Request) -> httpx.Response:
        if "generativelanguage.googleapis.com" in str(request.url):
            if mode["gemini"] == "429":
                return httpx.Response(429, json={"error": "rate limit"})
            raise httpx.ReadTimeout("slow gemini")
        return httpx.Response(200, json={"text": "tắt nhạc đi", "language": "vietnamese", "segments": []})

    strategy = ByokDirectStrategy(
        db_manager=db,
        credential_store=store,
        stt_transport=httpx.MockTransport(handler),
        resolve_dns=False,
    )
    wav_b64 = base64.b64encode(_encode_pcm16_wav(np.zeros(1024, dtype=np.float64))).decode("ascii")
    req = AIExecutionRequest(
        capability=AICapability.STT,
        action="transcribe",
        payload={"audio_bytes_b64": wav_b64, "mime_type": "audio/wav", "duration_ms": 1000},
    )

    # 1. 429 quota_exceeded -> fails over smoothly to Groq Whisper
    res_429 = await strategy.execute(req)
    assert res_429.success is True
    assert res_429.data["provider"] == "groq"
    assert res_429.data["model_id"] == DEFAULT_GROQ_STT_MODEL
    assert res_429.data["fallback_from"] == "gemini"

    # 2. Timeout network_error -> fails over smoothly to Groq Whisper
    mode["gemini"] = "timeout"
    res_timeout = await strategy.execute(req)
    assert res_timeout.success is True
    assert res_timeout.data["fallback_from"] == "gemini"

    # 3. Respect explicit stt_shared_with_groq=False -> does NOT fall back to Groq
    mode["gemini"] = "429"
    async with db.get_connection() as conn:
        repo = ProviderProfileRepository(conn)
        existing = await repo.get("llm_groq_default")
        assert existing is not None
        await repo.upsert(
            ProviderProfileRecord(
                **{
                    **existing.__dict__,
                    "extra_config_json": {"llm_active": True, "stt_shared_with_groq": False},
                }
            )
        )
    res_blocked = await strategy.execute(req)
    assert res_blocked.success is False
    assert res_blocked.data["error_code"] == "quota_exceeded"


@pytest.mark.asyncio
async def test_byok_single_key_429_returns_quota_error_without_crash(tmp_path: Path) -> None:
    db = DatabaseManager(str(tmp_path / "single_key.db"))
    store = InMemoryCredentialStore()
    gem_ref = build_byok_credential_ref("gemini", "stt_gemini_default")
    store.set(gem_ref, "AIzaOnlyOneKey")
    async with db.get_connection() as conn:
        await run_migrations(conn)
        await ProviderProfileRepository(conn).upsert(
            ProviderProfileRecord(
                profile_id="stt_gemini_default",
                capability="stt",
                provider="gemini",
                model_id=DEFAULT_GEMINI_STT_MODEL,
                access_mode="byok_direct",
                credential_ref=gem_ref,
                base_url=DEFAULT_GEMINI_BASE_URL,
                status="configured",
                disclosure_accepted=True,
                extra_config_json={"stt_active": True},
            )
        )

    strategy = ByokDirectStrategy(
        db_manager=db,
        credential_store=store,
        stt_transport=httpx.MockTransport(lambda _r: httpx.Response(429, json={"error": "quota"})),
        resolve_dns=False,
    )
    wav_b64 = base64.b64encode(_encode_pcm16_wav(np.zeros(1024, dtype=np.float64))).decode("ascii")
    res = await strategy.execute(
        AIExecutionRequest(
            capability=AICapability.STT,
            action="transcribe",
            payload={"audio_bytes_b64": wav_b64, "mime_type": "audio/wav", "duration_ms": 1000},
        )
    )
    assert res.success is False
    assert res.data["error_code"] == "quota_exceeded"


@pytest.mark.asyncio
async def test_byok_groq_429_failover_ignores_stale_gemini_2_5_model_id(tmp_path: Path) -> None:
    db = DatabaseManager(str(tmp_path / "failover_stale_gemini.db"))
    store = InMemoryCredentialStore()
    groq_ref = build_byok_credential_ref("groq", "stt_groq_default")
    gem_llm_ref = build_byok_credential_ref("gemini", "llm_gemini_default")
    store.set(groq_ref, "gsk_fake_primary")
    store.set(gem_llm_ref, "AIzaFakeGeminiShared")

    async with db.get_connection() as conn:
        await run_migrations(conn)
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
                extra_config_json={"stt_active": True, "stt_language": "vi"},
            )
        )
        await repo.upsert(
            ProviderProfileRecord(
                profile_id="stt_gemini_default",
                capability="stt",
                provider="gemini",
                model_id="gemini-2.5-flash",
                access_mode="byok_direct",
                credential_ref=build_byok_credential_ref("gemini", "stt_gemini_default"),
                base_url=DEFAULT_GEMINI_BASE_URL,
                status="configured",
                disclosure_accepted=True,
                extra_config_json={"stt_active": False, "stt_shared_with_gemini": True},
            )
        )
        await repo.upsert(
            ProviderProfileRecord(
                profile_id="llm_gemini_default",
                capability="llm",
                provider="gemini",
                model_id="gemini-2.5-flash",
                access_mode="byok_direct",
                credential_ref=gem_llm_ref,
                base_url=DEFAULT_GEMINI_BASE_URL,
                status="configured",
                disclosure_accepted=True,
                extra_config_json={"llm_active": True, "stt_shared_with_gemini": True},
            )
        )

    called_urls: list[str] = []

    def handler(request: httpx.Request) -> httpx.Response:
        url = str(request.url)
        called_urls.append(url)
        if "api.groq.com" in url:
            return httpx.Response(429, json={"error": "rate limit"})
        if "gemini-2.5-flash" in url:
            return httpx.Response(404, json={"error": "deprecated"})
        return _gemini_stt_ok("xin chào", "vi-VN")

    strategy = ByokDirectStrategy(
        db_manager=db,
        credential_store=store,
        stt_transport=httpx.MockTransport(handler),
        resolve_dns=False,
    )
    wav_b64 = base64.b64encode(_encode_pcm16_wav(np.zeros(1024, dtype=np.float64))).decode("ascii")
    res = await strategy.execute(
        AIExecutionRequest(
            capability=AICapability.STT,
            action="transcribe",
            payload={"audio_bytes_b64": wav_b64, "mime_type": "audio/wav", "duration_ms": 1000},
        )
    )
    assert res.success is True
    assert res.data["provider"] == "gemini"
    assert res.data["model_id"] == DEFAULT_GEMINI_STT_MODEL
    assert res.data["fallback_from"] == "groq"
    assert not any("gemini-2.5-flash" in u for u in called_urls)
    assert any(DEFAULT_GEMINI_STT_MODEL in u for u in called_urls)


@pytest.mark.asyncio
async def test_byok_gemini_404_recovery_stops_early_on_invalid_api_key(tmp_path: Path) -> None:
    db = DatabaseManager(str(tmp_path / "gemini_401_stop.db"))
    store = InMemoryCredentialStore()
    gem_ref = build_byok_credential_ref("gemini", "stt_gemini_default")
    store.set(gem_ref, "AIzaBadKey")

    async with db.get_connection() as conn:
        await run_migrations(conn)
        await ProviderProfileRepository(conn).upsert(
            ProviderProfileRecord(
                profile_id="stt_gemini_default",
                capability="stt",
                provider="gemini",
                model_id="gemini-2.5-flash",
                access_mode="byok_direct",
                credential_ref=gem_ref,
                base_url=DEFAULT_GEMINI_BASE_URL,
                status="configured",
                disclosure_accepted=True,
                extra_config_json={"stt_active": True},
            )
        )

    called_urls: list[str] = []

    def handler(request: httpx.Request) -> httpx.Response:
        url = str(request.url)
        called_urls.append(url)
        if "gemini-2.5-flash" in url:
            return httpx.Response(404, json={"error": "deprecated"})
        return httpx.Response(401, json={"error": {"message": "API key not valid"}})

    strategy = ByokDirectStrategy(
        db_manager=db,
        credential_store=store,
        stt_transport=httpx.MockTransport(handler),
        resolve_dns=False,
    )
    wav_b64 = base64.b64encode(_encode_pcm16_wav(np.zeros(1024, dtype=np.float64))).decode("ascii")
    res = await strategy.execute(
        AIExecutionRequest(
            capability=AICapability.STT,
            action="transcribe",
            payload={"audio_bytes_b64": wav_b64, "mime_type": "audio/wav", "duration_ms": 1000},
        )
    )
    assert res.success is False
    assert len(called_urls) == 2
    assert "gemini-2.5-flash" in called_urls[0]
    assert DEFAULT_GEMINI_STT_MODEL in called_urls[1]


# ---------------------------------------------------------------------------
# 3. Enhancer DSP + Truncated WAV + Fail-safe Orchestrator + Prompt Echo + Merge
# ---------------------------------------------------------------------------


def test_enhance_wav_dsp_and_truncated_guards() -> None:
    sr = 16000
    t = np.arange(sr, dtype=np.float64) / sr
    amp_quiet = 10.0 ** (-32.0 / 20.0) * np.sqrt(2.0)
    dull = 0.2 + amp_quiet * np.sin(2.0 * np.pi * 450.0 * t) + (amp_quiet * 0.15) * np.sin(
        2.0 * np.pi * 2600.0 * t
    )
    out, out_sr, out_frames = _decode_pcm16_wav(enhance_wav_for_stt(_encode_pcm16_wav(dull, sr)))
    assert out_sr == sr
    assert out_frames == sr
    assert abs(float(np.mean(out))) < 0.01
    assert float(np.max(np.abs(out))) <= 0.892

    # Silence stays silent
    zeros = _encode_pcm16_wav(np.zeros(sr, dtype=np.float64), sr)
    z_out, _, _ = _decode_pcm16_wav(enhance_wav_for_stt(zeros))
    assert float(np.max(np.abs(z_out))) == 0.0

    # Truncated odd-byte 16/24/32-bit and >8 channels bypass cleanly
    wav16 = _encode_pcm16_wav(np.ones(1024, dtype=np.float64) * 0.05, sr)
    assert enhance_wav_for_stt(wav16[:-1]) == wav16[:-1]
    buf24 = io.BytesIO()
    with wave.open(buf24, "wb") as wf:
        wf.setnchannels(1)
        wf.setsampwidth(3)
        wf.setframerate(sr)
        wf.writeframes(b"\x01\x02\x03" * 1024)
    assert enhance_wav_for_stt(buf24.getvalue()[:-1]) == buf24.getvalue()[:-1]
    buf32 = io.BytesIO()
    with wave.open(buf32, "wb") as wf:
        wf.setnchannels(1)
        wf.setsampwidth(4)
        wf.setframerate(sr)
        wf.writeframes(np.zeros(1024, dtype="<i4").tobytes())
    assert enhance_wav_for_stt(buf32.getvalue()[:-2]) == buf32.getvalue()[:-2]
    buf9ch = io.BytesIO()
    with wave.open(buf9ch, "wb") as wf:
        wf.setnchannels(9)
        wf.setsampwidth(2)
        wf.setframerate(sr)
        wf.writeframes(np.zeros(1024 * 9, dtype="<i2").tobytes())
    assert enhance_wav_for_stt(buf9ch.getvalue()) == buf9ch.getvalue()


class _FakeSttLlmStrategy:
    mode: AIAccessMode = AIAccessMode.BYOK_DIRECT

    def __init__(self, detected_language: str = "ko-KR") -> None:
        self.detected_language = detected_language
        self.captured_audio: list[bytes] = []

    async def execute(self, request: AIExecutionRequest) -> AIExecutionResult:
        if request.capability == AICapability.STT:
            self.captured_audio.append(base64.b64decode(request.payload["audio_bytes_b64"]))
            return AIExecutionResult(
                success=True,
                route_used=AIAccessMode.BYOK_DIRECT,
                capability=AICapability.STT,
                data={
                    "transcript": {
                        "text": "안녕하세요",
                        "detected_language": self.detected_language,
                        "language_confidence": 0.95,
                        "provider": "gemini",
                        "duration_ms": 1000,
                    }
                },
            )
        return AIExecutionResult(
            success=True,
            route_used=AIAccessMode.BYOK_DIRECT,
            capability=AICapability.LLM,
            data={
                "assistant_turn": {
                    "turn_id": "t-1",
                    "text": "こんにちは！",
                    "output_language": "ja-JP",
                    "subtitle_translations": {"vi-VN": "Xin chào!"},
                    "emotion": {"label": "happy", "intensity": 0.7},
                }
            },
        )


@pytest.mark.asyncio
async def test_orchestrator_failsafe_enhancer_and_dynamic_locale(tmp_path: Path) -> None:
    db = DatabaseManager(str(tmp_path / "orch_pr94.db"))
    strategy = _FakeSttLlmStrategy("ko-KR")
    router = AIAccessRouter()
    router.register_strategy(strategy)
    router.set_route(AICapability.STT, AIAccessMode.BYOK_DIRECT)
    router.set_route(AICapability.LLM, AIAccessMode.BYOK_DIRECT)

    def _boom(_audio: bytes, _mime: str) -> bytes:
        raise RuntimeError("boom")

    orch = ConversationOrchestrator(
        db_manager=db,
        ai_router=router,
        session_hub=SessionHub(),
        audio_store=EphemeralAudioStore(),
        characters_dir=CHARACTERS_DIR,
        audio_enhancer=_boom,
    )
    raw_wav = _encode_pcm16_wav(np.ones(1024, dtype=np.float64) * 0.05)
    outcome = await orch.handle_user_audio("conv-ko", raw_wav, mime_type="audio/wav", duration_ms=500)
    assert not outcome.ignored_empty
    assert strategy.captured_audio == [raw_wav]

    async with db.get_connection() as conn:
        await run_migrations(conn)
        msgs = await MessageRepository(conn).list_by_conversation("conv-ko")
    assert next(m for m in msgs if m.role == "user").locale == "ko-KR"

    # Composition root injects enhance_wav_for_stt
    di_orch = await build_orchestrator_from_state(
        SimpleNamespace(
            db_manager=db,
            credential_store=InMemoryCredentialStore(),
            ai_router=router,
            audio_store=EphemeralAudioStore(),
            characters_dir=CHARACTERS_DIR,
        ),
        SessionHub(),
    )
    assert di_orch._audio_enhancer is enhance_wav_for_stt


def test_prompt_echo_stripping_and_stt_profile_merge(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    assert resolve_stt_language(None, None) == "vi"
    vi_prompt = build_stt_context_prompt("vi")
    assert filter_whisper_transcript(f"{vi_prompt} {vi_prompt}", prompt_hint=vi_prompt) == ""
    assert (
        filter_whisper_transcript(
            f"{vi_prompt} Thời tiết hôm nay thế nào",
            prompt_hint=vi_prompt,
        )
        == "Thời tiết hôm nay thế nào"
    )
    assert (
        filter_whisper_transcript("Nakano Miku ơi, bật nhạc đi", prompt_hint="Nakano Miku.")
        == "Nakano Miku ơi, bật nhạc đi"
    )

    test_app = create_app()
    test_app.state.db_manager = DatabaseManager(str(tmp_path / "stt_merge.db"))
    test_app.state.credential_store = InMemoryCredentialStore()
    test_app.state.auto_warmup_onnx_on_boot = False
    monkeypatch.setattr(settings, "session_token", "pr94-tok")
    headers = {"X-AIC-Session-Token": "pr94-tok"}

    with TestClient(test_app) as client:
        r1 = client.post(
            "/api/v1/providers/profiles",
            headers=headers,
            json={
                "profile_id": "stt_local_default",
                "capability": "stt",
                "provider": "faster_whisper",
                "model_id": "small",
                "access_mode": "local",
                "disclosure_accepted": True,
                "extra_config": {"stt_active": True, "device": "cuda", "custom_flag": "keep_me"},
            },
        )
        assert r1.status_code == 200
        r2 = client.post(
            "/api/v1/providers/profiles",
            headers=headers,
            json={
                "profile_id": "stt_local_default",
                "capability": "stt",
                "provider": "faster_whisper",
                "model_id": "small",
                "access_mode": "local",
                "disclosure_accepted": True,
                "extra_config": {"stt_language": "ko"},
            },
        )
        assert r2.status_code == 200
        merged = r2.json()["extra_config"]
        assert merged["stt_language"] == "ko"
        assert merged["device"] == "cuda"
        assert merged["custom_flag"] == "keep_me"
