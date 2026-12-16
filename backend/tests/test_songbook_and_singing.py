"""Offline tests for Character Songbook & 3 Singing Scenarios (PR #61)."""

from __future__ import annotations

import io
import json
import wave
from datetime import UTC, datetime, timedelta
from pathlib import Path
from typing import Any

import httpx
import pytest
from fastapi.testclient import TestClient

from app.core import config as app_config
from app.core.audio_store import EphemeralAudioStore
from app.core.config import settings
from app.core.credential_store import InMemoryCredentialStore, build_byok_credential_ref
from app.core.session_hub import SessionHub
from app.domain.contracts import AIAccessRouter
from app.domain.events import EventType
from app.main import create_app
from app.orchestrator.conversation_orchestrator import ConversationOrchestrator
from app.orchestrator.songbook_director import SongbookDirector
from app.proactive.service import ProactiveService
from app.providers.byok_strategy import ByokDirectStrategy
from app.providers.gemini import DEFAULT_GEMINI_BASE_URL
from app.storage.database import DatabaseManager
from app.storage.migrations import run_migrations
from app.storage.repositories import (
    CharacterRecord,
    CharacterRepository,
    ConversationRecord,
    ConversationRepository,
    MessageRecord,
    MessageRepository,
    ProactiveEventRepository,
    ProactiveRuleRecord,
    ProactiveRuleRepository,
    ProviderProfileRecord,
    ProviderProfileRepository,
)
from app.storage.songbook_store import MAX_SONG_UPLOAD_BYTES, SongbookStore
from app.storage.vn_pack_loader import vn_pack_setting_key

REAL_CHARACTERS_DIR = Path(__file__).resolve().parents[1] / "app" / "resources" / "characters"


def _make_wav_bytes() -> bytes:
    buf = io.BytesIO()
    with wave.open(buf, "wb") as wf:
        wf.setnchannels(1)
        wf.setsampwidth(2)
        wf.setframerate(16000)
        wf.writeframes(b"\x00\x00" * 160)
    return buf.getvalue()


def _make_mp3_bytes() -> bytes:
    return b"ID3\x03\x00\x00\x00\x00\x00\x0a" + b"\xff\xfb\x90\x00" * 4


def _make_ogg_bytes() -> bytes:
    return b"OggS\x00\x02" + b"\x00" * 24


def _make_flac_bytes() -> bytes:
    return b"fLaC\x00\x00\x00\x22" + b"\x00" * 34


def _gemini_json_response(
    reply_ja: str,
    subtitle_vi: str,
    *,
    emotion: str = "happy",
    intensity: float = 0.7,
) -> httpx.Response:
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
                                        "reply_ja": reply_ja,
                                        "subtitle_vi": subtitle_vi,
                                        "emotion": emotion,
                                        "intensity": intensity,
                                    }
                                )
                            }
                        ]
                    }
                }
            ]
        },
    )


class _FakeWs:
    def __init__(self) -> None:
        self.events: list[dict[str, Any]] = []

    async def send_json(self, data: Any, mode: str = "text") -> None:
        self.events.append(dict(data))

    async def close(self, code: int = 1000, reason: str | None = None) -> None:
        pass


class TestSongbookStorageAndApiSecurity:
    def test_upload_list_stream_delete_and_security_guards(
        self, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        custom_root = tmp_path / "custom"
        monkeypatch.setattr(app_config.settings, "custom_characters_dir", str(custom_root))
        monkeypatch.setattr(settings, "session_token", "song-sec-token")

        db = DatabaseManager(db_path=str(tmp_path / "song_api.db"))
        test_app = create_app()
        test_app.state.db_manager = db
        test_app.state.characters_dir = REAL_CHARACTERS_DIR
        test_app.state.songbook_store = SongbookStore(custom_root=custom_root)

        headers = {"X-AIC-Session-Token": "song-sec-token"}
        with TestClient(test_app) as client:
            # 1. Auth required
            assert client.get("/api/v1/characters/miku_nakano/songs").status_code == 401

            # 2. Upload valid .wav, .mp3, .ogg, .flac
            for ext, payload, kind in (
                ("wav", _make_wav_bytes(), "humming"),
                ("mp3", _make_mp3_bytes(), "full_song"),
                ("ogg", _make_ogg_bytes(), "humming"),
                ("flac", _make_flac_bytes(), "full_song"),
            ):
                up = client.post(
                    "/api/v1/characters/miku_nakano/songs/upload",
                    headers=headers,
                    data={
                        "title": f"Track {ext}",
                        "kind": kind,
                        "moods": "comforting,calm",
                    },
                    files={"file": (f"track.{ext}", payload, "application/octet-stream")},
                )
                assert up.status_code == 201, up.text
                entry = up.json()
                assert entry["source"] == "uploaded"
                assert str(custom_root) not in json.dumps(entry)

                # Stream audio with Cache-Control: no-store
                aud = client.get(
                    f"/api/v1/characters/miku_nakano/songs/{entry['id']}/audio",
                    headers=headers,
                )
                assert aud.status_code == 200
                assert aud.headers["cache-control"] == "no-store"
                assert aud.content == payload

            listed = client.get("/api/v1/characters/miku_nakano/songs", headers=headers)
            assert listed.status_code == 200
            list_json = listed.json()
            assert list_json["humming_count"] == 2
            assert list_json["full_song_count"] == 2
            assert str(custom_root) not in json.dumps(list_json)

            # Delete one uploaded song
            first_id = list_json["songs"][0]["id"]
            del_resp = client.delete(
                f"/api/v1/characters/miku_nakano/songs/{first_id}",
                headers=headers,
            )
            assert del_resp.status_code == 200
            assert del_resp.json()["deleted"] is True

            # 3. Reject spoofed magic bytes & bad extension (HTTP 400)
            bad_magic = client.post(
                "/api/v1/characters/miku_nakano/songs/upload",
                headers=headers,
                data={"title": "Fake", "kind": "full_song"},
                files={"file": ("fake.wav", b"NOT_A_WAV_FILE", "audio/wav")},
            )
            assert bad_magic.status_code == 400

            bad_ext = client.post(
                "/api/v1/characters/miku_nakano/songs/upload",
                headers=headers,
                data={"title": "Exe", "kind": "full_song"},
                files={"file": ("evil.exe", b"MZ\x90\x00", "application/octet-stream")},
            )
            assert bad_ext.status_code == 400

            # 4. Reject > 25 MB upload (HTTP 413)
            too_big = client.post(
                "/api/v1/characters/miku_nakano/songs/upload",
                headers=headers,
                data={"title": "Huge", "kind": "full_song"},
                files={
                    "file": (
                        "huge.wav",
                        b"RIFF\x00\x00\x00\x00WAVE" + b"\x00" * (MAX_SONG_UPLOAD_BYTES + 16),
                        "audio/wav",
                    )
                },
            )
            assert too_big.status_code == 413

    @pytest.mark.asyncio
    async def test_multisource_vn_pack_discovery_traversal_guard_and_readonly_delete(
        self, tmp_path: Path
    ) -> None:
        custom_root = tmp_path / "custom"
        vn_pack = tmp_path / "vn_pack"
        vn_songs = vn_pack / "songs"
        vn_songs.mkdir(parents=True)
        (vn_songs / "sakura_cover.mp3").write_bytes(_make_mp3_bytes())
        (vn_songs / "soft_hum_01.wav").write_bytes(_make_wav_bytes())
        (vn_songs / "songbook.json").write_text(
            json.dumps(
                {
                    "songs": [
                        {
                            "id": "evil_escape",
                            "title": "Escape",
                            "kind": "full_song",
                            "audio_path": "../../secret.mp3",
                        },
                        {
                            "id": "sakura_song",
                            "title": "Sakura",
                            "aliases": ["Hoa Anh Dao"],
                            "kind": "full_song",
                            "moods": ["happy"],
                            "audio_path": "sakura_cover.mp3",
                        },
                    ]
                }
            ),
            encoding="utf-8",
        )

        db = DatabaseManager(str(tmp_path / "vn_song.db"))
        store = SongbookStore(custom_root=custom_root)
        store.save_uploaded_song(
            "miku_nakano",
            filename="uploaded_lullaby.wav",
            data=_make_wav_bytes(),
            title="Uploaded Lullaby",
            kind="humming",
            moods=["comforting"],
        )

        async with db.get_connection() as conn:
            await run_migrations(conn)
            from app.storage.repositories import AppSettingRepository

            await AppSettingRepository(conn).set(
                vn_pack_setting_key("miku_nakano"),
                str(vn_pack),
            )
            songs = await store.list_songs(conn, "miku_nakano")
            by_id = {s.id: s for s in songs}
            assert "evil_escape" not in by_id
            assert "sakura_song" in by_id and by_id["sakura_song"].source == "vn_pack"
            assert "soft_hum_01" in by_id and by_id["soft_hum_01"].kind == "humming"
            assert any(s.source == "uploaded" for s in songs)

            from app.storage.songbook_store import SongbookError

            with pytest.raises(SongbookError) as exc_info:
                await store.delete_uploaded_song(conn, "miku_nakano", "sakura_song")
            assert exc_info.value.error_code == "readonly_song_source"


class TestScenario1IdleHummingEasterEgg:
    async def _seed_inactivity_db(self, db: DatabaseManager, *, enabled: bool = True, quiet_start: str = "23:00", quiet_end: str = "07:00", max_per_day: int = 5) -> datetime:
        now_dt = datetime(2026, 12, 16, 15, 0, tzinfo=UTC)
        async with db.get_connection() as conn:
            await run_migrations(conn)
            await CharacterRepository(conn).create(
                CharacterRecord(
                    id="miku_nakano",
                    display_name="Nakano Miku",
                    pack_version="1.0",
                    config_path="miku_nakano/manifest.json",
                )
            )
            await ConversationRepository(conn).create(
                ConversationRecord(
                    id="conv-idle-1",
                    character_id="miku_nakano",
                    title="Test",
                    status="active",
                )
            )
            await MessageRepository(conn).create(
                MessageRecord(
                    id="msg-idle-1",
                    conversation_id="conv-idle-1",
                    role="user",
                    text="chào",
                    locale="vi-VN",
                    created_at=(now_dt - timedelta(minutes=120)).isoformat(),
                )
            )
            await ProactiveRuleRepository(conn).upsert(
                ProactiveRuleRecord(
                    character_id="miku_nakano",
                    enabled=enabled,
                    inactivity_enabled=True,
                    inactivity_minutes=30,
                    bedtime_enabled=False,
                    quiet_hours_start=quiet_start,
                    quiet_hours_end=quiet_end,
                    timezone="UTC",
                    cooldown_minutes=10,
                    max_messages_per_day=max_per_day,
                )
            )
        return now_dt

    @pytest.mark.asyncio
    async def test_idle_humming_easter_egg_and_guardrails(self, tmp_path: Path) -> None:
        db = DatabaseManager(str(tmp_path / "idle_hum.db"))
        now_dt = await self._seed_inactivity_db(db)
        hub = SessionHub()
        ws = _FakeWs()
        await hub.connect("conv-idle-1", ws)

        store = SongbookStore(custom_root=tmp_path / "custom")
        store.save_uploaded_song(
            "miku_nakano",
            filename="hum_melody.wav",
            data=_make_wav_bytes(),
            title="Soft Hum",
            kind="humming",
        )
        store.save_uploaded_song(
            "miku_nakano",
            filename="loud_song.mp3",
            data=_make_mp3_bytes(),
            title="Loud Song",
            kind="full_song",
        )

        # 1. rng=0.0 (< 0.25) -> broadcasts CHARACTER_SINGING (idle_humming, kind=humming ONLY)
        svc = ProactiveService(db_manager=db, session_hub=hub, songbook_store=store, rng=lambda: 0.0)
        res = await svc.evaluate_due_triggers("miku_nakano", now=now_dt)
        assert res.delivered_count == 1
        singing_events = [e for e in ws.events if e["type"] == EventType.CHARACTER_SINGING.value]
        proactive_events = [e for e in ws.events if e["type"] == EventType.PROACTIVE_MESSAGE.value]
        assert len(singing_events) == 1
        assert len(proactive_events) == 0
        assert singing_events[0]["payload"]["kind"] == "humming"
        assert singing_events[0]["payload"]["trigger"] == "idle_humming"

        async with db.get_connection() as conn:
            events = await ProactiveEventRepository(conn).list_by_character("miku_nakano", limit=10)
            assert any(ev.reason_code == "allowed_inactivity_humming" for ev in events)

    @pytest.mark.asyncio
    async def test_idle_falls_back_to_text_when_no_humming_or_roll_misses_or_blocked(
        self, tmp_path: Path
    ) -> None:
        # 1. Only full_song exists -> NEVER auto-sings, falls back to proactive.message
        db1 = DatabaseManager(str(tmp_path / "no_hum.db"))
        now_dt = await self._seed_inactivity_db(db1)
        hub1 = SessionHub()
        ws1 = _FakeWs()
        await hub1.connect("conv-idle-1", ws1)
        store1 = SongbookStore(custom_root=tmp_path / "custom1")
        store1.save_uploaded_song(
            "miku_nakano", filename="full.mp3", data=_make_mp3_bytes(), title="Full Only", kind="full_song"
        )
        svc1 = ProactiveService(db_manager=db1, session_hub=hub1, songbook_store=store1, rng=lambda: 0.0)
        await svc1.evaluate_due_triggers("miku_nakano", now=now_dt)
        assert not any(e["type"] == EventType.CHARACTER_SINGING.value for e in ws1.events)
        assert any(e["type"] == EventType.PROACTIVE_MESSAGE.value for e in ws1.events)

        # 2. rng=0.99 (> 0.25) -> falls back to proactive.message
        db2 = DatabaseManager(str(tmp_path / "roll_miss.db"))
        await self._seed_inactivity_db(db2)
        hub2 = SessionHub()
        ws2 = _FakeWs()
        await hub2.connect("conv-idle-1", ws2)
        store2 = SongbookStore(custom_root=tmp_path / "custom2")
        store2.save_uploaded_song(
            "miku_nakano", filename="hum.wav", data=_make_wav_bytes(), title="Hum", kind="humming"
        )
        svc2 = ProactiveService(db_manager=db2, session_hub=hub2, songbook_store=store2, rng=lambda: 0.99)
        await svc2.evaluate_due_triggers("miku_nakano", now=now_dt)
        assert not any(e["type"] == EventType.CHARACTER_SINGING.value for e in ws2.events)
        assert any(e["type"] == EventType.PROACTIVE_MESSAGE.value for e in ws2.events)

        # 3. Blocked by enabled=False or quiet_hours -> zero singing, zero proactive
        db3 = DatabaseManager(str(tmp_path / "blocked.db"))
        await self._seed_inactivity_db(db3, enabled=False)
        hub3 = SessionHub()
        ws3 = _FakeWs()
        await hub3.connect("conv-idle-1", ws3)
        svc3 = ProactiveService(db_manager=db3, session_hub=hub3, songbook_store=store2, rng=lambda: 0.0)
        res3 = await svc3.evaluate_due_triggers("miku_nakano", now=now_dt)
        assert res3.delivered_count == 0
        assert ws3.events == []


class TestScenarios2And3OrchestratorSinging:
    async def _build_orchestrator(
        self,
        tmp_path: Path,
        *,
        llm_reply_ja: str = "うん、歌うね！",
        clock_fn: Any = None,
    ) -> tuple[ConversationOrchestrator, _FakeWs, SongbookStore, SongbookDirector]:
        db = DatabaseManager(str(tmp_path / "orch_song.db"))
        store_creds = InMemoryCredentialStore()
        ref = build_byok_credential_ref("gemini", "llm_gemini_default")
        store_creds.set(ref, "AIzaSySongbookTestKey123456")

        async with db.get_connection() as conn:
            await run_migrations(conn)
            await ProviderProfileRepository(conn).upsert(
                ProviderProfileRecord(
                    profile_id="llm_gemini_default",
                    capability="llm",
                    provider="gemini",
                    model_id="gemini-2.5-flash",
                    access_mode="byok_direct",
                    credential_ref=ref,
                    base_url=DEFAULT_GEMINI_BASE_URL,
                    status="configured",
                    disclosure_accepted=True,
                    extra_config_json={"llm_active": True},
                )
            )

        sb_store = SongbookStore(custom_root=tmp_path / "custom_songs")
        sb_store.save_uploaded_song(
            "miku_nakano",
            filename="sakura.mp3",
            data=_make_mp3_bytes(),
            title="Sakura",
            kind="full_song",
            moods=["comforting", "gentle"],
        )
        sb_store.save_uploaded_song(
            "miku_nakano",
            filename="soft_hum.wav",
            data=_make_wav_bytes(),
            title="Soft Hum",
            kind="humming",
            moods=["calm", "comforting"],
        )

        hub = SessionHub()
        ws = _FakeWs()
        await hub.connect("conv-song-1", ws)

        router = AIAccessRouter()
        router.register_strategy(
            ByokDirectStrategy(
                db_manager=db,
                credential_store=store_creds,
                transport=httpx.MockTransport(
                    lambda _req: _gemini_json_response(llm_reply_ja, "Miku trả lời nè.")
                ),
                resolve_dns=False,
            )
        )
        director = SongbookDirector(clock=clock_fn)
        orch = ConversationOrchestrator(
            db_manager=db,
            ai_router=router,
            session_hub=hub,
            characters_dir=REAL_CHARACTERS_DIR,
            audio_store=EphemeralAudioStore(),
            songbook_director=director,
            songbook_store=sb_store,
        )
        return orch, ws, sb_store, director

    @pytest.mark.asyncio
    async def test_scenario2_on_demand_sing_hum_missing_and_stop(self, tmp_path: Path) -> None:
        orch, ws, _sb, _dir = await self._build_orchestrator(tmp_path)

        # 1. Explicit full song match
        await orch.handle_user_text("conv-song-1", "hát bài Sakura đi")
        sing_events = [e for e in ws.events if e["type"] == EventType.CHARACTER_SINGING.value]
        assert len(sing_events) == 1
        assert sing_events[0]["payload"]["title"] == "Sakura"
        assert sing_events[0]["payload"]["kind"] == "full_song"
        assert sing_events[0]["payload"]["trigger"] == "user_request"

        # 2. Explicit humming request
        ws.events.clear()
        await orch.handle_user_text("conv-song-1", "ngân nga cho mình nghe đi")
        sing_events = [e for e in ws.events if e["type"] == EventType.CHARACTER_SINGING.value]
        assert len(sing_events) == 1
        assert sing_events[0]["payload"]["kind"] == "humming"

        # 3. Missing song -> NO character.singing
        ws.events.clear()
        await orch.handle_user_text("conv-song-1", "hát bài không tồn tại đi")
        assert not any(e["type"] == EventType.CHARACTER_SINGING.value for e in ws.events)

        # 4. Stop singing -> emits character.singing.stop
        ws.events.clear()
        await orch.handle_user_text("conv-song-1", "dừng hát đi")
        assert any(e["type"] == EventType.CHARACTER_SINGING_STOP.value for e in ws.events)

    @pytest.mark.asyncio
    async def test_scenario3_consent_comfort_singing_cooldown_and_antihallucination(
        self, tmp_path: Path
    ) -> None:
        now_sec = [1000.0]
        orch, ws, _sb, director = await self._build_orchestrator(
            tmp_path,
            llm_reply_ja="大丈夫だよ。Để mình hát cho cậu nghe nhé！",
            clock_fn=lambda: now_sec[0],
        )

        # 1. False positives NEVER trigger offer
        await orch.handle_user_text("conv-song-1", "chuyện này buồn cười quá")
        assert director.has_pending_offer("conv-song-1", "miku_nakano") is False
        await orch.handle_user_text("conv-song-1", "hôm nay buồn ngủ quá")
        assert director.has_pending_offer("conv-song-1", "miku_nakano") is False
        # Anti-hallucination: LLM text claiming to sing NEVER triggers character.singing
        assert not any(e["type"] == EventType.CHARACTER_SINGING.value for e in ws.events)

        # 2. Distress triggers offer (Turn N) WITHOUT singing yet
        ws.events.clear()
        await orch.handle_user_text("conv-song-1", "hôm nay mình mệt mỏi và áp lực muốn khóc quá")
        assert director.has_pending_offer("conv-song-1", "miku_nakano") is True
        assert not any(e["type"] == EventType.CHARACTER_SINGING.value for e in ws.events)

        # 3. Turn N+1: Accept full song
        ws.events.clear()
        await orch.handle_user_text("conv-song-1", "ừ hát cho mình nghe đi")
        assert director.has_pending_offer("conv-song-1", "miku_nakano") is False
        sing_events = [e for e in ws.events if e["type"] == EventType.CHARACTER_SINGING.value]
        assert len(sing_events) == 1
        assert sing_events[0]["payload"]["trigger"] == "comfort_accepted"
        assert sing_events[0]["payload"]["kind"] == "full_song"

        # 4. Cooldown blocks repeat distress offer (< 6 turns / < 15 min)
        ws.events.clear()
        await orch.handle_user_text("conv-song-1", "mình lại buồn quá")
        assert director.has_pending_offer("conv-song-1", "miku_nakano") is False

        # Advance 6+ turns and 16 minutes -> test accept_humming, decline, and expiry
        for _ in range(6):
            await orch.handle_user_text("conv-song-1", "nói chuyện bình thường")
        now_sec[0] += 960.0

        await orch.handle_user_text("conv-song-1", "mình kiệt sức quá")
        assert director.has_pending_offer("conv-song-1", "miku_nakano") is True
        ws.events.clear()
        await orch.handle_user_text("conv-song-1", "ngâm nga nhẹ thôi")
        sing_events = [e for e in ws.events if e["type"] == EventType.CHARACTER_SINGING.value]
        assert len(sing_events) == 1
        assert sing_events[0]["payload"]["kind"] == "humming"

        # Next cycle: decline
        for _ in range(6):
            await orch.handle_user_text("conv-song-1", "nói chuyện bình thường")
        now_sec[0] += 960.0
        await orch.handle_user_text("conv-song-1", "mình cô đơn quá")
        assert director.has_pending_offer("conv-song-1", "miku_nakano") is True
        ws.events.clear()
        await orch.handle_user_text("conv-song-1", "thôi không cần đâu")
        assert director.has_pending_offer("conv-song-1", "miku_nakano") is False
        assert not any(e["type"] == EventType.CHARACTER_SINGING.value for e in ws.events)

        # Next cycle: expires after 2 unrelated turns
        for _ in range(6):
            await orch.handle_user_text("conv-song-1", "nói chuyện bình thường")
        now_sec[0] += 960.0
        await orch.handle_user_text("conv-song-1", "áp lực quá đi")
        assert director.has_pending_offer("conv-song-1", "miku_nakano") is True
        await orch.handle_user_text("conv-song-1", "à tối nay ăn gì nhỉ")
        assert director.has_pending_offer("conv-song-1", "miku_nakano") is True
        await orch.handle_user_text("conv-song-1", "chắc ăn mì")
        assert director.has_pending_offer("conv-song-1", "miku_nakano") is False
        ws.events.clear()
        await orch.handle_user_text("conv-song-1", "ừ")
        assert not any(e["type"] == EventType.CHARACTER_SINGING.value for e in ws.events)

    def test_adversarial_offer_response_singing_request_and_humming_query_guards(self) -> None:
        from app.domain.songbook import SongEntry
        from app.orchestrator.songbook_director import (
            classify_offer_response,
            detect_singing_request,
            match_song_by_query,
        )

        # False-positive comfort responses must remain 'unrelated'
        for false_msg in (
            "Mình đang cố gắng vượt qua mà khó quá",
            "À hôm nay mình có cuộc họp lúc 3 giờ",
            "Cô giáo mắng mình nữa",
            "Mình cũng muốn được nghỉ ngơi sớm",
            "Mình có việc bận rồi",
        ):
            assert classify_offer_response(false_msg) == "unrelated", false_msg

        # Genuine short affirmations still return 'accept_full'
        for yes_msg in ("Có", "Có chứ", "Ừ", "Ok", "Được nhé"):
            assert classify_offer_response(yes_msg) == "accept_full", yes_msg

        # English non-requests must NOT trigger singing
        assert detect_singing_request("I want to learn how to sing") is None
        assert detect_singing_request("Do you like to sing?") is None

        # Explicit English request extracts song title
        en_match = detect_singing_request("sing Sakura please")
        assert en_match is not None
        assert en_match.requested_kind == "full_song"
        assert en_match.query == "sakura"

        # Humming query NEVER falls back to full_song
        only_full = [
            SongEntry(
                id="sakura_full",
                title="Sakura",
                aliases=["Hoa Anh Đào"],
                kind="full_song",
                moods=["happy"],
                source="uploaded",
                mime_type="audio/mp3",
                file_size_bytes=1234,
            )
        ]
        hum_req = detect_singing_request("ngâm nga bài Sakura")
        assert hum_req is not None
        assert hum_req.requested_kind == "humming"
        assert match_song_by_query(only_full, hum_req.query, hum_req.requested_kind) is None

    @pytest.mark.asyncio
    async def test_mismatch_character_does_not_mutate_songbook_director(
        self, tmp_path: Path
    ) -> None:
        import shutil

        from app.orchestrator.conversation_orchestrator import OrchestratorTurnError

        orch, ws, _sb, director = await self._build_orchestrator(tmp_path)
        isolated_chars = tmp_path / "chars_isolated"
        shutil.copytree(REAL_CHARACTERS_DIR / "miku_nakano", isolated_chars / "miku_nakano")
        shutil.copytree(REAL_CHARACTERS_DIR / "miku_nakano", isolated_chars / "other_char")
        manifest_path = isolated_chars / "other_char" / "manifest.json"
        manifest_data = json.loads(manifest_path.read_text(encoding="utf-8"))
        manifest_data["character_id"] = "other_char"
        manifest_path.write_text(json.dumps(manifest_data), encoding="utf-8")
        orch._characters_dir = isolated_chars

        await orch.handle_user_text("conv-mismatch-1", "chào Miku")
        ws.events.clear()

        with pytest.raises(OrchestratorTurnError) as exc_info:
            await orch.handle_user_text(
                "conv-mismatch-1",
                "dừng hát đi",
                character_id="other_char",
            )
        assert exc_info.value.error_code == "character_conversation_mismatch"
        assert not any(e["type"] == EventType.CHARACTER_SINGING_STOP.value for e in ws.events)
        assert ("conv-mismatch-1", "other_char") not in director._sessions

    @pytest.mark.asyncio
    async def test_idle_humming_rotates_three_or_more_songs(self, tmp_path: Path) -> None:
        db = DatabaseManager(str(tmp_path / "rotate3.db"))
        now_dt = await TestScenario1IdleHummingEasterEgg()._seed_inactivity_db(db)
        hub = SessionHub()
        ws = _FakeWs()
        await hub.connect("conv-rot-3", ws)
        store = SongbookStore(custom_root=tmp_path / "custom_rot")
        for idx in range(1, 4):
            store.save_uploaded_song(
                "miku_nakano",
                filename=f"hum_{idx}.mp3",
                data=_make_mp3_bytes(),
                title=f"Hum {idx}",
                kind="humming",
            )

        rolls = iter([0.0, 0.0, 0.0, 0.6, 0.0, 0.99])
        svc = ProactiveService(
            db_manager=db,
            session_hub=hub,
            songbook_store=store,
            rng=lambda: next(rolls),
        )
        played_ids: list[str] = []
        for step in range(3):
            step_now = now_dt + timedelta(days=step)
            if step > 0:
                async with db.get_connection() as conn:
                    await MessageRepository(conn).create(
                        MessageRecord(
                            id=f"msg-idle-rot-{step}",
                            conversation_id="conv-idle-1",
                            role="user",
                            text="chào",
                            locale="vi-VN",
                            created_at=(step_now - timedelta(minutes=120)).isoformat(),
                        )
                    )
            ws.events.clear()
            await svc.evaluate_due_triggers("miku_nakano", now=step_now)
            sing_evs = [e for e in ws.events if e["type"] == EventType.CHARACTER_SINGING.value]
            assert len(sing_evs) == 1
            played_ids.append(sing_evs[0]["payload"]["song_id"])

        assert len(set(played_ids)) == 3
