"""Persona-driven prompt & bounded history composer (ADR-004 / M1 Task 1.2).

Loads character persona from `config/persona.yaml` inside the character pack
instead of hardcoding character traits inside the orchestrator.
"""

from __future__ import annotations

from collections.abc import Sequence
from dataclasses import dataclass
from pathlib import Path
from typing import Any

import yaml

from app.storage.character_pack import CharacterPackLoader
from app.storage.repositories import MemoryRecord, MessageRecord


@dataclass(frozen=True)
class CharacterPersona:
    """Validated persona loaded from a character pack's `config/persona.yaml`."""

    character_id: str
    display_name: str
    locale: str
    system_prompt_intro: str
    default_tone: str
    favorite_topics: tuple[str, ...]


class PromptComposer:
    """Composes system instructions and bounded conversation context windows."""

    def __init__(self, *, max_history_messages: int = 8) -> None:
        self._max_history_messages = max(0, max_history_messages)

    @property
    def max_history_messages(self) -> int:
        """Return configured sliding context window size."""
        return self._max_history_messages

    @staticmethod
    def load_persona(pack_dir: Path) -> CharacterPersona:
        """Load and validate `config/persona.yaml` safely within `pack_dir`."""
        persona_path = CharacterPackLoader.safe_resolve_path(pack_dir, "config/persona.yaml")
        if not persona_path.is_file():
            raise FileNotFoundError(
                f"Persona configuration not found at '{persona_path}'."
            )
        raw = yaml.safe_load(persona_path.read_text(encoding="utf-8"))
        if not isinstance(raw, dict):
            raise TypeError("persona.yaml must parse to a YAML mapping.")

        system_intro = str(raw.get("system_prompt_intro", "")).strip()
        if not system_intro:
            raise ValueError("persona.yaml must define a non-empty 'system_prompt_intro'.")

        raw_fallbacks = raw.get("fallbacks")
        fallbacks: dict[str, Any] = raw_fallbacks if isinstance(raw_fallbacks, dict) else {}
        raw_topics = fallbacks.get("favorite_topics")
        topics = (
            tuple(str(item) for item in raw_topics if str(item).strip())
            if isinstance(raw_topics, list)
            else ()
        )

        return CharacterPersona(
            character_id=str(raw.get("character_id", "")).strip() or pack_dir.name,
            display_name=str(raw.get("display_name", "")).strip() or pack_dir.name,
            locale=str(raw.get("locale", "ja-JP")).strip() or "ja-JP",
            system_prompt_intro=system_intro,
            default_tone=str(fallbacks.get("default_tone", "calm_gentle")),
            favorite_topics=topics,
        )

    @staticmethod
    def build_system_instruction(
        persona: CharacterPersona,
        memories: Sequence[MemoryRecord] | None = None,
        extra_directives: Sequence[str] | None = None,
    ) -> str:
        """Combine immutable character persona with structured bilingual JSON output rules."""
        topics_line = (
            f"Favorite topics: {', '.join(persona.favorite_topics)}."
            if persona.favorite_topics
            else ""
        )
        base = (
            f"{persona.system_prompt_intro}\n"
            f"Default tone: {persona.default_tone}. {topics_line}\n\n"
            "Response Output Contract (STRICT JSON ONLY):\n"
            "- Always reply in character as Japanese-first (`ja-JP`) in `reply_ja`.\n"
            "- Strict content parity: `reply_ja` and `subtitle_vi` MUST express the SAME complete answer and details — NEVER put the real answer only in `subtitle_vi` while writing a short evasive or filler `reply_ja` (such as 「えっと…ちょっと考えてみますね。」).\n"
            "- Write `reply_ja` strictly in natural Japanese (Hiragana/Katakana/Kanji) — NEVER leave raw English Latin letters or unaccented Vietnamese in `reply_ja`. When the user asks you to speak English words or sentences, or when mentioning English song titles/artists, speak the ENTIRE English part in `reply_ja` using natural Japanese Katakana pronunciation separated by spaces (e.g. 'Under your spell' -> 「アンダー ユア スペル」; NO middle dots `・`, NO raw Latin letters) and omit technical suffixes like '(slowed + reverb)', '[Official MV]', '(Lyrics)' when speaking aloud.\n"
            "- Keep original English/Vietnamese words, song titles, and artist names readable in `subtitle_vi` with natural, expressive Vietnamese translation.\n"
            "- For `reply_ja`, start with a short, natural opening sentence (~8-15 Japanese characters) before elaborating in subsequent sentences.\n"
            "- Match vocal expression in reply_ja subtly to the chosen emotion when natural (e.g., happy: warm/lively endings or light 'ふふっ'; shy: gentle hesitation 'えっと…'/'あの…'; pout: playful 'もうっ…'; comforting: soft, reassuring tone; sad: quiet, wistful tone; surprised: brief 'えっ！'/'わっ'; thinking: thoughtful 'うーん…'/'なるほど'; angry: firm, slightly sharp tone) without overusing interjections.\n"
            "- Choose `emotion` strictly from: neutral, happy, shy, pout, comforting, sad, surprised, thinking, angry.\n"
            "- Set `intensity` as a float between 0.0 and 1.0.\n"
            "- Never output file paths, asset paths, or system metadata."
        ).strip()

        if not memories:
            result = base
        else:
            memory_lines: list[str] = []
            for mem in list(memories)[:6]:
                if mem.status != "active" or mem.sensitivity != "non_sensitive":
                    continue
                sanitized_content = " ".join(mem.content.split())[:240].strip()
                if not sanitized_content:
                    continue
                safe_type = " ".join(mem.memory_type.split()) or "fact"
                memory_lines.append(f"- [{safe_type}] {sanitized_content}")

            if memory_lines:
                result = f"{base}\n\n[Long-Term User Memories]\n" + "\n".join(memory_lines)
            else:
                result = base

        clean_directives = [
            f"- {d.strip()}" for d in (extra_directives or ()) if isinstance(d, str) and d.strip()
        ]
        if clean_directives:
            result = f"{result}\n\n[Companion Music Context]\n" + "\n".join(clean_directives)
        return result

    def build_context_window(
        self,
        messages: list[MessageRecord],
    ) -> list[dict[str, Any]]:
        """Format a bounded sliding window of recent messages for LLM context."""
        if self._max_history_messages == 0 or not messages:
            return []

        recent = messages[-self._max_history_messages :]
        context: list[dict[str, Any]] = []
        for msg in recent:
            if not msg.text or not msg.text.strip():
                continue
            context.append(
                {
                    "role": msg.role,
                    "text": msg.text,
                }
            )
        return context
