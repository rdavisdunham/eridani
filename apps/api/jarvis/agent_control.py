"""The command service for agent runs: start, message/steer, stop, approve, answer and execution targets.

Browser routes (remotea_routes.py) and voice (`control.*` through domain.mutate, `control_status`) call
these; each authenticates the actor,
resolves the owned task and host, checks the expected revision and records the state change plus
its outbound command in one transaction (run_coordinator.py owns the transitions).
"""

import json
import re
from types import SimpleNamespace
from typing import Literal
from uuid import UUID

from pydantic import Field
from sqlalchemy import select

from . import agent_link, run_attention, run_ci, run_merge, run_reopen, run_summaries  # noqa: F401
from . import agent_retention as retention  # noqa: F401
from . import agent_sessions as sessions  # noqa: F401
from . import migration_numbers as numbers
from . import run_coordinator as coordinator
from .agent_actor import Actor, acting, active_run
from .agent_control_proposals import (  # noqa: F401
    AFFIRMATIVE,
    CHOOSE,
    NAME_IT,
    NEGATING,
    NEXT,
    PENDING_TTL,
    PLANNER_SAY,
    PLAUSIBLE,
    TALK_OFFER,
    YES_CHARS,
    YES_WORDS,
    ambiguous,
    choice_names,
    chosen_target,
    control_command,
    control_dispatch,
    current_work,
    decide,
    device_open_run,
    is_yes,
    journal_control,
    mutate,
    named,
    names_one,
    needs_choice,
    not_proposed_by,
    open_proposal,
    owner_control,
    owners_yes,
    pending_choices,
    pending_for,
    pending_list,
    pending_recipient,
    pending_reply,
    planner_preview,
    proposal,
    proposal_setup,
    propose,
    public_pending,
    readiness,
    recipient,
    run_for,
    short_answer,
    spoken_confirmation,
    spoken_pending,
    target_options,
    target_scope,
    task_by_name,
    unshaped,
    work_message,
)
from .agent_control_schema import COMMANDS  # noqa: F401  (voice commands; domain.COMMANDS includes them)
from .agent_control_views import (  # noqa: F401
    DETAIL_PAGE,
    IDEAS_NEXT,
    PR_NUMBER,
    REASON_TEXT,
    SAID_CHARS,
    TALK_NEXT,
    TURN_CLIP,
    agent_plan_public,
    agent_plan_verify_ids,
    base_info,
    brainstorm_public,
    changes_info,
    conversation,
    direction_public,
    freshness_text,
    ideas_public,
    judge_summary,
    learning_public,
    list_runs,
    page,
    pending_controls,
    public_attempt,
    public_command,
    public_question,
    public_run,
    public_runs,
    reason_detail,
    review_packet,
    run_turns,
    run_verify_readiness,
    spoken_ago,
    spoken_run,
    status,
    trouble_public,
    verification_fact,
)
from .config import get_settings
from .domain import DomainError, emit, encode, owned  # noqa: F401
from .models import Note, StructureRecord, Task, now  # noqa: F401
from .remotea_hosts import (  # noqa: F401
    CONFIG_FILE,
    DISABLED_HARNESSES,
    FOLDER_MISSING,
    HARNESS_LABELS,
    HARNESSES,
    MODEL,
    PLANNER_KEY,
    PLANNING_ALIASES,
    PLANNING_MODELS,
    RELOAD,
    SETUP_FIX,
    SETUP_HINT,
    TARGET_FACTS,
    TOO_OLD,
    UNMERGED_KINDS,
    VERIFY_TIMEOUT_MAX,
    WORKTREE_FIELDS,
    Input,
    RoleInput,
    TargetInput,
    advert_index,
    advertised,
    advertised_seconds,
    branch_dir,
    chain,
    check_host,
    cleanup_commands,
    clip,
    direction_first,
    finish_target,
    harness_problem,
    hello_target,
    host_harness,
    host_roles,
    host_setup,
    managed_message,
    managed_missing,
    planner_preference,
    planning_default,
    preflight,
    problem,
    proposed_target,
    public_target,
    readiness_drafted,
    readiness_for,
    rescan_worktrees,
    resolve_target,
    role_spec,
    save_target,
    setup_line,
    setup_report,
    shell_quote,
    target_capabilities,
    target_choices,
    target_enabled,
    target_harnesses,
    target_launch,
    target_mcp,
    target_prepare,
    target_probe,
    target_problems,
    target_readiness,
    target_setup,
    target_template,
    target_verify_status,
    template_problem,
    unmerged,
    unmerged_kind,
    validate_role_options,
    verify_fix,
    verify_isolation,
    verify_notify_after,
    verify_timeout,
    verify_use,
    worktree_maintenance,
)
from .session_models import (  # noqa: F401
    TERMINAL_RUN_STATES,
    AgentAttempt,
    AgentCommand,
    AgentHost,
    AgentInterview,
    AgentQuestion,
    AgentRun,
    AgentRunPlan,
    AgentSession,
    AgentSessionRule,
    AgentTurn,
    ExecutionTarget,
)

BRANCH = re.compile(r"^(?!-)(?!.*\.\.)(?!.*//)(?!.*\.lock$)[A-Za-z0-9._/-]{1,200}$")
PROMPT_CHARS = coordinator.PROMPT_CHARS


class StartInput(Input):
    action_id: UUID | None = None
    turn_cap: int | None = Field(default=None, ge=0, le=100)
    wall_clock_limit: int = Field(default=0, ge=0)
    task_id: str = Field(max_length=36)
    # The planner (and, without a different worker, the agent that executes).
    harness: str = Field(default="claude", max_length=20)
    model: str | None = Field(default=None, pattern=MODEL)
    effort: str | None = Field(default=None, max_length=40)
    permission_profile: Literal["read-only", "workspace-write"] | None = None
    execution_target_id: str | None = Field(default=None, max_length=36)
    # None: interview when the task has no PRD. False: run on the plan the task already has (stage C's manual run).
    interview: bool | None = None
    # Start in freestyle (no interview, no judge): the only way to start on a target whose agents have no Eridani
    # tools (MCP_UNCONFIGURED).
    freestyle: bool = False
    # Talk the task through first (run_brainstorm.py): the run opens as a conversation and plans when the owner says so.
    brainstorm: bool = False
    # An ideas session (run_ideas.py): a conversation that ends in tasks, not a plan. Set by run_ideas.start.
    ideate: bool = False
    # Hyperplan (docs/AGENT_CONTROL.md, "Hyperplan and roles"): a reviewer turns the review loop on (`rounds` reviews,
    # each a fresh read-only session); a worker that differs from the planner gets the approved plan in a fresh
    # session; approve_final pauses in needs_you(plan_approval) before the work starts. Either forces a planning
    # start (never a frozen-plan direct execute).
    reviewer: RoleInput | None = None
    worker: RoleInput | None = None
    rounds: int = Field(default=2, ge=1, le=10)
    approve_final: bool = True


class SessionInput(Input):
    """New session (the remotea page): talk to an agent directly on a saved target, without a plan or judge."""

    action_id: UUID | None = None
    prompt: str = Field(min_length=1, max_length=PROMPT_CHARS)
    # A saved target, or a target the host advertises that has not been saved yet (saved on first use).
    execution_target_id: str | None = Field(default=None, max_length=36)
    host_id: str | None = Field(default=None, max_length=36)
    host_target: str | None = Field(default=None, pattern=r"^[A-Za-z0-9._-]{1,64}$")
    harness: str = Field(default="claude", max_length=20)
    model: str | None = Field(default=None, pattern=MODEL)
    effort: str | None = Field(default=None, max_length=40)


class DismissInput(Input):
    action_id: UUID | None = None


class RestartInput(Input):
    """Restart run (run_restart.py): `plan` sends the note to planning (required); `pilot` is a freestyle run whose
    first message is the note (optional)."""

    action_id: UUID | None = None  # agent_receipts.once
    mode: Literal["plan", "pilot"]
    note: str = Field(default="", max_length=4000)
    expected_revision: int | None = Field(default=None, ge=1)


class FreestyleInput(Input):
    enabled: bool
    expected_revision: int | None = Field(default=None, ge=1)
    action_id: UUID | None = None  # agent_receipts.once


class BrainstormPlanInput(Input):
    expected_revision: int | None = Field(default=None, ge=1)
    action_id: UUID | None = None  # agent_receipts.once


class ReplanInput(Input):
    reason: str = Field(default="", max_length=2000)
    expected_revision: int | None = Field(default=None, ge=1)
    action_id: UUID | None = None  # agent_receipts.once


class MessageInput(Input):
    text: str = Field(min_length=1, max_length=PROMPT_CHARS)
    mode: str = Field(default="queue", pattern=r"^(queue|steer|direct)$")
    expected_revision: int | None = Field(default=None, ge=1)
    action_id: UUID | None = None  # agent_receipts.once


class StopInput(Input):
    mode: str = Field(default="interrupt", pattern=r"^(interrupt|kill)$")
    # Optional on purpose: Stop is the emergency path and must work from a stale view.
    expected_revision: int | None = Field(default=None, ge=1)
    action_id: UUID | None = None  # agent_receipts.once


class ApproveInput(Input):
    # Required: approving completes the task, so it must be the state the approver reviewed (REVISION_CONFLICT if not).
    expected_revision: int = Field(ge=1)
    action_id: UUID | None = None  # agent_receipts.once
    # Approving a run that is not awaiting approval overrides the completion policy (e.g. no passing verification);
    # the approver's reason is recorded with the override (approve).
    note: str | None = Field(default=None, max_length=2000)


class AutoMergeInput(Input):
    enabled: bool


class MergeInput(Input):
    # The pull request head the operator saw green (run_merge.check): a newer head refuses with HEAD_MOVED.
    expected_head_sha: str | None = Field(default=None, pattern=r"^[0-9a-f]{40}$")
    action_id: UUID | None = None  # agent_receipts.once


class VerifyNowInput(Input):
    expected_revision: int | None = Field(default=None, ge=1)
    action_id: UUID | None = None  # agent_receipts.once


class JudgeAgainInput(Input):
    # Required: the verdict that follows moves the run, so it must be the state (and plan) you reviewed.
    expected_revision: int = Field(ge=1)
    action_id: UUID | None = None  # agent_receipts.once


class AnswerItem(Input):
    item_id: str = Field(min_length=1, max_length=64)
    choice_ids: list[str] = Field(default_factory=list, max_length=32)
    text: str = Field(default="", max_length=4000)


class AnswerInput(Input):
    action_id: UUID | None = None
    expected_revision: int | None = Field(default=None, ge=1)
    answers: list[AnswerItem] = Field(min_length=1, max_length=16)


# ---------------------------------------------------------------- start


def slug(text):
    words = re.sub(r"[^a-z0-9]+", "-", text.lower()).strip("-")
    return words[:40].rstrip("-") or "task"


def branch_for(db, owner, task):
    """The issue branch Linear names (user/<key>-<slug>), else task/<id>."""
    from .linear_sync import link_for_task

    link = link_for_task(db, owner, task.id)
    snapshot = (link.snapshot or {}) if link else {}
    if isinstance(snapshot.get("branchName"), str) and BRANCH.match(snapshot["branchName"]):
        return snapshot["branchName"]
    if snapshot.get("identifier"):
        user = re.sub(r"[^a-z0-9-]+", "", get_settings().owner_id.lower()) or "eridani"
        return f"{user}/{str(snapshot['identifier']).lower()}-{slug(task.title)}"[:200]
    return f"task/{task.id}"


def base_for(db, task):
    """A child task's worktree starts from its parent run's branch; everything else from main."""
    if task.parent_task_id:
        branch = db.scalar(
            select(AgentRun.branch)
            .where(AgentRun.task_id == task.parent_task_id, AgentRun.branch != "")
            .order_by(AgentRun.created_at.desc())
            .limit(1)
        )
        if branch:
            return branch
    return "main"


def freeze(db, owner, run, task):
    """The minimal plan revision (F05): whatever PRD, steps and criteria the task already has.

    Required children are the direct sub-tasks its linked steps name (F02)."""
    prd = ""
    if task.prd_note_id:
        note = db.get(Note, task.prd_note_id)
        prd = note.content if note and note.owner_id == owner and not note.archived else ""
    from .agent_plan import default_verify

    verify, _ = default_verify(db, run, task.success_criteria or [], task.verify)
    plan = AgentRunPlan(
        owner_id=owner,
        run_id=run.id,
        revision=1,
        task_plan_revision=task.plan_revision or 0,
        title=task.title,
        prd_text=prd or task.notes or "",
        steps=list(task.steps or []),
        criteria=list(task.success_criteria or []),
        verify=verify,
        completion_policy=run.completion_policy or task.completion_policy or "code_ready",
        required_children=[
            c.id for c in coordinator.children(db, task) if any(s.get("task_id") == c.id for s in task.steps or [])
        ],
        migration=numbers.carry(db, run),
    )
    db.add(plan)
    run.plan_revision, run.completion_policy = 1, plan.completion_policy
    return plan


def spawn_prompt(db, run, plan):
    text = coordinator.render_plan(db, run, plan)
    return ("Work on this Eridani task in the current worktree.\n\n" + text)[:PROMPT_CHARS]


def run_roles(body):
    """The run's `roles` from a StartInput, or None for a classic run (no reviewer, and no worker that differs from
    the planner)."""
    planner = role_spec(
        RoleInput(harness=body.harness, model=body.model, effort=body.effort, permission_profile=body.permission_profile)
    )
    reviewer, worker = role_spec(body.reviewer), role_spec(body.worker)
    if worker == planner:
        worker = None  # "Same as planner": the planner's session continues into execution.
    if reviewer is None and worker is None:
        return None
    return {
        "planner": planner,
        "reviewer": reviewer,
        "worker": worker,
        "rounds": body.rounds,
        "approve_final": bool(body.approve_final),
    }


def start_run(db, owner, account_id, body, *, actor, brief="", opening="", restart=None, auto=False):
    """Start one run. `brief` (swarm.py only, never from a request body) is appended to the spawn prompt. `opening`
    (start_session only) replaces the spawn prompt of a freestyle run and marks it a session. `restart` (run_restart
    only: {from, mode, note, resume_session_id, earlier}) links the run to the finished one it continues, writes the
    restart prompt (plan: planning for the added work; pilot: the note) and asks the host to resume the old
    conversation when `resume_session_id` is set. `auto` (auto_start.py only): nobody is there to interview or to
    approve a ready-made plan, so the agent plans first and the run is marked auto-started."""
    body = body.model_copy(deep=True)
    agent_link.gate(db, owner)
    if body.harness in DISABLED_HARNESSES:
        raise DomainError("HARNESS_DISABLED", DISABLED_HARNESSES[body.harness], 400)
    if body.harness not in HARNESSES:
        raise DomainError("INVALID_ARGUMENT", "Choose Claude Code or Codex.")
    task = owned(db, Task, body.task_id, owner, lock=True)
    if task.status in {"completed", "cancelled"} or task.archived or task.is_template:
        raise DomainError("INVALID_ARGUMENT", "Reopen the task before starting an agent on it.")
    active = coordinator_active(db, task.id)
    if active is not None:
        raise DomainError(
            "RUN_ACTIVE", "An agent run is already working on this task.", 409, data={"run_id": active.id}
        )
    roles = run_roles(body)
    if roles is not None and body.freestyle:
        raise DomainError(
            "INVALID_ARGUMENT", "A freestyle run has no plan to review or hand over; turn one of them off."
        )
    target = resolve_target(db, owner, task, body.execution_target_id)
    host = db.get(AgentHost, target.host_id, with_for_update=True) if target.host_id else None
    selected_launch = (target_launch(hello_target(host, target.host_target)) or {}).get(body.harness, {})
    selected_managed = (
        selected_launch.get(
            "managed", ((host.caps or {}).get("harnesses", {}).get(body.harness) or {}).get("managed", False)
        )
        if host
        else False
    )
    managed_start = coordinator.host_cap(db, host.id, "managed.sessions") and selected_managed if host else False
    catalog = (host.caps or {}).get("model_catalog", []) if host else []
    # Planning gets the strongest model the host offers when nobody chose one (planning_default): direction is where
    # a better model pays. Only where the planner is a session of its own (a managed run, an ideas session), so the
    # work itself stays on the host's default unless a worker was named.
    planner_pick = None
    if not body.model and not body.freestyle and restart is None and (managed_start or body.ideate):
        planner_pick = planning_default(catalog, body.harness, planner_preference(db, owner))
    host_default = None
    for spec in [body, body.reviewer, body.worker]:
        if spec and not spec.model:
            candidates = [m for m in catalog if m.get("harness") == spec.harness]
            chosen = next(
                (m for m in candidates if m.get("default") or m.get("is_default") or m.get("isDefault")), None
            )
            if spec is body:
                host_default = chosen.get("model") if chosen else None
            if spec is body and planner_pick:
                spec.model = planner_pick
            elif chosen:
                spec.model = chosen.get("model")
            elif candidates or managed_start:
                raise DomainError(
                    "MODEL_DEFAULT_UNAVAILABLE",
                    "This host has not reported the provider default model. Choose an advertised model explicitly.",
                    409,
                    data={"harness": spec.harness},
                )
    roles = run_roles(body)
    check_host(
        owner,
        task,
        host,
        body.harness,
        target.host_target,
        roles={"reviewer": roles["reviewer"], "worker": roles["worker"]} if roles else None,
    )
    if coordinator.host_cap(db, host.id, "managed.sessions") and not body.freestyle:
        missing = managed_missing(
            host, target.host_target, [body.harness, *[s.harness for s in (body.reviewer, body.worker) if s]]
        )
        if missing:
            raise DomainError(
                "MANAGED_UNAVAILABLE",
                managed_message(*missing),
                409,
                data={"harness": missing[0], "version": missing[1], "host_target": target.host_target},
            )
        planner = role_spec(
            RoleInput(
                harness=body.harness, model=body.model, effort=body.effort, permission_profile=body.permission_profile
            )
        )
        roles = roles or {"planner": planner, "reviewer": None, "worker": None, "rounds": 0, "approve_final": True}
        roles["worker"] = roles.get("worker") or {
            **planner,
            "permission_profile": "workspace-write",
            # A planner that was given the planning default hands over to the host's own default, not to itself.
            **({"model": host_default} if planner_pick and host_default else {}),
        }
    validate_role_options(host, body.harness, body.model, body.effort, body.permission_profile)
    for spec in (body.reviewer, body.worker):
        if spec:
            validate_role_options(host, spec.harness, spec.model, spec.effort, spec.permission_profile)

    tools = next(
        (p for p in target_problems(task, hello_target(host, target.host_target)) if p["code"] == "MCP_UNCONFIGURED"),
        None,
    )
    if tools is not None and not body.freestyle:
        # Without Eridani's tools the agent cannot submit a plan; only a freestyle run (no plan, no judge) can start.
        raise DomainError("MCP_UNCONFIGURED", tools["message"], 409, data={"host_target": target.host_target})
    branch = branch_for(db, owner, task)
    # A task whose criteria and verify a human already wrote skips the interview unless asked for (stage F, M1);
    # an interview that does run only adds to them (agent_plan.plan_floor).
    # Criteria the readiness pass drafted are not the owner's plan: the interview still runs by default.
    planned = bool(task.success_criteria) and bool(task.verify) and not readiness_drafted(task)
    interview = (not task.prd_note_id and not planned) if body.interview is None else body.interview
    if body.interview is None and direction_first(task, roles):
        # "Your direction first": the brief that comes with the plan carries the agent's questions, and the owner
        # answers once. An interview before it would ask them twice (run_direction.py).
        interview = False
    ideate = bool(body.ideate) and not body.freestyle and restart is None and not auto
    if ideate and (body.reviewer or body.worker or body.brainstorm):
        raise DomainError("INVALID_ARGUMENT", "An ideas session has no plan to review, hand over or talk through.")
    brainstorm = (bool(body.brainstorm) or ideate) and not body.freestyle and restart is None and not auto
    if brainstorm and body.interview is False:
        raise DomainError(
            "INVALID_ARGUMENT", "Talking it through first and running the plan as it stands are opposites; choose one."
        )
    if brainstorm:
        interview = False  # The conversation replaces the interview form.
    if body.freestyle or restart is not None or auto:
        # Freestyle talks to the agent directly: nothing to interview for or submit. A restart plans the added work.
        # An auto-started run has nobody to interview: the agent plans from the task.
        interview = False
    # Hyperplan never executes an unreviewed plan: a task with a PRD starts in planning instead of frozen.
    planning_start = not body.freestyle and not interview
    run = AgentRun(
        owner_id=owner,
        account_id=account_id,
        task_id=task.id,
        host_id=host.id,
        execution_target_id=target.id,
        generation=1,
        attempt=1,
        state="spawning",
        state_revision=1,
        state_reason="start",
        state_since=now(),
        branch=branch,
        base_branch=base_for(db, task),
        tool=body.harness,
        model=body.model or HARNESSES[body.harness],
        turn_cap=body.turn_cap if body.turn_cap is not None else task.turn_cap or 0,
        wall_clock_limit=body.wall_clock_limit,
        effort=body.effort,
        permission_profile=body.permission_profile,
        worktree="",
        completion_policy="pr_open"
        if target.repo and not task.completion_policy_explicit
        else task.completion_policy or "code_ready",
        sync_state={
            "execution_mode": "managed" if managed_start else "legacy",
            **({"start_phase": "planning"} if planning_start else {}),
            **({"auto_start": now().isoformat()} if auto else {}),
        },
        freestyle=bool(body.freestyle),
        roles=roles,
        plan_round=0,
        origin=(restart["from"].origin or "task") if restart else "session" if opening and body.freestyle else "task",
        restarted_from_run_id=restart["from"].id if restart else None,
        history=[
            {
                "at": now().isoformat(),
                "from": "queued",
                "to": "spawning",
                "reason": "start",
                "revision": 1,
                "actor": actor.record(),
            }
        ],
    )
    db.add(run)
    db.flush()
    verify, migration = None, None
    manual_plan = body.interview is False and roles is None and not body.freestyle and restart is None
    if brainstorm:
        from . import agent_prompts as prompts
        from . import run_brainstorm
        from .agent_plan import verify_ids

        note = db.get(Note, task.prd_note_id) if task.prd_note_id else None
        prd = note.content if note and note.owner_id == owner and not note.archived else ""
        run_brainstorm.begin(run, "ideate" if ideate else "brainstorm")
        prompt = (
            prompts.ideate(task, task.notes or "")
            if ideate
            else prompts.brainstorm(
                task, coordinator.children(db, task), task.notes or "", prd, verify_ids(db, run)[1], roles
            )
        )[:PROMPT_CHARS]
    elif interview:
        from . import agent_prompts as prompts

        prompt = prompts.interview(task, coordinator.children(db, task), task.notes or "", roles)[:PROMPT_CHARS]
    elif planning_start:
        from . import agent_prompts as prompts
        from .agent_plan import verify_ids

        note = db.get(Note, task.prd_note_id) if task.prd_note_id else None
        prd = note.content if note and note.owner_id == owner and not note.archived else ""
        if restart is not None:
            prompt = prompts.restart_plan(
                task,
                coordinator.children(db, task),
                task.notes or "",
                prd,
                verify_ids(db, run)[1],
                roles,
                restart["note"],
                resume=bool(restart.get("resume_session_id")),
                earlier=restart.get("earlier") or "",
            )[:PROMPT_CHARS]
        else:
            prompt = prompts.planning_start(
                task, coordinator.children(db, task), task.notes or "", prd, verify_ids(db, run)[1], roles
            )[:PROMPT_CHARS]
        if manual_plan:
            plan = freeze(db, owner, run, task)
            run.plan_pending = True
            run.sync_state = {
                **(run.sync_state or {}),
                "planning_turn_pending": True,
                "planning_turn_generation": run.generation,
            }
            migration = {k: plan.migration[k] for k in ("number", "dir")} if plan.migration else None
            prompt = (
                "The existing task plan below is awaiting human approval. Read it without editing code; "
                "wait for the approval decision before execution.\n\n" + coordinator.render_plan(db, run, plan)
            )[:PROMPT_CHARS]
    else:
        plan = freeze(db, owner, run, task)
        prompt, verify = spawn_prompt(db, run, plan), coordinator.verify_config(plan)
        # A reused worktree behind its base: the host tells the agent to re-point this migration (optional on the wire).
        migration = {k: plan.migration[k] for k in ("number", "dir")} if plan.migration else None
    if opening and body.freestyle:
        prompt = session_prompt(opening)
    if restart is not None and body.freestyle:
        from . import agent_prompts as prompts

        # Pilot: the note is the whole prompt; without one, a resumed agent just waits at its prompt.
        prompt = prompts.restart_pilot(restart["note"], resume=bool(restart.get("resume_session_id")))
    resume = (restart or {}).get("resume_session_id")
    if brief:
        prompt = prompt[: PROMPT_CHARS - len(brief) - 2] + "\n\n" + brief
    if not body.freestyle:
        from . import run_learnings

        # Compound: what earlier runs in this repository learned comes with the first prompt.
        learned = run_learnings.prompt_block(db, owner, target.id)
        if learned:
            prompt = prompt[: PROMPT_CHARS - len(learned) - 2] + "\n\n" + learned
    token = coordinator.mint_token(run, fresh=True)
    coordinator.command(
        db,
        run,
        "spawn",
        {
            "attempt": run.attempt,
            "harness": run.tool,
            "model": run.model,
            **({"origin": "human"} if coordinator.host_cap(db, run.host_id, "input.direct") else {}),
            "target": {
                "id": target.host_target,
                **({"repo": target.repo} if target.repo else {}),
                "branch": branch,
                "base": run.base_branch,
            },
            "task_id": task.id,
            "title": task.title[:200].replace("\n", " "),
            "group": "Eridani",
            "prompt": prompt,
            "run_token": token,
            "env": {},
            **({"verify": verify} if verify else {}),
            **({"migration": migration} if migration else {}),
            # Roles (hyperplan): the planner; read-only (`mode: plan`) when a different worker will do the work.
            **({"role": "planner"} if roles else {}),
            **({"mode": "plan"} if roles and roles.get("worker") else {}),
            **({"effort": body.effort} if body.effort else {}),
            **({"permission_profile": body.permission_profile} if body.permission_profile else {}),
            **({"execution": "managed"} if managed_start else {}),
            # Restart run (cap spawn.resume): resume the old Claude conversation; the host reports result.resumed.
            **({"resume_session_id": resume} if resume else {}),
        },
    )
    emit(db, owner, "agent.changed", run.id, run.state_revision)
    return public_run(db, run)


SESSION_NOTE = (
    "(Started from Eridani's New session. Work with the owner directly; nothing is judged. If the owner "
    "asks for a plan, submit one with Eridani's submit_plan tool and stop; they can then turn on the "
    "judge and automation from Eridani.)"
)


def session_prompt(text):
    return text.strip()[: PROMPT_CHARS - len(SESSION_NOTE) - 2] + "\n\n" + SESSION_NOTE


def session_title(text):
    line = next((ln.strip() for ln in text.splitlines() if ln.strip()), "New session")
    return line if len(line) <= 120 else line[:119].rstrip() + "…"


def start_session(db, owner, account_id, body, *, actor):
    """New session: a task named after the first line of the prompt and a freestyle run on the chosen target whose
    first prompt is the owner's own text. Re-plan and the Freestyle switch in the run drawer turn it into a planned,
    judged run when the owner asks."""
    from .task_alerts import new_task

    agent_link.gate(db, owner)
    if body.execution_target_id:
        target = owned(db, ExecutionTarget, body.execution_target_id, owner)
    elif body.host_id and body.host_target:
        target = save_target(db, owner, TargetInput(host_id=body.host_id, host_target=body.host_target))
        target = db.get(ExecutionTarget, target["id"]) if isinstance(target, dict) else target
    else:
        raise DomainError("INVALID_ARGUMENT", "Choose where the session runs.")
    task = new_task(db, owner, session_title(body.prompt))
    task.notes, task.execution_target_id = body.prompt, target.id
    start = StartInput(
        task_id=task.id,
        harness=body.harness,
        model=body.model,
        effort=body.effort,
        execution_target_id=target.id,
        freestyle=True,
        interview=False,
    )
    return start_run(db, owner, account_id, start, actor=actor, opening=body.prompt)


def dismiss_run(db, owner, run_id, body, *, actor):
    """Hide a run from the remotea page. An active run is stopped first (the same stop as Cancel run); the task keeps
    its run history."""
    run = coordinator.load(db, owner, run_id)
    if run.state not in TERMINAL_RUN_STATES and run.state != "stopping":
        coordinator.request_stop(db, run, actor=actor, mode="interrupt", reason="stopped_by_user")
    if run.dismissed_at is None:
        run.dismissed_at = now()
        coordinator.note(run, "dismissed", actor=actor.record())
    emit(db, owner, "agent.changed", run.id, run.state_revision)
    return public_run(db, run)


def coordinator_active(db, task_id):
    return active_run(db, task_id, lock=True)


# ---------------------------------------------------------------- control


def _is_approved_phrase(text):
    return text.strip().lower().rstrip(".! ") == "approved"


def _intercept_semantic_approval(
    db,
    owner,
    runs,
    *,
    actor,
    action_id,
    journal=True,
    require_revision=False,
    expected_revision=None,
    work_created_at=None,
):
    from . import agent_decisions

    waiting = [d for r in runs for d in agent_decisions.for_run(db, r) if d["status"] in ("open", "pending")]
    if len(waiting) == 1 and "approve" in waiting[0]["actions"]:
        decision = waiting[0]
        if require_revision and expected_revision is None:
            raise DomainError("REVISION_REQUIRED", "Review this decision and approve it with its current revision.", 409)
        if work_created_at is not None:
            row, _kind, _run = agent_decisions.load(db, owner, decision["id"])
            asked_at = getattr(row, "frozen_at", getattr(row, "state_since", None))
            if asked_at is not None and work_created_at < asked_at:
                raise DomainError(
                    "DECISION_STALE", "The decision changed after this approval message was written.", 409
                )
        return agent_decisions.respond(
            db,
            owner,
            decision["id"],
            agent_decisions.RespondInput(action_id=action_id, expected_revision=decision["revision"], action="approve"),
            actor=actor,
            journal=journal,
        )["result"]
    if waiting:
        raise DomainError("DECISION_AMBIGUOUS", "Choose the decision to approve with its button.", 409)
    return None


def send_message(db, owner, run_id, body, *, actor):
    from . import agent_automation

    run = coordinator.load(db, owner, run_id)
    coordinator.ensure_eridani_control(run)
    direct = body.mode == "direct"
    semantic_approval = not direct and _is_approved_phrase(body.text)
    if body.mode == "steer" or semantic_approval:
        coordinator.check_revision(run, body.expected_revision)
    if run.state in TERMINAL_RUN_STATES or run.state == "stopping":
        raise DomainError("RUN_SETTLED", "This run is stopping or finished.", 409)
    if direct:
        if (
            run.state_reason in ("wall_clock", "turn_cap")
            or coordinator.past_wall_clock(run, now())
            or (run.turn_cap and run.turn_count >= run.turn_cap)
        ):
            raise DomainError(
                "RUN_LIMIT",
                "This run reached a configured limit; extend it explicitly before sending direct input.",
                409,
            )
        if not body.action_id:
            raise DomainError("ACTION_ID_REQUIRED", "Direct messages need a stable action id.")
        if not body.text.strip():
            raise DomainError("INVALID_ARGUMENT", "Write a message before sending.")
        if actor.kind != "human" or not actor.verified:
            raise DomainError("HUMAN_REQUIRED", "Direct messages require an authenticated human.", 403)
        if (
            not coordinator.host_cap(db, run.host_id, "input.direct")
            or not coordinator.host_cap(db, run.host_id, "commands.durable")
            or (run.sync_state or {}).get("execution_mode") != "managed"
        ):
            raise DomainError(
                "DIRECT_UNSUPPORTED",
                "This host cannot deliver direct messages; update Remotea and use a managed run.",
                409,
            )
        agent_automation.hold(db, run, actor=actor)
        if run.state in ("verifying", "judging", "awaiting_ci"):
            coordinator.transition(db, run, "executing", actor=actor, reason="direct_message")
        coordinator.command(
            db,
            run,
            "input",
            {"surf": run.surf, "incarnation": run.incarnation, "text": body.text, "mode": "direct", "origin": "human"},
        )
        sent(run, actor, body.text, mode="direct", action_id=str(body.action_id))
        return public_run(db, run, detail=True)
    if not run.surf and not coordinator.host_cap(db, run.host_id, "commands.durable"):
        raise DomainError("NOT_STARTED", "The agent has not started yet; send this once it is running.", 409)
    if actor.kind == "human" and semantic_approval:
        from uuid import uuid4

        approved = _intercept_semantic_approval(
            db,
            owner,
            [run],
            actor=actor,
            action_id=body.action_id or uuid4(),
            journal=False,
            require_revision=True,
            expected_revision=body.expected_revision,
        )
        if approved is not None:
            return approved

    plan = coordinator.frozen(db, run)
    pending_plan = bool(plan and plan.approval_status == "pending" and run.plan_pending)
    if body.mode == "steer" and not pending_plan and not run.paused:
        run.generation += 1  # The steered turn belongs to the new generation (F07).
    if run.paused or pending_plan:
        pass  # Persist messages without changing the decision or resuming a paused run.
    elif run.state in ("verifying", "judging"):
        # Davin's message overrides this turn's check: the next turn is verified and judged instead.
        for attempt in db.scalars(
            select(AgentAttempt).where(AgentAttempt.run_id == run.id, AgentAttempt.status.in_(("queued", "running")))
        ):
            attempt.status, attempt.updated_at = "superseded", now()
        coordinator.transition(db, run, "executing", actor=actor, reason=body.mode)
    elif run.state in coordinator.RESUMABLE or (run.state == "waiting_answer" and body.mode == "steer"):
        coordinator.transition(db, run, coordinator.phase(run), actor=actor, reason=body.mode)
    elif body.mode == "steer":
        coordinator.sync_wait(db, run)  # A steer moves past an open interview of the old generation.
    coordinator.command(
        db,
        run,
        "input",
        {
            "surf": run.surf,
            "incarnation": run.incarnation,
            "text": body.text,
            "mode": body.mode,
            **({"origin": "human"} if coordinator.host_cap(db, run.host_id, "input.direct") else {}),
        },
    )
    sent(run, actor, body.text, mode=body.mode)
    run.last_progress_at = now()
    return public_run(db, run)


def sent(run, actor, text, **values):
    """Every text that leaves for the agent, with who sent it, on the run timeline (stage F, M5)."""
    coordinator.note(run, "sent", actor=actor.record(), text=text[:2000], **values)


def replan(db, owner, run_id, body, *, actor):
    """Re-plan advances the generation (in-flight attempts go stale) and asks the agent for a new submit_plan."""
    from . import agent_prompts as prompts

    run = coordinator.load(db, owner, run_id)
    coordinator.ensure_eridani_control(run)
    coordinator.check_revision(run, body.expected_revision)
    if run.state not in {"executing", "needs_you", "awaiting_approval", "awaiting_integration", "planning"}:
        raise DomainError("RUN_SETTLED", f"A run that is {run.state} cannot re-plan.", 409)
    if not run.surf:
        raise DomainError("NOT_STARTED", "The agent has not started yet.", 409)
    busy = run.state == "executing"
    run.generation += 1
    run.plan_pending = False
    for attempt in db.scalars(
        select(AgentAttempt).where(AgentAttempt.run_id == run.id, AgentAttempt.status.in_(("queued", "running")))
    ):
        attempt.status, attempt.updated_at = "superseded", now()
    if run.state != "planning":
        coordinator.transition(db, run, "replanning", actor=actor, reason="replan")
    coordinator.say(db, run, prompts.replan(body.reason), "replan", mode="steer" if busy else "queue", actor=actor)
    if run.state == "replanning":
        coordinator.transition(db, run, "planning", actor=actor, reason="replan")
    return public_run(db, run)


def verify_now(db, owner, run_id, body=None, *, actor):
    """On-demand verification: the same attempt machinery, bound to the current tuple; it never moves the run."""
    run = coordinator.load(db, owner, run_id)
    coordinator.ensure_eridani_control(run)
    coordinator.check_revision(run, body.expected_revision if body else None)
    if run.state in TERMINAL_RUN_STATES or run.state == "stopping":
        raise DomainError("RUN_SETTLED", "This run is stopping or finished.", 409)
    if run.roles and (run.state in ("plan_reviewing", "handing_off") or not run.session_pk):
        # remotea verifies the run's newest non-reviewer session: while a reviewer reads the plan or the worker is
        # still spawning, there may be none (remotea would answer `unknown run`).
        raise DomainError(
            "NOT_STARTED", "Verify works once the run's working session is up.", 409, data={"state": run.state}
        )
    plan = coordinator.frozen(db, run)
    if plan is None or not (plan.verify or {}).get("verify_id"):
        raise DomainError("NO_VERIFY", "This run's plan has no verification.", 409)
    if db.scalar(
        select(AgentAttempt.id).where(
            AgentAttempt.run_id == run.id, AgentAttempt.kind == "verify", AgentAttempt.status == "running"
        )
    ):
        raise DomainError("VERIFY_RUNNING", "A verification is already running.", 409)
    coordinator.note(run, "verify_requested", actor=actor.record())
    coordinator.start_verify(db, run, plan, on_demand=True)
    return public_run(db, run, detail=True)


JUDGE_AGAIN_STATES = {"needs_you", "awaiting_approval"}


def judge_again(db, owner, run_id, body, *, actor):
    """Judge again: verify (when the plan has a verify command) and judge the last turn against the plan as frozen
    now, typically after Edit criteria (agent_plan.set_criteria). The verdict moves the run as after any turn."""
    run = coordinator.load(db, owner, run_id)
    coordinator.ensure_eridani_control(run)
    coordinator.check_revision(run, body.expected_revision)
    if run.state not in JUDGE_AGAIN_STATES or run.state_reason in ("plan_review", "plan_approval"):
        raise DomainError(
            "RUN_NOT_PARKED",
            f"Judge again works while the run needs you or awaits approval (not during a "
            f"plan review); this run is {run.state}.",
            409,
            data={"state": run.state},
        )
    if run.freestyle:
        raise DomainError("FREESTYLE", "Freestyle is on, so the judge is off; turn it off first.", 409)
    plan = coordinator.frozen(db, run)
    if plan is None or not plan.criteria:
        raise DomainError("NO_CRITERIA", "This plan has no success criteria to judge against; edit them first.", 409)
    if not run.turn_seq:
        raise DomainError("NO_TURN", "The agent has not finished a turn to judge yet.", 409)
    if db.scalar(
        select(AgentAttempt.id).where(
            AgentAttempt.run_id == run.id, AgentAttempt.status.in_(("running", "queued"))
        )
    ):
        raise DomainError("VERIFY_RUNNING", "A verification or verdict is still in progress.", 409)
    coordinator.judge_again(db, run, actor=actor)
    return public_run(db, run, detail=True)


def stop_run(db, owner, run_id, body, *, actor):
    run = coordinator.load(db, owner, run_id)
    coordinator.request_stop(
        db, run, actor=actor, mode=body.mode, reason="stopped_by_user", expected_revision=body.expected_revision
    )
    return public_run(db, run)


def close_unconfirmed_stop(db, owner, run_id, body, *, actor):
    """Close a run whose stop the host never confirmed, because the computer is offline and may not come back.

    Stop is desired state and settles only when the host confirms the agent is gone (run_coordinator.request_stop):
    that is the honest record while the computer can still answer. A computer that was retired or re-paired never
    answers, and the run would sit in `stopping` for good, holding its task. This is the owner saying so. The record
    keeps the difference: reason `stop_unconfirmed_closed`, and a history entry that the stop was not confirmed.
    Refused while the host is connected (Force stop is the tool then). If the computer does come back, its
    leftover session is cleaned up like any settled run's (agent_cleanup)."""
    run = coordinator.load(db, owner, run_id)
    coordinator.check_revision(run, body.expected_revision)
    if run.state != "stopping":
        raise DomainError("INVALID_STATE", "Only a run that is stopping can be closed this way.", 409)
    host = db.get(AgentHost, run.host_id) if run.host_id else None
    if host is not None and agent_link.connected(host):
        raise DomainError(
            "HOST_ONLINE",
            "This computer is connected: use Force stop, and the run closes when it confirms.",
            409,
        )
    coordinator.note(run, "stop_unconfirmed_closed", actor=actor.record(), host=host.name if host else None)
    run.stop_reason = "stop_unconfirmed_closed"
    coordinator.finish(db, run, detail="Closed by the owner without the computer confirming that the agent stopped.")
    emit(db, owner, "agent.changed", run.id, run.state_revision)
    return public_run(db, run, detail=True)


def approve(db, owner, run_id, body, *, actor):
    """Accept the work, deferring completion when manual verification still needs PR delivery."""
    run = coordinator.load(db, owner, run_id)
    coordinator.ensure_eridani_control(run, allow_verified_exit=True)
    coordinator.check_revision(run, body.expected_revision)
    if run.state in TERMINAL_RUN_STATES or run.state == "stopping":
        raise DomainError("RUN_SETTLED", "This run is stopping or finished.", 409)
    plan = coordinator.frozen(db, run)
    if run.state_reason == "verify_manual" and plan and plan.completion_policy in ("pr_open", "pr_merged"):
        if not coordinator.manual_pr_ready(db, run, plan):
            request_manual_pr(db, run, body.note, actor)
            return public_run(db, run)
    elif coordinator.manual_verification(run) and run.state != "awaiting_approval":
        raise DomainError(
            "PR_DELIVERY_PENDING",
            "Verification is recorded. The run still needs to finish its pull request checks.",
            409,
        )
    complete_approved(db, run, body.note, actor, f"run-approve:{run.id}")
    return public_run(db, run)


def request_manual_pr(db, run, note, actor):
    from .agent_judge import completion_evidence

    attempt = run_ci.latest(db, run, current=True)
    facts = (attempt.result or {}) if attempt else {}
    verification = {
        "generation": run.generation,
        "plan_revision": run.plan_revision,
        "turn_seq": run.turn_seq,
        "head": facts.get("worktree_head"),
        "note": (note or "").strip()[:2000],
        "actor": actor.record(),
    }
    run.sync_state = {**(run.sync_state or {}), "manual_verification": verification}
    coordinator.note(run, "manual_verification", **verification)
    plan = coordinator.frozen(db, run)
    has_pr = facts.get("pr_url") or completion_evidence(db, run, plan)["pr_urls"]
    if plan.completion_policy == "pr_merged" and has_pr and facts.get("state") != "unpushed":
        coordinator.transition(db, run, "needs_you", actor=actor, reason="awaiting_merge")
    elif (
        run.surf
        and not run.paused
        and not run.freestyle
        and not (run.turn_cap and run.turn_count >= run.turn_cap)
        and not coordinator.past_wall_clock(run, now())
    ):
        coordinator.transition(db, run, "executing", actor=actor, reason="manual_pr_delivery")
        coordinator.say(
            db,
            run,
            "The owner manually verified the work. Push the verified work and open or update "
            "the pull request for this branch. Do not change the verified code or merge the pull request. "
            "Return its URL, or explain what blocked you.",
            "manual_pr_delivery",
            actor=actor,
        )
    else:
        coordinator.transition(
            db,
            run,
            "needs_you",
            actor=actor,
            reason="pr_unknown",
            detail="Your verification is recorded. Resume the worker to push the verified work and open the pull request.",
        )


def complete_approved(db, run, note, actor, key, *, verified_delivery=False):
    """A human completes the run's task (approve, or a merge from Eridani: run_merge.py); the gate then settles the
    run as completed. Approving anything but awaiting_approval records the override and why."""
    from . import agent_sync
    from .domain import execute
    from .linear_sync import for_run

    db.flush()  # The refresh below must not drop what the caller changed on the run.
    override = None if verified_delivery else policy_override(db, run, SimpleNamespace(note=note), actor)
    task = db.get(Task, run.task_id)
    with acting(Actor("human", credential_id=actor.credential_id, reason="approve")), for_run(run.id, "done") as outcome:
        execute(db, run.owner_id, key, "task.complete", {"task_id": task.id, "expected_revision": task.revision})
    db.refresh(run)
    if override:
        # The run's journal says the human accepted the work without the policy's evidence, and why.
        coordinator.note(run, "approve_override", **override)
        completion = (run.sync_state or {}).get("completion") or {}
        run.sync_state = {**(run.sync_state or {}), "completion": {**completion, "policy_override": override}}
    if outcome.get("status"):
        agent_sync.save(run, "done", outcome)


def policy_override(db, run, body, actor):
    """What an approval overrides, or None: approving anything but awaiting_approval accepts the work without the
    judge's met verdict under the completion policy (a required verify pass, a pull request)."""
    if run.state == "awaiting_approval":
        return None
    fact = verification_fact(db, run) or {}
    return {
        "state": run.state,
        "reason": run.state_reason,
        "note": (body.note or "").strip()[:2000],
        "policy": run.completion_policy or "code_ready",
        # The ruleset's last rung (run_ci.py): no local check and no CI, so the human's approval is the verification.
        "manual_verification": run.state_reason == "verify_manual",
        "verification": {
            "verify_id": fact.get("verify_id"),
            "status": fact.get("status"),
            "evidence": fact.get("evidence"),
        }
        if fact
        else None,
        "actor": actor.record(),
    }


# needs_you reasons that only mean "the loop is parked": freestyle resumes the conversation from them.
FREESTYLE_RESUMES = {
    "judge_needs_you",
    "no_progress_gap",
    "verify_missing",
    "verify_infra",
    "no_progress",
    "turn_cap",
    "awaiting_merge",
    "pr_unknown",
    "no_plan",
    "verify_incomplete",
}


def set_freestyle(db, owner, run_id, body, *, actor):
    """Freestyle: the operator talks to the agent directly. Turns are recorded but not verified, judged or counted
    toward the cap, and no gap prompts are sent. A run the judge parked goes back to executing so the conversation
    can continue; turning freestyle off makes the next turn judged again."""
    run = coordinator.load(db, owner, run_id)
    coordinator.ensure_eridani_control(run)
    coordinator.check_revision(run, body.expected_revision)
    if run.state in TERMINAL_RUN_STATES or run.state == "stopping":
        raise DomainError("RUN_SETTLED", "This run is stopping or finished.", 409)
    if bool(run.freestyle) != body.enabled:
        run.freestyle = body.enabled
        coordinator.note(run, "freestyle", enabled=body.enabled, actor=actor.record())
        if body.enabled and run.state == "needs_you" and run.state_reason in FREESTYLE_RESUMES and run.surf:
            coordinator.transition(db, run, "executing", actor=actor, reason="freestyle")
        emit(db, owner, "agent.changed", run.id)
    return public_run(db, run)


def answer_question(db, owner, question_id, body, *, actor):
    question = db.scalar(
        select(AgentQuestion)
        .where(AgentQuestion.id == question_id, AgentQuestion.owner_id == owner)
        .with_for_update()
    )
    if question is None:
        raise DomainError("NOT_FOUND", "That question was not found.", 404)
    coordinator.answer(db, question, [a.model_dump() for a in body.answers], actor=actor)
    run = db.get(AgentRun, question.run_id) if question.run_id else None
    if run is not None:
        sent(run, actor, json.dumps(question.answers, ensure_ascii=False), kind="answer", question_id=question.id)
    return public_question(question)


# ---------------------------------------------------------------- open the run's terminal (terminal.focus)

FOCUS_WAIT_SECONDS = 6.0  # How long the route waits for the host's answer before giving up.
FOCUS_POLL_SECONDS = 0.2
# The host's rejection detail -> the reason the page shows.
FOCUS_REASONS = {"no_desktop": "no_desktop", "unknown_surf": "no_surface"}


def focus_terminal(db, owner, run_id):
    """Queue `terminal.focus` for the run's current surface, or say at once why it cannot be sent.

    Returns `(op_id, None)` when queued, or `(None, reason)`: `no_surface` (the run never got a terminal),
    `host_offline` (no host, or its link is down), `host_too_old` (the host does not advertise `terminal.focus`).
    Nothing about the run changes: the command is quiet (no timeline entry, no history note).
    """
    run = coordinator.load(db, owner, run_id, lock=False)
    if not run.surf:
        return None, "no_surface"
    host = db.get(AgentHost, run.host_id) if run.host_id else None
    if host is None or not agent_link.connected(host):
        return None, "host_offline"
    if "terminal.focus" not in ((host.caps or {}).get("caps") or []):
        return None, "host_too_old"
    row = coordinator.command(db, run, "terminal.focus", {"surf": run.surf}, source="human")
    return row.op_id, None


def focus_result(db, owner, op_id):
    """What became of a queued focus: `{sent: true}`, `{sent: false, reason}`, or None while the host has not
    answered."""
    row = db.scalar(select(AgentCommand).where(AgentCommand.owner_id == owner, AgentCommand.op_id == op_id))
    if row is None:
        return {"sent": False, "reason": "no_answer"}
    if row.status == "executed":
        return {"sent": True, "desktops": ((row.outcome or {}).get("result") or {}).get("desktops")}
    if row.status in ("queued", "sent", "acked"):
        return None
    detail = str((row.outcome or {}).get("detail") or "")
    return {
        "sent": False,
        "reason": FOCUS_REASONS.get(detail, "no_answer" if row.status == "expired" else "failed"),
        **({"detail": detail[:300]} if detail and detail not in FOCUS_REASONS else {}),
    }


def give_up_focus(db, owner, op_id):
    """The wait is over: a focus still queued is canceled so it never raises a tab later."""
    row = db.scalar(
        select(AgentCommand).where(AgentCommand.owner_id == owner, AgentCommand.op_id == op_id).with_for_update()
    )
    if row is not None and row.status == "queued":
        coordinator.settle_command(db, row, "canceled", "nobody is waiting any more")
