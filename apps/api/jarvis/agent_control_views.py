"""Read projections and status views for agent runs (public_run, public_runs, list_runs, status)."""

import re
from collections import defaultdict
from datetime import datetime, timedelta

from sqlalchemy import func, select

from . import agent_link, run_attention, run_ci, run_merge, run_reopen, run_summaries
from . import agent_retention as retention
from . import run_coordinator as coordinator
from .domain import encode
from .models import Task, now
from .remotea_hosts import SETUP_HINT, hello_target, target_verify_status
from .session_models import (
    TERMINAL_RUN_STATES,
    AgentAttempt,
    AgentCommand,
    AgentHost,
    AgentInterview,
    AgentQuestion,
    AgentRun,
    AgentRunPlan,
    AgentSession,
    AgentTurn,
    ExecutionTarget,
)

REASON_TEXT = {
    **coordinator.REASONS,
    "stopped_by_user": "Stopped from Eridani.",
    "task_completed_externally": "The task was completed outside the run.",
    "approved": "Approved.",
    "stop_refused": "The host refused the stop; try Stop again.",
    "stop_unconfirmed": "The stop is not confirmed yet.",
    "stop_unconfirmed_closed": "Closed without the computer confirming that the agent stopped.",
    "started": "",
    "start": "",
}

DETAIL_PAGE = 100
TURN_CLIP = 4000  # Detail clips each turn's text here (`clipped`); GET /runs/{id}/turns/{turn_id} returns it whole.

SAID_CHARS = 2500  # What Dani is given of the agent's message: enough for a ranked list, short enough to read aloud.
TALK_NEXT = (
    "Read agent_said to the owner in your own voice, keeping its question and any options, and without "
    "adding advice of your own. Send their answer with control_message and this run_id (their words, "
    "faithfully); the agent's reply comes back in the result. When they say to plan it, or that they have "
    "heard enough, call control_plan_it. They may also carry on by typing on the run page at any time."
)
IDEAS_NEXT = (
    "Read the ideas to the owner by number with one line each (agent_said has the reasoning if they ask). "
    "To steer the search, send their words with control_message and this run_id. To keep ideas, call "
    "control_ideas_tasks with the numbers they name. They may also tick ideas on the run page."
)
PR_NUMBER = re.compile(r"/(?:pull|merge_requests)/(\d+)")


def _control():
    from . import agent_control

    return agent_control


def learning_public(db, run):
    from .run_learnings import for_run

    return for_run(db, run)


def trouble_public(run):
    from .run_trouble import public

    return public(run)


def ideas_public(run):
    from .run_ideas import public

    return public(run)


def brainstorm_public(run):
    from .run_brainstorm import public

    return public(run)


def direction_public(db, run):
    from .run_direction import public

    return public(db, run)


def public_question(q):
    return encode(
        {
            "id": q.id,
            "question_id": q.question_id,
            "run_id": q.run_id,
            "generation": q.generation,
            "items": q.items,
            "kind": q.kind,
            "action": q.action,
            "request_digest": q.request_digest,
            "recovery": q.recovery,
            "status": q.status,
            "answers": q.answers,
            "answered_via": q.answered_via,
            "remote_answerable": q.remote_answerable,
            "hold_until": q.hold_until,
            "detail": q.detail,
            "created_at": q.created_at,
            "resolved_at": q.resolved_at,
        }
    )


def public_attempt(a):
    result = a.result or {}
    return encode(
        {
            "id": a.id,
            "kind": a.kind,
            "status": a.status,
            "generation": a.generation,
            "turn_seq": a.turn_seq,
            "plan_revision": a.plan_revision,
            "verify_id": a.verify_id,
            "initiator": a.initiator,
            "verdict": result.get("verdict"),
            "gap": result.get("gap"),
            "summary": result.get("summary"),
            "criteria": result.get("criteria"),
            "rules": result.get("rules"),
            "non_verdict": result.get("non_verdict"),
            "exit_code": result.get("exit_code"),
            # Why a verification did not pass and what to do (run_coordinator.classify_verify).
            "category": result.get("category"),
            "action": result.get("action"),
            "duration_ms": result.get("duration_ms"),
            "tail": (result.get("tail") or "")[-4000:] or None,
            "on_demand": result.get("on_demand"),
            "model": a.model,
            "cost": a.cost,
            "latency_ms": a.latency_ms,
            "workspace_fingerprint": a.workspace_fingerprint,
            # Verify only (remotea PR #24; null from older hosts): sandboxed or not, separate from the exit
            # code, and whether the fingerprint covered the whole workspace. `deadline_at` follows the
            # entry's advertised `timeout_s` (run_coordinator.verify_deadline).
            **(
                (
                    {
                        k: result.get(k)
                        for k in (
                            "isolated",
                            "isolation",
                            "isolation_reason",
                            "workspace_complete",
                            "workspace_reasons",
                            "timeout_s",
                            "stale_workspace",
                        )
                    }
                    | {"deadline_at": a.deadline_at}
                )
                if a.kind == "verify"
                else {}
            ),
            # GitHub CI (run_ci.py, kind `ci`, verify_id `github_ci`): one row per PR head, updated per poll.
            **(
                {
                    k: result.get(k)
                    for k in ("source", "state", "head_sha", "pr_url", "run_url", "checks", "failed", "checked_at")
                }
                if a.kind == "ci"
                else {}
            ),
            "created_at": a.created_at,
            "updated_at": a.updated_at,
        }
    )


def public_command(c):
    payload = c.payload or {}
    return encode(
        {
            "id": c.id,
            "op_id": c.op_id,
            "kind": c.kind,
            "status": c.status,
            "generation": c.generation,
            "mode": payload.get("mode"),
            "text": (payload.get("text") or "")[:2000] if c.kind == "input" else None,
            "outcome": c.outcome,
            "created_at": c.created_at,
            "updated_at": c.updated_at,
        }
    )


def page(db, query, column, limit, offset):
    """The newest `limit` rows after skipping `offset` newest, oldest first; whether older ones remain; and how many
    older ones remain (counted only when there are some)."""
    rows = list(db.scalars(query.order_by(column.desc()).offset(offset).limit(limit + 1)))
    more = len(rows) > limit
    remaining = 0
    if more:
        total = db.scalar(select(func.count()).select_from(query.order_by(None).subquery()))
        remaining = max(0, total - offset - limit)
    return list(reversed(rows[:limit])), more, remaining


def verification_fact(db, run, *, prefetched_rows=None, prefetched_alongside=None):
    """The run's latest verification as a decision fact: {verify_id, status, at, evidence, isolated, isolation_reason,
    workspace_reasons}. `evidence` says how far it proves the current turn: `fresh` (this generation, turn and plan
    revision, an unchanged and completely fingerprinted workspace), `stale` (an older turn or plan, or the checkout
    changed around it), `incomplete` (remotea's `workspace_complete: false`) or `pending` (still running). None
    before the first one. A host attempt Eridani did not match (`unmatched`) is not counted."""
    rows = (
        prefetched_rows
        if prefetched_rows is not None
        else db.scalars(
            select(AgentAttempt)
            .where(AgentAttempt.run_id == run.id, AgentAttempt.kind == "verify")
            .order_by(AgentAttempt.updated_at.desc())
            .limit(5)
        )
    )
    attempt = next((a for a in rows if not (a.result or {}).get("unmatched")), None)
    if attempt is None:
        return None
    result = attempt.result or {}
    current = (attempt.generation, attempt.turn_seq, attempt.plan_revision) == (
        run.generation,
        run.turn_seq,
        run.plan_revision,
    )
    if attempt.status == "running":
        evidence = "pending"
    elif not current or result.get("stale_workspace") or attempt.status == "stale":
        evidence = "stale"
    elif result.get("workspace_complete") is False:
        evidence = "incomplete"
    else:
        evidence = "fresh"
    if attempt.status == "running":
        alongside = (
            prefetched_alongside.get(attempt.id, [])
            if prefetched_alongside is not None
            else coordinator.running_alongside(db, run, attempt)
        )
    else:
        alongside = []
    return {
        "verify_id": attempt.verify_id,
        "status": attempt.status,
        "at": attempt.updated_at,
        "evidence": evidence,
        "turn_seq": attempt.turn_seq,
        "isolated": result.get("isolated"),
        "isolation_reason": result.get("isolation_reason"),
        "workspace_complete": result.get("workspace_complete"),
        "workspace_reasons": result.get("workspace_reasons") or [],
        "deadline_at": attempt.deadline_at,
        # While running: other runs verifying on the same host at once (they share its CPU and test database).
        "alongside": alongside,
    }


def pending_controls(db, run, *, prefetched_rows=None):
    """Commands to the host whose effect is not known yet: `pending` (queued or sent, the host has not taken them)
    and `uncertain` (the host could not tell whether they took effect) since the run entered its current state.
    Newest first, at most five: [{kind, status, mode?, at}]."""
    if prefetched_rows is not None:
        rows = [
            c
            for c in prefetched_rows
            if not run.state_since or (c.created_at is not None and c.created_at >= run.state_since)
        ][:5]
    else:
        rows = db.scalars(
            select(AgentCommand)
            .where(
                AgentCommand.run_id == run.id,
                AgentCommand.status.in_(("queued", "sent", "uncertain")),
                *([AgentCommand.created_at >= run.state_since] if run.state_since else []),
            )
            .order_by(AgentCommand.created_at.desc())
            .limit(5)
        )
    return [
        {
            "kind": c.kind,
            "status": "uncertain" if c.status == "uncertain" else "pending",
            **({"mode": (c.payload or {}).get("mode")} if c.kind == "input" else {}),
            "at": c.created_at,
        }
        for c in rows
    ]


def freshness_text(item, clock=None):
    """The run's freshness facts as one line for Dani (control_status), e.g. "verify tests passed 3 min ago on a
    complete workspace; host seen 5 s ago; last turn 2 min ago; in needs you for 4 min"."""
    clock = clock or now()

    def ago(value):
        if not value:
            return None
        at = datetime.fromisoformat(value) if isinstance(value, str) else value
        seconds = max(0, int((clock - at).total_seconds()))
        if seconds < 60:
            return f"{seconds} s"
        if seconds < 3600:
            return f"{seconds // 60} min"
        if seconds < 172800:
            return f"{seconds // 3600} h"
        return f"{seconds // 86400} d"

    parts = []
    verify = item.get("verification")
    if verify:
        when = ago(verify["at"])
        if verify["evidence"] == "pending":
            parts.append(f"verify {verify['verify_id']} running for {when}")
        else:
            where = {
                "fresh": "for the current turn"
                + (" on a complete workspace" if verify.get("workspace_complete") else ""),
                "stale": "but it is stale (an older turn, or the checkout changed around it)",
                "incomplete": "but the workspace fingerprint was incomplete ("
                + ("; ".join(verify["workspace_reasons"]) or "the host did not say what it missed")
                + ")",
            }[verify["evidence"]]
            sandbox = (
                ""
                if verify["isolated"] is None
                else (
                    "; sandboxed"
                    if verify["isolated"]
                    else f"; not sandboxed ({verify['isolation_reason'] or 'the host did not say why'})"
                )
            )
            parts.append(f"verify {verify['verify_id']} {verify['status']} {when} ago {where}{sandbox}")
    host = item.get("host")
    if host:
        seen = ago(host.get("last_seen_at"))
        parts.append(
            f"host seen {seen} ago"
            if host.get("connected")
            else f"host silent for {seen}"
            if seen
            else "host never seen"
        )
    last = ago(item.get("last_turn_at"))
    if last:
        parts.append(f"last turn {last} ago")
    since = ago(item.get("state_since"))
    if since:
        parts.append(f"in {item['state'].replace('_', ' ')} for {since}")
    for control in item.get("pending_controls") or []:
        what = control["mode"] if control.get("mode") else control["kind"]
        parts.append(
            f"{what} sent {ago(control['at'])} ago, "
            + ("delivery uncertain" if control["status"] == "uncertain" else "not yet taken by the host")
        )
    return "; ".join(parts)


def run_turns(run):
    """Turns that belong to the run: bound to it, or recorded on its session and bound to no other run (a restarted
    run that resumed this conversation records its own turns on the same session; run_restart.py)."""
    return select(AgentTurn).where(
        AgentTurn.owner_id == run.owner_id,
        (AgentTurn.run_id == run.id) | ((AgentTurn.session_pk == (run.session_pk or "")) & AgentTurn.run_id.is_(None)),
    )


def reason_detail(db, run, *, prefetched_verify=None, prefetched_judge=None, use_prefetched=False):
    """The full text behind the current state, when there is one: the judge's notes for a judge-caused needs_you,
    otherwise the detail recorded with the transition (REASON_TEXT is the one-line version). verify_infra shows the
    host setup action from the verification that could not run."""
    if run.state_reason in ("rate_limited", "auth_expired", "agent_errored"):
        from .run_trouble import state as trouble_state

        said = trouble_state(run).get("detail")
        if said:
            return said[:300]  # The harness's own words: a usage limit says when it resets.
    if run.state_reason == "verify_infra":
        recent = (
            prefetched_verify
            if use_prefetched
            else db.scalars(
                select(AgentAttempt)
                .where(AgentAttempt.run_id == run.id, AgentAttempt.kind == "verify")
                .order_by(AgentAttempt.created_at.desc())
                .limit(5)
            )
        )
        action = next(((a.result or {}).get("action") for a in recent if (a.result or {}).get("action")), "")
        if action:
            return action[:300]
    if run.state_reason in (
        "judge_needs_you",
        "no_progress_gap",
        "judge_met",
        "awaiting_merge",
        "pr_unknown",
        "verify_missing",
    ):
        verdict = (
            prefetched_judge
            if use_prefetched
            else db.scalar(
                select(AgentAttempt)
                .where(AgentAttempt.run_id == run.id, AgentAttempt.kind == "judge", AgentAttempt.status == "done")
                .order_by(AgentAttempt.created_at.desc())
                .limit(1)
            )
        )
        if verdict is not None:
            result = verdict.result or {}
            text = result.get("gap") or result.get("summary") or ""
            if text:
                return text[:4000]
    if run.state == "needs_you" and run.state_reason == "exited":
        failure = run_reopen.last_failure(run)
        if failure is not None:
            return f"Reopen failed: {failure}"[:300]
    for entry in reversed(run.history or []):
        if entry.get("to") == run.state:
            return (entry.get("detail") or "")[:300]
    return ""


def base_info(db, run, host, *, target=None, use_prefetched_target=False):
    """What the run is based on (spawn outcome) and how far behind it is now (the latest worktrees.report row for
    its branch), or None for a host that did not say (older remotea)."""
    facts = run.base_facts or {}
    if not facts.get("base_sha"):
        return None
    if not use_prefetched_target:
        target = db.get(ExecutionTarget, run.execution_target_id) if run.execution_target_id else None
    report = ((host.caps or {}).get("worktrees") or {}) if host else {}
    row = next(
        (
            w
            for w in report.get("worktrees") or []
            if isinstance(w, dict)
            and w.get("branch") == run.branch
            and (target is None or w.get("target") == target.host_target)
        ),
        None,
    )
    live = isinstance((row or {}).get("behind"), int)
    return {
        "sha": facts["base_sha"],
        "ref": facts.get("base_ref") or run.base_branch,
        "branch": run.base_branch,
        "fetch": facts.get("fetch"),
        "behind": row["behind"] if live else facts.get("behind"),
        "behind_ref": (row.get("base_ref") or row.get("base")) if live else facts.get("base_ref"),
        "as_of": report.get("at") if live else facts.get("at"),
        "live": live,
    }


def changes_info(db, run, host, session):
    """What the run changed, for the review packet: the pull requests the agent's session reported (collector
    pr_urls, not a claim in its text) and the host's last worktrees report row for the run's branch (ahead, unpushed,
    uncommitted, merged), with when each was reported. Null fields: the host did not say."""
    from .agent_sessions import pull_requests

    report = ((host.caps or {}).get("worktrees") or {}) if host else {}
    target = db.get(ExecutionTarget, run.execution_target_id) if run.execution_target_id else None
    row = (
        next(
            (
                w
                for w in report.get("worktrees") or []
                if isinstance(w, dict)
                and run.branch
                and w.get("branch") == run.branch
                and (target is None or not w.get("target") or w.get("target") == target.host_target)
            ),
            None,
        )
        or {}
    )
    return {
        "branch": run.branch,
        "worktree": run.worktree or row.get("path") or "",
        "pr_urls": pull_requests(session.pr_urls if session else []),
        "pr_as_of": (run.sync_state or {}).get("session_report_at"),
        **{k: row.get(k) for k in ("ahead", "behind", "unpushed", "uncommitted", "untracked", "merged")},
        "reported_at": report.get("at") if row else None,
    }


def run_verify_readiness(db, run):
    target = db.get(ExecutionTarget, run.execution_target_id) if run.execution_target_id else None
    host = db.get(AgentHost, target.host_id) if target is not None and target.host_id else None
    status = target_verify_status(hello_target(host, target.host_target)) if host is not None else None
    return {
        s["id"]: {"ready": s["ready"], **({"reason": s["reason"]} if s.get("reason") else {})} for s in status or []
    }


def agent_plan_verify_ids(db, run):
    from .agent_plan import verify_ids

    return verify_ids(db, run)[1]


def agent_plan_public(row):
    from .agent_plan import public_interview

    return public_interview(row)


def _host_has_cap(host, capability):
    return bool(host and capability in ((host.caps or {}).get("caps") or []))


def _batch_prefetch(db, runs):
    """Batch-load Task, AgentHost, AgentSession, ExecutionTarget, latest AgentTurn, AgentAttempt, AgentCommand, and
    AgentRunPlan rows for a list of runs so public_runs avoids N+1 queries."""
    run_ids = [r.id for r in runs]
    owner_ids = {r.owner_id for r in runs}
    task_ids = {r.task_id for r in runs if r.task_id}
    host_ids = {r.host_id for r in runs if r.host_id}
    session_pks = {r.session_pk for r in runs if r.session_pk}
    target_ids = {r.execution_target_id for r in runs if r.execution_target_id}

    tasks = (
        {t.id: t for t in db.scalars(select(Task).where(Task.id.in_(task_ids)))}
        if task_ids
        else {}
    )
    hosts = (
        {h.id: h for h in db.scalars(select(AgentHost).where(AgentHost.id.in_(host_ids)))}
        if host_ids
        else {}
    )
    sessions_map = (
        {s.id: s for s in db.scalars(select(AgentSession).where(AgentSession.id.in_(session_pks)))}
        if session_pks
        else {}
    )
    targets = (
        {t.id: t for t in db.scalars(select(ExecutionTarget).where(ExecutionTarget.id.in_(target_ids)))}
        if target_ids
        else {}
    )

    last_turn_at = {}
    if hasattr(db, "execute"):
        by_run = {}
        for oid, rid, max_at in db.execute(
            select(AgentTurn.owner_id, AgentTurn.run_id, func.max(AgentTurn.created_at))
            .where(AgentTurn.owner_id.in_(owner_ids), AgentTurn.run_id.in_(run_ids))
            .group_by(AgentTurn.owner_id, AgentTurn.run_id)
        ):
            by_run[(oid, rid)] = max_at
        by_session = {}
        if session_pks:
            for oid, spk, max_at in db.execute(
                select(AgentTurn.owner_id, AgentTurn.session_pk, func.max(AgentTurn.created_at))
                .where(
                    AgentTurn.owner_id.in_(owner_ids),
                    AgentTurn.session_pk.in_(session_pks | {""}),
                    AgentTurn.run_id.is_(None),
                )
                .group_by(AgentTurn.owner_id, AgentTurn.session_pk)
            ):
                by_session[(oid, spk)] = max_at
        for run in runs:
            candidates = [by_run.get((run.owner_id, run.id)), by_session.get((run.owner_id, run.session_pk or ""))]
            present = [t for t in candidates if t is not None]
            last_turn_at[run.id] = max(present) if present else None
    else:
        for run in runs:
            last_turn_at[run.id] = db.scalar(run_turns(run).with_only_columns(func.max(AgentTurn.created_at)))

    attempts_by_run = defaultdict(list)
    for attempt in db.scalars(
        select(AgentAttempt).where(AgentAttempt.run_id.in_(run_ids), AgentAttempt.kind.in_(("verify", "judge")))
    ):
        attempts_by_run[attempt.run_id].append(attempt)

    verify_attempts = {}
    verify_infra_attempts = {}
    judge_attempts = {}
    running_verify_hosts = set()
    for run in runs:
        rows = attempts_by_run.get(run.id, [])
        verifies = [a for a in rows if a.kind == "verify"]
        by_updated = sorted(verifies, key=lambda a: (a.updated_at is not None, a.updated_at), reverse=True)[:5]
        verify_attempts[run.id] = by_updated
        verify_infra_attempts[run.id] = sorted(
            verifies, key=lambda a: (a.created_at is not None, a.created_at), reverse=True
        )[:5]
        matched = next((a for a in by_updated if not (a.result or {}).get("unmatched")), None)
        if matched is not None and matched.status == "running" and run.host_id:
            running_verify_hosts.add(run.host_id)
        done_judges = [a for a in rows if a.kind == "judge" and a.status == "done"]
        done_judges.sort(key=lambda a: (a.created_at is not None, a.created_at), reverse=True)
        judge_attempts[run.id] = done_judges[0] if done_judges else None

    alongside = {}
    if running_verify_hosts and hasattr(db, "execute"):
        running_rows = list(
            db.execute(
                select(AgentAttempt.id, AgentAttempt.run_id, AgentRun.host_id)
                .join(AgentRun, AgentRun.id == AgentAttempt.run_id)
                .where(
                    AgentAttempt.kind == "verify",
                    AgentAttempt.status == "running",
                    AgentRun.host_id.in_(running_verify_hosts),
                )
            )
        )
        for run in runs:
            matched = next((a for a in verify_attempts[run.id] if not (a.result or {}).get("unmatched")), None)
            if matched is not None and matched.status == "running":
                alongside[matched.id] = [
                    rid
                    for aid, rid, hid in running_rows
                    if hid == run.host_id and aid != matched.id and rid != run.id
                ]

    commands_by_run = defaultdict(list)
    for cmd in db.scalars(
        select(AgentCommand)
        .where(AgentCommand.run_id.in_(run_ids), AgentCommand.status.in_(("queued", "sent", "uncertain")))
        .order_by(AgentCommand.created_at.desc())
    ):
        commands_by_run[cmd.run_id].append(cmd)

    # Warm AgentRunPlan rows into SQLAlchemy's session identity map and index for callers.
    plans = {
        (p.run_id, p.revision): p
        for p in db.scalars(select(AgentRunPlan).where(AgentRunPlan.run_id.in_(run_ids)))
    }

    return {
        "tasks": tasks,
        "hosts": hosts,
        "sessions": sessions_map,
        "targets": targets,
        "last_turn_at": last_turn_at,
        "verify_attempts": verify_attempts,
        "verify_infra_attempts": verify_infra_attempts,
        "judge_attempts": judge_attempts,
        "alongside": alongside,
        "commands": commands_by_run,
        "plans": plans,
    }


def _public_run(db, run, *, detail=False, limit=DETAIL_PAGE, offset=0, prefetched=None):
    from . import agent_automation, run_restart

    use_prefetched = prefetched is not None
    task = prefetched["tasks"].get(run.task_id) if use_prefetched else db.get(Task, run.task_id)
    host = prefetched["hosts"].get(run.host_id) if use_prefetched else db.get(AgentHost, run.host_id)
    session = (
        (prefetched["sessions"].get(run.session_pk) if run.session_pk else None)
        if use_prefetched
        else (db.get(AgentSession, run.session_pk) if run.session_pk else None)
    )
    harness = ((host.caps or {}).get("harnesses", {}).get(run.tool) or {}) if host else {}
    if use_prefetched:
        direct_supported = (
            _host_has_cap(host, "input.direct")
            and _host_has_cap(host, "commands.durable")
            and (run.sync_state or {}).get("execution_mode") == "managed"
        )
        base = base_info(
            db,
            run,
            host,
            target=prefetched["targets"].get(run.execution_target_id) if run.execution_target_id else None,
            use_prefetched_target=True,
        )
        detail_text = reason_detail(
            db,
            run,
            prefetched_verify=prefetched["verify_infra_attempts"].get(run.id, []),
            prefetched_judge=prefetched["judge_attempts"].get(run.id),
            use_prefetched=True,
        )
        last_turn_at = prefetched["last_turn_at"].get(run.id)
        verification = verification_fact(
            db,
            run,
            prefetched_rows=prefetched["verify_attempts"].get(run.id, []),
            prefetched_alongside=prefetched["alongside"],
        )
        pending = pending_controls(db, run, prefetched_rows=prefetched["commands"].get(run.id, []))
    else:
        direct_supported = (
            coordinator.host_cap(db, run.host_id, "input.direct")
            and coordinator.host_cap(db, run.host_id, "commands.durable")
            and (run.sync_state or {}).get("execution_mode") == "managed"
        )
        base = base_info(db, run, host)
        detail_text = reason_detail(db, run)
        last_turn_at = db.scalar(run_turns(run).with_only_columns(func.max(AgentTurn.created_at)))
        verification = verification_fact(db, run)
        pending = pending_controls(db, run)

    result = {
        "id": run.id,
        "task": {"id": task.id, "title": task.title, "status": task.status} if task else None,
        "state": run.state,
        "state_revision": run.state_revision,
        "state_reason": run.state_reason,
        # Never a raw token: an unmapped reason shows nothing (the card then shows how long ago the state began).
        "reason_text": REASON_TEXT.get(run.state_reason, ""),
        "state_since": run.state_since,
        "generation": run.generation,
        "plan_revision": run.plan_revision,
        "tool": run.tool,
        "model": run.model,
        "branch": run.branch,
        "base_branch": run.base_branch,
        "worktree": run.worktree,
        "effective_permission_mode": run.effective_permission_mode,
        "turn_count": run.turn_count,
        "turn_cap": run.turn_cap,
        "paused": bool(run.paused),
        "effort": run.effort,
        "automation": agent_automation.public(run),
        "direct_supported": direct_supported,
        "execution_mode": (run.sync_state or {}).get("execution_mode", "legacy"),
        "controller": (run.sync_state or {}).get("controller", "eridani"),
        "terminal_exited": (run.sync_state or {}).get("controller") == "terminal"
        and coordinator.native_exit_verified(run),
        "pause_reason": (run.sync_state or {}).get("automatic_pause"),
        "operator_paused": bool(
            run.paused
            and (run.sync_state or {}).get("operator_paused", not (run.sync_state or {}).get("automatic_pause"))
        ),
        "host_attention": (run.sync_state or {}).get("host_attention"),
        "coordination_failure": None if run.plan_pending else (run.sync_state or {}).get("coordination_failure"),
        "permission_profile": run.permission_profile,
        "started_at": run.started_at,
        "finished_at": run.finished_at,
        "stop_requested_at": run.stop_requested_at,
        "stop_mode": run.stop_mode,
        "surf": run.surf,
        "turn_seq": run.turn_seq,
        "plan_pending": run.plan_pending,
        "freestyle": bool(run.freestyle),
        "origin": run.origin or "task",
        "dismissed_at": run.dismissed_at,
        "integration": (run.sync_state or {}).get("integration") or [],
        "completion_policy": run.completion_policy,
        # Direction check (run_direction.py): the agent's brief, the owner's one answer, and whether it is open.
        "direction": direction_public(db, run),
        # Brainstorm (run_brainstorm.py): the conversation before the plan, and whether it is still open.
        "brainstorm": brainstorm_public(run),
        # A failure the agent's own session reported, and a model change made because of one (run_trouble.py).
        "trouble": trouble_public(run)[0],
        "model_fallback": trouble_public(run)[1],
        # Ideate (run_ideas.py): the ideas read from the agent's messages, and the tasks made from them.
        "ideas": ideas_public(run),
        # Compound (run_learnings.py): what this run wrote down for later runs in its repository, if anything.
        "learning": learning_public(db, run),
        # Started by auto-start (auto_start.py), not by the owner.
        "auto_started": bool((run.sync_state or {}).get("auto_start")),
        # Hyperplan (docs/AGENT_CONTROL.md, "Hyperplan and roles"): null roles is a classic run. `actor` is who acts
        # on the run now ({role: planner|reviewer|worker|agent, harness, model}); `reviews` the rounds so far.
        "roles": run.roles,
        "plan_round": run.plan_round,
        "reviews": coordinator.public_reviews(db, run) if run.roles else [],
        "actor": coordinator.current_actor(db, run),
        "handoff": {
            k: v
            for k, v in ((run.sync_state or {}).get("handoff") or {}).items()
            if k in ("attempt", "at", "done", "attached_at", "planner", "worker", "retry_at", "blocked_since", "retries")
        }
        or None,
        "base": base,
        "reason_detail": detail_text,
        # Why the run stopped for you, structured ({reason, headline, action, detail, last_output}; run_attention.py).
        # Named apart from `attention` (the none/decision/paused/error kind) so existing readers keep working.
        "attention_detail": None,
        # Linear outcomes, separate from the run's own state (agent_sync.py): in_progress, done, comment.
        "linear": {
            k: {f: v.get(f) for f in ("status", "code", "message", "url", "reconciled")}
            for k, v in ((run.sync_state or {}).get("linear") or {}).items()
            if isinstance(v, dict)
        },
        "host": {
            "id": host.id,
            "name": host.name,
            "connected": agent_link.connected(host),
            "degraded_reason": agent_link.build_identity(host)["degraded_reason"],
            # The host's lease: renewed every 30 s while connected, so its age is "host seen N s ago".
            "last_seen_at": host.last_seen_at,
        }
        if host
        else None,
        # Whether the agent was spawned with Eridani's MCP tools (spawn outcome, remotea PR #20); null when unsaid.
        "mcp": (run.sync_state or {}).get("mcp"),
        # Freshness facts kept apart (E-S6): the transcript's age, the latest verification and how far it proves the
        # current turn, and controls sent but not yet taken by the host or whose delivery is uncertain.
        "last_turn_at": last_turn_at,
        "verification": verification,
        # GitHub CI on the PR head, the final verification after a quick local check (run_ci.py); null without one.
        "ci": run_ci.public(db, run),
        # Merge from Eridani (run_merge.py): whether the pull request can be merged or updated now, and why not.
        "merge": run_merge.public(db, run),
        "auto_merge": run_merge.public_auto(db, run),
        # Restart run (run_restart.py): whether this finished run can continue as a new linked run, and the links.
        "restart": run_restart.public(db, run),
        "restarted_from": run_restart.restarted_from(db, run),
        "restarted_as": run_restart.restarted_as(db, run),
        # Reopen terminal (run_reopen.py): {available, pending, why} for a run whose agent exited.
        "reopen": run_reopen.public(db, run),
        "pending_controls": pending,
        "structured_answers": bool(harness.get("question") or harness.get("managed_questions")),
        "session": {"id": session.id, "state": session.state, "since": session.state_since} if session else None,
        "created_at": run.created_at,
        # One plain-language line on what the agent is doing now (run_summaries.py); summary_stale: a newer one is due.
        **run_summaries.public(run),
    }
    result["attention_detail"] = run_attention.attention(db, run, result["reason_detail"])
    if not run.plan_pending and (run.state_reason == "no_plan" or (run.sync_state or {}).get("coordination_failure")):
        result["summary"] = "Planning submission needs recovery; no questions or plan are awaiting your approval."
    from .agent_decisions import for_run

    run_decisions = for_run(db, run)
    result.update(
        decisions=run_decisions,
        stage=coordinator.phase(run) if run.state in ("needs_you", "waiting_answer") else run.state,
        attention="paused"
        if run.paused
        else "decision"
        if any(d["status"] in ("open", "pending") for d in run_decisions)
        else "error"
        if run.state == "needs_you"
        else "none",
        connectivity="online" if host and agent_link.connected(host) else "offline",
        activity=run.activity,
    )
    if detail:
        result.update(
            worker_resume_command=(session.resume or {}).get("cmd") if session and not run.plan_pending else None,
            manual_pr_delivery_pending=bool(coordinator.manual_verification(run)),
            live_messages=(run.sync_state or {}).get("live_messages") or [],
            message_deliveries=agent_automation.deliveries(db, run),
        )
        plan = coordinator.frozen(db, run)
        if run.state_reason == "verify_manual" and plan and plan.completion_policy in ("pr_open", "pr_merged"):
            result["manual_verification_needs_pr"] = not coordinator.manual_pr_ready(db, run, plan)
        # Paginated (stage F, L7): the newest page by default; `offset` reaches older turns and commands.
        turns, more_turns, older_turns = page(db, run_turns(run), AgentTurn.created_at, limit, offset)
        commands, more_commands, older_commands = page(
            db,
            select(AgentCommand).where(
                AgentCommand.run_id == run.id, AgentCommand.kind.not_in(coordinator.QUIET_COMMANDS)
            ),
            AgentCommand.created_at,
            limit,
            offset,
        )
        expires = retention.run_data_expires(run)
        result.update(
            plan_history=[
                {
                    "revision": p.revision,
                    "title": p.title,
                    "prd_text": p.prd_text,
                    "steps": p.steps,
                    "criteria": p.criteria,
                    "verify": p.verify,
                    "approval_status": p.approval_status,
                    "frozen_at": p.frozen_at,
                }
                for p in db.scalars(
                    select(AgentRunPlan).where(AgentRunPlan.run_id == run.id).order_by(AgentRunPlan.revision)
                )
            ],
            plan={
                "revision": plan.revision,
                "title": plan.title,
                "prd_text": plan.prd_text,
                "steps": task.steps if task else plan.steps,
                "criteria": plan.criteria,
                "verify": plan.verify,
                "required_children": plan.required_children,
                "proposals": plan.proposals,
                "approval_status": plan.approval_status,
            }
            if plan
            else None,
            attempts=[
                public_attempt(a)
                for a in db.scalars(
                    select(AgentAttempt)
                    .where(AgentAttempt.run_id == run.id, AgentAttempt.kind != "summary")
                    .order_by(AgentAttempt.created_at.desc())
                    .limit(40)
                )
            ],
            interviews=[
                agent_plan_public(i)
                for i in db.scalars(
                    select(AgentInterview).where(AgentInterview.run_id == run.id).order_by(AgentInterview.created_at)
                )
            ],
            history=run.history or [],
            # `role` is "assistant" (a final response; `prompt` carries the typed message for older hosts) or
            # "user" (the typed message itself, sent by the host as a `prompt` frame when the turn started).
            # `clipped`: cut here for display, fetchable whole; `truncated`: the host cut it, the rest was never stored.
            turns=[
                {
                    "id": t.id,
                    "seq": t.seq,
                    "role": t.role,
                    "text": t.text[:TURN_CLIP],
                    "clipped": len(t.text) > TURN_CLIP,
                    "truncated": t.truncated,
                    "generation": t.generation,
                    "at": t.created_at,
                    "prompt": t.prompt[:500],
                    "provider_turn_id": t.provider_turn_id,
                    "provider_session_id": t.provider_session_id,
                }
                for t in turns
            ],
            commands=[public_command(c) for c in commands],
            verify_options=sorted(agent_plan_verify_ids(db, run)),
            changes=changes_info(db, run, host, session),
            # {verify id: {ready, reason?}} from the host's hello (caps_version 2); empty for an older host.
            verify_readiness=run_verify_readiness(db, run),
            more={
                "turns": more_turns,
                "commands": more_commands,
                "offset": offset,
                "limit": limit,
                "remaining": {"turns": older_turns, "commands": older_commands},
            },
            # A settled run's turns and commands are deleted RUN_DATA after it ended (agent_retention.py).
            retention={"expires_at": expires, "expired": retention.run_data_expired(run)},
            questions=[
                public_question(q)
                for q in db.scalars(
                    select(AgentQuestion).where(AgentQuestion.run_id == run.id).order_by(AgentQuestion.created_at)
                )
            ],
        )
    return encode(result)


def public_run(db, run, *, detail=False, limit=DETAIL_PAGE, offset=0):
    return _public_run(db, run, detail=detail, limit=limit, offset=offset)


def public_runs(db, runs):
    """Serialize a list of runs using batched queries for Task, AgentHost, AgentSession, ExecutionTarget, latest
    AgentTurn, AgentAttempt, AgentCommand, and AgentRunPlan, matching public_run(db, run, detail=False)."""
    runs = list(runs)
    if not runs:
        return []
    prefetched = _batch_prefetch(db, runs)
    return [_public_run(db, run, prefetched=prefetched) for run in runs]


def list_runs(db, owner, *, task_id=None, active=False, limit=50, dismissed=True):
    """dismissed=False leaves out runs the owner dismissed from the remotea page."""
    query = select(AgentRun).where(AgentRun.owner_id == owner)
    if task_id:
        query = query.where(AgentRun.task_id == task_id)
    if not dismissed:
        query = query.where(AgentRun.dismissed_at.is_(None))
    if active:
        query = query.where(AgentRun.state.not_in(TERMINAL_RUN_STATES))
    runs = list(db.scalars(query.order_by(AgentRun.created_at.desc()).limit(limit)))
    return public_runs(db, runs)


def conversation(db, run, *, since_turns=None):
    """An open brainstorm or ideas session, for Dani: what the agent last said, whose move it is, and what to do.

    The conversation lives on the run, not in the chat or voice session: what the owner types on the run page and
    what they say to Dani are the same thread, so either can pick up where the other left off."""
    from . import run_brainstorm, run_ideas

    value = run_brainstorm.public(run)
    if not value or not value["open"]:
        return None
    waiting = run.state == "needs_you" and run.state_reason == run_brainstorm.REASON
    turn = db.scalar(
        select(AgentTurn)
        .where(AgentTurn.run_id == run.id, AgentTurn.generation == run.generation, AgentTurn.role == "assistant")
        .order_by(AgentTurn.created_at.desc())
        .limit(1)
    )
    said = (turn.text or "").strip() if turn is not None else ""
    last = next(
        (
            h
            for h in reversed(run.history or [])
            if h.get("event") == "sent" and not h.get("kind") and (h.get("actor") or {}).get("kind") == "human"
        ),
        None,
    )
    ideate = value["kind"] == "ideate"
    out = {
        "kind": value["kind"],
        "turns": value["turns"],
        "waiting_for_owner": waiting,
        "agent_said": said[-SAID_CHARS:] if waiting or since_turns is None else None,
        "agent_said_cut": len(said) > SAID_CHARS,
        # The owner's last reply, wherever they gave it (typed on the run page, in chat, or by voice).
        "owner_last_said": (last or {}).get("text"),
        "next": (IDEAS_NEXT if ideate else TALK_NEXT)
        if waiting
        else "The agent is still thinking. Tell the owner, and check again in a moment with control_status.",
    }
    if ideate:
        items = run_ideas.state(run).get("items") or []
        out["ideas"] = [
            {"number": n, "title": i["title"], "size": i.get("size"), "made_a_task": bool(i.get("task_id"))}
            for n, i in enumerate(items, 1)
        ]
    return out


def spoken_ago(at):
    if at is None:
        return ""
    seconds = max(0, (now() - at).total_seconds())
    if seconds < 90:
        return "just now"
    minutes = round(seconds / 60)
    if minutes < 60:
        return f"{minutes} min ago"
    hours = round(minutes / 60)
    return f"{hours} h ago" if hours < 36 else f"{round(hours / 24)} days ago"


def review_packet(db, run):
    """E-Q3: what a reviewer needs beside Approve, as control_status reads it out (the page's remotea-model
    reviewPacket builds the same from GET /runs/{id}): the frozen criteria with the latest verdict per criterion, the
    latest verification (exit code, sandboxed or not, workspace complete or not, age), the pull requests and branch
    state, open questions, and the judge's full reason. `text` is one sentence, e.g. "2 of 3 criteria met; tests
    passed 4 min ago in a sandbox; PR #12 open; 1 open question"."""
    plan = coordinator.frozen(db, run)
    attempts = list(
        db.scalars(
            select(AgentAttempt).where(AgentAttempt.run_id == run.id).order_by(AgentAttempt.created_at.desc()).limit(40)
        )
    )
    judge = next((a for a in attempts if a.kind == "judge" and a.status == "done"), None)
    verify = next((a for a in attempts if a.kind == "verify" and a.initiator != "host"), None)
    verdicts = {c.get("id"): c for c in ((judge.result or {}).get("criteria") or [])} if judge else {}
    status_word = {"met": "met", "not_met": "not met", "unclear": "unknown"}
    criteria = [
        {
            "id": c.get("id"),
            "text": c.get("text"),
            "status": status_word.get((verdicts.get(c.get("id")) or {}).get("status"), "unknown"),
        }
        for c in (plan.criteria if plan else []) or []
    ]
    met = sum(c["status"] == "met" for c in criteria)
    earlier = judge is not None and judge.plan_revision != run.plan_revision
    parts = [
        f"{met} of {len(criteria)} criteria met" + (" (judged against an earlier plan)" if earlier else "")
        if criteria
        else "no success criteria"
    ]
    tests = None
    if verify is None:
        parts.append(
            "tests not run yet"
            if (plan and (plan.verify or {}).get("verify_id"))
            else "no verify command, so no test result is recorded"
        )
    else:
        result = verify.result or {}
        word = {
            "passed": "tests passed",
            "failed": "tests failed"
            + (f" (exit {result['exit_code']})" if result.get("exit_code") is not None else ""),
            "stale": "tests stale (the code changed during the run)",
            "timed_out": "tests timed out",
            "running": "tests running",
        }.get(verify.status, f"tests {verify.status.replace('_', ' ')}")
        if str(result.get("category") or "").startswith("infra_"):
            # The check could not run (host setup): it says nothing about the code; name the fix instead.
            word = f"verification could not run ({result.get('action') or verify.status.replace('_', ' ')})"
        sandbox = {True: " in a sandbox", False: " outside a sandbox"}.get(result.get("isolated"), "")
        line = f"{word} {spoken_ago(verify.updated_at or verify.created_at)}{sandbox}".replace("  ", " ")
        if result.get("workspace_complete") is False:
            line += (
                " (workspace incomplete: "
                + "; ".join(result.get("workspace_reasons") or ["not fully read"])[:200]
                + ")"
            )
        if (verify.turn_seq, verify.plan_revision) != (run.turn_seq, run.plan_revision):
            line += " (for an earlier turn or plan)"
        parts.append(line)
        tests = {
            "verify_id": verify.verify_id,
            "status": verify.status,
            "exit_code": result.get("exit_code"),
            "isolated": result.get("isolated"),
            "isolation_reason": result.get("isolation_reason"),
            "workspace_complete": result.get("workspace_complete"),
            "workspace_reasons": result.get("workspace_reasons") or [],
            "at": verify.updated_at,
        }
    host = db.get(AgentHost, run.host_id) if run.host_id else None
    session = db.get(AgentSession, run.session_pk) if run.session_pk else None
    changes = changes_info(db, run, host, session)
    numbers = [m.group(1) for m in (PR_NUMBER.search(u) for u in changes["pr_urls"]) if m]
    if changes["pr_urls"]:
        label = ("PR #" + ", #".join(numbers)) if numbers else ("a PR" if len(changes["pr_urls"]) == 1 else "PRs")
        parts.append(f"{label} {'merged' if changes.get('merged') else 'open'}")
    else:
        pending = [f"{changes[k]} {k}" for k in ("unpushed", "uncommitted") if changes.get(k)]
        parts.append("no PR recorded" + (f" ({', '.join(pending)} on {run.branch})" if pending else ""))
    interview = coordinator.open_interview(db, run)
    open_count = len(coordinator.open_questions(db, run)) + (len(interview.questions or []) if interview else 0)
    parts.append(f"{open_count} open question{'s' if open_count != 1 else ''}" if open_count else "no open questions")
    verdict = (judge.result or {}) if judge else {}
    return {
        "text": "; ".join(parts),
        "criteria": criteria,
        "criteria_met": met,
        "criteria_total": len(criteria),
        "judged_earlier_plan": earlier,
        "tests": tests,
        "pull_requests": changes["pr_urls"],
        "branch": run.branch,
        "open_questions": open_count,
        "reason": "\n\n".join(t for t in (verdict.get("summary"), verdict.get("gap")) if t)[:4000],
    }


def judge_summary(db, run):
    """The last judge verdict on a run (summary and any gap), for Dani to read out before an approval."""
    verdict = db.scalar(
        select(AgentAttempt)
        .where(AgentAttempt.run_id == run.id, AgentAttempt.kind == "judge", AgentAttempt.status == "done")
        .order_by(AgentAttempt.created_at.desc())
        .limit(1)
    )
    result = (verdict.result or {}) if verdict is not None else {}
    return {
        "verdict": result.get("verdict"),
        "summary": (result.get("summary") or "")[:2000],
        "gap": (result.get("gap") or "")[:2000],
        "criteria": result.get("criteria") or [],
    }


def spoken_run(db, run):
    """A compact run for voice: what it is doing, what it waits for, and the ids to answer with."""
    from .agent_plan import public_interview

    control = _control()
    item = control.public_run(db, run)
    questions = [
        {
            "question_id": q.id,
            "remote_answerable": q.remote_answerable,
            "status": q.status,
            "items": [
                {
                    "item_id": i.get("id"),
                    "text": i.get("text"),
                    "multi": bool(i.get("multi")),
                    "choices": [{"id": c.get("id"), "label": c.get("label")} for c in i.get("choices") or []],
                }
                for i in q.items or []
            ],
        }
        for q in coordinator.open_questions(db, run)
    ]
    interview = coordinator.open_interview(db, run)
    linear = (run.sync_state or {}).get("linear") or {}
    spoken = {
        "run_id": run.id,
        "task": item["task"],
        "state": run.state,
        "why": item["reason_text"],
        # What the agent is doing now in one line, as of summary_at; say it as "the agent is …".
        "doing": run.summary or None,
        "doing_as_of": run.summary_at if run.summary else None,
        "turns": f"{run.turn_count}/{run.turn_cap}" if run.turn_cap else str(run.turn_count),
        "tool": run.tool,
        "branch": run.branch,
        "host_connected": (item["host"] or {}).get("connected"),
        "since": item["state_since"],
        "questions": questions,
        "interview": {k: v for k, v in public_interview(interview).items() if k in ("id", "questions")}
        if interview
        else None,
        "linear": {k: (v or {}).get("status") for k, v in linear.items()} or None,
    }
    talk = conversation(db, run)
    if talk is not None:
        spoken["conversation"] = talk
    if run.state == "needs_you" and run.state_reason == "verify_infra":
        # Not a failing test: the verification could not run, and the owner fixes the host.
        spoken["why"] = "host setup problem: " + (item["reason_detail"] or "the verification could not run on the host")
    if run.state == "needs_you" and run.state_reason == "plan_review":
        plan = coordinator.frozen(db, run)
        if plan is not None and plan.proposals:
            # What the agent wants to change, with the ids control_plan_review decides on (criteria ids; verify and
            # completion_policy are accept/keep flags).
            spoken["plan_review"] = {
                "plan_revision": plan.revision,
                "proposals": plan.proposals,
                "next": "Read each proposal to the owner; then call control_plan_review with "
                "their accept/keep decision per criterion id (text for their own "
                "wording), and verify / completion_policy when proposed.",
            }
    if run.state == "needs_you" and run.state_reason == "plan_approval":
        plan = coordinator.frozen(db, run)
        spoken["plan_approval"] = {
            "plan_revision": run.plan_revision,
            "plan_round": run.plan_round,
            "title": plan.title if plan else "",
            "criteria": plan.criteria if plan else [],
            "reviews": [
                {k: r[k] for k in ("round", "verdict", "counts", "summary")}
                for r in coordinator.public_reviews(db, run)
            ],
            "next": "Read the plan's title, criteria and each review's verdict to the owner; then "
            "call control_plan_review with action approve, or revise with their note.",
        }
    if run.roles:
        spoken["actor"] = coordinator.current_actor(db, run)
    if run.state == "awaiting_approval":
        packet = review_packet(db, run)
        spoken["awaiting_approval"] = {
            **control.judge_summary(db, run),
            "review_packet": packet,
            "next": "Read the review packet's text (and the judge's summary) to the owner, "
            f"naming the run ({control.recipient(db, run)['label']}). Approving is the owner's "
            "decision, not something verification established: control_approve "
            "completes the task on their say-so; control_message sends changes back "
            "instead.",
        }
    elif run.state == "needs_you" and run.state_reason not in ("plan_review", "plan_approval", "brainstorm"):
        spoken["review_packet"] = review_packet(db, run)
    # How old each fact is (E-S6): say it before a decision ("verify passed 3 min ago …; host seen 5 s ago").
    spoken["freshness"] = freshness_text(item)
    return spoken


def status(db, owner, args):
    """control_status: active runs (or one), with open questions; recently settled runs in brief."""
    control = _control()
    if not control.agent_link.enabled(db, owner):
        return {"enabled": False, "message": "remotea is off; turn it on in Settings to run agents."}
    runs = []
    if args.get("run_id") or args.get("task_id") or args.get("task"):
        from .agent_control_schema import Target

        target = Target.model_validate({k: args[k] for k in ("run_id", "task_id", "task") if args.get(k)})
        if target.run_id:
            runs = [coordinator.load(db, owner, target.run_id, lock=False)]
        else:
            task_id = target.task_id or control.task_by_name(db, owner, target.task)
            runs = list(
                db.scalars(
                    select(AgentRun)
                    .where(AgentRun.owner_id == owner, AgentRun.task_id == task_id)
                    .order_by(AgentRun.created_at.desc())
                    .limit(1)
                )
            )
    else:
        runs = list(
            db.scalars(
                select(AgentRun)
                .where(AgentRun.owner_id == owner, AgentRun.state.not_in(TERMINAL_RUN_STATES))
                .order_by(AgentRun.created_at.desc())
                .limit(10)
            )
        )
    recent = list(
        db.scalars(
            select(AgentRun)
            .where(
                AgentRun.owner_id == owner,
                AgentRun.state.in_(TERMINAL_RUN_STATES),
                AgentRun.finished_at >= now() - timedelta(hours=24),
            )
            .order_by(AgentRun.finished_at.desc())
            .limit(5)
        )
    )
    hosts = []
    for h in db.scalars(select(AgentHost).where(AgentHost.owner_id == owner)):
        degraded = control.agent_link.build_identity(h)["degraded_reason"]
        # A degraded journal refuses starts, messages and stops until it clears; Dani should say so.
        check = control.agent_link.doctor_line(h)
        hosts.append(
            {
                "name": h.name,
                "connected": control.agent_link.connected(h),
                "last_seen_at": h.last_seen_at,
                **({"degraded_reason": degraded, "warning": f"Host journal degraded: {degraded}"} if degraded else {}),
                # The host's own self-check (remotea doctor), when it found problems.
                **({"self_check": check} if check else {}),
            }
        )
    # One line per unready host or target with its first fix (the setup page's wording): why a run cannot start.
    setup = control.setup_report(db, owner)["lines"]
    recent_task_ids = {r.task_id for r in recent if r.task_id and r not in runs}
    recent_tasks = (
        {t.id: t for t in db.scalars(select(Task).where(Task.id.in_(recent_task_ids)))}
        if recent_task_ids
        else {}
    )
    return encode(
        {
            "enabled": True,
            "hosts": hosts,
            "runs": [spoken_run(db, r) for r in runs],
            **({"setup": setup, "setup_hint": SETUP_HINT} if setup else {}),
            "pending": control.spoken_pending(db, owner),
            "recently_finished": [
                {
                    "run_id": r.id,
                    "task": (recent_tasks[r.task_id].title if r.task_id in recent_tasks else ""),
                    "state": r.state,
                    "finished_at": r.finished_at,
                }
                for r in recent
                if r not in runs
            ],
        }
    )
