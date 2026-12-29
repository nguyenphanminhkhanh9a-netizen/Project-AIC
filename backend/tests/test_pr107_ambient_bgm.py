"""Tests for PR #107 Ambient BGM storage, REST API, AppActionRegistry, and Gemini schema."""

from __future__ import annotations

import asyncio
import io
import json
import wave
from pathlib import Path
from typing import Any

import pytest
from fastapi.testclient import TestClient

from app.core import config as app_config
from app.core.security import verify_session_token
from app.domain.actions import AppAction, parse_app_actions
from app.main import create_app
from app.orchestrator.action_registry import (
    ActionExecutionContext,
    AppActionRegistry,
    LiveAppStateSnapshot,
)
from app.storage.ambient_bgm_store import AmbientBgmStore
from app.storage.database import DatabaseManager
from app.storage.migrations import run_migrations
from app.storage.repositories import AppSettingRepository


def _make_wav_bytes(frames: int = 1600, sample_rate: int = 16000) -> bytes:
    buf = io.BytesIO()
    with wave.open(buf, "wb") as wf:
        wf.setnchannels(1)
        wf.setsampwidth(2)
        wf.setframerate(sample_rate)
        wf.writeframes(b"\x00\x00" * frames)
    return buf.getvalue()


async def _init_db(db: DatabaseManager) -> None:
    async with db.get_connection() as conn:
        await run_migrations(conn)


@pytest.fixture
def bgm_client(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> tuple[TestClient, DatabaseManager, AmbientBgmStore]:
    bgm_dir = tmp_path / "custom_bgm"
    bgm_dir.mkdir(parents=True, exist_ok=True)
    db = DatabaseManager(db_path=str(tmp_path / "pr107_test.db"))
    asyncio.run(_init_db(db))
    store = AmbientBgmStore(custom_root=bgm_dir, include_builtins=True)
    monkeypatch.setattr(app_config.settings, "custom_ambient_bgm_dir", str(bgm_dir))

    application = create_app()
    application.state.db_manager = db
    application.state.ambient_bgm_store = store
    application.dependency_overrides[verify_session_token] = lambda: "test-session"

    client = TestClient(application)
    return client, db, store


class TestAmbientBgmStoreAndApi:
    def test_lists_all_9_builtin_tracks_with_exact_manifest_sizes(
        self, bgm_client: tuple[TestClient, DatabaseManager, AmbientBgmStore]
    ) -> None:
        client, _, _ = bgm_client
        resp = client.get("/api/v1/ambient-bgm")
        assert resp.status_code == 200
        tracks = resp.json()["tracks"]
        assert len(tracks) == 9
        assert all(t["is_builtin"] is True for t in tracks)
        assert all(t["kind"] == "music" for t in tracks[:8])
        assert tracks[8]["track_id"] == "builtin_rain_thunder"
        assert tracks[8]["kind"] == "nature"

        manifest_path = (
            Path(__file__).resolve().parents[1]
            / "app"
            / "resources"
            / "ambient_bgm"
            / "manifest.json"
        )
        manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
        for entry in manifest["tracks"]:
            audio_file = manifest_path.parent / entry["file_name"]
            assert audio_file.exists(), f"Missing {audio_file}"
            assert audio_file.stat().st_size == entry["file_size_bytes"]

    def test_audio_streaming_and_error_codes(
        self, bgm_client: tuple[TestClient, DatabaseManager, AmbientBgmStore]
    ) -> None:
        client, _, _ = bgm_client
        ok = client.get("/api/v1/ambient-bgm/builtin_rain_lofi_pad/audio")
        assert ok.status_code == 200
        assert ok.headers["content-type"].startswith("audio/ogg")
        assert len(ok.content) > 1000

        missing = client.get("/api/v1/ambient-bgm/nonexistent_track/audio")
        assert missing.status_code == 404
        assert missing.json()["detail"]["error_code"] == "track_not_found"

        invalid = client.get("/api/v1/ambient-bgm/bad$id!/audio")
        assert invalid.status_code == 400
        assert invalid.json()["detail"]["error_code"] == "invalid_track_id"

    def test_upload_patch_delete_and_read_only_guards(
        self, bgm_client: tuple[TestClient, DatabaseManager, AmbientBgmStore]
    ) -> None:
        client, _, _ = bgm_client
        wav_bytes = _make_wav_bytes()

        # Upload valid WAV
        upload_resp = client.post(
            "/api/v1/ambient-bgm/upload",
            data={"title": "Rainy Window", "kind": "nature"},
            files={"file": ("rain.wav", wav_bytes, "audio/wav")},
        )
        assert upload_resp.status_code == 201
        created = upload_resp.json()
        track_id = created["track_id"]
        assert created["title"] == "Rainy Window"
        assert created["kind"] == "nature"
        assert created["is_builtin"] is False

        # Set active track in preference
        pref_put = client.put(
            "/api/v1/ambient-bgm/preference",
            json={
                "active_track_id": track_id,
                "volume": 0.42,
                "play_mode": "sequence",
                "auto_resume": False,
            },
        )
        assert pref_put.status_code == 200
        assert pref_put.json()["active_track_id"] == track_id

        # Partial merge update must keep existing fields
        merge_put = client.put(
            "/api/v1/ambient-bgm/preference",
            json={"volume": 0.55},
        )
        assert merge_put.status_code == 200
        merged = merge_put.json()
        assert merged["volume"] == pytest.approx(0.55)
        assert merged["active_track_id"] == track_id
        assert merged["play_mode"] == "sequence"
        assert merged["auto_resume"] is False

        # Patch custom track
        patch_resp = client.patch(
            f"/api/v1/ambient-bgm/{track_id}",
            json={"title": "Quiet Storm", "kind": "music"},
        )
        assert patch_resp.status_code == 200
        assert patch_resp.json()["title"] == "Quiet Storm"
        assert patch_resp.json()["kind"] == "music"

        # Built-in track is read-only
        ro_patch = client.patch(
            "/api/v1/ambient-bgm/builtin_rain_lofi_pad",
            json={"title": "Hack"},
        )
        assert ro_patch.status_code == 403
        assert ro_patch.json()["detail"]["error_code"] == "track_read_only"

        ro_delete = client.delete("/api/v1/ambient-bgm/builtin_rain_lofi_pad")
        assert ro_delete.status_code == 403
        assert ro_delete.json()["detail"]["error_code"] == "track_read_only"

        # Reject invalid magic bytes
        bad_resp = client.post(
            "/api/v1/ambient-bgm/upload",
            data={"title": "Fake"},
            files={"file": ("fake.wav", b"not-a-real-wav-file", "audio/wav")},
        )
        assert bad_resp.status_code == 400
        assert bad_resp.json()["detail"]["error_code"] == "invalid_audio_format"

        # Delete custom track clears stale active_track_id in preference
        del_resp = client.delete(f"/api/v1/ambient-bgm/{track_id}")
        assert del_resp.status_code == 200
        assert del_resp.json()["deleted"] is True

        pref_after = client.get("/api/v1/ambient-bgm/preference").json()
        assert pref_after["active_track_id"] is None
        assert pref_after["volume"] == pytest.approx(0.55)


class TestAmbientBgmActionsAndSchema:
    def test_gemini_schema_includes_track_id(self) -> None:
        gemini_path = (
            Path(__file__).resolve().parents[1] / "app" / "providers" / "gemini_llm.py"
        )
        source = gemini_path.read_text(encoding="utf-8")
        assert '"track_id": {"type": "STRING", "nullable": True}' in source

    def test_parse_app_actions_accepts_bgm_actions(self) -> None:
        validated = parse_app_actions(
            [
                {"type": "bgm.set", "params": {"track_id": "builtin_rain_lofi_pad"}},
                {"type": "bgm.volume", "params": {"volume": 0.6}},
                {"type": "bgm.stop", "params": {}},
            ]
        )
        assert [a.type for a in validated] == ["bgm.set", "bgm.volume", "bgm.stop"]

    @pytest.mark.asyncio
    async def test_action_registry_executes_bgm_actions_and_persists_pref(
        self, bgm_client: tuple[TestClient, DatabaseManager, AmbientBgmStore]
    ) -> None:
        _, db, store = bgm_client
        registry = AppActionRegistry()
        ctx = ActionExecutionContext(
            db_manager=db,
            character_id="miku_nakano",
            conversation_id="conv-pr107",
            turn_id="turn-pr107",
            ambient_bgm_store=store,
        )

        # bgm.set
        r_set = await registry.execute_actions(
            [AppAction(type="bgm.set", params={"track_id": "builtin_rain_thunder"})],
            ctx,
        )
        assert len(r_set.emitted_events) == 1
        evt_set: dict[str, Any] = r_set.emitted_events[0]
        assert evt_set["action"] == "bgm.set"
        assert evt_set["track_id"] == "builtin_rain_thunder"
        assert evt_set["kind"] == "nature"

        # bgm.volume
        r_vol = await registry.execute_actions(
            [AppAction(type="bgm.volume", params={"volume": 0.25})],
            ctx,
        )
        assert len(r_vol.emitted_events) == 1
        assert r_vol.emitted_events[0]["action"] == "bgm.volume"
        assert r_vol.emitted_events[0]["volume"] == pytest.approx(0.25)

        # Verify persisted preference
        async with db.get_connection() as conn:
            raw_pref = await AppSettingRepository(conn).get("ambient_bgm_pref")
        assert raw_pref is not None
        parsed = json.loads(raw_pref)
        assert parsed["active_track_id"] == "builtin_rain_thunder"
        assert parsed["volume"] == pytest.approx(0.25)

        # bgm.stop
        r_stop = await registry.execute_actions(
            [AppAction(type="bgm.stop", params={})],
            ctx,
        )
        assert len(r_stop.emitted_events) == 1
        assert r_stop.emitted_events[0]["action"] == "bgm.stop"
        async with db.get_connection() as conn:
            raw_pref_after = await AppSettingRepository(conn).get("ambient_bgm_pref")
        assert raw_pref_after is not None
        assert json.loads(raw_pref_after)["active_track_id"] is None

        # Snapshot + prompt directives include ambient tracks cleanly
        snap = LiveAppStateSnapshot(
            character_name="Nakano Miku",
            active_scene_label="Blue Hour",
            ambient_bgm_title="Rain Thunder",
            ambient_bgm_volume_pct=25,
        )
        state_lines = "\n".join(registry.build_live_state_lines(snap))
        assert "Rain Thunder" in state_lines
        directives = "\n".join(
            registry.build_prompt_directives(ambient_bgm_tracks=store.list_tracks())
        )
        assert "builtin_rain_thunder" in directives
        assert "bgm.set" in directives
