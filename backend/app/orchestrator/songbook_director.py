"""Director for the Companion Music Player (Hộp Nhạc Đồng Hành).

Parent Layer: Explicit user commands to play/stop music from disk (by mood, title,
artist, or alias) with negation, trivia, and specific-nonexistent-song guards.
Child Layer: Consent-based comfort music offer on deep distress or sustained
distress (>= 2 consecutive turns) with per-character LRU isolation & cooldown,
strictly selecting soothing/melancholy/chill tracks (never upbeat) when accepted.
"""

from __future__ import annotations

import random
import re
import time
import unicodedata
from collections import OrderedDict
from collections.abc import Callable
from dataclasses import dataclass, field

from app.domain.songbook import MusicMood, MusicTrigger, SongbookSettings, SongEntry

_WHITESPACE_RE = re.compile(r"\s+")
_PUNCT_STRIP_RE = re.compile(r"[^\w\s]+", flags=re.UNICODE)
_DIRECTIVE_UNSAFE_RE = re.compile(r"[\x00-\x1f\x7f'\"`{}\[\]<>]+")
_SPOKEN_SUFFIX_RE = re.compile(
    r"\s*(?:\(|\[)\s*(?:"
    r"slowed(?:\s*(?:\+|&|and)\s*reverb)?|"
    r"reverb|sped\s*up|nightcore|"
    r"official\s*(?:music\s*)?(?:mv|video|audio)|"
    r"lyrics?(?:\s*video)?|hd|4k|visualizer"
    r")\s*(?:\)|\])\s*",
    flags=re.IGNORECASE,
)

_COMFORT_COOLDOWN_TURNS = 8
_COMFORT_COOLDOWN_SECONDS = 900.0
_MAX_TRACKED_SESSIONS = 256


def _strip_accents(text: str) -> str:
    decomposed = unicodedata.normalize("NFKD", text.replace("đ", "d").replace("Đ", "D"))
    return "".join(ch for ch in decomposed if not unicodedata.combining(ch))


def _normalize_for_match(text: str) -> str:
    lowered = _strip_accents(text.lower())
    cleaned = _PUNCT_STRIP_RE.sub(" ", lowered)
    return _WHITESPACE_RE.sub(" ", cleaned).strip()


def _normalize_keep_tones(text: str) -> str:
    lowered = unicodedata.normalize("NFC", text.lower())
    cleaned = _PUNCT_STRIP_RE.sub(" ", lowered)
    return _WHITESPACE_RE.sub(" ", cleaned).strip()


def _contains_norm_phrase(norm_text: str, norm_phrase: str) -> bool:
    if not norm_text or not norm_phrase:
        return False
    return f" {norm_phrase} " in f" {norm_text} "


def _clean_spoken_song_title(title: str) -> str:
    """Strip bracketed technical suffixes (e.g. `(slowed + reverb)`) for spoken directives only."""
    cleaned = _SPOKEN_SUFFIX_RE.sub(" ", title)
    cleaned = _WHITESPACE_RE.sub(" ", cleaned).strip()
    return cleaned or title


def _sanitize_directive_label(text: str, *, max_length: int = 80) -> str:
    cleaned = _DIRECTIVE_UNSAFE_RE.sub(" ", text)
    cleaned = _WHITESPACE_RE.sub(" ", cleaned).strip()
    return cleaned[:max_length].strip() or "track"


_STOP_MUSIC_PHRASES = (
    "tat nhac",
    "dung nhac",
    "ngung nhac",
    "dung phat nhac",
    "ngung phat nhac",
    "tat bai nhac",
    "dung bai nhac",
    "stop music",
    "stop playing",
    "pause music",
    "turn off music",
    "音楽止めて",
    "音楽を止めて",
    "曲止めて",
)

_PLAY_MUSIC_PHRASES = (
    "bat nhac",
    "mo nhac",
    "phat nhac",
    "nghe nhac",
    "choi nhac",
    "bat bai",
    "mo bai",
    "phat bai",
    "nghe bai",
    "bat mot bai",
    "bat 1 bai",
    "mo mot bai",
    "mo 1 bai",
    "phat mot bai",
    "phat 1 bai",
    "nghe mot bai",
    "nghe 1 bai",
    "cho nghe nhac",
    "doi bai",
    "chuyen bai",
    "play music",
    "play a song",
    "play song",
    "put on music",
    "音楽かけて",
    "音楽流して",
    "曲かけて",
)

_SPECIFIC_SONG_PREFIXES = (
    "bat bai",
    "mo bai",
    "phat bai",
    "nghe bai",
    "cho nghe bai",
    "play song",
    "play the song",
    "play track",
)

_GENERIC_FILLER_TOKENS = frozenset(
    {
        "nhac",
        "bai",
        "mot",
        "1",
        "nay",
        "nao",
        "do",
        "gi",
        "bat",
        "ky",
        "random",
        "ngau",
        "nhien",
        "khac",
        "moi",
        "tiep",
        "theo",
        "di",
        "nhe",
        "nha",
        "giup",
        "cho",
        "minh",
        "to",
        "em",
        "anh",
        "voi",
        "oi",
        "a",
        "please",
        "miku",
        "sora",
        "hat",
        "nghe",
        "thu",
        "cung",
        "hay",
        "duoc",
        "khong",
        "ko",
        "k",
        "kh",
        "ban",
        "cau",
        "nhi",
        "ha",
        "hen",
        "xem",
        "chut",
        "ti",
        "nua",
        "dum",
        "ho",
        "choi",
        "len",
    }
)

_NEGATION_GUARDS = (
    "khong muon nghe nhac",
    "dung bat nhac",
    "khong can bat nhac",
    "dung mo nhac",
    "khong phai bat nhac",
    "dont play music",
    "do not play music",
    "not now",
)

_TRIVIA_GUARDS = (
    "nhac la gi",
    "the loai nhac",
    "nhac cu",
    "ai sang tac",
    "lich su am nhac",
    "what is music",
)

_MOOD_KEYWORDS: dict[MusicMood, tuple[str, ...]] = {
    "soothing": ("diu dang", "em diu", "thu gian", "ngu ngon", "an ui", "nhe nhang", "soothing", "calm", "sleep"),
    "melancholy": ("buon", "sau lang", "tam trang", "co don", "mua", "melancholy", "sad"),
    "chill": ("chill", "lofi", "lo fi", "tap trung", "hoc bai", "lam viec", "nhe", "study", "focus"),
    "upbeat": ("soi dong", "vui tuoi", "vui ve", "vui vui", "vui", "nhanh", "nhay", "nang dong", "upbeat", "happy", "energetic"),
}

_ALL_MOOD_TOKENS = frozenset(
    token
    for kw_tuple in _MOOD_KEYWORDS.values()
    for kw in kw_tuple
    for token in kw.split()
)

_DISTRESS_FALSE_POSITIVE_PHRASES = (
    "buon cuoi",
    "mac cuoi",
    "buon ngu",
    "chan an",
    "khong sao dau",
    "dua thoi",
)

_DISTRESS_PHRASES = (
    "buon qua",
    "met moi",
    "ap luc",
    "kiet suc",
    "nan qua",
    "stress",
    "co don",
    "khoc",
    "chan nan",
    "dau long",
    "that vong",
    "minh khong on",
    "to khong on",
    "em khong on",
    "tam trang khong on",
    "tuyet vong",
    "lonely",
    "exhausted",
    "sad",
    "stressed",
    "depressed",
    "つらい",
    "寂しい",
    "疲れた",
)

_DEEP_DISTRESS_PHRASES = (
    "tuyet vong",
    "khong chiu noi",
    "vo vun",
    "muon khoc qua",
    "khong muon song",
    "qua suc chiu dung",
    "suy sup",
    "kiet que",
    "breakdown",
    "cant take it anymore",
    "can t take it anymore",
    "もう無理",
    "限界",
)

_EXPLICIT_DECLINE_PHRASES = (
    "khong can dau",
    "khong can",
    "khong muon",
    "thoi khoi",
    "thoi khong can",
    "de sau",
    "khong phai luc nay",
    "dung bat",
    "no thanks",
    "no need",
    "maybe later",
    "not now",
    "やめとく",
)

_EXACT_SHORT_DECLINES = frozenset(
    {
        "khong",
        "thoi",
        "no",
        "いいえ",
        "大丈夫",
    }
)

_EXPLICIT_ACCEPT_PHRASES = (
    "bat nhac di",
    "mo nhac di",
    "bat cho minh",
    "bat cho to",
    "nghe nhac di",
    "nghe mot bai",
    "nghe 1 bai",
    "bat mot bai",
    "bat giup minh",
    "cho minh nghe",
    "音楽かけて",
    "お願い",
)

_EXACT_SHORT_ACCEPTS_TONED = frozenset(
    {
        "có",
        "có chứ",
        "có đi",
        "ừ",
        "ừm",
        "ok",
        "okay",
        "được",
        "được chứ",
        "vâng",
        "dạ",
        "yes",
        "yeah",
        "sure",
        "please",
        "うん",
        "はい",
    }
)


@dataclass
class _ConversationMusicState:
    pending_comfort_offer: bool = False
    distress_streak: int = 0
    last_played_song_id: str | None = None
    turn_count: int = 0
    last_comfort_offer_turn: int = -100
    last_comfort_offer_ts: float = -10000.0


@dataclass
class SongbookTurnPlan:
    """Turn-level music playback plan and prompt directives."""

    music_to_play: SongEntry | None = None
    stop_music: bool = False
    trigger: MusicTrigger | None = None
    volume: float = 0.75
    emotion: str = "comforting"
    extra_directives: list[str] = field(default_factory=list)


class SongbookDirector:
    """Coordinates Companion Music playback directives and consent-based comfort offers."""

    def __init__(
        self,
        *,
        rng: Callable[[], float] | None = None,
        clock: Callable[[], float] | None = None,
        max_sessions: int = _MAX_TRACKED_SESSIONS,
    ) -> None:
        self._rng: Callable[[], float] = rng if rng is not None else random.random
        self._clock: Callable[[], float] = clock if clock is not None else time.monotonic
        self._max_sessions = max(1, max_sessions)
        self._states: OrderedDict[tuple[str, str], _ConversationMusicState] = OrderedDict()

    def _state_for(self, conversation_id: str, character_id: str) -> _ConversationMusicState:
        key = (conversation_id, character_id)
        state = self._states.get(key)
        if state is not None:
            self._states.move_to_end(key)
            return state
        state = _ConversationMusicState()
        self._states[key] = state
        while len(self._states) > self._max_sessions:
            self._states.popitem(last=False)
        return state

    @staticmethod
    def _mask_false_positives(norm: str) -> str:
        masked = f" {norm} "
        for phrase in _DISTRESS_FALSE_POSITIVE_PHRASES:
            masked = masked.replace(f" {phrase} ", " ")
        return _WHITESPACE_RE.sub(" ", masked).strip()

    @staticmethod
    def detect_stop_music_request(user_text: str) -> bool:
        """Return True if the user explicitly asks to stop/pause background music."""
        norm = _normalize_for_match(user_text)
        return any(_contains_norm_phrase(norm, phrase) for phrase in _STOP_MUSIC_PHRASES)

    @staticmethod
    def detect_play_music_request(user_text: str) -> bool:
        """Return True if the user explicitly asks to play/switch music (with negation/trivia guards)."""
        norm = _normalize_for_match(user_text)
        if not norm:
            return False
        if any(_contains_norm_phrase(norm, guard) for guard in _NEGATION_GUARDS):
            return False
        if any(_contains_norm_phrase(norm, trivia) for trivia in _TRIVIA_GUARDS):
            return False
        return any(_contains_norm_phrase(norm, phrase) for phrase in _PLAY_MUSIC_PHRASES)

    @staticmethod
    def detect_requested_mood(user_text: str) -> MusicMood | None:
        """Extract an explicitly requested mood from user text, if any."""
        norm = _normalize_for_match(user_text)
        # Strip negated upbeat expressions so "không vui" is not treated as requesting upbeat.
        padded = f" {norm} "
        for neg in ("khong vui", "chua vui", "het vui"):
            padded = padded.replace(f" {neg} ", " ")
        cleaned_norm = _WHITESPACE_RE.sub(" ", padded).strip()
        for mood, keywords in _MOOD_KEYWORDS.items():
            target = cleaned_norm if mood == "upbeat" else norm
            if any(_contains_norm_phrase(target, kw) for kw in keywords):
                return mood
        return None

    @staticmethod
    def detect_distress_signal(user_text: str) -> bool:
        """Return True if the message expresses tiredness, sadness, or emotional distress."""
        norm = SongbookDirector._mask_false_positives(_normalize_for_match(user_text))
        if not norm:
            return False
        return any(_contains_norm_phrase(norm, phrase) for phrase in _DISTRESS_PHRASES)

    @staticmethod
    def detect_deep_distress_signal(user_text: str) -> bool:
        """Return True if the message expresses acute/deep distress warranting an immediate offer."""
        norm = SongbookDirector._mask_false_positives(_normalize_for_match(user_text))
        if not norm:
            return False
        return any(_contains_norm_phrase(norm, phrase) for phrase in _DEEP_DISTRESS_PHRASES)

    @staticmethod
    def classify_offer_response(user_text: str) -> str:
        """Classify user's reply to a comfort music offer as 'accept', 'decline', or 'other'."""
        norm = _normalize_for_match(user_text)
        toned = _normalize_keep_tones(user_text)
        if not norm:
            return "other"

        if norm in _EXACT_SHORT_DECLINES or any(
            _contains_norm_phrase(norm, phrase) for phrase in _EXPLICIT_DECLINE_PHRASES
        ):
            return "decline"

        if any(_contains_norm_phrase(norm, phrase) for phrase in _EXPLICIT_ACCEPT_PHRASES):
            return "accept"

        if toned in _EXACT_SHORT_ACCEPTS_TONED:
            return "accept"

        return "other"

    @staticmethod
    def _extract_specific_song_query(norm_text: str) -> str | None:
        """Return extracted song query if user named a specific track, else None."""
        for prefix in _SPECIFIC_SONG_PREFIXES:
            marker = f" {prefix} "
            padded = f" {norm_text} "
            idx = padded.find(marker)
            if idx == -1:
                continue
            rest = padded[idx + len(marker) :].strip()
            if not rest:
                return None
            # Strip trailing "cua <artist>" clause for cleaner query check, or keep meaningful tokens
            tokens = [
                tok
                for tok in rest.split()
                if tok not in _GENERIC_FILLER_TOKENS and tok not in _ALL_MOOD_TOKENS
            ]
            if tokens:
                return " ".join(tokens)
        return None

    def _pick_non_repeating(
        self,
        candidates: list[SongEntry],
        state: _ConversationMusicState,
    ) -> SongEntry | None:
        if not candidates:
            return None
        if len(candidates) >= 2 and state.last_played_song_id:
            filtered = [s for s in candidates if s.id != state.last_played_song_id]
            pool = filtered or candidates
        else:
            pool = candidates
        idx = max(0, min(int(self._rng() * len(pool)), len(pool) - 1))
        picked = pool[idx]
        state.last_played_song_id = picked.id
        return picked

    def _match_song_for_request(
        self,
        user_text: str,
        songs: list[SongEntry],
        state: _ConversationMusicState,
    ) -> tuple[SongEntry | None, str | None]:
        """Return `(picked_song, unmatched_specific_query)`."""
        if not songs:
            return None, None
        norm = _normalize_for_match(user_text)

        # 1. Exact/substring match by title, artist, or alias
        matched: list[SongEntry] = []
        for song in songs:
            candidates = [song.title, *(song.aliases or [])]
            if song.artist:
                candidates.append(song.artist)
            for label in candidates:
                norm_label = _normalize_for_match(label)
                if len(norm_label) >= 2 and _contains_norm_phrase(norm, norm_label):
                    matched.append(song)
                    break
        if matched:
            return self._pick_non_repeating(matched, state), None

        # 2. If user named a specific song title that wasn't matched, do NOT play random track
        specific_query = self._extract_specific_song_query(norm)
        if specific_query is not None:
            return None, specific_query

        # 3. Match by requested mood
        requested_mood = self.detect_requested_mood(user_text)
        if requested_mood is not None:
            mood_songs = [s for s in songs if s.mood == requested_mood]
            if mood_songs:
                return self._pick_non_repeating(mood_songs, state), None

        # 4. Generic play request fallback: pick any available track without immediate repeat
        return self._pick_non_repeating(songs, state), None

    def _pick_comfort_song(
        self,
        songs: list[SongEntry],
        state: _ConversationMusicState,
    ) -> SongEntry | None:
        """Select a comfort track: soothing -> melancholy -> chill, NEVER upbeat."""
        for target_mood in ("soothing", "melancholy", "chill"):
            pool = [s for s in songs if s.mood == target_mood]
            if pool:
                return self._pick_non_repeating(pool, state)
        return None

    def prepare_turn(
        self,
        *,
        conversation_id: str,
        character_id: str,
        user_text: str,
        songs: list[SongEntry],
        settings: SongbookSettings,
    ) -> SongbookTurnPlan:
        """Evaluate user message and produce playback actions + LLM directives."""
        state = self._state_for(conversation_id, character_id)
        state.turn_count += 1
        now = self._clock()
        plan = SongbookTurnPlan(volume=settings.music_volume)

        # 1. Explicit stop always wins
        if self.detect_stop_music_request(user_text):
            state.pending_comfort_offer = False
            plan.stop_music = True
            plan.emotion = "calm"
            plan.extra_directives.append(
                "The user asked to stop the background music. Acknowledge gently and stop playing."
            )
            return plan

        # 2. Resolve pending comfort offer if one was active
        if state.pending_comfort_offer:
            state.pending_comfort_offer = False
            verdict = self.classify_offer_response(user_text)
            if verdict == "accept":
                comfort_song = self._pick_comfort_song(songs, state)
                if comfort_song is not None:
                    state.distress_streak = 0
                    plan.music_to_play = comfort_song
                    plan.trigger = "comfort_accepted"
                    plan.emotion = "comforting"
                    safe_title = _sanitize_directive_label(_clean_spoken_song_title(comfort_song.title))
                    plan.extra_directives.append(
                        f"The user accepted your offer to play comforting music. Tell them warmly that you are putting on [{safe_title}] to listen together. Do NOT sing or write song lyrics."
                    )
                    return plan
            elif verdict == "decline":
                state.distress_streak = 0
                plan.extra_directives.append(
                    "The user declined music right now. Respect their choice warmly and continue listening."
                )
                return plan

        # 3. Explicit user play request
        if self.detect_play_music_request(user_text):
            picked, missing_query = self._match_song_for_request(user_text, songs, state)
            if picked is not None:
                plan.music_to_play = picked
                plan.trigger = "user_request"
                plan.emotion = "happy" if picked.mood == "upbeat" else "calm"
                safe_title = _sanitize_directive_label(_clean_spoken_song_title(picked.title))
                plan.extra_directives.append(
                    f"You are playing the track [{safe_title}] from the user's music library to listen together. Mention the track naturally; do NOT sing or write lyrics."
                )
                return plan
            if missing_query is not None:
                available = ", ".join(
                    _sanitize_directive_label(_clean_spoken_song_title(s.title)) for s in songs[:5]
                )
                safe_query = _sanitize_directive_label(missing_query)
                plan.emotion = "calm"
                plan.extra_directives.append(
                    f"The user asked for a specific track [{safe_query}], which is NOT in the music library. Politely let them know it is not available and mention the available tracks instead: {available}."
                )
                return plan
            plan.extra_directives.append(
                "The user asked to play music, but their music box currently has no tracks. Gently let them know they can upload audio files or select a local music folder in the Character tab."
            )
            return plan

        # 4. Track emotional distress streak for consent-based comfort music offer
        is_deep = self.detect_deep_distress_signal(user_text)
        is_distressed = is_deep or self.detect_distress_signal(user_text)
        if is_distressed:
            state.distress_streak += 1
        else:
            state.distress_streak = 0

        comfort_candidates = [s for s in songs if s.mood in ("soothing", "melancholy", "chill")]
        cooldown_elapsed = (
            (state.turn_count - state.last_comfort_offer_turn >= _COMFORT_COOLDOWN_TURNS)
            or (now - state.last_comfort_offer_ts >= _COMFORT_COOLDOWN_SECONDS)
        )
        if (
            settings.comfort_offer_enabled
            and comfort_candidates
            and cooldown_elapsed
            and (is_deep or state.distress_streak >= 2)
        ):
            state.pending_comfort_offer = True
            state.last_comfort_offer_turn = state.turn_count
            state.last_comfort_offer_ts = now
            plan.emotion = "comforting"
            plan.extra_directives.append(
                "The user seems deeply tired or sad. Comfort them empathetically and gently ask if they would like you to put on a soothing track to listen together — wait for their consent before playing."
            )

        return plan
