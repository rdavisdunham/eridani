"""DB-free unit tests for Glassface audio decoupling and SSE /api/v1/events fan-out."""

import ast
import asyncio
import json
import threading
from contextlib import contextmanager
from datetime import timedelta
from pathlib import Path
from types import SimpleNamespace

import pytest
from jarvis import (
    access,
    api,
    glassface_audio,
    glassface_gemini_stream,
    glassface_media_stream,
    glassface_voice,
    work_stream,
)
from jarvis.auth import Identity
from jarvis.models import now


def test_glassface_voice_has_zero_imports_from_legacy_stream_modules():
    voice_path = Path(glassface_voice.__file__)
    tree = ast.parse(voice_path.read_text(encoding="utf-8"))
    imported_modules: set[str] = set()
    for node in ast.walk(tree):
        if isinstance(node, ast.Import):
            for alias in node.names:
                imported_modules.add(alias.name)
        elif isinstance(node, ast.ImportFrom) and node.module:
            imported_modules.add(node.module)
    assert "glassface_gemini_stream" not in imported_modules
    assert "glassface_media_stream" not in imported_modules
    assert "jarvis.glassface_gemini_stream" not in imported_modules
    assert "jarvis.glassface_media_stream" not in imported_modules
    assert "glassface_audio" in imported_modules


def test_legacy_stream_modules_reexport_identical_glassface_audio_primitives():
    for name in (
        "ACTIVE_SAMPLES",
        "MAX_FRAME",
        "RATE",
        "VOICE_ACTIVITY",
        "HeadsetPlayback",
    ):
        assert getattr(glassface_media_stream, name) is getattr(glassface_audio, name)
        assert getattr(glassface_gemini_stream, name) is getattr(glassface_audio, name)

    for name in (
        "DECIMATE_3X",
        "DOWNLINK_RATE",
        "GEMINI_LIVE_URL",
        "GEMINI_MODELS",
        "HALF_BAND",
        "MAX_GEMINI_DOWNLINK_SECONDS",
        "PCMU_TO_PCM16",
        "THINKING_LEVELS",
        "UPLINK_RATE",
        "VOICE_NAME",
        "DownlinkResampler",
        "GeminiDownlink",
        "MicTimeline",
        "UplinkResampler",
        "_mulaw_decode",
        "_mulaw_encode",
    ):
        assert getattr(glassface_gemini_stream, name) is getattr(glassface_audio, name)


def test_glassface_audio_codec_resamplers_and_timeline_work_standalone():
    encoded = glassface_audio._mulaw_encode(2000)
    decoded = glassface_audio._mulaw_decode(encoded)
    assert abs(decoded - 2000) < 100

    up = glassface_audio.UplinkResampler()
    pcm16k = up.transcode(bytes([encoded]) * 80)
    assert len(pcm16k) == 80 * 2 * 2

    down = glassface_audio.DownlinkResampler()
    pcmu8k = down.transcode(b"\x00\x04" * 240)
    assert len(pcmu8k) == 80

    timeline = glassface_audio.MicTimeline()
    assert timeline.observe_frame(bytes([0xA0] * 320), speaker_busy=False) is True
    start_ms, end_ms = timeline.add_transcription("check status")
    assert 0 <= start_ms < end_ms <= timeline.mic_ms


@pytest.mark.asyncio
async def test_event_hub_shares_single_listen_connection_and_fans_out_notifies():
    connections = 0
    executed_sql: list[str] = []
    notify_queue: asyncio.Queue[SimpleNamespace] = asyncio.Queue()

    class FakeConn:
        async def __aenter__(self):
            return self

        async def __aexit__(self, *_args):
            return None

        async def execute(self, sql):
            executed_sql.append(sql)

        async def notifies(self, timeout=30.0):
            note = await asyncio.wait_for(notify_queue.get(), timeout=timeout)
            yield note

    async def fake_connector():
        nonlocal connections
        connections += 1
        return FakeConn()

    hub = api._EventHub(channel="test_events", connector=fake_connector)
    a1 = hub.subscribe("owner-a")
    a2 = hub.subscribe("owner-a")
    b1 = hub.subscribe("owner-b")

    # Wait briefly for listener task to run LISTEN and initial connect wakeup
    await asyncio.sleep(0.02)
    assert connections == 1
    assert executed_sql[0] == "LISTEN test_events"
    assert a1.is_set() and a2.is_set() and b1.is_set()
    a1.clear()
    a2.clear()
    b1.clear()

    # Targeted notify wakes only owner-a tabs
    await notify_queue.put(SimpleNamespace(payload="owner-a"))
    await asyncio.sleep(0.02)
    assert a1.is_set() and a2.is_set()
    assert not b1.is_set()
    a1.clear()
    a2.clear()

    # JSON notify wakes owner-b
    await notify_queue.put(SimpleNamespace(payload=json.dumps({"owner_id": "owner-b"})))
    await asyncio.sleep(0.02)
    assert b1.is_set()
    assert not a1.is_set()
    b1.clear()

    # Empty notify broadcasts to all tabs
    await notify_queue.put(SimpleNamespace(payload=""))
    await asyncio.sleep(0.02)
    assert a1.is_set() and a2.is_set() and b1.is_set()

    # Local notify from a worker thread also wakes safely
    a1.clear()
    a2.clear()
    t = threading.Thread(target=lambda: hub.notify("owner-a"))
    t.start()
    t.join()
    await asyncio.sleep(0.02)
    assert a1.is_set() and a2.is_set()

    # Unsubscribing keeps listener running until the very last subscriber leaves
    await hub.unsubscribe("owner-a", a1)
    assert hub._listener_task is not None
    await hub.unsubscribe("owner-a", a2)
    assert hub._listener_task is not None
    await hub.unsubscribe("owner-b", b1)
    assert hub._listener_task is None
    assert not hub._subscribers


@pytest.mark.asyncio
async def test_sse_events_avoids_05s_polling_wakes_on_notify_and_emits_deltas_and_timers(monkeypatch):
    loop_thread = threading.get_ident()
    db_reads = 0
    rows = [SimpleNamespace(id=1)]
    seen_max_id = 0
    session = SimpleNamespace(expires_at=now() + timedelta(hours=1), device_id="device")

    class Database:
        def get(self, *args):
            return session

        def scalars(self, _query):
            nonlocal db_reads, seen_max_id
            db_reads += 1
            batch = [r for r in rows if r.id > seen_max_id]
            if batch:
                seen_max_id = batch[-1].id
            return batch

    @contextmanager
    def session_scope():
        assert threading.get_ident() != loop_thread
        yield Database()

    async def connected():
        return False

    class IdleConn:
        async def __aenter__(self):
            return self

        async def __aexit__(self, *_args):
            return None

        async def execute(self, _sql):
            return None

        async def notifies(self, timeout=30.0):
            await asyncio.sleep(timeout)
            if False:
                yield None

    async def fake_connector():
        return IdleConn()

    hub = api._EventHub(channel="test_events", connector=fake_connector)
    monkeypatch.setattr(api, "event_hub", hub)
    monkeypatch.setattr(api, "session_scope", session_scope)
    monkeypatch.setattr(api, "serial", lambda row: {"id": row.id})
    monkeypatch.setattr(access, "identity", lambda _db, _row: ("owner", "owner"))
    monkeypatch.setattr(api, "EVENT_HEARTBEAT_SECONDS", 0.08)
    monkeypatch.setattr(api, "EVENT_REFRESH_SECONDS", 0.16)
    monkeypatch.setattr(api, "EVENT_FALLBACK_POLL_SECONDS", 0.25)

    request = SimpleNamespace(headers={}, cookies={"jarvis_session": "synthetic"}, is_disconnected=connected)
    response = await api.events(request, Identity("owner", "device", "csrf"))
    stream = response.body_iterator
    try:
        assert "connected" in await anext(stream)
        first = await anext(stream)
        assert "id: 1" in first

        # Streamed work_delta arrives immediately
        work_stream.deliver(json.dumps({"o": "owner", "d": "device", "w": "w1", "r": 0, "s": 1, "t": "hi"}))
        delta_chunk = await asyncio.wait_for(anext(stream), timeout=1.0)
        assert "event: work_delta" in delta_chunk

        # Heartbeat and refresh arrive on schedule without DB polling while idle
        hb_chunk = await asyncio.wait_for(anext(stream), timeout=1.0)
        assert hb_chunk == ": heartbeat\n\n"
        reads_at_hb = db_reads

        seen_refresh = False
        for _ in range(3):
            chunk = await asyncio.wait_for(anext(stream), timeout=1.0)
            if chunk == "event: refresh\ndata: {}\n\n":
                seen_refresh = True
                break
            assert chunk == ": heartbeat\n\n"
        assert seen_refresh
        assert db_reads == reads_at_hb

        # Local/NOTIFY wakeup immediately triggers an off-loop DB read for new rows
        rows[:] = [SimpleNamespace(id=2)]
        hub.notify("owner")
        ev2_chunk = await asyncio.wait_for(anext(stream), timeout=1.0)
        assert "id: 2" in ev2_chunk
        assert db_reads == reads_at_hb + 1
        reads_after_notify = db_reads

        # Slow fallback interval eventually picks up rows emitted without NOTIFY
        rows[:] = [SimpleNamespace(id=3)]
        seen_ids = []
        for _ in range(8):
            chunk = await asyncio.wait_for(anext(stream), timeout=1.0)
            if "id: 3" in chunk:
                seen_ids.append(3)
                break
        assert seen_ids == [3]
        assert db_reads > reads_after_notify
    finally:
        await stream.aclose()

    assert hub._listener_task is None
    assert not hub._subscribers
    assert not work_stream._subscribers


def test_domain_emit_executes_pg_notify_on_eridani_events():
    from jarvis import domain

    added = []
    executed = []

    class FakeDb:
        def add(self, obj):
            added.append(obj)

        def execute(self, stmt, params=None):
            executed.append((str(stmt), params))

    domain.emit(FakeDb(), "owner-a", "today.changed", "rec-1")
    assert len(added) == 1
    assert added[0].owner_id == "owner-a"
    assert added[0].kind == "today.changed"
    assert any(
        "pg_notify" in sql and params == {"channel": api.EVENT_CHANNEL, "owner": "owner-a"}
        for sql, params in executed
    )
