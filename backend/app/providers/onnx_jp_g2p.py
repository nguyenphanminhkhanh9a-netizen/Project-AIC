"""Authentic punctuation-preserving Japanese G2P for Style-Bert-VITS2 JP-Extra (ADR-016).

Pure-Python implementation using only stdlib and lazy-imported `pyopenjtalk` /
`pyopenjtalk-plus`, preserving mid-sentence pauses (`,`, `.`, `...`, `!`, `?`, `'`, `-`),
accent tones, and character-to-phoneme `word2ph` alignment without `num2words`.
"""

from __future__ import annotations

import re
import unicodedata
from typing import Any

from app.providers.tts_errors import TTSProviderError

VOWELS: frozenset[str] = frozenset({"a", "i", "u", "e", "o", "N"})
SBV2_PUNCTUATIONS: tuple[str, ...] = ("!", "?", "…", ",", ".", "'", "-")
PUNCTUATION_SET: frozenset[str] = frozenset(SBV2_PUNCTUATIONS)

_KATAKANA_OR_LONG_RE = re.compile(r"^[\u30A1-\u30F6\u30FC]+$")
_ASCII_LATIN_RE = re.compile(r"[A-Za-z]")
_LATIN_WORD_RE = re.compile(r"[A-Za-z]+")
_CAMEL_SPLIT_RE = re.compile(r"(?<=[a-z])(?=[A-Z])|(?<=[A-Z])(?=[A-Z][a-z])")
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
    # Commas / colons / semicolons -> comma
    for ch in ("、", "，", ":", "：", ";", "；"):
        out = out.replace(ch, ",")
    # Middle dots -> space (keeps Katakana word accent separation without comma pause)
    out = out.replace("・", " ").replace("·", " ")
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


# Tier A: Common English/music/tech/everyday loanwords -> natural Japanese Katakana.
_LATIN_LOANWORD_KATA: dict[str, str] = {
    "under": "アンダー",
    "your": "ユア",
    "you": "ユー",
    "spell": "スペル",
    "snow": "スノー",
    "stripper": "ストリッパー",
    "strippers": "ストリッパーズ",
    "fading": "フェイディング",
    "fade": "フェイド",
    "light": "ライト",
    "lights": "ライツ",
    "step": "ステップ",
    "by": "バイ",
    "night": "ナイト",
    "rain": "レイン",
    "love": "ラブ",
    "song": "ソング",
    "songs": "ソングス",
    "music": "ミュージック",
    "play": "プレイ",
    "chill": "チル",
    "lofi": "ローファイ",
    "reverb": "リバーブ",
    "slowed": "スロード",
    "slow": "スロー",
    "remix": "リミックス",
    "cover": "カバー",
    "anime": "アニメ",
    "piano": "ピアノ",
    "guitar": "ギター",
    "dream": "ドリーム",
    "dreams": "ドリームス",
    "star": "スター",
    "stars": "スターズ",
    "moon": "ムーン",
    "sky": "スカイ",
    "blue": "ブルー",
    "time": "タイム",
    "world": "ワールド",
    "voice": "ボイス",
    "sound": "サウンド",
    "beat": "ビート",
    "bass": "ベース",
    "melody": "メロディ",
    "rhythm": "リズム",
    "ambient": "アンビエント",
    "acoustic": "アコースティック",
    "ballad": "バラード",
    "pop": "ポップ",
    "rock": "ロック",
    "jazz": "ジャズ",
    "blues": "ブルース",
    "edm": "イーディーエム",
    "dance": "ダンス",
    "disco": "ディスコ",
    "hiphop": "ヒップホップ",
    "rap": "ラップ",
    "synth": "シンセ",
    "wave": "ウェーブ",
    "vibe": "バイブ",
    "vibes": "バイブス",
    "feat": "フィーチャリング",
    "featuring": "フィーチャリング",
    "official": "オフィシャル",
    "lyrics": "リリックス",
    "lyric": "リリック",
    "version": "バージョン",
    "ver": "バージョン",
    "mix": "ミックス",
    "edit": "エディット",
    "speed": "スピード",
    "up": "アップ",
    "down": "ダウン",
    "into": "イントゥ",
    "the": "ザ",
    "and": "アンド",
    "of": "オブ",
    "in": "イン",
    "on": "オン",
    "to": "トゥ",
    "for": "フォー",
    "with": "ウィズ",
    "from": "フロム",
    "my": "マイ",
    "me": "ミー",
    "we": "ウィー",
    "our": "アワー",
    "this": "ディス",
    "that": "ザット",
    "is": "イズ",
    "are": "アー",
    "am": "アム",
    "coffee": "コーヒー",
    "matcha": "マッチャ",
    "tea": "ティー",
    "hello": "ハロー",
    "hi": "ハイ",
    "bye": "バイ",
    "sorry": "ソーリー",
    "thank": "サンキュー",
    "thanks": "サンクス",
    "please": "プリーズ",
    "happy": "ハッピー",
    "sad": "サッド",
    "good": "グッド",
    "morning": "モーニング",
    "evening": "イブニング",
    "afternoon": "アフタヌーン",
    "sleep": "スリープ",
    "relax": "リラックス",
    "focus": "フォーカス",
    "study": "スタディ",
    "work": "ワーク",
    "game": "ゲーム",
    "games": "ゲームズ",
    "video": "ビデオ",
    "videos": "ビデオズ",
    "youtube": "ユーチューブ",
    "google": "グーグル",
    "spotify": "スポティファイ",
    "discord": "ディスコード",
    "twitter": "ツイッター",
    "github": "ギットハブ",
    "ok": "オーケー",
    "okay": "オーケー",
    "bgm": "ビージーエム",
    "ai": "エーアイ",
    "app": "アプリ",
    "pc": "ピーシー",
    "cpu": "シーピーユー",
    "gpu": "ジーピーユー",
    "ram": "ラム",
    "api": "エーピーアイ",
    "tts": "ティーティーエス",
    "stt": "エスティーティー",
    "llm": "エルエルエム",
    "onnx": "オニキス",
    "miku": "ミク",
    "nakano": "ナカノ",
    "sora": "ソラ",
    "kurosaki": "クロサキ",
    "sakura": "サクラ",
    "cat": "キャット",
    "dog": "ドッグ",
    "home": "ホーム",
    "room": "ルーム",
    "day": "デイ",
    "today": "トゥデイ",
    "tonight": "トゥナイト",
    "tomorrow": "トゥモロー",
    "heart": "ハート",
    "soul": "ソウル",
    "mind": "マインド",
    "life": "ライフ",
    "smile": "スマイル",
    "tears": "ティアーズ",
    "wind": "ウィンド",
    "cloud": "クラウド",
    "sun": "サン",
    "sea": "シー",
    "ocean": "オーシャン",
    "fire": "ファイア",
    "ice": "アイス",
    "dark": "ダーク",
    "bright": "ブライト",
    "soft": "ソフト",
    "warm": "ウォーム",
    "cool": "クール",
    "sweet": "スイート",
    "bitter": "ビター",
    "little": "リトル",
    "big": "ビッグ",
    "new": "ニュー",
    "old": "オールド",
    "first": "ファースト",
    "last": "ラスト",
    "one": "ワン",
    "two": "ツー",
    "three": "スリー",
    "forever": "フォーエバー",
    "always": "オールウェイズ",
    "never": "ネバー",
    "again": "アゲイン",
    "now": "ナウ",
    "here": "ヒア",
    "there": "ゼア",
    "yes": "イエス",
    "no": "ノー",
}

_CV_KATA: dict[str, dict[str, str]] = {
    "k": {"a": "カ", "i": "キ", "u": "ク", "e": "ケ", "o": "コ"},
    "c": {"a": "カ", "i": "シ", "u": "ク", "e": "セ", "o": "コ"},
    "q": {"a": "カ", "i": "キ", "u": "ク", "e": "ケ", "o": "コ"},
    "g": {"a": "ガ", "i": "ギ", "u": "グ", "e": "ゲ", "o": "ゴ"},
    "s": {"a": "サ", "i": "シ", "u": "ス", "e": "セ", "o": "ソ"},
    "z": {"a": "ザ", "i": "ジ", "u": "ズ", "e": "ゼ", "o": "ゾ"},
    "j": {"a": "ジャ", "i": "ジ", "u": "ジュ", "e": "ジェ", "o": "ジョ"},
    "t": {"a": "タ", "i": "ティ", "u": "トゥ", "e": "テ", "o": "ト"},
    "d": {"a": "ダ", "i": "ディ", "u": "ドゥ", "e": "デ", "o": "ド"},
    "n": {"a": "ナ", "i": "ニ", "u": "ヌ", "e": "ネ", "o": "ノ"},
    "h": {"a": "ハ", "i": "ヒ", "u": "フ", "e": "ヘ", "o": "ホ"},
    "f": {"a": "ファ", "i": "フィ", "u": "フ", "e": "フェ", "o": "フォ"},
    "b": {"a": "バ", "i": "ビ", "u": "ブ", "e": "ベ", "o": "ボ"},
    "p": {"a": "パ", "i": "ピ", "u": "プ", "e": "ペ", "o": "ポ"},
    "m": {"a": "マ", "i": "ミ", "u": "ム", "e": "メ", "o": "モ"},
    "y": {"a": "ヤ", "i": "イ", "u": "ユ", "e": "イェ", "o": "ヨ"},
    "r": {"a": "ラ", "i": "リ", "u": "ル", "e": "レ", "o": "ロ"},
    "l": {"a": "ラ", "i": "リ", "u": "ル", "e": "レ", "o": "ロ"},
    "w": {"a": "ワ", "i": "ウィ", "u": "ウ", "e": "ウェ", "o": "ウォ"},
    "v": {"a": "ヴァ", "i": "ヴィ", "u": "ヴ", "e": "ヴェ", "o": "ヴォ"},
    "x": {"a": "ザ", "i": "ジ", "u": "ズ", "e": "ゼ", "o": "ゾ"},
}

_DIGRAPH_CV_KATA: dict[str, dict[str, str]] = {
    "sh": {"a": "シャ", "i": "シ", "u": "シュ", "e": "シェ", "o": "ショ"},
    "ch": {"a": "チャ", "i": "チ", "u": "チュ", "e": "チェ", "o": "チョ"},
    "th": {"a": "サ", "i": "シ", "u": "ス", "e": "セ", "o": "ソ"},
    "ph": {"a": "ファ", "i": "フィ", "u": "フ", "e": "フェ", "o": "フォ"},
    "wh": {"a": "ワ", "i": "ウィ", "u": "ウ", "e": "ウェ", "o": "ウォ"},
    "qu": {"a": "クァ", "i": "クィ", "u": "ク", "e": "クェ", "o": "クォ"},
}

_DIGRAPH_CODA_KATA: dict[str, str] = {
    "sh": "シュ",
    "ch": "チ",
    "th": "ス",
    "ph": "フ",
    "wh": "ウ",
    "qu": "ク",
    "ck": "ック",
    "ng": "ング",
}

_SINGLE_CODA_KATA: dict[str, str] = {
    "t": "ト",
    "d": "ド",
    "k": "ク",
    "c": "ク",
    "q": "ク",
    "g": "グ",
    "s": "ス",
    "z": "ズ",
    "x": "クス",
    "p": "プ",
    "b": "ブ",
    "f": "フ",
    "v": "ヴ",
    "l": "ル",
    "r": "ル",
    "m": "ム",
    "n": "ン",
    "h": "",
    "j": "ジ",
    "w": "ウ",
}

_VOWEL_KATA: dict[str, str] = {
    "a": "ア",
    "i": "イ",
    "u": "ウ",
    "e": "エ",
    "o": "オ",
}

_VOWEL_DIGRAPH_KATA: dict[str, str] = {
    "ee": "イー",
    "ea": "イー",
    "oo": "ウー",
    "ou": "アウ",
    "ow": "オウ",
    "ai": "アイ",
    "ay": "エイ",
    "oi": "オイ",
    "oy": "オイ",
    "au": "オー",
    "aw": "オー",
}


def _phonetic_latin_to_katakana(word_lower: str) -> str:
    """Rule-based phonetic Latin -> Katakana fallback so pyopenjtalk never spells A-B-C."""
    out: list[str] = []
    i = 0
    n = len(word_lower)

    while i < n:
        rem = word_lower[i:]
        if rem.startswith("tion"):
            out.append("ション")
            i += 4
            continue
        if rem.startswith("sion"):
            out.append("ジョン")
            i += 4
            continue
        if rem.startswith("ing") and (i + 3 == n or word_lower[i + 3] not in _VOWEL_KATA):
            out.append("イング")
            i += 3
            continue

        # Digraph consonant onset / coda
        if i + 2 <= n and word_lower[i : i + 2] in _DIGRAPH_CV_KATA:
            dg = word_lower[i : i + 2]
            if i + 2 < n and word_lower[i + 2] in _VOWEL_KATA:
                out.append(_DIGRAPH_CV_KATA[dg][word_lower[i + 2]])
                i += 3
                continue
            out.append(_DIGRAPH_CODA_KATA[dg])
            i += 2
            continue

        if i + 2 <= n and word_lower[i : i + 2] in _DIGRAPH_CODA_KATA:
            out.append(_DIGRAPH_CODA_KATA[word_lower[i : i + 2]])
            i += 2
            continue

        # Double consonant geminate (except vowels / n / r / l)
        if (
            i + 2 <= n
            and word_lower[i] == word_lower[i + 1]
            and word_lower[i] not in _VOWEL_KATA
            and word_lower[i] not in ("n", "r", "l", "h", "w", "y")
        ):
            out.append("ッ")
            i += 1
            continue

        # Vowel digraphs
        if i + 2 <= n and word_lower[i : i + 2] in _VOWEL_DIGRAPH_KATA:
            out.append(_VOWEL_DIGRAPH_KATA[word_lower[i : i + 2]])
            i += 2
            continue

        # Vowel + r coda (er/or/ar) when not followed by vowel
        if (
            i + 2 <= n
            and word_lower[i : i + 2] in ("er", "or", "ar")
            and (i + 2 == n or word_lower[i + 2] not in _VOWEL_KATA)
        ):
            vr = word_lower[i : i + 2]
            out.append("オー" if vr == "or" else "アー")
            i += 2
            continue

        ch = word_lower[i]
        if ch in _VOWEL_KATA:
            out.append(_VOWEL_KATA[ch])
            i += 1
            continue

        if ch in _CV_KATA:
            if i + 1 < n and word_lower[i + 1] in _VOWEL_KATA:
                out.append(_CV_KATA[ch][word_lower[i + 1]])
                i += 2
                continue
            if i + 1 < n and word_lower[i + 1] == "y" and (i + 2 == n or word_lower[i + 2] not in _VOWEL_KATA):
                out.append(_CV_KATA[ch]["i"])
                i += 2
                continue
            coda = _SINGLE_CODA_KATA.get(ch, "")
            if coda:
                out.append(coda)
            i += 1
            continue

        i += 1

    result = "".join(out)
    return result or "ア"


def _convert_latin_segment(segment: str) -> str:
    lower = segment.lower()
    if lower in _LATIN_LOANWORD_KATA:
        return _LATIN_LOANWORD_KATA[lower]
    if len(lower) >= 6:
        for split_idx in range(len(lower) - 3, 2, -1):
            left = lower[:split_idx]
            right = lower[split_idx:]
            if left in _LATIN_LOANWORD_KATA and right in _LATIN_LOANWORD_KATA:
                return _LATIN_LOANWORD_KATA[left] + _LATIN_LOANWORD_KATA[right]
    return _phonetic_latin_to_katakana(lower)


def latin_to_katakana_fallback(text: str) -> str:
    """Convert Latin tokens into Japanese Katakana so pyopenjtalk never spells A-B-C.

    Fast-path invariant: returns `text` verbatim if no `[A-Za-z]` characters exist.
    """
    if not text or not _ASCII_LATIN_RE.search(text):
        return text

    def _replace_word(match: re.Match[str]) -> str:
        raw_word = match.group(0)
        parts = _CAMEL_SPLIT_RE.split(raw_word)
        return "".join(_convert_latin_segment(part) for part in parts if part)

    return _LATIN_WORD_RE.sub(_replace_word, text)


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


_SINGLE_LATIN_LETTER_KATA: dict[str, str] = {
    "a": "エー",
    "b": "ビー",
    "c": "シー",
    "d": "ディー",
    "e": "イー",
    "f": "エフ",
    "g": "ジー",
    "h": "エイチ",
    "i": "アイ",
    "j": "ジェー",
    "k": "ケー",
    "l": "エル",
    "m": "エム",
    "n": "エヌ",
    "o": "オー",
    "p": "ピー",
    "q": "キュー",
    "r": "アール",
    "s": "エス",
    "t": "ティー",
    "u": "ユー",
    "v": "ブイ",
    "w": "ダブリュー",
    "x": "エックス",
    "y": "ワイ",
    "z": "ゼット",
}

_COMMON_TWO_LETTER_ENGLISH: frozenset[str] = frozenset(
    {
        "am",
        "an",
        "as",
        "at",
        "be",
        "by",
        "do",
        "go",
        "he",
        "hi",
        "if",
        "in",
        "is",
        "it",
        "me",
        "my",
        "no",
        "of",
        "ok",
        "on",
        "or",
        "so",
        "to",
        "up",
        "us",
        "we",
    }
)

_MATH_TRIGGER_RE = re.compile(r"[+＋=＝×÷]|(?<![A-Za-z])[A-Za-z](?![A-Za-z])")
_MATH_OP_RE = re.compile(r"(?<=[\dA-Za-z\s])([+＋=＝×÷])|([+＋=＝×÷])(?=[\dA-Za-z\s])")
_MATH_TWO_LETTER_RE = re.compile(
    r"(?<![A-Za-z])([a-z]{2})(?![A-Za-z])"
)
_STANDALONE_SINGLE_LATIN_RE = re.compile(
    r"(?<![A-Za-z])([A-Za-z])(?![A-Za-z])"
)
_MATH_OP_KATA_MAP: dict[str, str] = {
    "+": " プラス ",
    "＋": " プラス ",
    "=": " イコール ",
    "＝": " イコール ",
    "×": " かける ",
    "÷": " わる ",
}
_MATH_NEAR_OP_WORDS = ("プラス", "イコール", "かける", "わる")


def normalize_math_expressions_for_jp(text: str) -> str:
    """Convert math operators and isolated algebraic variables to Katakana readings."""
    if not text or not _MATH_TRIGGER_RE.search(text):
        return text

    def _replace_op(match: re.Match[str]) -> str:
        op = match.group(1) or match.group(2)
        return _MATH_OP_KATA_MAP.get(op, op)

    out = _MATH_OP_RE.sub(_replace_op, text)

    def _replace_two_letter(match: re.Match[str]) -> str:
        pair = match.group(1)
        if pair in _COMMON_TWO_LETTER_ENGLISH:
            return pair
        before = out[max(0, match.start() - 6) : match.start()]
        after = out[match.end() : min(len(out), match.end() + 6)]
        near_math = (
            any(w in before or w in after for w in _MATH_NEAR_OP_WORDS)
            or bool(re.search(r"\d", before))
            or bool(re.search(r"\d", after))
        )
        if not near_math:
            return pair
        return f" {_SINGLE_LATIN_LETTER_KATA[pair[0]]} {_SINGLE_LATIN_LETTER_KATA[pair[1]]} "

    out = _MATH_TWO_LETTER_RE.sub(_replace_two_letter, out)

    def _replace_single(match: re.Match[str]) -> str:
        ch = match.group(1)
        before_tail = out[max(0, match.start() - 4) : match.start()]
        after_head = out[match.end() : min(len(out), match.end() + 4)]
        # Leave single letters that belong to an English phrase (e.g. "a song", "I am") alone.
        if re.search(r"[A-Za-z]{2,}\s+$", before_tail) or re.match(r"^\s+[A-Za-z]{2,}", after_head):
            return ch
        return f" {_SINGLE_LATIN_LETTER_KATA[ch.lower()]} "

    out = _STANDALONE_SINGLE_LATIN_RE.sub(_replace_single, out)
    return _WHITESPACE_RE.sub(" ", out).strip()


def g2p_jp_sbv2(text: str, pyopenjtalk_mod: Any) -> tuple[str, list[str], list[int], list[int]]:
    """Run punctuation-preserving Japanese G2P compatible with Style-Bert-VITS2 JP-Extra.

    Returns `(clean_text, phones, tones, word2ph)` satisfying:
      - `len(phones) == len(tones) == sum(word2ph)`
      - `len(word2ph) == len(clean_text) + 2`
    """
    text = normalize_math_expressions_for_jp(text)
    norm_text = normalize_jp_text(text)
    if not norm_text:
        raise TTSProviderError(
            "invalid_config",
            "Nội dung văn bản tiếng Nhật không hợp lệ sau khi chuẩn hóa.",
        )
    norm_text = latin_to_katakana_fallback(norm_text)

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
