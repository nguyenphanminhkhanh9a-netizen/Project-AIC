"""Tests for data-driven `tts_pronunciation_map` (nanori/ateji Kanji -> Kana for TTS only)."""

from __future__ import annotations

import base64
import io
import wave
from pathlib import Path
from typing import Any

import pytest

from app.api.v1.orchestrator_deps import resolve_characters_dir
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
from app.domain.events import EventType
from app.orchestrator.conversation_orchestrator import ConversationOrchestrator
from app.orchestrator.prompt_composer import PromptComposer, apply_tts_pronunciation_map
from app.storage.database import DatabaseManager
from app.storage.migrations import run_migrations
from app.storage.repositories import (
    MessageRepository,
    ProviderProfileRecord,
    ProviderProfileRepository,
)


def _tiny_wav_b64() -> str:
    buf = io.BytesIO()
    with wave.open(buf, "wb") as wf:
        wf.setnchannels(1)
        wf.setsampwidth(2)
        wf.setframerate(16000)
        wf.writeframes(b"\x00\x00" * 160)
    return base64.b64encode(buf.getvalue()).decode("ascii")


class _FakeLLMStrategy:
    mode = AIAccessMode.BYOK_DIRECT

    def __init__(self, reply_ja: str, subtitle_vi: str) -> None:
        self._reply_ja = reply_ja
        self._subtitle_vi = subtitle_vi

    async def execute(self, request: AIExecutionRequest) -> AIExecutionResult:
        if request.capability == AICapability.LLM:
            turn = AssistantTurn(
                text=self._reply_ja,
                output_language="ja-JP",
                subtitle_translations={"vi-VN": self._subtitle_vi},
                emotion=EmotionState(label="shy", intensity=0.75),
            )
            return AIExecutionResult(
                capability=request.capability,
                success=True,
                data={"assistant_turn": turn.model_dump(mode="json")},
                route_used=self.mode,
            )
        raise AssertionError(f"Unexpected capability {request.capability}")


class _SpyTTSStrategy:
    mode = AIAccessMode.BYOK_DIRECT

    def __init__(self) -> None:
        self.captured_texts: list[str] = []
        self._wav_b64 = _tiny_wav_b64()

    async def execute(self, request: AIExecutionRequest) -> AIExecutionResult:
        self.captured_texts.append(str(request.payload.get("text", "")))
        return AIExecutionResult(
            capability=request.capability,
            success=True,
            data={"audio_bytes_b64": self._wav_b64, "mime_type": "audio/wav"},
            route_used=self.mode,
        )


class _SpyWs:
    def __init__(self) -> None:
        self.events: list[dict[str, Any]] = []

    async def send_json(self, payload: dict[str, Any]) -> None:
        self.events.append(payload)


class TestPersonaTTSPronunciationMap:
    def test_load_persona_reads_and_sorts_real_character_maps(self) -> None:
        chars_dir = resolve_characters_dir()
        miku = PromptComposer.load_persona(chars_dir / "miku_nakano")
        sora = PromptComposer.load_persona(chars_dir / "sora_kurosaki")

        assert len(miku.tts_pronunciation_map) == 23
        assert dict(miku.tts_pronunciation_map)["中野 三玖"] == "中野 みく"
        assert dict(miku.tts_pronunciation_map)["三玖"] == "みく"
        # Longest keys must come before shorter suffixes
        keys_miku = [k for k, _ in miku.tts_pronunciation_map]
        assert keys_miku.index("中野 三玖") < keys_miku.index("三玖")
        assert keys_miku.index("中野三玖") < keys_miku.index("三玖")

        assert len(sora.tts_pronunciation_map) == 2
        assert dict(sora.tts_pronunciation_map)["黒崎 蒼"] == "黒崎 そら"

    def test_load_persona_fail_soft_on_invalid_or_oversized_map(self, tmp_path: Path) -> None:
        pack_dir = tmp_path / "custom_char"
        (pack_dir / "config").mkdir(parents=True)

        # Missing tts_pronunciation_map -> ()
        (pack_dir / "config" / "persona.yaml").write_text(
            'character_id: "c1"\ndisplay_name: "C1"\nsystem_prompt_intro: "Hello"\n',
            encoding="utf-8",
        )
        assert PromptComposer.load_persona(pack_dir).tts_pronunciation_map == ()

        # Wrong type (list instead of dict) -> ()
        (pack_dir / "config" / "persona.yaml").write_text(
            'character_id: "c1"\ndisplay_name: "C1"\nsystem_prompt_intro: "Hello"\ntts_pronunciation_map:\n  - "a"\n',
            encoding="utf-8",
        )
        assert PromptComposer.load_persona(pack_dir).tts_pronunciation_map == ()

        # Filters empty, non-string, >64 char entries, and caps at 256
        lines = [
            'character_id: "c1"',
            'display_name: "C1"',
            'system_prompt_intro: "Hello"',
            "tts_pronunciation_map:",
            '  "": "empty"',
            '  "valid_empty_val": "   "',
            f'  "{"k" * 65}": "too_long_key"',
            f'  "too_long_val": "{"v" * 65}"',
            "  123: 456",
        ]
        for idx in range(270):
            lines.append(f'  "term_{idx}": "kana_{idx}"')
        (pack_dir / "config" / "persona.yaml").write_text("\n".join(lines), encoding="utf-8")

        loaded = PromptComposer.load_persona(pack_dir)
        assert len(loaded.tts_pronunciation_map) == 256
        loaded_dict = dict(loaded.tts_pronunciation_map)
        assert "" not in loaded_dict
        assert "valid_empty_val" not in loaded_dict
        assert "too_long_val" not in loaded_dict

    def test_apply_tts_pronunciation_map_miku_sora_spaces_and_single_pass(self) -> None:
        chars_dir = resolve_characters_dir()
        miku_map = PromptComposer.load_persona(chars_dir / "miku_nakano").tts_pronunciation_map
        sora_map = PromptComposer.load_persona(chars_dir / "sora_kurosaki").tts_pronunciation_map

        assert apply_tts_pronunciation_map("こんにちは、三玖です。", miku_map) == "こんにちは、みくです。"
        assert (
            apply_tts_pronunciation_map("あの…私の名前は中野 三玖です。", miku_map)
            == "あの…私の名前は中野 みくです。"
        )
        assert (
            apply_tts_pronunciation_map("あの…私の名前は中野\u3000三玖です。", miku_map)
            == "あの…私の名前は中野 みくです。"
        )
        assert (
            apply_tts_pronunciation_map("あの…私の名前は中野三玖です。", miku_map)
            == "あの…私の名前は中野 みくです。"
        )
        # Standalone 五月 ("Itsuki") vs calendar May exceptions ("五月に", "五月の", "五月病")
        assert (
            apply_tts_pronunciation_map("中野五月は五月に生まれた", miku_map)
            == "中野 いつきはごがつに生まれた"
        )
        assert (
            apply_tts_pronunciation_map("他の四人は、一花、二乃、五月、四葉です。", miku_map)
            == "他の四人は、いちか、二乃、いつき、よつばです。"
        )
        assert apply_tts_pronunciation_map("五月の風", miku_map) == "ごがつの風"
        assert apply_tts_pronunciation_map("五月病", miku_map) == "ごがつびょう"
        assert apply_tts_pronunciation_map("5月に会おう", miku_map) == "5月に会おう"

        # Sora Kurosaki
        assert apply_tts_pronunciation_map("黒崎 蒼です。", sora_map) == "黒崎 そらです。"
        assert apply_tts_pronunciation_map("黒崎\u3000蒼です。", sora_map) == "黒崎 そらです。"
        assert apply_tts_pronunciation_map("黒崎蒼です。", sora_map) == "黒崎 そらです。"
        # Standalone 蒼 ("blue") must NOT be altered
        assert apply_tts_pronunciation_map("蒼い空", sora_map) == "蒼い空"

        # Single-pass non-chaining
        assert apply_tts_pronunciation_map("A B", [("A", "B"), ("B", "C")]) == "B C"
        assert apply_tts_pronunciation_map("unchanged", ()) == "unchanged"

    def test_pyopenjtalk_reads_mapped_kanji_names_with_correct_kana(self) -> None:
        pyopenjtalk = pytest.importorskip("pyopenjtalk")
        chars_dir = resolve_characters_dir()
        miku_map = PromptComposer.load_persona(chars_dir / "miku_nakano").tts_pronunciation_map
        sora_map = PromptComposer.load_persona(chars_dir / "sora_kurosaki").tts_pronunciation_map

        miku_spoken = apply_tts_pronunciation_map("あの…私の名前は中野 三玖です。", miku_map)
        miku_kana = str(pyopenjtalk.g2p(miku_spoken, kana=True))
        assert "ナカノミク" in miku_kana
        assert "サンク" not in miku_kana

        sisters_spoken = apply_tts_pronunciation_map(
            "他の四人は、一花、二乃、五月、四葉です。", miku_map
        )
        sisters_kana = str(pyopenjtalk.g2p(sisters_spoken, kana=True))
        for expected in ("イチカ", "ニノ", "イツキ", "ヨツバ"):
            assert expected in sisters_kana, sisters_kana
        assert "ゴガツ" not in sisters_kana

        may_vs_itsuki_spoken = apply_tts_pronunciation_map(
            "中野五月は五月に生まれた", miku_map
        )
        may_vs_itsuki_kana = str(pyopenjtalk.g2p(may_vs_itsuki_spoken, kana=True))
        assert "ナカノイツキ" in may_vs_itsuki_kana
        assert "ゴガツ" in may_vs_itsuki_kana

        assert "ゴガツノ" in str(
            pyopenjtalk.g2p(apply_tts_pronunciation_map("五月の風", miku_map), kana=True)
        )
        assert "ゴガツビョー" in str(
            pyopenjtalk.g2p(apply_tts_pronunciation_map("五月病", miku_map), kana=True)
        )
        assert "ゴガツ" in str(
            pyopenjtalk.g2p(apply_tts_pronunciation_map("5月に会おう", miku_map), kana=True)
        )

        sora_spoken = apply_tts_pronunciation_map("こんにちは、黒崎 蒼です。", sora_map)
        sora_kana = str(pyopenjtalk.g2p(sora_spoken, kana=True))
        assert "クロサキソラ" in sora_kana
        assert "アオ" not in sora_kana

    def test_prompt_composer_forbids_literal_vietnamese_name_translation(self) -> None:
        chars_dir = resolve_characters_dir()
        miku = PromptComposer.load_persona(chars_dir / "miku_nakano")
        instruction = PromptComposer.build_system_instruction(miku)
        assert "NEVER translate Kanji character names literally into Vietnamese" in instruction
        assert "Ichika, Nino, Miku, Yotsuba, Itsuki" in instruction

    @pytest.mark.asyncio
    async def test_orchestrator_applies_map_to_tts_only_preserving_kanji_chat_and_db(
        self, tmp_path: Path
    ) -> None:
        db = DatabaseManager(str(tmp_path / "pron_orch.db"))
        async with db.get_connection() as conn:
            await run_migrations(conn)
            repo = ProviderProfileRepository(conn)
            await repo.upsert(
                ProviderProfileRecord(
                    profile_id="tts_onnx_default",
                    capability=AICapability.TTS.value,
                    provider="onnx_sbv2",
                    model_id="miku_nakano",
                    access_mode=AIAccessMode.BYOK_DIRECT.value,
                    status="configured",
                    extra_config_json={
                        "tts_enabled": True,
                        "sync_first_audio_with_text": True,
                    },
                )
            )

        hub = SessionHub()
        ws = _SpyWs()
        await hub.connect("conv-pron", ws)  # type: ignore[arg-type]

        original_kanji = "あの…私の名前は中野 三玖です。"
        fake_llm = _FakeLLMStrategy(original_kanji, "Ừm… tên mình là Nakano Miku.")
        spy_tts = _SpyTTSStrategy()

        class _HybridByokStrategy:
            mode = AIAccessMode.BYOK_DIRECT

            async def execute(self, request: AIExecutionRequest) -> AIExecutionResult:
                if request.capability == AICapability.LLM:
                    return await fake_llm.execute(request)
                return await spy_tts.execute(request)

        router = AIAccessRouter()
        router.register_strategy(_HybridByokStrategy())
        router.set_route(AICapability.LLM, AIAccessMode.BYOK_DIRECT)
        router.set_route(AICapability.TTS, AIAccessMode.BYOK_DIRECT)

        orch = ConversationOrchestrator(
            db_manager=db,
            ai_router=router,
            session_hub=hub,
            characters_dir=resolve_characters_dir(),
            prompt_composer=PromptComposer(),
            audio_store=EphemeralAudioStore(),
        )

        await orch.handle_user_text(
            "conv-pron",
            "Bạn tên gì thế?",
            character_id="miku_nakano",
        )

        # TTS received Kana-mapped text
        assert len(spy_tts.captured_texts) == 1
        assert spy_tts.captured_texts[0] == "あの…私の名前は中野 みくです。"

        # WebSocket chat bubble kept original Kanji
        resp_events = [
            e for e in ws.events if e.get("type") == EventType.ASSISTANT_RESPONSE.value
        ]
        assert len(resp_events) == 1
        assert resp_events[0]["payload"]["text"] == original_kanji

        # SQLite DB kept original Kanji
        async with db.get_connection() as conn:
            msg_repo = MessageRepository(conn)
            stored = await msg_repo.list_recent_by_conversation("conv-pron", limit=10)
            assistant_msgs = [m for m in stored if m.role == "assistant"]
            assert len(assistant_msgs) == 1
            assert assistant_msgs[0].text == original_kanji
