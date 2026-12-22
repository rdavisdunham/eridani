"""Browser routes for the remotea page and its Settings toggle (off by default).

Enable, disable and status work in either state; every other /api/v1/remotea route answers
403 REMOTEA_DISABLED until the owner turns remotea on.

Route implementations live in `remotea_host_routes.py` and `remotea_run_routes.py`; this module keeps
the thin `@router.<method>` bindings so `scripts.app_eval.inventory` continues to map every
`/api/v1/remotea/*` surface cleanly against `evals/app/surface-inventory.json`.
"""

from typing import Annotated
from uuid import UUID

from fastapi import APIRouter, Path, Query

from . import agent_control as control
from . import agent_plan, swarm, target_setup
from . import remotea_host_routes as host_routes
from . import remotea_run_routes as run_routes
from .agent_automation import ResumeInput as AutomationResumeInput
from .agent_decisions import PauseInput, RespondInput
from .remotea_host_routes import (  # noqa: F401
    KEY_DAYS,
    KEY_NAME,
    KEY_SCOPES,
    MCP_KEY_NAME,
    MCP_KEY_SCOPES,
    RECENT_EXIT_HOURS,
    SETUP_CODE_PREFIX,
    SETUP_COMMAND,
    AutoCompleteInput,
    EnableInput,
    MigrationSettings,
    PlannerModelInput,
    RetentionInput,
    RolePreferences,
    RouteLabelsInput,
    SetupCodeInput,
    User,
    active_key,
    active_keys,
    gated,
    last_turns,
    link_url,
    mint,
    owner_only,
    public_turn,
    revoke,
    session_origin,
    session_runs,
    set_enabled,
    setup_code,
    state,
)
from .remotea_run_routes import (  # noqa: F401
    ConfirmInput,
    DraftInput,
    actor_for,
    writable,
)

router = APIRouter(prefix="/api/v1/remotea")


@router.get("/status")
def status(user: User):
    return host_routes.status(user)


@router.post("/enable")
def enable(body: EnableInput, user: User):
    return host_routes.enable(body, user)


@router.post("/setup-code")
def new_setup_code(user: User, body: SetupCodeInput | None = None):
    return host_routes.new_setup_code(user, body)


@router.get("/setup")
def setup(user: User):
    return host_routes.setup(user)


@router.post("/targets/{key}/probe")
def probe_target(user: User, key: Annotated[str, Path(min_length=1, max_length=200)]):
    return host_routes.probe_target(user, key)


@router.post("/disable")
def disable(user: User):
    return host_routes.disable(user)


@router.post("/auto-complete")
def set_auto_complete(body: AutoCompleteInput, user: User):
    return host_routes.set_auto_complete(body, user)


@router.get("/auto-start")
def get_auto_start(user: User):
    return host_routes.get_auto_start(user)


@router.put("/auto-start")
def set_auto_start(body: dict, user: User):
    return host_routes.set_auto_start(body, user)


@router.post("/auto-merge")
def set_auto_merge(body: AutoCompleteInput, user: User):
    return host_routes.set_auto_merge(body, user)


@router.get("/route-labels")
def get_route_labels(user: User):
    return host_routes.get_route_labels(user)


@router.put("/route-labels")
def set_route_labels(body: RouteLabelsInput, user: User):
    return host_routes.set_route_labels(body, user)


@router.post("/planner-model")
def set_planner_model(body: PlannerModelInput, user: User):
    return host_routes.set_planner_model(body, user)


@router.post("/quiet-bypass")
def set_quiet_bypass(body: AutoCompleteInput, user: User):
    return host_routes.set_quiet_bypass(body, user)


@router.post("/retention")
def set_retention(body: RetentionInput, user: User):
    return host_routes.set_retention(body, user)


@router.get("/sessions")
def live_sessions(user: User, limit: int = Query(50, ge=1, le=100)):
    return host_routes.live_sessions(user, limit)


@router.get("/sessions/{identity}/turns")
def session_turns(identity: UUID, user: User, limit: int = Query(20, ge=1, le=100)):
    return host_routes.session_turns(identity, user, limit)


@router.get("/parity")
def parity(user: User):
    return host_routes.parity(user)


# ---------------------------------------------------------------- runs (stage C)


@router.get("/runs")
def runs(
    user: User,
    task_id: UUID | None = None,
    active: bool = False,
    limit: int = Query(50, ge=1, le=100),
    dismissed: bool = True,
):
    return run_routes.runs(user, task_id=task_id, active=active, limit=limit, dismissed=dismissed)


@router.post("/sessions/new")
def new_session(body: control.SessionInput, user: User):
    return run_routes.new_session(body, user)


@router.post("/runs/{identity}/dismiss")
def dismiss(identity: UUID, body: control.DismissInput, user: User):
    return run_routes.dismiss(identity, body, user)


@router.post("/runs/{identity}/restart")
def restart(identity: UUID, body: control.RestartInput, user: User):
    return run_routes.restart(identity, body, user)


@router.post("/runs")
def start(body: control.StartInput, user: User):
    return run_routes.start(body, user)


@router.get("/tasks/{task_id}/readiness")
def task_readiness(task_id: UUID, user: User):
    return run_routes.task_readiness(task_id, user)


@router.post("/tasks/{task_id}/readiness")
def task_readiness_again(task_id: UUID, user: User):
    return run_routes.task_readiness_again(task_id, user)


@router.get("/runs/preflight")
def preflight(
    task_id: UUID,
    user: User,
    harness: str = Query("claude", max_length=20),
    execution_target_id: UUID | None = None,
    reviewer_harness: str | None = Query(None, max_length=20),
    worker_harness: str | None = Query(None, max_length=20),
):
    return run_routes.preflight(task_id, user, harness, execution_target_id, reviewer_harness, worker_harness)


@router.get("/runs/{identity}")
def run_detail(
    identity: UUID,
    user: User,
    limit: int = Query(control.DETAIL_PAGE, ge=1, le=200),
    offset: int = Query(0, ge=0, le=100_000),
):
    return run_routes.run_detail(identity, user, limit, offset)


@router.get("/runs/{identity}/turns/{turn_id}")
def run_turn(identity: UUID, turn_id: UUID, user: User):
    return run_routes.run_turn(identity, turn_id, user)


@router.post("/runs/{identity}/message")
def message(identity: UUID, body: control.MessageInput, user: User):
    return run_routes.message(identity, body, user)


@router.post("/runs/{identity}/stop")
def stop(identity: UUID, body: control.StopInput, user: User):
    return run_routes.stop(identity, body, user)


@router.post("/runs/{identity}/stop/close")
def close_unconfirmed_stop(identity: UUID, body: control.BrainstormPlanInput, user: User):
    return run_routes.close_unconfirmed_stop(identity, body, user)


@router.post("/runs/{identity}/focus")
def focus(identity: UUID, user: User):
    return run_routes.focus(identity, user)


@router.post("/runs/{identity}/approve")
def approve(identity: UUID, body: control.ApproveInput, user: User):
    return run_routes.approve(identity, body, user)


@router.post("/runs/{identity}/merge")
def merge(identity: UUID, body: control.MergeInput, user: User):
    return run_routes.merge(identity, body, user)


@router.post("/runs/{identity}/update-branch")
def update_branch(identity: UUID, body: control.MergeInput, user: User):
    return run_routes.update_branch(identity, body, user)


@router.post("/runs/{identity}/auto-merge")
def run_auto_merge(identity: UUID, body: control.AutoMergeInput, user: User):
    return run_routes.run_auto_merge(identity, body, user)


@router.post("/runs/{identity}/ci/refresh")
def ci_refresh(identity: UUID, user: User):
    return run_routes.ci_refresh(identity, user)


@router.post("/runs/{identity}/replan")
def replan(identity: UUID, body: control.ReplanInput, user: User):
    return run_routes.replan(identity, body, user)


@router.post("/runs/{identity}/verify")
def verify(identity: UUID, user: User, body: control.VerifyNowInput | None = None):
    return run_routes.verify(identity, user, body)


@router.post("/runs/{identity}/verify-config")
def verify_config(identity: UUID, body: agent_plan.SetVerifyInput, user: User):
    return run_routes.verify_config(identity, body, user)


@router.post("/runs/{identity}/criteria")
def criteria(identity: UUID, body: agent_plan.SetCriteriaInput, user: User):
    return run_routes.criteria(identity, body, user)


@router.post("/runs/{identity}/judge")
def judge_again(identity: UUID, body: control.JudgeAgainInput, user: User):
    return run_routes.judge_again(identity, body, user)


@router.post("/runs/{identity}/freestyle")
def freestyle(identity: UUID, body: control.FreestyleInput, user: User):
    return run_routes.freestyle(identity, body, user)


@router.post("/ideas")
def new_ideas(body: dict, user: User):
    return run_routes.new_ideas(body, user)


@router.post("/runs/{identity}/ideas/tasks")
def ideas_to_tasks(identity: UUID, body: dict, user: User):
    return run_routes.ideas_to_tasks(identity, body, user)


@router.get("/learnings")
def learnings(user: User, target_id: UUID | None = None):
    return run_routes.learnings(user, target_id)


@router.post("/learnings/{learning_id}/remove")
def remove_learning(learning_id: UUID, user: User):
    return run_routes.remove_learning(learning_id, user)


@router.post("/runs/{identity}/brainstorm/plan")
def brainstorm_plan(identity: UUID, body: control.BrainstormPlanInput, user: User):
    return run_routes.brainstorm_plan(identity, body, user)


@router.post("/runs/{identity}/plan-review")
def plan_review(identity: UUID, body: agent_plan.PlanReviewInput, user: User):
    return run_routes.plan_review(identity, body, user)


@router.post("/runs/{identity}/redact")
def redact_run(identity: UUID, user: User):
    return run_routes.redact_run(identity, user)


@router.post("/interviews/{identity}/answers")
def interview_answers(identity: UUID, body: agent_plan.InterviewAnswers, user: User):
    return run_routes.interview_answers(identity, body, user)


@router.post("/questions/{identity}/answer")
def answer(identity: UUID, body: control.AnswerInput, user: User):
    return run_routes.answer(identity, body, user)


@router.get("/targets")
def targets(user: User):
    return host_routes.targets(user)


@router.post("/target-setup")
def start_target_setup(body: target_setup.SetupInput, user: User):
    return host_routes.start_target_setup(body, user)


@router.get("/target-setup/{op_id}")
def target_setup_status(op_id: str, user: User):
    return host_routes.target_setup_status(op_id, user)


@router.post("/target-setup/{op_id}/confirm")
def target_setup_confirm(op_id: str, user: User):
    return host_routes.target_setup_confirm(op_id, user)


@router.post("/targets")
def save_target(body: control.TargetInput, user: User):
    return host_routes.save_target(body, user)


@router.get("/migrations")
def migrations(user: User):
    return host_routes.migrations(user)


@router.post("/migrations")
def set_migration_settings(body: MigrationSettings, user: User):
    return host_routes.set_migration_settings(body, user)


@router.get("/unmerged")
def unmerged(user: User):
    return host_routes.unmerged(user)


@router.get("/worktrees")
def worktrees(user: User):
    return host_routes.worktrees(user)


@router.post("/hosts/{identity}/rescan")
def rescan(identity: UUID, user: User):
    return host_routes.rescan(identity, user)


# ---------------------------------------------------------------- Dani's pending control (stage F, M5)


@router.get("/pending")
def pending(user: User):
    return run_routes.pending(user)


@router.post("/pending/{identity}/confirm")
def confirm_pending(identity: UUID, user: User, body: ConfirmInput | None = None):
    return run_routes.confirm_pending(identity, user, body)


@router.post("/pending/{identity}/decline")
def decline_pending(identity: UUID, user: User):
    return run_routes.decline_pending(identity, user)


# ---------------------------------------------------------------- swarm mode (swarm.py)


@router.get("/swarms")
def swarms(user: User, active: bool = False, limit: int = Query(20, ge=1, le=50)):
    return run_routes.swarms(user, active, limit)


@router.post("/swarms")
def create_swarm(body: swarm.CreateInput, user: User):
    return run_routes.create_swarm(body, user)


@router.get("/swarms/{identity}")
def swarm_detail(identity: UUID, user: User):
    return run_routes.swarm_detail(identity, user)


@router.post("/swarms/{identity}/edit")
def edit_swarm(identity: UUID, body: swarm.EditInput, user: User):
    return run_routes.edit_swarm(identity, body, user)


@router.post("/swarms/{identity}/start")
def start_swarm(identity: UUID, body: swarm.StartInput, user: User):
    return run_routes.start_swarm(identity, body, user)


@router.post("/swarms/{identity}/cancel")
def cancel_swarm(identity: UUID, body: swarm.CancelInput, user: User):
    return run_routes.cancel_swarm(identity, body, user)


@router.get("/actions/{action_id}")
def action_receipt(action_id: UUID, user: User):
    return run_routes.action_receipt(action_id, user)


@router.get("/decisions")
def decisions(user: User, run_id: UUID | None = None):
    return run_routes.decisions(user, run_id)


@router.post("/decisions/{identity}/respond")
def respond_decision(identity: str, body: RespondInput, user: User):
    return run_routes.respond_decision(identity, body, user)


@router.post("/runs/{identity}/retry-planning")
def retry_planning(identity: UUID, body: PauseInput, user: User):
    return run_routes.retry_planning(identity, body, user)


@router.post("/runs/{identity}/reopen")
def reopen_run(identity: UUID, body: PauseInput, user: User):
    return run_routes.reopen_run(identity, body, user)


@router.post("/runs/{identity}/pause")
def pause_run(identity: UUID, body: PauseInput, user: User):
    return run_routes.pause_run(identity, body, user)


@router.post("/runs/{identity}/resume")
def resume_run(identity: UUID, body: PauseInput, user: User):
    return run_routes.resume_run(identity, body, user)


@router.post("/runs/{identity}/automation/resume")
def resume_automation(identity: UUID, body: AutomationResumeInput, user: User):
    return run_routes.resume_automation(identity, body, user)


@router.post("/runs/{identity}/cancel")
def cancel_run(identity: UUID, body: control.StopInput, user: User):
    return run_routes.cancel_run(identity, body, user)


@router.get("/role-preferences")
def role_preferences(user: User):
    return host_routes.role_preferences(user)


@router.put("/role-preferences")
def save_role_preferences(body: RolePreferences, user: User):
    return host_routes.save_role_preferences(body, user)


@router.get("/model-catalog")
def model_catalog(user: User):
    return host_routes.model_catalog(user)


@router.get("/drafts/{key}")
def draft(key: str, user: User):
    return run_routes.draft(key, user)


@router.put("/drafts/{key}")
def save_draft(key: str, body: DraftInput, user: User):
    return run_routes.save_draft(key, body, user)


# ---------------------------------------------------------------- devices & pairing


@router.get("/pairings/{code}")
def pairing_detail(code: Annotated[str, Path(min_length=4, max_length=32)], user: User):
    from . import remotea_devices
    from .db import session_scope

    with session_scope() as db:
        return remotea_devices.lookup_pairing(db, user, code)


@router.post("/pairings/{pairing_id}/approve")
def approve_pairing(pairing_id: UUID, user: User):
    from . import remotea_devices
    from .db import session_scope

    with session_scope() as db:
        return remotea_devices.approve_pairing(db, user, str(pairing_id))


@router.post("/pairings/{pairing_id}/deny")
def deny_pairing(pairing_id: UUID, user: User):
    from . import remotea_devices
    from .db import session_scope

    with session_scope() as db:
        return remotea_devices.deny_pairing(db, user, str(pairing_id))


@router.get("/devices")
def devices(user: User):
    from . import remotea_devices
    from .db import session_scope

    with session_scope() as db:
        owner_only(db, user)
        return remotea_devices.list_devices(db, user.owner_id)


@router.post("/devices/{device_id}/remove")
def remove_device(device_id: UUID, user: User):
    from . import remotea_devices
    from .db import session_scope

    with session_scope() as db:
        return remotea_devices.remove_device(db, user, str(device_id))


@router.post("/wanted/{wanted_id}/approve")
def approve_wanted(wanted_id: UUID, user: User):
    from . import remotea_devices
    from .db import session_scope

    with session_scope() as db:
        owner_only(db, user)
        return remotea_devices.approve_wanted(db, user.owner_id, user.account_id, str(wanted_id))


@router.post("/wanted/{wanted_id}/dismiss")
def dismiss_wanted(wanted_id: UUID, user: User):
    from . import remotea_devices
    from .db import session_scope

    with session_scope() as db:
        owner_only(db, user)
        return remotea_devices.dismiss_wanted(db, user.owner_id, str(wanted_id))
