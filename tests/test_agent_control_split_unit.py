"""DB-free unit tests for Batch 3 decomposition of agent_control and remotea_routes."""

from datetime import timedelta
from types import SimpleNamespace

import pytest
from fastapi.routing import APIRoute
from jarvis import (
    agent_automation,
    agent_control,
    agent_control_proposals,
    agent_control_views,
    agent_decisions,
    remotea_host_routes,
    remotea_hosts,
    remotea_routes,
    remotea_run_routes,
    run_ci,
    run_coordinator,
    run_direction,
    run_merge,
    run_reopen,
    run_restart,
    run_summaries,
)
from jarvis.models import Task, now
from jarvis.session_models import AgentHost, AgentSession, ExecutionTarget


def test_agent_control_facade_reexports_all_split_symbols():
    for name in (
        "HARNESSES",
        "DISABLED_HARNESSES",
        "PLANNER_KEY",
        "Input",
        "RoleInput",
        "TargetInput",
        "planner_preference",
        "planning_default",
        "public_target",
        "advertised",
        "resolve_target",
        "save_target",
        "check_host",
        "unmerged",
        "worktree_maintenance",
        "rescan_worktrees",
        "preflight",
        "setup_report",
        "target_probe",
    ):
        assert getattr(agent_control, name) is getattr(remotea_hosts, name)

    for name in (
        "REASON_TEXT",
        "DETAIL_PAGE",
        "TURN_CLIP",
        "public_question",
        "public_attempt",
        "public_command",
        "verification_fact",
        "pending_controls",
        "freshness_text",
        "run_turns",
        "reason_detail",
        "public_run",
        "public_runs",
        "list_runs",
        "conversation",
        "spoken_run",
        "review_packet",
        "judge_summary",
        "status",
    ):
        assert getattr(agent_control, name) is getattr(agent_control_views, name)

    for name in (
        "is_yes",
        "names_one",
        "current_work",
        "work_message",
        "readiness",
        "proposal_setup",
        "proposal",
        "target_options",
        "target_scope",
        "chosen_target",
        "propose",
        "pending_list",
        "decide",
        "mutate",
        "needs_choice",
        "control_command",
        "control_dispatch",
        "spoken_pending",
        "open_proposal",
    ):
        assert getattr(agent_control, name) is getattr(agent_control_proposals, name)


def test_remotea_routes_split_parity_and_no_duplicate_routes():
    mounted = [
        (m, r.path, r.name)
        for r in remotea_routes.router.routes
        if isinstance(r, APIRoute)
        for m in sorted(r.methods)
    ]
    subrouter_routes = [
        (m, "/api/v1/remotea" + r.path, r.name)
        for sub in (remotea_host_routes.router, remotea_run_routes.router)
        for r in sub.routes
        if isinstance(r, APIRoute)
        for m in sorted(r.methods)
    ]
    assert len(mounted) == 85
    assert len(mounted) == len(set(mounted))
    assert sorted(mounted) == sorted(subrouter_routes)
    assert len([r for r in remotea_host_routes.router.routes if isinstance(r, APIRoute)]) == 31
    assert len([r for r in remotea_run_routes.router.routes if isinstance(r, APIRoute)]) == 54

    for name in (
        "KEY_NAME",
        "KEY_SCOPES",
        "MCP_KEY_NAME",
        "MCP_KEY_SCOPES",
        "SETUP_CODE_PREFIX",
        "SETUP_COMMAND",
        "last_turns",
        "set_enabled",
        "gated",
        "owner_only",
        "writable",
    ):
        assert hasattr(remotea_routes, name)


class _RecordingFakeDB:
    """Minimal DB-free SQLAlchemy-like session that stores model rows and counts query calls."""

    def __init__(self, *, tasks=(), hosts=(), sessions=(), targets=(), turns=(), attempts=(), commands=(), plans=()):
        self.stores = {
            Task: {row.id: row for row in tasks},
            AgentHost: {row.id: row for row in hosts},
            AgentSession: {row.id: row for row in sessions},
            ExecutionTarget: {row.id: row for row in targets},
        }
        self.turns = list(turns)
        self.attempts = list(attempts)
        self.commands = list(commands)
        self.plans = list(plans)
        self.calls = []

    def get(self, model, ident):
        self.calls.append(("get", model.__name__, ident))
        if not ident:
            return None
        return self.stores.get(model, {}).get(ident)

    def _entity_name(self, stmt):
        col_descs = stmt.column_descriptions
        if col_descs and col_descs[0].get("entity") is not None:
            return col_descs[0]["entity"].__name__
        return str(stmt).split("FROM", 1)[-1].strip().split()[0]

    def _compile_params(self, stmt):
        return stmt.compile().params

    def _match_run_ids(self, stmt):
        params = self._compile_params(stmt)
        for key, value in params.items():
            if "run_id" in key:
                return set(value) if isinstance(value, (list, tuple, set)) else {value}
        return None

    def _param_set(self, params, substr):
        for key, value in params.items():
            if substr in key:
                return set(value) if isinstance(value, (list, tuple, set)) else {value}
        return None

    def scalars(self, stmt):
        entity = self._entity_name(stmt)
        self.calls.append(("scalars", entity))
        params = self._compile_params(stmt)
        if entity == "Task":
            ids = self._param_set(params, "id") or set()
            return iter([row for rid, row in self.stores[Task].items() if rid in ids])
        if entity == "AgentHost":
            ids = self._param_set(params, "id") or set()
            return iter([row for hid, row in self.stores[AgentHost].items() if hid in ids])
        if entity == "AgentSession":
            ids = self._param_set(params, "id") or set()
            return iter([row for sid, row in self.stores[AgentSession].items() if sid in ids])
        if entity == "ExecutionTarget":
            ids = self._param_set(params, "id") or set()
            return iter([row for tid, row in self.stores[ExecutionTarget].items() if tid in ids])
        if entity == "AgentAttempt":
            run_ids = self._match_run_ids(stmt)
            kinds = self._param_set(params, "kind")
            statuses = self._param_set(params, "status")
            rows = [
                a
                for a in self.attempts
                if (run_ids is None or a.run_id in run_ids)
                and (kinds is None or a.kind in kinds)
                and (statuses is None or a.status in statuses)
            ]
            sql = str(stmt)
            if "updated_at DESC" in sql:
                rows.sort(key=lambda a: a.updated_at, reverse=True)
            elif "created_at DESC" in sql:
                rows.sort(key=lambda a: a.created_at, reverse=True)
            if "LIMIT" in sql:
                rows = rows[:5]
            return iter(rows)
        if entity == "AgentCommand":
            run_ids = self._match_run_ids(stmt)
            statuses = self._param_set(params, "status") or {"queued", "sent", "uncertain"}
            rows = [
                c
                for c in self.commands
                if (run_ids is None or c.run_id in run_ids) and c.status in statuses
            ]
            rows.sort(key=lambda c: c.created_at, reverse=True)
            return iter(rows)
        if entity == "AgentRunPlan":
            run_ids = self._match_run_ids(stmt)
            return iter([p for p in self.plans if run_ids is None or p.run_id in run_ids])
        return iter([])

    def scalar(self, stmt):
        entity = self._entity_name(stmt)
        self.calls.append(("scalar", entity))
        params = self._compile_params(stmt)
        if entity == "AgentTurn" or "agent_turns" in str(stmt):
            run_id = next((v for k, v in params.items() if "run_id" in k), None)
            session_pk = next((v for k, v in params.items() if "session_pk" in k), None)
            times = [
                t.created_at
                for t in self.turns
                if t.run_id == run_id or (session_pk and t.session_pk == session_pk and t.run_id is None)
            ]
            return max(times) if times else None
        if entity == "AgentAttempt":
            run_ids = self._match_run_ids(stmt)
            rows = [a for a in self.attempts if (run_ids is None or a.run_id in run_ids) and a.kind == "judge" and a.status == "done"]
            rows.sort(key=lambda a: a.created_at, reverse=True)
            return rows[0] if rows else None
        return None

    def execute(self, stmt):
        sql = str(stmt)
        self.calls.append(("execute", sql.splitlines()[0]))
        params = self._compile_params(stmt)
        if "FROM agent_turns" in sql:
            owner_ids = next((set(v) for k, v in params.items() if "owner_id" in k), set())
            if "agent_turns.run_id IS NULL" in sql:
                spks = next((set(v) for k, v in params.items() if "session_pk" in k), set())
                grouped = {}
                for t in self.turns:
                    if t.owner_id in owner_ids and t.run_id is None and t.session_pk in spks:
                        key = (t.owner_id, t.session_pk)
                        grouped[key] = max(grouped[key], t.created_at) if key in grouped else t.created_at
                return [(k[0], k[1], v) for k, v in grouped.items()]
            rids = next((set(v) for k, v in params.items() if "run_id" in k), set())
            grouped = {}
            for t in self.turns:
                if t.owner_id in owner_ids and t.run_id in rids:
                    key = (t.owner_id, t.run_id)
                    grouped[key] = max(grouped[key], t.created_at) if key in grouped else t.created_at
            return [(k[0], k[1], v) for k, v in grouped.items()]
        if "FROM agent_attempts" in sql:
            return []
        return []


def _patch_sub_serializers(monkeypatch):
    monkeypatch.setattr(agent_automation, "public", lambda run: {"held": False, "revision": 0, "reason": None, "held_at": None, "releasing": False})
    monkeypatch.setattr(run_direction, "public", lambda db, run: None)
    monkeypatch.setattr(agent_control_views, "brainstorm_public", lambda run: None)
    monkeypatch.setattr(agent_control_views, "trouble_public", lambda run: (None, None))
    monkeypatch.setattr(agent_control_views, "ideas_public", lambda run: None)
    monkeypatch.setattr(agent_control_views, "learning_public", lambda db, run: {"state": None, "entry": None})
    monkeypatch.setattr(run_coordinator, "current_actor", lambda db, run: {"role": "agent", "harness": run.tool, "model": run.model})
    monkeypatch.setattr(run_coordinator, "native_exit_verified", lambda run: False)
    monkeypatch.setattr(run_ci, "public", lambda db, run: None)
    monkeypatch.setattr(run_merge, "public", lambda db, run: {"status": "no_pr"})
    monkeypatch.setattr(run_merge, "public_auto", lambda db, run: {"enabled": False, "available": False, "why": None, "tries": 0, "active": False})
    monkeypatch.setattr(run_restart, "public", lambda db, run: {"available": False, "why": None})
    monkeypatch.setattr(run_restart, "restarted_from", lambda db, run: None)
    monkeypatch.setattr(run_restart, "restarted_as", lambda db, run: None)
    monkeypatch.setattr(run_reopen, "public", lambda db, run: {"available": False, "pending": False, "why": None})
    monkeypatch.setattr(run_summaries, "public", lambda run: {"summary": run.summary or "", "summary_at": run.summary_at, "summary_stale": False})
    monkeypatch.setattr(agent_decisions, "for_run", lambda db, run: [])


def test_public_runs_matches_public_run_and_batches_queries(monkeypatch):
    _patch_sub_serializers(monkeypatch)
    base_time = now()
    tasks = [SimpleNamespace(id=f"t{i}", title=f"Task {i}", status="open") for i in range(4)]
    hosts = [
        SimpleNamespace(
            id=f"h{i}",
            name=f"host-{i}",
            last_seen_at=base_time,
            lease_until=base_time + timedelta(minutes=5),
            caps={
                "caps": ["input.direct", "commands.durable"],
                "harnesses": {"claude": {"question": True}},
                "worktrees": {"at": base_time.isoformat(), "worktrees": [{"branch": f"task/t{i}", "target": "repo", "behind": i}]},
            },
        )
        for i in range(2)
    ]
    sessions = [SimpleNamespace(id=f"s{i}", state="running", state_since=base_time, resume={}) for i in range(4)]
    targets = [SimpleNamespace(id=f"et{i}", host_target="repo") for i in range(2)]
    runs = [
        SimpleNamespace(
            id=f"r{i}",
            owner_id="owner-1",
            task_id=f"t{i}",
            host_id=f"h{i % 2}",
            session_pk=f"s{i}",
            execution_target_id=f"et{i % 2}",
            state="needs_you" if i == 2 else "executing",
            state_revision=1,
            state_reason="judge_needs_you" if i == 2 else ("verify_infra" if i == 1 else "started"),
            state_since=base_time - timedelta(minutes=10),
            generation=1,
            plan_revision=1,
            tool="claude",
            model="opus",
            branch=f"task/t{i}",
            base_branch="main",
            worktree=f"/tmp/wt-{i}",
            effective_permission_mode=None,
            turn_count=i,
            turn_cap=10,
            paused=False,
            effort=None,
            sync_state={"execution_mode": "managed", "controller": "eridani"},
            permission_profile=None,
            started_at=base_time,
            finished_at=None,
            stop_requested_at=None,
            stop_mode=None,
            surf=f"surf-{i}",
            turn_seq=2,
            plan_pending=False,
            freestyle=False,
            origin="task",
            dismissed_at=None,
            completion_policy="code_ready",
            roles=None,
            plan_round=0,
            base_facts={"base_sha": f"abc{i}", "base_ref": "main"},
            history=[],
            created_at=base_time - timedelta(hours=i),
            activity={"kind": "editing"},
            summary="Working",
            summary_at=base_time,
        )
        for i in range(4)
    ]
    turns = [
        SimpleNamespace(owner_id="owner-1", run_id="r0", session_pk="s0", created_at=base_time - timedelta(minutes=2)),
        SimpleNamespace(owner_id="owner-1", run_id=None, session_pk="s3", created_at=base_time - timedelta(minutes=1)),
    ]
    attempts = [
        SimpleNamespace(
            id="a-verify-1",
            run_id="r1",
            kind="verify",
            status="failed",
            generation=1,
            turn_seq=2,
            plan_revision=1,
            verify_id="quick",
            result={"action": "install bwrap", "isolated": False, "isolation_reason": "missing", "workspace_complete": True},
            deadline_at=None,
            created_at=base_time - timedelta(minutes=3),
            updated_at=base_time - timedelta(minutes=2),
        ),
        SimpleNamespace(
            id="a-judge-2",
            run_id="r2",
            kind="judge",
            status="done",
            generation=1,
            turn_seq=2,
            plan_revision=1,
            verify_id=None,
            result={"gap": "Missing edge test"},
            deadline_at=None,
            created_at=base_time - timedelta(minutes=1),
            updated_at=base_time - timedelta(minutes=1),
        ),
    ]
    commands = [
        SimpleNamespace(
            run_id="r0",
            kind="input",
            status="queued",
            payload={"mode": "steer"},
            created_at=base_time - timedelta(minutes=1),
        )
    ]

    db = _RecordingFakeDB(
        tasks=tasks,
        hosts=hosts,
        sessions=sessions,
        targets=targets,
        turns=turns,
        attempts=attempts,
        commands=commands,
    )
    assert agent_control.public_runs(db, []) == []
    assert db.calls == []

    batched = agent_control.public_runs(db, runs)
    batched_calls = list(db.calls)

    db.calls.clear()
    single = [agent_control.public_run(db, r) for r in runs]
    single_calls = list(db.calls)

    assert batched == single
    # Batched path avoids per-run Task / AgentHost / AgentSession / ExecutionTarget gets and per-run AgentTurn/Attempt scalars.
    assert [c for c in batched_calls if c[0] == "get"] == []
    assert len([c for c in single_calls if c[0] == "get"]) >= 16
    assert batched[0]["last_turn_at"] is not None
    assert batched[3]["last_turn_at"] is not None
    assert batched[1]["reason_detail"] == "install bwrap"
    assert batched[2]["reason_detail"] == "Missing edge test"
    assert len(batched[0]["pending_controls"]) == 1


def test_monkeypatches_on_agent_control_facade_affect_split_modules(monkeypatch):
    ready = {
        "needs_target": False,
        "need": None,
        "target": {"id": "t1", "name": "jarvis", "repo": ""},
        "problems": [{"code": "VERIFY_NOT_READY", "blocking": False, "message": "verify is not ready"}],
    }
    monkeypatch.setattr(agent_control, "readiness", lambda *_: ready)
    monkeypatch.setattr(agent_control, "proposal_setup", lambda *_: "Run setup")
    pending = SimpleNamespace(tool="control.start", arguments={"task_id": "t1"})
    out = agent_control.proposal(SimpleNamespace(get=lambda *_: pending), "owner-1", {"pending_id": "p1", "next": ""})
    assert "can still start" in out["next"]
    assert "Run setup" in out["next"]

    called = []
    monkeypatch.setattr(agent_control, "FOCUS_WAIT_SECONDS", 0.0)
    monkeypatch.setattr(agent_control, "FOCUS_POLL_SECONDS", 0.0)
    monkeypatch.setattr(agent_control, "focus_terminal", lambda db, owner, run_id: ("op-1", None))
    monkeypatch.setattr(agent_control, "focus_result", lambda db, owner, op_id: None)
    monkeypatch.setattr(agent_control, "give_up_focus", lambda db, owner, op_id: called.append(op_id))
    monkeypatch.setattr(remotea_run_routes, "session_scope", lambda: pytest.helpers if False else _null_ctx())
    monkeypatch.setattr(remotea_run_routes, "writable", lambda db, user: None)
    user = SimpleNamespace(owner_id="owner-1", account_id="acct-1")
    res = remotea_routes.focus("00000000-0000-0000-0000-000000000001", user)
    assert res == {"sent": False, "reason": "no_answer"}
    assert called == ["op-1"]


def _null_ctx():
    from contextlib import contextmanager

    @contextmanager
    def _cm():
        yield SimpleNamespace()

    return _cm()


def test_split_host_and_proposal_helpers_db_free():
    assert remotea_hosts.unmerged_kind({"candidate": True, "uncommitted": 5}) is None
    assert remotea_hosts.unmerged_kind({"uncommitted": 1}) == "dirty"
    assert remotea_hosts.unmerged_kind({"uncommitted": 0, "unpushed": 2}) == "unpushed"
    assert remotea_hosts.unmerged_kind({"uncommitted": 0, "unpushed": 0, "merged": False, "upstream": "origin/x"}) == "unmerged"

    cmds = remotea_hosts.cleanup_commands(
        "/repo/app",
        {"candidate": True, "path": "/wt/a", "branch": "user/t-1", "head": "deadbeef"},
    )
    assert cmds == [
        "git -C '/repo/app' update-ref refs/remotea/recovery/user--t-1 deadbeef",
        "git -C '/repo/app' worktree remove '/wt/a'",
    ]

    assert agent_control.is_yes("yes, go ahead") is True
    assert agent_control.is_yes("yes but change the model") is False
    assert agent_control.names_one("run it in jarvis please", ("jarvis", "other")) is True
    assert agent_control.names_one("run it in jarvis?", ("jarvis",)) is False


def test_target_verify_status_and_launch_tolerate_optional_fields():
    assert remotea_hosts.target_verify_status({"verify_status": [{"id": "tests", "ready": True}]}) == [
        {"id": "tests", "ready": True}
    ]
    assert remotea_hosts.target_verify_status(
        {"verify_status": [{"id": "tests", "ready": False, "reason": "missing deps"}]}
    ) == [{"id": "tests", "ready": False, "reason": "missing deps"}]
    assert remotea_hosts.target_launch({"launch": {"claude": {"ready": True, "version": "1.0"}}}) == {
        "claude": {"ready": True, "version": "1.0"}
    }
