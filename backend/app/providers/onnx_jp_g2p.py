"""Authentic punctuation-preserving Japanese G2P for Style-Bert-VITS2 JP-Extra (ADR-016).

Pure-Python implementation using only stdlib and lazy-imported `pyopenjtalk` /
`pyopenjtalk-plus`, preserving mid-sentence pauses (`,`, `.`, `...`, `!`, `?`, `'`, `-`),
accent tones, and character-to-phoneme `word2ph` alignment without `num2words`.
"""

from __future__ import annotations

import re
import unicodedata
from typing import Any

from app.providers.gpt_sovits_tts import TTSProviderError

VOWELS: frozenset[str] = frozenset({"a", "i", "u", "e", "o", "N"})
SBV2_PUNCTUATIONS: tuple[str, ...] = ("!", "?", "…", ",", ".", "'", "-")
PUNCTUATION_SET: frozenset[str] = frozenset(SBV2_PUNCTUATIONS)

_KATAKANA_OR_LONG_RE = re.compile(r"^[\u30A1-\u30F6\u30FC]+$")
_HTS_PHONEME_RE = re.compile(r"-([^+]+)\+")
_HTS_PROSODY_A_RE = re.compile(r"/A:(-?\d+|xx)\+(\d+|xx)\+(\d+|xx)/")
_HTS_PROSODY_F_RE = re.compile(r"/F:(\d+|xx)_")
_WHITESPACE_RE = re.compile(r"\s+")

# Complete Katakana mora -> Style-Bert-VITS2 JP-Extra phoneme tuple mapping.
# Every emitted phoneme symbol exists in `DEFAULT_SBV2_SYMBOLS`.
MORA_KATA_TO_MORA_PHONEMES: dict[str, tuple[str, ...]] = {
    # Single vowels & syllabic morae
    "ア": ("a",),
    "イ": ("i",),
    "ウ": ("u",),
    "エ": ("e",),
    "オ": ("o",),
    "ン": ("N",),
    "ッ": ("q",),
    # Small kana fallbacks
    "ァ": ("a",),
    "ィ": ("i",),
    "ゥ": ("u",),
    "ェ": ("e",),
    "ォ": ("o",),
    "ャ": ("y", "a"),
    "ュ": ("y", "u"),
    "ョ": ("y", "o"),
    "ヮ": ("w", "a"),
    # K-row
    "カ": ("k", "a"),
    "キ": ("k", "i"),
    "ク": ("k", "u"),
    "ケ": ("k", "e"),
    "コ": ("k", "o"),
    "キャ": ("ky", "a"),
    "キュ": ("ky", "u"),
    "キョ": ("ky", "o"),
    "キェ": ("ky", "e"),
    "クァ": ("k", "w", "a"),
    "クィ": ("k", "w", "i"),
    "クェ": ("k", "w", "e"),
    "クォ": ("k", "w", "o"),
    # G-row
    "ガ": ("g", "a"),
    "ギ": ("g", "i"),
    "グ": ("g", "u"),
    "ゲ": ("g", "e"),
    "ゴ": ("g", "o"),
    "ギャ": ("gy", "a"),
    "ギュ": ("gy", "u"),
    "ギョ": ("gy", "o"),
    "ギェ": ("gy", "e"),
    "グァ": ("g", "w", "a"),
    "グィ": ("g", "w", "i"),
    "グェ": ("g", "w", "e"),
    "グォ": ("g", "w", "o"),
    # S-row
    "サ": ("s", "a"),
    "シ": ("sh", "i"),
    "ス": ("s", "u"),
    "セ": ("s", "e"),
    "ソ": ("s", "o"),
    "シャ": ("sh", "a"),
    "シュ": ("sh", "u"),
    "ショ": ("sh", "o"),
    "シェ": ("sh", "e"),
    "スィ": ("s", "i"),
    # Z-row
    "ザ": ("z", "a"),
    "ジ": ("j", "i"),
    "ズ": ("z", "u"),
    "ゼ": ("z", "e"),
    "ゾ": ("z", "o"),
    "ジャ": ("j", "a"),
    "ジュ": ("j", "u"),
    "ジョ": ("j", "o"),
    "ジェ": ("j", "e"),
    "ズィ": ("z", "i"),
    # T-row
    "タ": ("t", "a"),
    "チ": ("ch", "i"),
    "ツ": ("ts", "u"),
    "テ": ("t", "e"),
    "ト": ("t", "o"),
    "チャ": ("ch", "a"),
    "チュ": ("ch", "u"),
    "チョ": ("ch", "o"),
    "チェ": ("ch", "e"),
    "ティ": ("t", "i"),
    "トゥ": ("t", "u"),
    "テュ": ("ty", "u"),
    "ツァ": ("ts", "a"),
    "ツィ": ("ts", "i"),
    "ツェ": ("ts", "e"),
    "ツォ": ("ts", "o"),
    # D-row
    "ダ": ("d", "a"),
    "ヂ": ("j", "i"),
    "ヅ": ("z", "u"),
    "デ": ("d", "e"),
    "ド": ("d", "o"),
    "ヂャ": ("j", "a"),
    "ヂュ": ("j", "u"),
    "ヂョ": ("j", "o"),
    "ディ": ("d", "i"),
    "ドゥ": ("d", "u"),
    "デュ": ("dy", "u"),
    # N-row
    "ナ": ("n", "a"),
    "ニ": ("n", "i"),
    "ヌ": ("n", "u"),
    "ネ": ("n", "e"),
    "ノ": ("n", "o"),
    "ニャ": ("ny", "a"),
    "ニュ": ("ny", "u"),
    "ニョ": ("ny", "o"),
    "ニェ": ("ny", "e"),
    # H-row
    "ハ": ("h", "a"),
    "ヒ": ("h", "i"),
    "フ": ("f", "u"),
    "ヘ": ("h", "e"),
    "ホ": ("h", "o"),
    "ヒャ": ("hy", "a"),
    "ヒュ": ("hy", "u"),
    "ヒョ": ("hy", "o"),
    "ヒェ": ("hy", "e"),
    "ファ": ("f", "a"),
    "フィ": ("f", "i"),
    "フェ": ("f", "e"),
    "フォ": ("f", "o"),
    "フュ": ("f", "y", "u"),
    "ホゥ": ("h", "u"),
    # B-row
    "バ": ("b", "a"),
    "ビ": ("b", "i"),
    "ブ": ("b", "u"),
    "ベ": ("b", "e"),
    "ボ": ("b", "o"),
    "ビャ": ("by", "a"),
    "ビュ": ("by", "u"),
    "ビョ": ("by", "o"),
    "ビェ": ("by", "e"),
    # P-row
    "パ": ("p", "a"),
    "ピ": ("p", "i"),
    "プ": ("p", "u"),
    "ペ": ("p", "e"),
    "ポ": ("p", "o"),
    "ピャ": ("py", "a"),
    "ピュ": ("py", "u"),
    "ピョ": ("py", "o"),
    "ピェ": ("py", "e"),
    # M-row
    "マ": ("m", "a"),
    "ミ": ("m", "i"),
    "ム": ("m", "u"),
    "メ": ("m", "e"),
    "モ": ("m", "o"),
    "ミャ": ("my", "a"),
    "ミュ": ("my", "u"),
    "ミョ": ("my", "o"),
    "ミェ": ("my", "e"),
    # Y-row
    "ヤ": ("y", "a"),
    "ユ": ("y", "u"),
    "ヨ": ("y", "o"),
    "イェ": ("y", "e"),
    # R-row
    "ラ": ("r", "a"),
    "リ": ("r", "i"),
    "ル": ("r", "u"),
    "レ": ("r", "e"),
    "ロ": ("r", "o"),
    "リャ": ("ry", "a"),
    "リュ": ("ry", "u"),
    "リョ": ("ry", "o"),
    "リェ": ("ry", "e"),
    # W-row
    "ワ": ("w", "a"),
    "ヰ": ("i",),
    "ヱ": ("e",),
    "ヲ": ("o",),
    "ウィ": ("w", "i"),
    "ウェ": ("w", "e"),
    "ウォ": ("w", "o"),
    # V-row
    "ヴ": ("v", "u"),
    "ヴァ": ("v", "a"),
    "ヴィ": ("v", "i"),
    "ヴェ": ("v", "e"),
    "ヴォ": ("v", "o"),
    "ヴュ": ("v", "y", "u"),
    # Extra Katakana characters occasionally emitted by OpenJTalk
    "ヵ": ("k", "a"),
    "ヶ": ("k", "e"),
}


def replace_japanese_punctuation(text: str) -> str:
    """Normalize Japanese & full-width punctuation into Style-Bert-VITS2 ASCII tokens."""
    out = text.replace("\r\n", ".").replace("\r", ".").replace("\n", ".")
    # Wave dash / tilde -> Japanese long vowel mark
    out = out.replace("~", "ー").replace("～", "ー").replace("〜", "ー")
    # Ellipsis -> 3 ASCII dots (matches JP-Extra training tokenization)
    out = out.replace("…", "...").replace("···", "...").replace("・・・", "...")
    # Commas / colons / semicolons / middle dots -> comma
    for ch in ("、", "，", ":", "：", ";", "；", "・", "·"):
        out = out.replace(ch, ",")
    # Periods -> dot
    for ch in ("。", "．"):
        out = out.replace(ch, ".")
    # Exclamation & Question
    out = out.replace("！", "!").replace("？", "?")
    # Quotes & brackets -> apostrophe
    for ch in ("「", "」", "『", "』", "（", "）", "(", ")", '"', "“", "”", "‘", "’"):
        out = out.replace(ch, "'")
    # Dashes -> hyphen
    for ch in ("—", "―", "–", "−"):
        out = out.replace(ch, "-")
    return out


def _is_kept_jp_char(ch: str) -> bool:
    code = ord(ch)
    if 0x3040 <= code <= 0x309F:  # Hiragana
        return True
    if 0x30A0 <= code <= 0x30FF:  # Katakana + ー
        return True
    if 0x4E00 <= code <= 0x9FFF or 0x3400 <= code <= 0x4DBF or ch == "々":  # Kanji
        return True
    if ("A" <= ch <= "Z") or ("a" <= ch <= "z") or ("0" <= ch <= "9"):
        return True
    return bool(ch in PUNCTUATION_SET or ch == " ")


def normalize_jp_text(text: str) -> str:
    """Normalize Japanese text for OpenJTalk + DeBERTa while keeping digits & punctuation."""
    stripped_marks = text.replace("\u3099", "").replace("\u309a", "")
    nfkc = unicodedata.normalize("NFKC", stripped_marks).strip()
    mapped = replace_japanese_punctuation(nfkc)
    filtered = "".join(ch for ch in mapped if _is_kept_jp_char(ch))
    collapsed = _WHITESPACE_RE.sub(" ", filtered).strip()
    return collapsed


def _distribute_phone(n_phone: int, n_word: int) -> list[int]:
    """Distribute `n_phone` phoneme counts evenly across `n_word` characters."""
    if n_word <= 0:
        return []
    phones_per_word = [0] * n_word
    for _ in range(n_phone):
        min_tasks = min(phones_per_word)
        min_index = phones_per_word.index(min_tasks)
        phones_per_word[min_index] += 1
    return phones_per_word


def _extract_phones_and_tones_from_labels(labels: list[str]) -> tuple[list[str], list[int]]:
    """Extract ESPnet/Style-Bert-VITS2 `(phones, tones)` without punctuation from HTS labels."""
    raw_tokens: list[str] = []
    num_labels = len(labels)
    for n, raw_label in enumerate(labels):
        lab = str(raw_label)
        ph_match = _HTS_PHONEME_RE.search(lab)
        if ph_match is None:
            continue
        p3 = ph_match.group(1)
        if p3 in ("sil", "pau"):
            if p3 == "pau" and 0 < n < num_labels - 1:
                raw_tokens.append("#")
            continue

        if p3 == "cl":
            p3 = "q"
        elif p3 in ("A", "I", "U", "E", "O"):
            p3 = p3.lower()

        raw_tokens.append(p3)

        a_match = _HTS_PROSODY_A_RE.search(lab)
        f_match = _HTS_PROSODY_F_RE.search(lab)
        if a_match is None or f_match is None:
            continue
        a1_s, a2_s, a3_s = a_match.groups()
        f1_s = f_match.group(1)
        if "xx" in (a1_s, a2_s, a3_s, f1_s):
            continue
        a1, a2, a3 = int(a1_s), int(a2_s), int(a3_s)
        f1 = int(f1_s)

        a2_next = -1
        if n + 1 < num_labels:
            next_a = _HTS_PROSODY_A_RE.search(str(labels[n + 1]))
            if next_a is not None and next_a.group(2) != "xx":
                a2_next = int(next_a.group(2))

        if a3 == 1 and a2_next == 1:
            raw_tokens.append("#")
        elif a1 == 0 and a2_next == a2 + 1 and a2 != f1:
            raw_tokens.append("]")
        elif a2 == 1 and a2_next == 2:
            raw_tokens.append("[")

    phones: list[str] = []
    tones: list[int] = []
    phrase_phones: list[str] = []
    phrase_tones: list[int] = []
    current_tone = 0

    def _flush_phrase() -> None:
        nonlocal current_tone
        if phrase_phones:
            if any(t < 0 for t in phrase_tones):
                adjusted = [max(0, min(1, t + 1)) for t in phrase_tones]
            else:
                adjusted = [max(0, min(1, t)) for t in phrase_tones]
            phones.extend(phrase_phones)
            tones.extend(adjusted)
            phrase_phones.clear()
            phrase_tones.clear()
        current_tone = 0

    for tok in raw_tokens:
        if tok == "[":
            current_tone += 1
        elif tok == "]":
            current_tone -= 1
        elif tok == "#":
            _flush_phrase()
        else:
            phrase_phones.append(tok)
            phrase_tones.append(current_tone)
    _flush_phrase()
    return phones, tones


def _katakana_to_phonemes(yomi: str, prev_vowel: str | None) -> list[str]:
    """Convert Katakana reading string into SBV2 phoneme sequence."""
    if yomi and set(yomi).issubset(PUNCTUATION_SET):
        return list(yomi)

    phonemes: list[str] = []
    idx = 0
    length = len(yomi)
    while idx < length:
        ch = yomi[idx]
        if ch == "ー":
            last_ph = phonemes[-1] if phonemes else prev_vowel
            if last_ph is not None and last_ph in VOWELS:
                phonemes.append(last_ph)
            else:
                phonemes.append("-")
            idx += 1
            continue

        if idx + 1 < length:
            pair = yomi[idx : idx + 2]
            if pair in MORA_KATA_TO_MORA_PHONEMES:
                phonemes.extend(MORA_KATA_TO_MORA_PHONEMES[pair])
                idx += 2
                continue

        if ch in MORA_KATA_TO_MORA_PHONEMES:
            phonemes.extend(MORA_KATA_TO_MORA_PHONEMES[ch])
        elif ch in PUNCTUATION_SET:
            phonemes.append(ch)
        else:
            phonemes.append("'")
        idx += 1

    return phonemes


def g2p_jp_sbv2(text: str, pyopenjtalk_mod: Any) -> tuple[str, list[str], list[int], list[int]]:
    """Run punctuation-preserving Japanese G2P compatible with Style-Bert-VITS2 JP-Extra.

    Returns `(clean_text, phones, tones, word2ph)` satisfying:
      - `len(phones) == len(tones) == sum(word2ph)`
      - `len(word2ph) == len(clean_text) + 2`
    """
    norm_text = normalize_jp_text(text)
    if not norm_text:
        raise TTSProviderError(
            "invalid_config",
            "Nội dung văn bản tiếng Nhật không hợp lệ sau khi chuẩn hóa.",
        )

    parsed = list(pyopenjtalk_mod.run_frontend(norm_text))
    labels = [str(item) for item in pyopenjtalk_mod.make_label(parsed)]
    phones_no_punct, tones_no_punct = _extract_phones_and_tones_from_labels(labels)

    sep_text: list[str] = []
    sep_phones: list[list[str]] = []

    for part in parsed:
        raw_word = str(part.get("string", ""))
        word = replace_japanese_punctuation(unicodedata.normalize("NFKC", raw_word)).strip()
        yomi = str(part.get("pron", "")).replace("’", "").strip()
        if not word or not yomi:
            continue

        # CRITICAL: Check `word` BEFORE `yomi` because `pyopenjtalk-plus` returns
        # `pron="！"` / `"？"` and `string="，"` / `"．"`, whereas legacy pyopenjtalk returns `pron="、"`.
        if set(word).issubset(PUNCTUATION_SET):
            yomi = word
        elif yomi == "、":
            yomi = "'" * max(1, len(word))
        elif not _KATAKANA_OR_LONG_RE.fullmatch(yomi):
            mapped_yomi = replace_japanese_punctuation(yomi).strip()
            if mapped_yomi and set(mapped_yomi).issubset(PUNCTUATION_SET):
                yomi = mapped_yomi
            else:
                yomi = "'" * max(1, len(word))

        prev_vowel: str | None = None
        if sep_phones:
            last_word_ph = sep_phones[-1]
            if last_word_ph and last_word_ph[-1] in VOWELS:
                prev_vowel = last_word_ph[-1]

        ph_list = _katakana_to_phonemes(yomi, prev_vowel)
        if not ph_list:
            ph_list = ["'"]

        sep_text.append(word)
        sep_phones.append(ph_list)

    if not sep_text:
        raise TTSProviderError(
            "invalid_config",
            "Không thể tách âm vị tiếng Nhật từ văn bản đầu vào.",
        )

    # Align accent tones from `tones_no_punct` onto `phones_with_punct`.
    aligned_phones: list[str] = []
    aligned_tones: list[int] = []
    word2ph: list[int] = []

    no_punct_idx = 0
    total_no_punct = len(phones_no_punct)
    last_tone = 0

    for word, ph_list in zip(sep_text, sep_phones, strict=True):
        word2ph.extend(_distribute_phone(len(ph_list), len(word)))
        for ph in ph_list:
            aligned_phones.append(ph)
            if ph in PUNCTUATION_SET:
                aligned_tones.append(0)
                continue

            matched_tone = last_tone
            if no_punct_idx < total_no_punct:
                if phones_no_punct[no_punct_idx] == ph:
                    matched_tone = tones_no_punct[no_punct_idx]
                    no_punct_idx += 1
                else:
                    # Bounded lookahead up to 3 positions to tolerate minor reading diffs safely.
                    found_offset: int | None = None
                    upper = min(total_no_punct, no_punct_idx + 4)
                    for probe_idx in range(no_punct_idx + 1, upper):
                        if phones_no_punct[probe_idx] == ph:
                            found_offset = probe_idx
                            break
                    if found_offset is not None:
                        matched_tone = tones_no_punct[found_offset]
                        no_punct_idx = found_offset + 1
                    else:
                        matched_tone = tones_no_punct[no_punct_idx]
                        no_punct_idx += 1
                last_tone = matched_tone
            aligned_tones.append(matched_tone)

    clean_text = "".join(sep_text)
    final_phones = ["_", *aligned_phones, "_"]
    final_tones = [0, *aligned_tones, 0]
    final_word2ph = [1, *word2ph, 1]

    if len(final_phones) != len(final_tones) or len(final_phones) != sum(final_word2ph):
        raise TTSProviderError(
            "invalid_config",
            "Lỗi căn chỉnh số lượng âm vị và word2ph tiếng Nhật.",
        )
    if len(final_word2ph) != len(clean_text) + 2:
        raise TTSProviderError(
            "invalid_config",
            "Lỗi căn chỉnh độ dài word2ph so với văn bản chuẩn hóa.",
        )

    return clean_text, final_phones, final_tones, final_word2ph
