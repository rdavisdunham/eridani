"""Run, interview, question, swarm, control, pending, decision, ideas, learnings, and draft sub-router."""

import json
import time
from typing import Annotated
from uuid import UUID

from fastapi import APIRouter, Depends, Query
from pydantic import BaseModel, ConfigDict, Field
from sqlalchemy import select

from . import agent_control as control
from . import agent_plan, run_merge, swarm
from . import agent_receipts as receipts
from . import agent_retention as retention
from . import run_coordinator as coordinator
from .agent_automation import ResumeInput as AutomationResumeInput
from .agent_decisions import PauseInput, RespondInput
from .auth import Identity, authenticate
from .db import session_scope
from .domain import DomainError, advisory
from .models import OwnerSettings
from .remotea_host_routes import gated, owner_only, set_enabled
from .session_models import AgentPendingControl, AgentQuestion, AgentRun, AgentTurn

User = Annotated[Identity, Depends(authenticate)]


class ConfirmInput(BaseModel):
    model_config = ConfigDict(extra="forbid")
    # The card's target picker: where a start that answered NEEDS_TARGET should run (owner-checked).
    execution_target_id: str | None = Field(default=None, max_length=36)


class DraftInput(BaseModel):
    model_config = ConfigDict(extra="forbid")
    value: dict | list | str | None
    expected_revision: int | None = Field(default=None, ge=0)


def actor_for(user):
    from .agent_actor import Actor

    return Actor("human")


def writable(db, user):
    gated(db, user)


def runs(
    user: User,
    task_id: UUID | None = None,
    active: bool = False,
    limit: int = Query(50, ge=1, le=100),
    dismissed: bool = True,
):
    # Inspection and stop stay available after remotea is turned off, for runs that have not settled.
    # dismissed=false (the remotea page) leaves out runs the owner dismissed there.
    with session_scope() as db:
        owner_only(db, user)
        return {
            "items": control.list_runs(
                db, user.owner_id, task_id=str(task_id) if task_id else None, active=active, limit=limit, dismissed=dismissed
            )
        }


def new_session(body: control.SessionInput, user: User):
    with session_scope() as db:
        writable(db, user)
        return receipts.once(
            db,
            user.owner_id,
            body.execution_target_id or "",
            "session",
            body,
            lambda: control.start_session(db, user.owner_id, user.account_id, body, actor=actor_for(user)),
        )


def dismiss(identity: UUID, body: control.DismissInput, user: User):
    with session_scope() as db:
        owner_only(db, user)
        return receipts.once(
            db,
            user.owner_id,
            str(identity),
            "dismiss",
            body,
            lambda: control.dismiss_run(db, user.owner_id, str(identity), body, actor=actor_for(user)),
        )


def restart(identity: UUID, body: control.RestartInput, user: User):
    """Restart run (run_restart.py): continue a finished run as a new run linked to it, in `plan` or `pilot` mode.
    Answers the new run's detail. 409 RUN_ACTIVE (data.run_id) while another run works on the task, otherwise 409
    RESTART_UNAVAILABLE with data.reason."""
    from . import run_restart

    with session_scope() as db:
        writable(db, user)
        return receipts.once(
            db,
            user.owner_id,
            str(identity),
            "restart",
            body,
            lambda: run_restart.restart(
                db, user.owner_id, user.account_id, str(identity), body, actor=actor_for(user)
            ),
        )


def start(body: control.StartInput, user: User):
    with session_scope() as db:
        writable(db, user)
        return receipts.once(
            db,
            user.owner_id,
            body.task_id,
            "start",
            body,
            lambda: control.start_run(db, user.owner_id, user.account_id, body, actor=actor_for(user)),
        )


def task_readiness(task_id: UUID, user: User):
    """The task's route (auto, direction, plan_review, human), who chose it and what the readiness pass found."""
    from . import readiness

    with session_scope() as db:
        gated(db, user)
        return readiness.read(db, user.owner_id, str(task_id))


def task_readiness_again(task_id: UUID, user: User):
    """Run the readiness pass on this task again. A route the owner chose is kept."""
    from . import readiness

    with session_scope() as db:
        writable(db, user)
        return readiness.recheck(db, user.owner_id, str(task_id))


def preflight(
    task_id: UUID,
    user: User,
    harness: str = Query("claude", max_length=20),
    execution_target_id: UUID | None = None,
    reviewer_harness: str | None = Query(None, max_length=20),
    worker_harness: str | None = Query(None, max_length=20),
):
    """What Run would do on this task: where it runs (or the picker's choices), the run already on it, whether the
    agent interviews first, which harnesses the server can start, and (`roles`) whether the host can spawn hyperplan
    roles; `reviewer_harness` / `worker_harness` add their availability problems. Read-only; the Run dialog shows it."""
    with session_scope() as db:
        gated(db, user)
        return control.preflight(
            db,
            user.owner_id,
            str(task_id),
            harness,
            str(execution_target_id) if execution_target_id else None,
            reviewer_harness=reviewer_harness,
            worker_harness=worker_harness,
        )


def run_detail(
    identity: UUID,
    user: User,
    limit: int = Query(control.DETAIL_PAGE, ge=1, le=200),
    offset: int = Query(0, ge=0, le=100_000),
):
    with session_scope() as db:
        # Like the list, detail stays readable after remotea is turned off; only the owner reads it.
        owner_only(db, user)
        run = coordinator.load(db, user.owner_id, str(identity), lock=False)
        return control.public_run(db, run, detail=True, limit=limit, offset=offset)


def run_turn(identity: UUID, turn_id: UUID, user: User):
    """One turn's whole text: detail clips each turn at agent_control.TURN_CLIP (`clipped`), and the drawer's
    "Full response" fetches the rest here. Gated like detail (owner only, readable after remotea is turned off)."""
    with session_scope() as db:
        owner_only(db, user)
        run = coordinator.load(db, user.owner_id, str(identity), lock=False)
        turn = db.scalar(control.run_turns(run).where(AgentTurn.id == str(turn_id)))
        if turn is None:
            if retention.run_data_expired(run):
                raise DomainError(
                    "TURN_EXPIRED",
                    f"This response was deleted: a finished run's turns are kept {retention.RUN_DATA.days} days.",
                    404,
                )
            raise DomainError("NOT_FOUND", "That response is not part of this run.", 404)
        return {"id": turn.id, "seq": turn.seq, "text": turn.text, "truncated": turn.truncated}


def message(identity: UUID, body: control.MessageInput, user: User):
    with session_scope() as db:
        writable(db, user)
        return receipts.once(
            db,
            user.owner_id,
            str(identity),
            "message",
            body,
            lambda: control.send_message(db, user.owner_id, str(identity), body, actor=actor_for(user)),
        )


def stop(identity: UUID, body: control.StopInput, user: User):
    # Stop stays available while remotea is being turned off: recovery controls outlive admission.
    with session_scope() as db:
        owner_only(db, user)
        return receipts.once(
            db,
            user.owner_id,
            str(identity),
            "stop",
            body,
            lambda: control.stop_run(db, user.owner_id, str(identity), body, actor=actor_for(user)),
        )


def close_unconfirmed_stop(identity: UUID, body: control.BrainstormPlanInput, user: User):
    """Close a stopping run whose computer is offline and never confirmed the stop (owner only; like stop, it works
    while remotea is being turned off)."""
    with session_scope() as db:
        owner_only(db, user)
        return receipts.once(
            db,
            user.owner_id,
            str(identity),
            "stop_close",
            body,
            lambda: control.close_unconfirmed_stop(db, user.owner_id, str(identity), body, actor=actor_for(user)),
        )


def focus(identity: UUID, user: User):
    """Open the run's terminal in remotea: ask the host's desktop app(s) to bring the run's tab to the front
    (`terminal.focus`). Waits a few seconds for the host's answer. `{sent: true}` when an app was told, otherwise
    `{sent: false, reason}`: `no_desktop` (no desktop app connected to the host), `host_offline`, `no_surface` (the
    run has no terminal, or it is gone), `host_too_old` (the host does not offer it), `no_answer` (the host did
    not answer in time) or `failed`. The page then shows where the terminal is. Changes nothing on the run and
    stores no receipt: a repeat only raises the tab again."""
    with session_scope() as db:
        writable(db, user)
        op_id, reason = control.focus_terminal(db, user.owner_id, str(identity))
    if op_id is None:
        return {"sent": False, "reason": reason}
    deadline = time.monotonic() + control.FOCUS_WAIT_SECONDS
    while True:
        with session_scope() as db:
            result = control.focus_result(db, user.owner_id, op_id)
        if result is not None:
            return result
        if time.monotonic() >= deadline:
            with session_scope() as db:
                control.give_up_focus(db, user.owner_id, op_id)
                result = control.focus_result(db, user.owner_id, op_id)
            return result if result is not None and result.get("sent") else {"sent": False, "reason": "no_answer"}
        time.sleep(control.FOCUS_POLL_SECONDS)


def approve(identity: UUID, body: control.ApproveInput, user: User):
    with session_scope() as db:
        writable(db, user)
        return receipts.once(
            db,
            user.owner_id,
            str(identity),
            "approve",
            body,
            lambda: control.approve(db, user.owner_id, str(identity), body, actor=actor_for(user)),
        )


def merge(identity: UUID, body: control.MergeInput, user: User):
    with session_scope() as db:
        writable(db, user)
        return receipts.once(
            db,
            user.owner_id,
            str(identity),
            "merge",
            body,
            lambda: run_merge.merge(db, user.owner_id, str(identity), body, actor=actor_for(user)),
        )


def update_branch(identity: UUID, body: control.MergeInput, user: User):
    with session_scope() as db:
        writable(db, user)
        return receipts.once(
            db,
            user.owner_id,
            str(identity),
            "update_branch",
            body,
            lambda: run_merge.update_branch(db, user.owner_id, str(identity), body, actor=actor_for(user)),
        )


def run_auto_merge(identity: UUID, body: control.AutoMergeInput, user: User):
    with session_scope() as db:
        writable(db, user)
        return run_merge.set_auto(db, user.owner_id, str(identity), body, actor=actor_for(user))


def ci_refresh(identity: UUID, user: User):
    with session_scope() as db:
        writable(db, user)
        return run_merge.refresh(db, user.owner_id, str(identity))


def replan(identity: UUID, body: control.ReplanInput, user: User):
    with session_scope() as db:
        writable(db, user)
        return receipts.once(
            db,
            user.owner_id,
            str(identity),
            "replan",
            body,
            lambda: control.replan(db, user.owner_id, str(identity), body, actor=actor_for(user)),
        )


def verify(identity: UUID, user: User, body: control.VerifyNowInput | None = None):
    with session_scope() as db:
        writable(db, user)
        return control.verify_now(db, user.owner_id, str(identity), body, actor=actor_for(user))


def verify_config(identity: UUID, body: agent_plan.SetVerifyInput, user: User):
    """Set the plan's verify command mid-run (a new plan revision; the next turn is verified)."""
    with session_scope() as db:
        writable(db, user)
        return receipts.once(
            db,
            user.owner_id,
            str(identity),
            "verify_config",
            body,
            lambda: agent_plan.set_verify(db, user.owner_id, str(identity), body, actor=actor_for(user)),
        )


def criteria(identity: UUID, body: agent_plan.SetCriteriaInput, user: User):
    """Edit criteria on a parked run (needs_you, awaiting_approval): a human edit frozen as the next plan revision."""
    with session_scope() as db:
        writable(db, user)
        return receipts.once(
            db,
            user.owner_id,
            str(identity),
            "criteria",
            body,
            lambda: agent_plan.set_criteria(db, user.owner_id, str(identity), body, actor=actor_for(user)),
        )


def judge_again(identity: UUID, body: control.JudgeAgainInput, user: User):
    """Judge again: verify and judge the last turn against the plan as frozen now."""
    with session_scope() as db:
        writable(db, user)
        return receipts.once(
            db,
            user.owner_id,
            str(identity),
            "judge",
            body,
            lambda: control.judge_again(db, user.owner_id, str(identity), body, actor=actor_for(user)),
        )


def freestyle(identity: UUID, body: control.FreestyleInput, user: User):
    """Talk to the agent directly: turns are recorded but not verified, judged or capped while this is on."""
    with session_scope() as db:
        writable(db, user)
        return receipts.once(
            db,
            user.owner_id,
            str(identity),
            "freestyle",
            body,
            lambda: control.set_freestyle(db, user.owner_id, str(identity), body, actor=actor_for(user)),
        )


def new_ideas(body: dict, user: User):
    """Start an ideas session: ideas for a repository before any task exists (run_ideas.start)."""
    from pydantic import ValidationError

    from . import run_ideas

    try:
        value = run_ideas.IdeasInput.model_validate(body)
    except ValidationError:
        raise DomainError("INVALID_ARGUMENT", "Say what you want ideas for and choose a repository.") from None
    with session_scope() as db:
        writable(db, user)
        return run_ideas.start(db, user.owner_id, user.account_id, value, actor=actor_for(user))


def ideas_to_tasks(identity: UUID, body: dict, user: User):
    """Make a task from each chosen idea of an ideas session (run_ideas.make_tasks)."""
    from pydantic import ValidationError

    from . import run_ideas

    try:
        value = run_ideas.MakeTasksInput.model_validate(body)
    except ValidationError:
        raise DomainError("INVALID_ARGUMENT", "Choose at least one idea.") from None
    with session_scope() as db:
        writable(db, user)
        return run_ideas.make_tasks(db, user.owner_id, str(identity), value, actor=actor_for(user))


def learnings(user: User, target_id: UUID | None = None):
    """Compound: what finished runs wrote down, per repository (run_learnings.py)."""
    from . import run_learnings

    with session_scope() as db:
        gated(db, user)
        return run_learnings.listing(db, user.owner_id, str(target_id) if target_id else None)


def remove_learning(learning_id: UUID, user: User):
    """Stop giving this entry to later runs. The row stays, marked removed."""
    from . import run_learnings

    with session_scope() as db:
        writable(db, user)
        return run_learnings.remove(db, user.owner_id, str(learning_id))


def brainstorm_plan(identity: UUID, body: control.BrainstormPlanInput, user: User):
    """"Plan it": end a run's opening conversation and ask the agent for the plan (run_brainstorm.plan_it)."""
    from . import run_brainstorm

    with session_scope() as db:
        writable(db, user)

        def act():
            run = coordinator.load(db, user.owner_id, str(identity))
            coordinator.check_revision(run, body.expected_revision)
            run_brainstorm.plan_it(db, run, actor=actor_for(user))
            return control.public_run(db, run, detail=True)

        return receipts.once(db, user.owner_id, str(identity), "brainstorm_plan", body, act)


def plan_review(identity: UUID, body: agent_plan.PlanReviewInput, user: User):
    with session_scope() as db:
        writable(db, user)
        return receipts.once(
            db,
            user.owner_id,
            str(identity),
            "plan_review",
            body,
            lambda: agent_plan.review_plan(db, user.owner_id, str(identity), body, actor=actor_for(user)),
        )


def redact_run(identity: UUID, user: User):
    """Delete one settled run's content now (agent_retention.redact_now); the skeleton stays. Like stop, it
    works after remotea is turned off; only the owner may call it."""
    with session_scope() as db:
        owner_only(db, user)
        counts = retention.redact_now(db, user.owner_id, str(identity), actor=actor_for(user).record())
        run = coordinator.load(db, user.owner_id, str(identity), lock=False)
        return {"redacted": counts, "run": control.public_run(db, run, detail=True)}


def interview_answers(identity: UUID, body: agent_plan.InterviewAnswers, user: User):
    with session_scope() as db:
        writable(db, user)
        return receipts.once(
            db,
            user.owner_id,
            str(identity),
            "interview",
            body,
            lambda: agent_plan.answer_interview(db, user.owner_id, str(identity), body, actor=actor_for(user)),
        )


def answer(identity: UUID, body: control.AnswerInput, user: User):
    with session_scope() as db:
        writable(db, user)
        return receipts.once(
            db,
            user.owner_id,
            str(identity),
            "answer",
            body,
            lambda: control.answer_question(db, user.owner_id, str(identity), body, actor=actor_for(user)),
        )


def pending(user: User):
    """control_start / control_message Dani proposed, waiting for the owner's tap."""
    with session_scope() as db:
        gated(db, user)
        return {"items": control.pending_list(db, user.owner_id)}


def confirm_pending(identity: UUID, user: User, body: ConfirmInput | None = None):
    with session_scope() as db:
        writable(db, user)
        return control.decide(
            db,
            user.owner_id,
            str(identity),
            confirm=True,
            via="app",
            actor=actor_for(user),
            execution_target_id=body.execution_target_id if body else None,
        )


def decline_pending(identity: UUID, user: User):
    with session_scope() as db:
        writable(db, user)
        return control.decide(db, user.owner_id, str(identity), confirm=False, via="app", actor=actor_for(user))


def swarms(user: User, active: bool = False, limit: int = Query(20, ge=1, le=50)):
    # Readable after remotea is turned off, like runs.
    with session_scope() as db:
        owner_only(db, user)
        return {"items": swarm.list_swarms(db, user.owner_id, active=active, limit=limit)}


def create_swarm(body: swarm.CreateInput, user: User):
    """Play on a project: plan its open tasks into batches. Starts nothing; an open plan for the project comes back
    as it is unless `fresh`."""
    return swarm.create(session_scope, user.owner_id, user.account_id, body, check=lambda db: writable(db, user))


def swarm_detail(identity: UUID, user: User):
    with session_scope() as db:
        owner_only(db, user)
        return swarm.public(db, swarm.load(db, user.owner_id, str(identity), lock=False))


def edit_swarm(identity: UUID, body: swarm.EditInput, user: User):
    with session_scope() as db:
        writable(db, user)
        return swarm.edit(db, user.owner_id, str(identity), body)


def start_swarm(identity: UUID, body: swarm.StartInput, user: User):
    with session_scope() as db:
        writable(db, user)
        return swarm.start(db, user.owner_id, str(identity), body, actor=actor_for(user))


def cancel_swarm(identity: UUID, body: swarm.CancelInput, user: User):
    # Like stop, cancel stays available after remotea is turned off: it only keeps later batches from starting.
    with session_scope() as db:
        owner_only(db, user)
        return swarm.cancel(db, user.owner_id, str(identity), body)


def action_receipt(action_id: UUID, user: User):
    with session_scope() as db:
        owner_only(db, user)
        return receipts.lookup(db, user.owner_id, str(action_id))


def decisions(user: User, run_id: UUID | None = None):
    from . import agent_decisions

    with session_scope() as db:
        owner_only(db, user)
        if run_id:
            runs_list = [coordinator.load(db, user.owner_id, str(run_id), lock=False)]
        else:
            runs_list = db.scalars(
                select(AgentRun).where(AgentRun.owner_id == user.owner_id, AgentRun.state.not_in(coordinator.TERMINAL))
            )
        result = [d for run in runs_list for d in agent_decisions.for_run(db, run)]
        if not run_id:
            for cls, kind, statuses in (
                (AgentPendingControl, "control", ("pending",)),
                (AgentQuestion, "question", ("open", "submitted")),
            ):
                result.extend(
                    agent_decisions.present(db, row, kind)
                    for row in db.scalars(
                        select(cls).where(cls.owner_id == user.owner_id, cls.run_id.is_(None), cls.status.in_(statuses))
                    )
                )
        return {"decisions": result}


def respond_decision(identity: str, body: RespondInput, user: User):
    from . import agent_decisions

    with session_scope() as db:
        writable(db, user)
        return agent_decisions.respond(db, user.owner_id, identity, body, actor=actor_for(user))


def retry_planning(identity: UUID, body: PauseInput, user: User):
    from . import agent_planning_recovery

    with session_scope() as db:
        writable(db, user)

        def apply():
            run = coordinator.load(db, user.owner_id, str(identity))
            coordinator.check_revision(run, body.expected_revision)
            agent_planning_recovery.retry(db, run, actor=actor_for(user))
            return control.public_run(db, run, detail=True)

        return receipts.once(db, user.owner_id, str(identity), "retry_planning", body, apply)


def reopen_run(identity: UUID, body: PauseInput, user: User):
    """Reopen terminal: ask the host to resume the run's exited worker in place (`run.reopen`, run_reopen.py)."""
    from . import run_reopen

    with session_scope() as db:
        writable(db, user)
        return receipts.once(
            db,
            user.owner_id,
            str(identity),
            "reopen",
            body,
            lambda: run_reopen.reopen(db, user.owner_id, str(identity), body, actor=actor_for(user)),
        )


def pause_run(identity: UUID, body: PauseInput, user: User):
    from . import agent_decisions

    with session_scope() as db:
        writable(db, user)
        return receipts.once(
            db,
            user.owner_id,
            str(identity),
            "pause",
            body,
            lambda: agent_decisions.set_paused(db, user.owner_id, str(identity), body, True, actor=actor_for(user)),
        )


def resume_run(identity: UUID, body: PauseInput, user: User):
    from . import agent_decisions

    with session_scope() as db:
        writable(db, user)
        return receipts.once(
            db,
            user.owner_id,
            str(identity),
            "resume",
            body,
            lambda: agent_decisions.set_paused(db, user.owner_id, str(identity), body, False, actor=actor_for(user)),
        )


def resume_automation(identity: UUID, body: AutomationResumeInput, user: User):
    from . import agent_automation

    with session_scope() as db:
        writable(db, user)
        return receipts.once(
            db,
            user.owner_id,
            str(identity),
            "automation_resume",
            body,
            lambda: agent_automation.resume(db, user.owner_id, str(identity), body, actor=actor_for(user)),
        )


def cancel_run(identity: UUID, body: control.StopInput, user: User):
    with session_scope() as db:
        writable(db, user)
        return receipts.once(
            db,
            user.owner_id,
            str(identity),
            "cancel",
            body,
            lambda: control.stop_run(db, user.owner_id, str(identity), body, actor=actor_for(user)),
        )


def draft(key: str, user: User):
    with session_scope() as db:
        owner_only(db, user)
        row = db.get(OwnerSettings, user.owner_id)
        return ((row.values if row else {}).get("remotea_drafts") or {}).get(key, {"value": None, "revision": 0})


def save_draft(key: str, body: DraftInput, user: User):
    if len(json.dumps(body.value).encode()) > 131072:
        raise DomainError("INVALID_ARGUMENT", "Draft is too large.")
    if len(key) > 200:
        raise DomainError("INVALID_ARGUMENT", "Draft key is too long.")
    with session_scope() as db:
        writable(db, user)
        advisory(db, f"budget:{user.owner_id}")
        owner_only(db, user)
        row = db.get(OwnerSettings, user.owner_id)
        drafts = dict((row.values if row else {}).get("remotea_drafts") or {})
        revision = drafts.get(key, {}).get("revision", 0)
        if body.expected_revision is not None and body.expected_revision != revision:
            raise DomainError("REVISION_CONFLICT", "The draft was changed on another device.", 409)
        drafts[key] = {"value": body.value, "revision": revision + 1}
        if len(drafts) > 500:
            raise DomainError("INVALID_ARGUMENT", "Clear an old draft before saving another.")
        set_enabled(db, user.owner_id, drafts, "remotea_drafts")
        return drafts[key]


RUN_ROUTE_SPECS = (
    ("/runs", ["GET"], runs),
    ("/sessions/new", ["POST"], new_session),
    ("/runs/{identity}/dismiss", ["POST"], dismiss),
    ("/runs/{identity}/restart", ["POST"], restart),
    ("/runs", ["POST"], start),
    ("/tasks/{task_id}/readiness", ["GET"], task_readiness),
    ("/tasks/{task_id}/readiness", ["POST"], task_readiness_again),
    ("/runs/preflight", ["GET"], preflight),
    ("/runs/{identity}", ["GET"], run_detail),
    ("/runs/{identity}/turns/{turn_id}", ["GET"], run_turn),
    ("/runs/{identity}/message", ["POST"], message),
    ("/runs/{identity}/stop", ["POST"], stop),
    ("/runs/{identity}/stop/close", ["POST"], close_unconfirmed_stop),
    ("/runs/{identity}/focus", ["POST"], focus),
    ("/runs/{identity}/approve", ["POST"], approve),
    ("/runs/{identity}/merge", ["POST"], merge),
    ("/runs/{identity}/update-branch", ["POST"], update_branch),
    ("/runs/{identity}/auto-merge", ["POST"], run_auto_merge),
    ("/runs/{identity}/ci/refresh", ["POST"], ci_refresh),
    ("/runs/{identity}/replan", ["POST"], replan),
    ("/runs/{identity}/verify", ["POST"], verify),
    ("/runs/{identity}/verify-config", ["POST"], verify_config),
    ("/runs/{identity}/criteria", ["POST"], criteria),
    ("/runs/{identity}/judge", ["POST"], judge_again),
    ("/runs/{identity}/freestyle", ["POST"], freestyle),
    ("/ideas", ["POST"], new_ideas),
    ("/runs/{identity}/ideas/tasks", ["POST"], ideas_to_tasks),
    ("/learnings", ["GET"], learnings),
    ("/learnings/{learning_id}/remove", ["POST"], remove_learning),
    ("/runs/{identity}/brainstorm/plan", ["POST"], brainstorm_plan),
    ("/runs/{identity}/plan-review", ["POST"], plan_review),
    ("/runs/{identity}/redact", ["POST"], redact_run),
    ("/interviews/{identity}/answers", ["POST"], interview_answers),
    ("/questions/{identity}/answer", ["POST"], answer),
    ("/pending", ["GET"], pending),
    ("/pending/{identity}/confirm", ["POST"], confirm_pending),
    ("/pending/{identity}/decline", ["POST"], decline_pending),
    ("/swarms", ["GET"], swarms),
    ("/swarms", ["POST"], create_swarm),
    ("/swarms/{identity}", ["GET"], swarm_detail),
    ("/swarms/{identity}/edit", ["POST"], edit_swarm),
    ("/swarms/{identity}/start", ["POST"], start_swarm),
    ("/swarms/{identity}/cancel", ["POST"], cancel_swarm),
    ("/actions/{action_id}", ["GET"], action_receipt),
    ("/decisions", ["GET"], decisions),
    ("/decisions/{identity}/respond", ["POST"], respond_decision),
    ("/runs/{identity}/retry-planning", ["POST"], retry_planning),
    ("/runs/{identity}/reopen", ["POST"], reopen_run),
    ("/runs/{identity}/pause", ["POST"], pause_run),
    ("/runs/{identity}/resume", ["POST"], resume_run),
    ("/runs/{identity}/automation/resume", ["POST"], resume_automation),
    ("/runs/{identity}/cancel", ["POST"], cancel_run),
    ("/drafts/{key}", ["GET"], draft),
    ("/drafts/{key}", ["PUT"], save_draft),
)

router = APIRouter()
for _path, _methods, _endpoint in RUN_ROUTE_SPECS:
    router.add_api_route(_path, _endpoint, methods=_methods)
