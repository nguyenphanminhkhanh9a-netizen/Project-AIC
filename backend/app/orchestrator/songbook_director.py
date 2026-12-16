"""Deterministic Songbook Director for Scenarios 2 & 3 (PR #61).

Never parses free-form LLM output to trigger audio. All singing decisions are
computed deterministically from user intent, songbook availability, and
per-conversation state before the LLM call.
"""

from __future__ import annotations

import re
import time
import unicodedata
from collections import OrderedDict
from collections.abc import Callable, Sequence
from dataclasses import dataclass
from typing import Literal

from app.domain.songbook import SongbookSettings, SongEntry, SongKind, SongTrigger

COMFORT_MOODS: frozenset[str] = frozenset({"comforting", "calm", "gentle", "sad"})
_WHITESPACE_RE = re.compile(r"\s+")

_STOP_PHRASES_NORM: tuple[str, ...] = (
    "dung hat",
    "ngung hat",
    "tat nhac",
    "dung hat nua",
    "thoi hat",
    "dung ngan nga",
    "stop singing",
    "stop humming",
    "stop the song",
    "stop music",
)
_STOP_PHRASES_RAW: tuple[str, ...] = ("歌うのやめて", "歌やめて", "鼻歌やめて")

_NEGATION_OR_INFO_PHRASES_NORM: tuple[str, ...] = (
    "dung hat",
    "khong can hat",
    "khong muon nghe hat",
    "khong muon hat",
    "bai hat nay la gi",
    "bai hat ten gi",
    "ai hat bai nay",
    "what song is",
    "who sings",
    "don't sing",
    "do not sing",
    "to sing",
    "can sing",
    "like to sing",
    "do you sing",
    "want to sing",
    "how to sing",
)

_HUMMING_KEYWORDS_NORM: tuple[str, ...] = (
    "ngam nga",
    "ngan nga",
    "hat khong loi",
    "khong loi",
    "hum for me",
    "hum a ",
    "humming",
)
_HUMMING_KEYWORDS_RAW: tuple[str, ...] = ("鼻歌",)

_SINGING_TRIGGERS_NORM: tuple[str, ...] = (
    "hat bai",
    "hat cho minh",
    "hat cho to",
    "hat cho anh",
    "hat cho em",
    "hat mot bai",
    "hat 1 bai",
    "hat di",
    "hat nghe",
    "hat len",
    "sing a song",
    "sing me",
    "sing for me",
    "please sing",
    "can you sing",
    "could you sing",
)
_SINGING_TRIGGERS_RAW: tuple[str, ...] = ("歌って",)

_FALSE_POSITIVE_DISTRESS_NORM: tuple[str, ...] = (
    "buon cuoi",
    "mac cuoi",
    "buon ngu",
    "chan an",
    "funny",
    "hilarious",
    "sleepy",
)

_DISTRESS_SIGNALS_NORM: tuple[str, ...] = (
    "met moi",
    "kiet suc",
    "ap luc",
    "muon khoc",
    "buon qua",
    "buon lam",
    "rat buon",
    "tuyet vong",
    "co don",
    "chan nan",
    "stress qua",
    "nang long",
    "exhausted",
    "overwhelmed",
    "so sad",
    "want to cry",
    "burned out",
    "stressed out",
)
_DISTRESS_SIGNALS_RAW: tuple[str, ...] = ("つらい", "辛い", "悲しい", "疲れた", "泣きたい")

_DECLINE_TOKENS_NORM: tuple[str, ...] = (
    "khong",
    "thoi",
    "dung",
    "khoi",
    "luc khac",
    "de sau",
    "no",
    "nah",
    "nope",
    "not now",
)
_DECLINE_TOKENS_RAW: tuple[str, ...] = ("いいえ", "大丈夫", "いらない")

_ACCEPT_HUMMING_NORM: tuple[str, ...] = (
    "ngam nga",
    "ngan nga",
    "hum",
    "nhe thoi",
    "khong loi",
)
_ACCEPT_HUMMING_RAW: tuple[str, ...] = ("鼻歌",)

_ACCEPT_FULL_EXPLICIT_NORM: tuple[str, ...] = (
    "hat di",
    "hat cho minh",
    "hat cho to",
    "hat nhe",
    "hat mot bai",
    "hat 1 bai",
    "lam on hat",
    "nho cau hat",
)
_ACCEPT_FULL_EXPLICIT_RAW: tuple[str, ...] = ("歌って", "お願い")

_SHORT_AFFIRM_HEADS_NORM: frozenset[str] = frozenset(
    {"u", "um", "uh", "uhm", "ok", "okay", "duoc", "yes", "yeah", "sure", "please"}
)
_AFFIRM_PARTICLES_NORM: frozenset[str] = frozenset(
    {
        "di",
        "nhe",
        "nha",
        "chu",
        "a",
        "luon",
        "miku",
        "nho",
        "ne",
        "voi",
        "please",
        "pls",
        "ok",
        "okay",
        "sure",
        "yes",
    }
)
_ENGLISH_GENERIC_SONG_QUERIES: frozenset[str] = frozenset(
    {"a song", "song", "something", "anything", "me", "for me", "please", "now"}
)


def _normalize_for_match(text: str) -> str:
    stripped_marks = unicodedata.normalize("NFKD", text).replace("đ", "d").replace("Đ", "D")
    ascii_folded = "".join(ch for ch in stripped_marks if not unicodedata.combining(ch))
    cleaned = re.sub(r"[^\w\s]", " ", ascii_folded.lower())
    return _WHITESPACE_RE.sub(" ", cleaned).strip()


def _contains_norm_phrase(norm_text: str, phrase: str) -> bool:
    pattern = rf"(?<!\w){re.escape(phrase.strip())}(?!\w)"
    return re.search(pattern, norm_text) is not None


@dataclass(frozen=True)
class SingingRequestMatch:
    """Structured result from `detect_singing_request`."""

    requested_kind: SongKind
    query: str


@dataclass
class PendingSongOffer:
    """Tracks a comfort-singing consent offer awaiting user reply."""

    remaining_turns: int = 2
    offered_at_monotonic: float = 0.0


@dataclass
class _SessionSongState:
    user_turn_counter: int = 0
    last_offer_turn: int | None = None
    last_offer_monotonic: float | None = None
    pending_offer: PendingSongOffer | None = None
    last_humming_song_id: str | None = None


@dataclass(frozen=True)
class SongbookTurnPlan:
    """Deterministic singing instructions & playback plan for a single turn."""

    stop_singing: bool = False
    song_to_play: SongEntry | None = None
    trigger: SongTrigger | None = None
    volume: float = 0.85
    emotion: str = "happy"
    extra_directives: tuple[str, ...] = ()


def detect_stop_singing_request(user_text: str) -> bool:
    """Return True if the user explicitly asks to stop singing or music."""
    if not user_text:
        return False
    if any(raw in user_text for raw in _STOP_PHRASES_RAW):
        return True
    norm = _normalize_for_match(user_text)
    return any(_contains_norm_phrase(norm, phrase) for phrase in _STOP_PHRASES_NORM)


def detect_singing_request(user_text: str) -> SingingRequestMatch | None:
    """Detect an explicit request to sing or hum, excluding negations & trivia questions."""
    if not user_text or detect_stop_singing_request(user_text):
        return None
    norm = _normalize_for_match(user_text)
    if not norm:
        return None
    if any(_contains_norm_phrase(norm, neg) for neg in _NEGATION_OR_INFO_PHRASES_NORM):
        return None

    is_humming = any(raw in user_text for raw in _HUMMING_KEYWORDS_RAW) or any(
        _contains_norm_phrase(norm, kw) for kw in _HUMMING_KEYWORDS_NORM
    )
    is_singing = (
        any(raw in user_text for raw in _SINGING_TRIGGERS_RAW)
        or any(_contains_norm_phrase(norm, kw) for kw in _SINGING_TRIGGERS_NORM)
        or re.match(r"^sing\s+\S+", norm) is not None
    )

    if not is_humming and not is_singing:
        return None

    requested_kind: SongKind = "humming" if is_humming else "full_song"
    query = ""
    song_query_match = re.search(
        r"(?:hat|ngan nga|ngam nga)\s+(?:bai|ca khuc)\s+(.+)$",
        norm,
    )
    if song_query_match:
        raw_q = song_query_match.group(1).strip()
        raw_q = re.sub(
            r"\b(?:cho minh nghe|cho to nghe|giup minh|di|nhe|nha|nao|voi)\b",
            "",
            raw_q,
        )
        query = _WHITESPACE_RE.sub(" ", raw_q).strip()
    else:
        en_query_match = re.search(
            r"(?:please\s+|can you\s+|could you\s+)?(?:sing|hum)\s+(?:me\s+|for me\s+)?(?:the song\s+|a song\s+)?(.+)$",
            norm,
        )
        if en_query_match:
            raw_q = en_query_match.group(1).strip()
            raw_q = re.sub(r"\b(?:for me|to me|please|pls|now)\b", "", raw_q)
            candidate_q = _WHITESPACE_RE.sub(" ", raw_q).strip()
            if candidate_q and candidate_q not in _ENGLISH_GENERIC_SONG_QUERIES:
                query = candidate_q

    return SingingRequestMatch(requested_kind=requested_kind, query=query)


def detect_distress_signal(user_text: str) -> bool:
    """Return True on clear emotional distress, filtering common false positives."""
    if not user_text:
        return False
    norm = _normalize_for_match(user_text)
    if any(_contains_norm_phrase(norm, fp) for fp in _FALSE_POSITIVE_DISTRESS_NORM):
        return False
    if any(raw in user_text for raw in _DISTRESS_SIGNALS_RAW):
        return True
    return any(_contains_norm_phrase(norm, sig) for sig in _DISTRESS_SIGNALS_NORM)


def classify_offer_response(
    user_text: str,
) -> Literal["decline", "accept_humming", "accept_full", "unrelated"]:
    """Classify user response to a comfort-singing consent offer."""
    if not user_text:
        return "unrelated"
    norm = _normalize_for_match(user_text)

    # Mask humming softeners before checking decline tokens so "ngâm nga nhẹ thôi"
    # or "bài không lời" never triggers bare "thoi"/"khong" declines.
    decline_check_norm = _WHITESPACE_RE.sub(
        " ",
        re.sub(r"\b(?:nhe thoi|khong loi|(?:ngam|ngan) nga thoi)\b", " ", norm),
    ).strip()

    # Check explicit decline FIRST so "thôi không cần đâu" never falls through to accept.
    if any(raw in user_text for raw in _DECLINE_TOKENS_RAW) or any(
        _contains_norm_phrase(decline_check_norm, tok) for tok in _DECLINE_TOKENS_NORM
    ):
        return "decline"

    if any(raw in user_text for raw in _ACCEPT_HUMMING_RAW) or any(
        _contains_norm_phrase(norm, tok) for tok in _ACCEPT_HUMMING_NORM
    ):
        return "accept_humming"

    if any(raw in user_text for raw in _ACCEPT_FULL_EXPLICIT_RAW) or any(
        _contains_norm_phrase(norm, tok) for tok in _ACCEPT_FULL_EXPLICIT_NORM
    ):
        return "accept_full"

    stripped_raw = user_text.strip()
    if stripped_raw.startswith("うん") and len(stripped_raw) <= 12:
        return "accept_full"

    raw_clean = _WHITESPACE_RE.sub(" ", re.sub(r"[^\w\s]", " ", user_text.lower())).strip()
    raw_tokens = raw_clean.split()
    norm_tokens = norm.split()
    if 1 <= len(raw_tokens) <= 4 and len(norm_tokens) == len(raw_tokens):
        if (
            len(norm_tokens) >= 2
            and " ".join(norm_tokens[:2]) in {"lam on", "nho cau"}
            and all(tok in _AFFIRM_PARTICLES_NORM for tok in norm_tokens[2:])
        ):
            return "accept_full"
        if all(tok in _AFFIRM_PARTICLES_NORM for tok in norm_tokens[1:]):
            if norm_tokens[0] == "co":
                if raw_tokens[0] in {"có", "co"}:
                    return "accept_full"
            elif norm_tokens[0] in _SHORT_AFFIRM_HEADS_NORM:
                return "accept_full"

    return "unrelated"


def match_song_by_query(
    songs: Sequence[SongEntry],
    query: str,
    preferred_kind: SongKind,
) -> SongEntry | None:
    """Fuzzy-match a song by normalized title/aliases, respecting `preferred_kind`."""
    clean_query = _normalize_for_match(query)
    if not clean_query:
        return None

    same_kind = [s for s in songs if s.kind == preferred_kind]
    if preferred_kind == "humming":
        search_pool = same_kind
    else:
        search_pool = same_kind if same_kind else list(songs)

    for song in search_pool:
        candidates = [_normalize_for_match(song.title), *(_normalize_for_match(a) for a in song.aliases)]
        if any(clean_query == c or clean_query in c or c in clean_query for c in candidates if c):
            return song
    return None


def pick_comfort_song(
    songs: Sequence[SongEntry],
    preferred_kind: SongKind,
    last_song_id: str | None = None,
) -> tuple[SongEntry | None, bool]:
    """Select a comfort song (`moods` intersecting `COMFORT_MOODS`).

    Returns `(song, fell_back_to_humming)`.
    For `preferred_kind == "humming"`, NEVER falls back to `full_song`.
    """
    comfort_songs = [
        s for s in songs if any(m.lower() in COMFORT_MOODS for m in s.moods)
    ]
    if not comfort_songs:
        return None, False

    preferred = [s for s in comfort_songs if s.kind == preferred_kind]
    if preferred:
        if len(preferred) >= 2 and last_song_id:
            non_repeat = [s for s in preferred if s.id != last_song_id]
            if non_repeat:
                return non_repeat[0], False
        return preferred[0], False

    if preferred_kind == "full_song":
        humming_fallback = [s for s in comfort_songs if s.kind == "humming"]
        if humming_fallback:
            return humming_fallback[0], True

    return None, False


class SongbookDirector:
    """Stateful per-conversation director coordinating Scenarios 2 & 3."""

    def __init__(
        self,
        *,
        clock: Callable[[], float] | None = None,
        offer_cooldown_turns: int = 6,
        offer_cooldown_seconds: float = 900.0,
        max_sessions: int = 256,
    ) -> None:
        self._clock = clock if clock is not None else time.monotonic
        self._offer_cooldown_turns = max(1, offer_cooldown_turns)
        self._offer_cooldown_seconds = max(0.0, offer_cooldown_seconds)
        self._max_sessions = max(16, max_sessions)
        self._sessions: OrderedDict[tuple[str, str], _SessionSongState] = OrderedDict()

    def _get_state(self, conversation_id: str, character_id: str) -> _SessionSongState:
        key = (conversation_id, character_id)
        existing = self._sessions.get(key)
        if existing is not None:
            self._sessions.move_to_end(key)
            return existing
        created = _SessionSongState()
        self._sessions[key] = created
        while len(self._sessions) > self._max_sessions:
            self._sessions.popitem(last=False)
        return created

    def has_pending_offer(self, conversation_id: str, character_id: str) -> bool:
        """Return whether a comfort-singing consent offer is currently active."""
        state = self._sessions.get((conversation_id, character_id))
        return state is not None and state.pending_offer is not None

    def prepare_turn(
        self,
        *,
        conversation_id: str,
        character_id: str,
        user_text: str,
        songs: Sequence[SongEntry],
        settings: SongbookSettings,
    ) -> SongbookTurnPlan:
        """Compute deterministic song playback & prompt directives before LLM invocation."""
        state = self._get_state(conversation_id, character_id)
        state.user_turn_counter += 1
        now = self._clock()

        # 1. Explicit stop request
        if detect_stop_singing_request(user_text):
            state.pending_offer = None
            return SongbookTurnPlan(
                stop_singing=True,
                extra_directives=(
                    "The user asked to stop singing or music. Acknowledge gently in one brief sentence.",
                ),
            )

        # 2. Scenario 3 Step B: Handle active consent offer
        if state.pending_offer is not None:
            decision = classify_offer_response(user_text)
            if decision == "decline":
                state.pending_offer = None
                return SongbookTurnPlan(
                    extra_directives=(
                        "The user declined your offer to sing. Respect their wish warmly and do NOT sing.",
                    )
                )
            if decision in ("accept_humming", "accept_full"):
                state.pending_offer = None
                pref_kind: SongKind = "humming" if decision == "accept_humming" else "full_song"
                picked, fell_back = pick_comfort_song(
                    songs, pref_kind, state.last_humming_song_id
                )
                if picked is None:
                    return SongbookTurnPlan(
                        extra_directives=(
                            (
                                "The user accepted your offer to sing, but you currently have no suitable "
                                "comforting song of that type in your songbook. Apologize gently and do NOT pretend to sing."
                            ),
                        )
                    )
                if picked.kind == "humming":
                    state.last_humming_song_id = picked.id
                vol = settings.humming_volume if picked.kind == "humming" else settings.song_volume
                if fell_back:
                    directive = (
                        f"The user accepted your offer. Only soft humming ('{picked.title}') is available, "
                        "so say one short warm sentence letting them know you will hum softly for them. "
                        "Do NOT write song lyrics."
                    )
                else:
                    directive = (
                        f"The user accepted your offer. Say one short warm intro sentence before "
                        f"performing '{picked.title}'. Do NOT write song lyrics."
                    )
                return SongbookTurnPlan(
                    song_to_play=picked,
                    trigger="comfort_accepted",
                    volume=vol,
                    emotion="comforting",
                    extra_directives=(directive,),
                )

            # Unrelated topic -> decrement remaining turns
            state.pending_offer.remaining_turns -= 1
            if state.pending_offer.remaining_turns <= 0:
                state.pending_offer = None

        # 3. Scenario 2: Explicit on-demand singing/humming request
        req = detect_singing_request(user_text)
        if req is not None:
            if req.query:
                matched = match_song_by_query(songs, req.query, req.requested_kind)
                if matched is None:
                    available_titles = ", ".join(s.title for s in songs[:6])
                    if available_titles:
                        msg = (
                            f"The user asked for song '{req.query}', which is NOT in your songbook. "
                            f"Politely decline in character and mention available songs: {available_titles}."
                        )
                    else:
                        msg = (
                            f"The user asked for song '{req.query}', but your songbook is currently empty. "
                            "Politely explain in character that you have no songs loaded yet."
                        )
                    return SongbookTurnPlan(extra_directives=(msg,))
                chosen = matched
            else:
                pool = [s for s in songs if s.kind == req.requested_kind]
                if not pool:
                    kind_label = "humming melodies" if req.requested_kind == "humming" else "songs"
                    return SongbookTurnPlan(
                        extra_directives=(
                            (
                                f"The user asked you to sing/hum, but you have no {kind_label} in your songbook yet. "
                                "Politely explain in character and do NOT pretend to sing."
                            ),
                        )
                    )
                if req.requested_kind == "humming" and len(pool) >= 2 and state.last_humming_song_id:
                    non_repeat = [s for s in pool if s.id != state.last_humming_song_id]
                    chosen = non_repeat[0] if non_repeat else pool[0]
                else:
                    chosen = pool[0]

            if chosen.kind == "humming":
                state.last_humming_song_id = chosen.id
            vol = settings.humming_volume if chosen.kind == "humming" else settings.song_volume
            emotion = "shy" if chosen.kind == "humming" else "happy"
            return SongbookTurnPlan(
                song_to_play=chosen,
                trigger="user_request",
                volume=vol,
                emotion=emotion,
                extra_directives=(
                    (
                        f"You are about to perform '{chosen.title}' ({chosen.kind}). "
                        "Reply with ONLY a short natural intro sentence in character. Do NOT output song lyrics."
                    ),
                ),
            )

        # 4. Scenario 3 Step A: Consent-based comfort offer on distress
        has_comfort = any(
            any(m.lower() in COMFORT_MOODS for m in s.moods) for s in songs
        )
        turns_ok = (
            state.last_offer_turn is None
            or (state.user_turn_counter - state.last_offer_turn) >= self._offer_cooldown_turns
        )
        time_ok = (
            state.last_offer_monotonic is None
            or (now - state.last_offer_monotonic) >= self._offer_cooldown_seconds
        )
        if (
            state.pending_offer is None
            and has_comfort
            and turns_ok
            and time_ok
            and detect_distress_signal(user_text)
        ):
            state.pending_offer = PendingSongOffer(remaining_turns=2, offered_at_monotonic=now)
            state.last_offer_turn = state.user_turn_counter
            state.last_offer_monotonic = now
            return SongbookTurnPlan(
                extra_directives=(
                    (
                        "The user seems emotionally distressed. Comfort them warmly first, then gently ask at the end "
                        "if they would like you to sing or softly hum a song to comfort them. Do NOT sing yet."
                    ),
                )
            )

        return SongbookTurnPlan()
