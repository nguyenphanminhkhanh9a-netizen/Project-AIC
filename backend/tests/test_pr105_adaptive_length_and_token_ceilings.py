"""Tests for PR #105: adaptive response length, safe token ceilings, and retry priority."""

from __future__ import annotations

import inspect
import json
from pathlib import Path
from typing import Any

import httpx
import pytest

from app.domain.contracts import AICapability, AIExecutionRequest
from app.orchestrator import prompt_composer as prompt_composer_mod
from app.orchestrator.prompt_composer import PromptComposer
from app.providers.byok_strategy import ByokDirectStrategy
from app.providers.gemini_llm import DEFAULT_GEMINI_MAX_OUTPUT_TOKENS, GeminiLLMProvider
from app.providers.local_strategy import LocalAccessStrategy
from app.providers.openai_compatible_llm import (
    DEFAULT_OPENAI_MAX_TOKENS,
    OpenAICompatibleLLMProvider,
)
from app.storage.database import DatabaseManager
from app.storage.migrations import run_migrations
from app.storage.repositories import ProviderProfileRecord, ProviderProfileRepository


class _FakeCredentialStore:
    def __init__(self, secrets: dict[str, str]) -> None:
        self._secrets = dict(secrets)

    def get(self, ref: str) -> str | None:
        return self._secrets.get(ref)

    def set(self, ref: str, value: str) -> None:
        self._secrets[ref] = value

    def delete(self, ref: str) -> bool:
        return self._secrets.pop(ref, None) is not None

    def exists(self, ref: str) -> bool:
        return ref in self._secrets

    def is_available(self) -> tuple[bool, str | None]:
        return True, None


def _gemini_ok_response() -> httpx.Response:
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
                                        "emotion": "happy",
                                        "intensity": 0.7,
                                        "reply_ja": "うん、話してあげるね。",
                                        "subtitle_vi": "Ừm, mình kể cho nghe nhé.",
                                    }
                                )
                            }
                        ]
                    }
                }
            ]
        },
    )


def _openai_ok_response(
    reply_ja: str = "うん、いいよ。",
    subtitle_vi: str = "Ừm, được chứ.",
) -> httpx.Response:
    return httpx.Response(
        200,
        json={
            "choices": [
                {
                    "finish_reason": "stop",
                    "message": {
                        "content": json.dumps(
                            {
                                "emotion": "happy",
                                "intensity": 0.7,
                                "reply_ja": reply_ja,
                                "subtitle_vi": subtitle_vi,
                            }
                        )
                    },
                }
            ]
        },
    )


def test_prompt_composer_adaptive_length_and_zero_vietnamese_hardcoding() -> None:
    pack_dir = (
        Path(__file__).resolve().parents[1] / "app" / "resources" / "characters" / "miku_nakano"
    )
    persona = PromptComposer.load_persona(pack_dir)
    sys_txt = PromptComposer.build_system_instruction(persona)

    assert '"emotion", "intensity", "reply_ja", "subtitle_vi"' in sys_txt
    assert "Adaptive length (match user intent and context in any language)" in sys_txt
    assert "NEVER merely promise to tell or explain and stop short" in sys_txt
    assert "Strict content parity" in sys_txt
    assert "~8-20 chars before the first comma or sentence break" in sys_txt

    # Ensure no hardcoded Vietnamese intent keyword list was added to prompt_composer.py
    src = inspect.getsource(prompt_composer_mod)
    for forbidden in ("kể chuyện", "giải thích", "dài ra", "target_sentences"):
        assert forbidden not in src


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("model_id", "is_deep_lane", "thinking_budget", "base_max_tokens", "expected_tokens"),
    [
        ("gemini-2.5-flash", False, 0, DEFAULT_GEMINI_MAX_OUTPUT_TOKENS, 1536),
        ("gemini-2.5-flash", True, 1024, DEFAULT_GEMINI_MAX_OUTPUT_TOKENS, 3072),
        ("gemini-2.0-flash", True, None, DEFAULT_GEMINI_MAX_OUTPUT_TOKENS, 2560),
        ("gemini-2.5-pro", False, None, DEFAULT_GEMINI_MAX_OUTPUT_TOKENS, 2048),
        ("gemini-2.5-pro", True, None, DEFAULT_GEMINI_MAX_OUTPUT_TOKENS, 3072),
        ("gemini-3-flash-preview", False, None, DEFAULT_GEMINI_MAX_OUTPUT_TOKENS, 2048),
        ("gemini-3-flash-preview", True, None, DEFAULT_GEMINI_MAX_OUTPUT_TOKENS, 3072),
        ("gemini-2.5-flash", False, 0, 4096, 4096),
    ],
)
async def test_gemini_token_ceiling_matrix(
    model_id: str,
    is_deep_lane: bool,
    thinking_budget: int | None,
    base_max_tokens: int,
    expected_tokens: int,
) -> None:
    captured: list[dict[str, Any]] = []

    def handler(request: httpx.Request) -> httpx.Response:
        captured.append(json.loads(request.content.decode("utf-8")))
        return _gemini_ok_response()

    provider = GeminiLLMProvider(
        api_key="AIzaFakeKey123",
        model_id=model_id,
        max_output_tokens=base_max_tokens,
        transport=httpx.MockTransport(handler),
    )
    await provider.generate_turn(
        "Hello",
        is_deep_lane=is_deep_lane,
        thinking_budget=thinking_budget,
    )
    assert captured[0]["generationConfig"]["maxOutputTokens"] == expected_tokens


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("model_id", "is_deep_lane", "expected_tokens"),
    [
        ("llama-3.3-70b-versatile", False, 1536),
        ("llama-3.3-70b-versatile", True, 2560),
        ("openai/gpt-oss-20b", False, 2048),
        ("openai/gpt-oss-20b", True, 3072),
        ("qwen/qwen3-32b", False, 2048),
        ("qwen/qwen3-32b", True, 3072),
    ],
)
async def test_openai_compatible_token_ceiling_matrix(
    model_id: str,
    is_deep_lane: bool,
    expected_tokens: int,
) -> None:
    captured: list[dict[str, Any]] = []

    def handler(request: httpx.Request) -> httpx.Response:
        captured.append(json.loads(request.content.decode("utf-8")))
        return _openai_ok_response()

    provider = OpenAICompatibleLLMProvider(
        provider_id="groq",
        model_id=model_id,
        base_url="https://api.groq.com/openai/v1",
        api_key="gsk_fake_key",
        max_tokens=DEFAULT_OPENAI_MAX_TOKENS,
        transport=httpx.MockTransport(handler),
    )
    await provider.generate_turn("Tell me a story", is_deep_lane=is_deep_lane)
    assert captured[0]["max_tokens"] == expected_tokens


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("model_id", "expected_retry_effort"),
    [
        ("openai/gpt-oss-120b", "low"),
        ("qwen/qwen3-32b", "none"),
    ],
)
async def test_retry_low_effort_overrides_reasoning_effort_override(
    model_id: str,
    expected_retry_effort: str,
) -> None:
    captured: list[dict[str, Any]] = []

    def handler(request: httpx.Request) -> httpx.Response:
        captured.append(json.loads(request.content.decode("utf-8")))
        if len(captured) == 1:
            return httpx.Response(
                200,
                json={"choices": [{"finish_reason": "length", "message": {"content": ""}}]},
            )
        return _openai_ok_response()

    provider = OpenAICompatibleLLMProvider(
        provider_id="groq",
        model_id=model_id,
        base_url="https://api.groq.com/openai/v1",
        api_key="gsk_fake_key",
        transport=httpx.MockTransport(handler),
    )
    turn = await provider.generate_turn(
        "Explain something complex",
        reasoning_effort_override="medium",
        is_deep_lane=True,
    )
    assert len(captured) == 2
    assert captured[0]["reasoning_effort"] == "medium"
    assert captured[0]["max_tokens"] == 3072
    assert captured[1]["reasoning_effort"] == expected_retry_effort
    assert captured[1]["max_tokens"] == 3072
    assert turn.text == "うん、いいよ。"


@pytest.mark.asyncio
async def test_streaming_long_story_fires_first_clause_and_preserves_full_text() -> None:
    long_ja = (
        "むかしむかし、静かな城下町に一人の武将がいました。"
        "ある雨の夜、彼は小さな茶屋に立ち寄り、一杯の温かいお茶を飲みながら民の声を聞きました。"
        "そして翌朝、誰も傷つけずに和解の道を選び、町には長い平和が戻ったのです。"
        "だからこそ、人の話を丁寧に聴く強さが一番大切なんだと私は思います。"
    )
    long_vi = (
        "Ngày xửa ngày xưa, ở một thị trấn yên bình dưới chân thành có một vị võ tướng. "
        "Một đêm mưa, ông ghé vào quán trà nhỏ và lặng lẽ lắng nghe câu chuyện của người dân. "
        "Sáng hôm sau, ông chọn con đường hòa giải để không ai phải chịu tổn thương, "
        "nhờ vậy thị trấn giữ được bình yên suốt nhiều năm dài. "
        "Vì thế mình luôn tin rằng sức mạnh biết lắng nghe mới là điều đáng quý nhất."
    )
    payload_str = json.dumps(
        {
            "emotion": "comforting",
            "intensity": 0.72,
            "reply_ja": long_ja,
            "subtitle_vi": long_vi,
        },
        ensure_ascii=False,
    )
    chunks = [payload_str[i : i + 28] for i in range(0, len(payload_str), 28)]
    sse_lines = []
    for piece in chunks:
        sse_lines.append(
            "data: " + json.dumps({"choices": [{"delta": {"content": piece}}]}, ensure_ascii=False)
        )
    sse_lines.append("data: [DONE]")
    sse_body = "\n\n".join(sse_lines) + "\n\n"

    def handler(_request: httpx.Request) -> httpx.Response:
        return httpx.Response(
            200,
            headers={"content-type": "text/event-stream"},
            content=sse_body.encode("utf-8"),
        )

    first_clauses: list[tuple[str, str]] = []

    def on_first_clause(clause_text: str, emotion: str, _intensity: float) -> None:
        first_clauses.append((clause_text, emotion))

    provider = OpenAICompatibleLLMProvider(
        provider_id="groq",
        model_id="openai/gpt-oss-120b",
        base_url="https://api.groq.com/openai/v1",
        api_key="gsk_fake_key",
        transport=httpx.MockTransport(handler),
    )
    turn = await provider.generate_turn(
        "Tell me a complete story",
        on_first_clause=on_first_clause,
        is_deep_lane=True,
    )
    assert len(first_clauses) >= 1
    assert first_clauses[0][1] == "comforting"
    assert len(first_clauses[0][0]) < len(long_ja)
    assert turn.text == long_ja
    assert turn.subtitle_translations["vi-VN"] == long_vi


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("response_mode", "model_id", "expected_tokens"),
    [
        ("fast", "llama-3.3-70b-versatile", 1536),
        ("deep", "llama-3.3-70b-versatile", 2560),
        ("fast", "openai/gpt-oss-20b", 2048),
        ("deep", "openai/gpt-oss-120b", 3072),
    ],
)
async def test_byok_strategy_forwards_is_deep_lane_to_openai_adapter(
    tmp_path: Path,
    response_mode: str,
    model_id: str,
    expected_tokens: int,
) -> None:
    db = DatabaseManager(str(tmp_path / "byok_lane.db"))
    async with db.get_connection() as conn:
        await run_migrations(conn)
        repo = ProviderProfileRepository(conn)
        await repo.upsert(
            ProviderProfileRecord(
                profile_id="llm_groq_default",
                capability="llm",
                provider="groq",
                model_id=model_id,
                access_mode="byok_direct",
                credential_ref="cred_groq",
                base_url="https://api.groq.com/openai/v1",
                status="configured",
                disclosure_accepted=True,
                extra_config_json={
                    "llm_active": True,
                    "response_mode": response_mode,
                    "fast_model_id": model_id,
                    "deep_model_id": model_id,
                },
            )
        )

    captured: list[dict[str, Any]] = []

    def handler(request: httpx.Request) -> httpx.Response:
        captured.append(json.loads(request.content.decode("utf-8")))
        return _openai_ok_response()

    strategy = ByokDirectStrategy(
        db_manager=db,
        credential_store=_FakeCredentialStore({"cred_groq": "gsk_fake_key"}),
        transport=httpx.MockTransport(handler),
        resolve_dns=False,
    )
    res = await strategy.execute(
        AIExecutionRequest(
            capability=AICapability.LLM,
            action="generate_turn",
            payload={"prompt": "Hello", "system_instruction": "System"},
        )
    )
    assert res.success is True
    assert captured[0]["max_tokens"] == expected_tokens


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("response_mode", "expected_tokens"),
    [
        ("fast", 1536),
        ("deep", 2560),
    ],
)
async def test_local_strategy_forwards_is_deep_lane_to_ollama_adapter(
    tmp_path: Path,
    response_mode: str,
    expected_tokens: int,
) -> None:
    db = DatabaseManager(str(tmp_path / "local_lane.db"))
    async with db.get_connection() as conn:
        await run_migrations(conn)
        repo = ProviderProfileRepository(conn)
        await repo.upsert(
            ProviderProfileRecord(
                profile_id="llm_ollama_default",
                capability="llm",
                provider="ollama",
                model_id="llama3.2:3b",
                access_mode="local",
                credential_ref="",
                base_url="http://127.0.0.1:11434/v1",
                status="configured",
                disclosure_accepted=True,
                extra_config_json={"llm_active": True, "response_mode": response_mode},
            )
        )

    captured: list[dict[str, Any]] = []

    def handler(request: httpx.Request) -> httpx.Response:
        captured.append(json.loads(request.content.decode("utf-8")))
        return _openai_ok_response()

    strategy = LocalAccessStrategy(
        db_manager=db,
        transport=httpx.MockTransport(handler),
    )
    res = await strategy.execute(
        AIExecutionRequest(
            capability=AICapability.LLM,
            action="generate_turn",
            payload={"prompt": "Hello", "system_instruction": "System"},
        )
    )
    assert res.success is True
    assert captured[0]["max_tokens"] == expected_tokens
