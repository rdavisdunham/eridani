"""DB-free unit tests for asyncio.to_thread offloading, strong task tracking, and control.message."""

import asyncio
import threading
from contextlib import contextmanager
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest
from jarvis import agent_control, live_voice, memory_service
from jarvis.agent_control_schema import ControlMessage
from jarvis.domain import DomainError
from jarvis.models import now


def _loop_guard_session_scope(loop_thread, threads):
    @contextmanager
    def _scope():
        threads.append(threading.get_ident())
        assert threading.get_ident() != loop_thread
        yield SimpleNamespace(
            get=lambda *a, **kw: None,
            scalar=lambda *a, **kw: None,
            scalars=lambda *a, **kw: [],
            execute=lambda *a, **kw: None,
            flush=lambda *a, **kw: None,
        )

    return _scope


@pytest.mark.asyncio
async def test_live_controller_offloads_session_scope_and_drops_fragments(monkeypatch):
    loop_thread = threading.get_ident()
    threads = []
    monkeypatch.setattr(live_voice, "session_scope", _loop_guard_session_scope(loop_thread, threads))
    monkeypatch.setattr(live_voice, "advisory", lambda *a, **kw: None)
    monkeypatch.setattr(live_voice, "append_voice", lambda *a, **kw: None)
    monkeypatch.setattr(live_voice, "claim_voice", lambda *a, **kw: None)
    monkeypatch.setattr(live_voice, "owned", lambda *a, **kw: SimpleNamespace(id="conv-1", private=False, learning=False))
    monkeypatch.setattr(live_voice, "capture_source", lambda *a, **kw: None)

    controller = live_voice.LiveController("owner-1", "dev-1", "conv-1", None, {"history_enabled": True})
    assert not hasattr(controller, "fragments")
    controller.send = AsyncMock()

    await controller.event({"type": "input_audio_buffer.speech_started", "event_id": "e1"})
    await controller.event(
        {"type": "session.input_transcript.delta", "event_id": "e2", "delta": "hello", "start_ms": 0, "end_ms": 10}
    )
    if controller.memory_task:
        controller.memory_task.cancel()
        await asyncio.gather(controller.memory_task, return_exceptions=True)
    await controller.report_work()
    await controller.close()
    assert len(threads) >= 4
    assert all(tid != loop_thread for tid in threads)


@pytest.mark.asyncio
async def test_live_controller_tracks_background_close_tasks():
    controller = live_voice.LiveController("owner-1", "dev-1", "conv-1", None, {"history_enabled": True})
    finished = asyncio.Event()

    async def boom():
        try:
            raise RuntimeError("boom")
        finally:
            finished.set()

    task = asyncio.create_task(boom())
    controller._track_close_task(task)
    assert task in controller._close_tasks
    await finished.wait()
    await asyncio.sleep(0)
    assert task not in controller._close_tasks


@pytest.mark.asyncio
async def test_memory_service_semantic_search_offloads_session_scope(monkeypatch):
    loop_thread = threading.get_ident()
    threads = []
    monkeypatch.setattr(memory_service, "session_scope", _loop_guard_session_scope(loop_thread, threads))

    results = await memory_service.semantic_search("owner-1", "anything", 5)
    assert results == []
    assert len(threads) == 2
    assert all(tid != loop_thread for tid in threads)


def test_control_message_bypass_vs_propose_contract(monkeypatch):
    monkeypatch.setattr(agent_control.agent_link, "gate", lambda db, owner: None)
    monkeypatch.setattr(agent_control, "owner_control", lambda db, owner: None)
    monkeypatch.setattr(agent_control, "run_for", lambda db, owner, args, tool: "run-1")

    proposed = []
    sent = []
    monkeypatch.setattr(
        agent_control,
        "propose",
        lambda db, owner, acct, tool, args, actor: proposed.append((tool, args.text)) or {"pending_id": "p1"},
    )
    monkeypatch.setattr(
        agent_control,
        "send_message",
        lambda db, owner, run_id, body, *, actor: sent.append((run_id, body.text)) or {"id": run_id},
    )
    monkeypatch.setattr("jarvis.access.actor", lambda db, owner: "acct-1")

    fake_db = SimpleNamespace(get=lambda *a, **kw: None, scalars=lambda *a, **kw: [])
    args = ControlMessage(run_id="run-1", text="Keep going.")

    # Without owner-origin work, control.message still goes through propose().
    monkeypatch.setattr(agent_control, "current_work", lambda db: None)
    monkeypatch.setattr(agent_control, "device_open_run", lambda db, owner: None)
    res_propose = agent_control.control_dispatch(fake_db, "owner-1", "control.message", args)
    assert res_propose["pending_id"] == "p1"
    assert proposed == [("control.message", "Keep going.")]
    assert sent == []

    # With owner-origin work and an explicit run selection, it executes immediately.
    work = SimpleNamespace(id="00000000-0000-0000-0000-000000000001", credential_id=None, created_at=now())
    monkeypatch.setattr(agent_control, "current_work", lambda db: work)
    monkeypatch.setattr(agent_control, "work_message", lambda row: "Keep going.")
    res_send = agent_control.control_dispatch(fake_db, "owner-1", "control.message", args)
    assert res_send == {"id": "run-1"}
    assert sent == [("run-1", "Keep going.")]


def test_intercept_semantic_approval_handles_ambiguous_and_single_decision(monkeypatch):
    from jarvis import agent_decisions

    monkeypatch.setattr(
        agent_decisions,
        "for_run",
        lambda db, run: [{"id": "d1", "status": "open", "actions": ["approve"], "revision": 2},
                         {"id": "d2", "status": "pending", "actions": ["approve"], "revision": 1}],
    )
    with pytest.raises(DomainError) as ambig:
        agent_control._intercept_semantic_approval(
            SimpleNamespace(), "owner-1", [SimpleNamespace()], actor=agent_control.Actor("human"),
            action_id="00000000-0000-0000-0000-000000000001",
        )
    assert ambig.value.code == "DECISION_AMBIGUOUS"

    monkeypatch.setattr(
        agent_decisions,
        "for_run",
        lambda db, run: [{"id": "d1", "status": "open", "actions": ["approve"], "revision": 2}],
    )
    with pytest.raises(DomainError) as rev:
        agent_control._intercept_semantic_approval(
            SimpleNamespace(), "owner-1", [SimpleNamespace()], actor=agent_control.Actor("human"),
            action_id="00000000-0000-0000-0000-000000000001", require_revision=True, expected_revision=None,
        )
    assert rev.value.code == "REVISION_REQUIRED"
