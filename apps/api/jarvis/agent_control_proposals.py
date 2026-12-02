"""Two-phase control proposals (propose/confirm/pending) and voice/chat control dispatch."""

import json
import re
from datetime import timedelta

from sqlalchemy import and_, not_, or_, select, update

from . import agent_sessions as sessions
from . import run_coordinator as coordinator
from .agent_actor import Actor
from .config import get_settings
from .domain import DomainError, emit, encode, owned
from .models import ActionChange, AgentWork, Job, StructureRecord, Task, now
from .remotea_hosts import (
    HARNESS_LABELS,
    TargetInput,
    advertised,
    planner_preference,
    planning_default,
    proposed_target,
    readiness_drafted,
    readiness_for,
    resolve_target,
    save_target,
    target_setup,
)
from .session_models import TERMINAL_RUN_STATES, AgentHost, AgentPendingControl, AgentRun, ExecutionTarget

PENDING_TTL = timedelta(days=36500)
# A spoken or typed yes: the request starts with an affirmation and asks for nothing else (is_yes). Joined voice
# speech ("ok cool yes", "yes start the agent") counts; a question or a changed request ("yes but …") does not.
AFFIRMATIVE = re.compile(
    r"^\W*(yes|yeah|yep|yup|sure|ok|okay|confirm|confirmed|do it|go ahead|go|send it|start it|please do)\b",
    re.IGNORECASE,
)
NEGATING = re.compile(
    r"\b(but|instead|actually|not|don[\u2019']?t|no|never|wait|cancel|rather|unless|except|change|different|however|only)\b",
    re.IGNORECASE,
)
YES_CHARS, YES_WORDS = 200, 12

# Which runs a command without a run_id could mean (default: any unsettled run).
PLAUSIBLE = {
    "control.plan_it": lambda r: bool(((r.sync_state or {}).get("brainstorm") or {}).get("open")),
    "control.ideas_tasks": lambda r: ((r.sync_state or {}).get("brainstorm") or {}).get("kind") == "ideate",
    "control.approve": lambda r: r.state == "awaiting_approval",
    "control.plan_review": lambda r: r.state == "needs_you" and r.state_reason in ("plan_review", "plan_approval"),
}

TALK_OFFER = (
    "This task has no success criteria and no PRD yet. When you read the summary, also offer to talk it "
    "through with the agent first. If the owner wants that, call control_start again for the same task "
    "with brainstorm true: it replaces this proposal, and they confirm the new one."
)
PLANNER_SAY = (
    "The summary names the model that will plan. When the owner is speaking, ask in the same breath "
    "whether that model is fine or they want another, naming one or two of `others`. If they name one, "
    "call control_start again for the same task with model set to its id: it replaces this proposal."
)
NEXT = (
    "Read the summary to the owner and ask them to confirm. They can tap Confirm on the card in chat or on the "
    "remotea page, or answer yes in their next message (a short reply that starts with yes, okay, sure or go "
    "ahead); then call control_confirm (pending_id optional: the newest pending action). Never confirm on their "
    "behalf, and never call control_start again after their yes."
)
CHOOSE = (
    "Nothing was done: more than one run fits. Read each candidate to the owner as task · host · branch · state "
    "and ask which one they mean; then call {tool} again with that candidate's run_id."
)
NAME_IT = "Name the task, host and branch this affects when you tell the owner ({label})."


def _control():
    from . import agent_control

    return agent_control


def task_by_name(db, owner, name):
    """A task from a spoken name (navigation_find's matcher) or an exact Linear identifier; one match or ask."""
    from .navigation import find

    keys = sessions.issue_keys(name)
    if len(keys) == 1 and keys[0] == name.strip().upper():
        issue = sessions.known_issues(db, owner, keys).get(keys[0])
        if issue:
            return issue["task_id"]
    found = find(db, owner, name)
    ids = []
    for match in found["matches"]:
        if match["kind"] == "task":
            ids.append(match["id"])
        elif match["kind"] == "record":
            record = db.get(StructureRecord, match["id"])
            if record is not None and record.task_id:
                ids.append(record.task_id)
    ids = list(dict.fromkeys(ids))
    if len(ids) != 1:
        titles = [db.get(Task, i).title for i in ids[:8]]
        raise DomainError(
            "AMBIGUOUS_TASK" if ids else "NOT_FOUND",
            "Which task? " + "; ".join(titles) if ids else f"No task named {name!r}.",
            409 if ids else 404,
            data={"candidates": [{"task_id": i, "title": t} for i, t in zip(ids, titles)]},
        )
    return ids[0]


def device_open_run(db, owner):
    """The run the owner's screen has open (UIContext.open_run_id, sent by the remotea page), when this call runs
    under queued work from that device; None otherwise or when the id is not one of the owner's runs."""
    from .access import execution
    from .ui_control import get_context

    grant = execution.get()
    if not grant or not grant.get("device_id"):
        return None
    run_id = (get_context(owner, grant["device_id"]) or {}).get("open_run_id")
    if not isinstance(run_id, str) or not run_id:
        return None
    return db.scalar(select(AgentRun.id).where(AgentRun.id == run_id, AgentRun.owner_id == owner))


def recipient(db, run):
    """Who a control command affects, as Dani names it before acting: task · host · branch · state."""
    task = db.get(Task, run.task_id) if run.task_id else None
    host = db.get(AgentHost, run.host_id) if run.host_id else None
    title, host_name = (task.title if task else "a task")[:120], ((host.name if host else "") or "remotea")[:80]
    branch = run.branch or "no branch yet"
    return {
        "run_id": run.id,
        "task": title,
        "host": host_name,
        "branch": run.branch or "",
        "state": run.state,
        "label": f"{title} · {host_name} · {branch} · {run.state}",
    }


def ambiguous(db, runs, message):
    """Several runs fit a control command: AMBIGUOUS_RUN with each candidate, which control_command turns into a
    needs_choice result so Dani asks instead of acting."""
    unique = list({r.id: r for r in runs if r is not None}.values())[:8]
    return DomainError("AMBIGUOUS_RUN", message, 409, data={"candidates": [recipient(db, r) for r in unique]})


def run_for(db, owner, target, tool=None):
    """The run a voice command means: by id; by task (several tasks matching the name → every run on them is a
    candidate); else the run open on the owner's screen when it is also the newest run the command fits; else the only
    run it fits. Several plausible runs (or an open run that is not the newest) → AMBIGUOUS_RUN with candidates."""
    control = _control()
    active = AgentRun.state.not_in(TERMINAL_RUN_STATES)
    if target.run_id:
        return coordinator.load(db, owner, target.run_id, lock=False).id
    if target.task_id or target.task:
        try:
            task_ids, named_err = [target.task_id or control.task_by_name(db, owner, target.task)], None
        except DomainError as error:
            if error.code != "AMBIGUOUS_TASK":
                raise
            task_ids, named_err = [c["task_id"] for c in error.data["candidates"]], error
        runs = list(
            db.scalars(
                select(AgentRun)
                .where(AgentRun.owner_id == owner, AgentRun.task_id.in_(task_ids), active)
                .order_by(AgentRun.created_at.desc())
                .limit(8)
            )
        )
        if named_err is not None:
            if not runs:
                raise named_err
            raise ambiguous(db, runs, "Several tasks match that name; say which run you mean.")
        if not runs:
            raise DomainError("NOT_FOUND", "No agent is running on that.", 404)
        return runs[0].id
    fits = PLAUSIBLE.get(tool, lambda r: True)
    running = list(
        db.scalars(
            select(AgentRun)
            .where(AgentRun.owner_id == owner, active)
            .order_by(AgentRun.created_at.desc())
            .limit(10)
        )
    )
    plausible = [r for r in running if fits(r)]
    open_run = control.device_open_run(db, owner)
    if open_run:
        if not plausible or plausible[0].id == open_run:
            return open_run
        raise ambiguous(
            db,
            [db.get(AgentRun, open_run), *plausible],
            "The run open on your screen is not the newest one this could mean; say which.",
        )
    if len(plausible) == 1:
        return plausible[0].id
    if plausible:
        raise ambiguous(db, plausible, "Several agents are running; name the task.")
    if len(running) == 1:
        return running[0].id  # The command then says why it does not apply to this run's state.
    if running:
        raise ambiguous(db, running, "Several agents are running; name the task.")
    raise DomainError("NOT_FOUND", "No agent is running on that.", 404)


def owner_control(db, owner):
    """control.* is personal-workspace only and owner-only (stage F, D1), whoever is calling."""
    from .access import actor as account
    from .access import role
    from .bot_access import shared

    if shared(db, owner) or role(db, owner, account(db, owner), lock=True) != "owner":
        raise DomainError("PERSONAL_WORKSPACE", "Agent control works only in your personal workspace.", 403)


def short_answer(text):
    """The bounds every spoken decision shares: at most 12 words, not a question, no but/not/instead."""
    text = (text or "")[:YES_CHARS].strip()
    if not text or "?" in text or "\uff1f" in text or len(text.split()) > YES_WORDS or NEGATING.search(text):
        return ""
    return text


def is_yes(text):
    """A short affirmation: starts with yes/ok/sure/go ahead…, at most 12 words, no question, no but/not/instead."""
    return bool(AFFIRMATIVE.match(short_answer(text)))


def names_one(text, names):
    """A short answer that names one of the offered places ("run it in jarvis", "jarvis please"): the owner's
    choice is their yes when control_confirm carries that target."""
    text = short_answer(text)
    return bool(text) and any(
        re.search(r"(?<![A-Za-z0-9])" + re.escape(n) + r"(?![A-Za-z0-9])", text, re.IGNORECASE)
        for n in names
        if n
    )


def current_work(db):
    """The queued-work row this call runs under, or None (browser, legacy chat, jobs)."""
    from .access import execution

    grant = execution.get()
    return db.get(AgentWork, grant["id"]) if grant else None


def work_message(row):
    from .work_crypto import unseal

    return str((unseal(row.input_ciphertext) or {}).get("message") or "") if row else ""


def readiness(db, owner, row):
    """readiness_for a pending control.start. The proposal reports it to Dani, the card shows it; confirm checks again."""
    if row.tool != "control.start":
        return {}
    args = row.arguments or {}
    return readiness_for(
        db,
        owner,
        db.get(Task, args.get("task_id")),
        args.get("harness", "claude"),
        args.get("execution_target_id"),
        roles={k: args.get(k) for k in ("reviewer", "worker")} if args.get("reviewer") or args.get("worker") else None,
    )


def proposal_setup(db, owner, row):
    """The setup line for a pending start's resolved target when something there would stall the run (no Eridani
    tools, say) although check_host lets it start; None when the target is ready."""
    try:
        target = resolve_target(
            db,
            owner,
            db.get(Task, (row.arguments or {}).get("task_id")),
            (row.arguments or {}).get("execution_target_id"),
        )
    except DomainError:
        return None
    host = db.get(AgentHost, target.host_id) if target.host_id else None
    return target_setup(db, owner, host, target.host_target, target)["line"]


def proposal(db, owner, result):
    """A control_start proposal as Dani sees it: the pending row plus what still stands in its way, and what to
    tell the owner about it. The picker's data stays on the remotea card."""
    control = _control()
    row = db.get(AgentPendingControl, result.get("pending_id"))
    if row is None or row.tool != "control.start":
        return result
    ready = control.readiness(db, owner, row)
    told, extra = [], {}
    if ready["needs_target"]:
        extra["targets"] = target_options(ready["need"])
        names = ", ".join(t["name"] for t in extra["targets"][:6]) or "none listed yet"
        told.append(
            "No repository is chosen for this task yet. Ask the owner where it should run, naming the "
            f"options in targets ({names}), then call control_confirm with the chosen execution_target_id "
            "(their answer naming one of them counts as their yes); an advertised one is saved for the task's "
            "project first. They can also pick it on the card in chat or on the remotea page. A bare yes "
            "cannot start it until a place is chosen."
        )
    for prob in ready["problems"]:
        if prob.get("blocking", True):
            told.append(
                f"Tell the owner: {prob['message']} ({prob['code']}) Confirming fails until that is "
                "fixed; the proposal stays open until you confirm or decline it."
            )
        else:
            told.append(
                f"Tell the owner: {prob['message']} ({prob['code']}) The run can still start, but its "
                "verification will not pass until that is fixed on the host."
            )
    # The setup line carries the fix; it is skipped while a problem that makes confirming fail anyway stands (a
    # freestyle-lifted MCP_UNCONFIGURED or a warning does not count, so the owner still hears how to fix them).
    stuck = any(p.get("blocking", True) and not p.get("freestyle_ok") for p in ready["problems"])
    setup = control.proposal_setup(db, owner, row) if ready["target"] and not stuck else None
    if setup:
        told.append(f"Also tell the owner before they confirm: {setup}")
    return {
        **result,
        "task_id": row.arguments.get("task_id"),
        "needs_target": ready["needs_target"],
        "target": ready["target"],
        "problems": ready["problems"],
        **extra,
        **({"next": " ".join(told) + " " + result.get("next", "")} if told else {}),
    }


def target_options(need):
    """The picker's choices as Dani reads them out: saved targets by id, then advertised ones not saved yet by the
    key control_confirm accepts (host:<host_id>:<host_target>; the same options the remotea card offers)."""
    saved = [
        {
            "execution_target_id": t["id"],
            "name": t.get("name") or t["host_target"],
            "repo": t.get("repo") or "",
            "saved": True,
        }
        for t in need.get("candidates") or []
    ]
    known = {(t["host_id"], t["host_target"]) for t in need.get("candidates") or []}
    offered = [
        {
            "execution_target_id": f"host:{t['host_id']}:{t['host_target']}",
            "name": t["host_target"],
            "repo": t.get("repo") or "",
            "host": t.get("host_name") or "",
            "saved": False,
        }
        for t in need.get("advertised") or []
        if (t["host_id"], t["host_target"]) not in known
    ]
    return [*saved, *offered]


def target_scope(need):
    """Where a picked target is remembered, as the card defaults it: the nearest record that is not the task itself
    (its project), else the task's own record, else only this task (None)."""
    records = need.get("records") or []
    nearest = next((r for r in records if r.get("type_id") and r.get("type_id") != "task"), records[0] if records else None)
    return nearest["id"] if nearest else None


def chosen_target(db, owner, row, choice):
    """control_confirm's execution_target_id: a saved target's id as is; an advertised target's key is saved first
    (save_target, for the task's nearest record, else the task) exactly as the card's picker does."""
    if not choice or not choice.startswith("host:"):
        return choice
    ready = _control().readiness(db, owner, row)
    need = ready.get("need") or {}
    host_id, _, host_target = choice[5:].partition(":")
    match = next(
        (a for a in advertised(db, owner) if a["host_id"] == host_id and a["host_target"] == host_target),
        None,
    )
    if match is None or not need:
        raise DomainError(
            "NOT_FOUND",
            "That repository is not offered by a connected remotea server.",
            404,
            data={"targets": target_options(need)},
        )
    record_id = target_scope(need)
    body = TargetInput(
        host_id=host_id,
        host_target=host_target,
        repo=match["repo"],
        worktree_root=match["worktree_root"],
        **({"record_id": record_id} if record_id else {"task_id": need["task_id"]}),
    )
    return save_target(db, owner, body)["id"]


def planner_preview(db, owner, target, harness, model):
    """For a start proposal: the model that will plan, and the others that computer offers, so Dani can say which
    it is and the owner can ask for another before saying yes. None when the computer has reported no models."""
    host = db.get(AgentHost, target.host_id) if target is not None and target.host_id else None
    catalog = [
        m
        for m in ((host.caps or {}).get("model_catalog", []) if host else [])
        if isinstance(m, dict) and m.get("harness") == harness and m.get("model")
    ]
    if not catalog:
        return None
    usual = next((m["model"] for m in catalog if m.get("default") or m.get("is_default") or m.get("isDefault")), None)
    managed = bool(
        coordinator.host_cap(db, host.id, "managed.sessions")
        and ((host.caps or {}).get("harnesses", {}).get(harness) or {}).get("managed")
    )
    chosen = model or (planning_default(catalog, harness, planner_preference(db, owner)) if managed else None) or usual

    def _label(name):
        return next((m.get("label") or name for m in catalog if m["model"] == name), name)

    return {
        "model": chosen,
        "label": _label(chosen) if chosen else None,
        "chosen_by": "owner" if model else "default",
        "others": [
            {"model": m["model"], "label": m.get("label") or m["model"]} for m in catalog if m["model"] != chosen
        ][:8],
        "say": PLANNER_SAY if not model else None,
    }


def unshaped(task) -> bool:
    """Has nobody said yet what done means for this task? Then talking it through first is worth offering."""
    return not task.prd_note_id and (not task.success_criteria or readiness_drafted(task))


def pending_reply(row):
    return {
        "status": "pending_confirmation",
        "pending_id": row.id,
        "summary": row.summary,
        "expires_at": row.expires_at.isoformat() if row.expires_at else None,
    }


def propose(db, owner, account, tool, args, actor):
    """control_start / control_message from Dani: resolve and validate now, act only after the owner confirms."""
    control = _control()
    work, planner = control.current_work(db), None
    if tool == "control.start":
        task = owned(db, Task, args.task_id or control.task_by_name(db, owner, args.task), owner)
        arguments, run_id = {"task_id": task.id, "harness": args.harness}, None
        if args.model:
            arguments["model"] = args.model
        if args.effort:
            arguments["effort"] = args.effort
        if args.permission_profile:
            arguments["permission_profile"] = args.permission_profile
        # Hyperplan roles travel with the proposal; the summary names them so the owner's yes covers them.
        extras = []
        if args.reviewer is not None:
            arguments["reviewer"] = args.reviewer.model_dump()
            arguments["rounds"], arguments["approve_final"] = args.rounds, args.approve_final
            extras.append(
                f"{HARNESS_LABELS.get(args.reviewer.harness, args.reviewer.harness)}"
                f"{' ' + args.reviewer.model if args.reviewer.model else ''} reviewing ({args.rounds} round"
                f"{'s' if args.rounds != 1 else ''})"
            )
        if args.worker is not None:
            arguments["worker"] = args.worker.model_dump()
            arguments.setdefault("approve_final", args.approve_final)
            extras.append(
                f"{HARNESS_LABELS.get(args.worker.harness, args.worker.harness)}"
                f"{' ' + args.worker.model if args.worker.model else ''} working"
            )
        if args.brainstorm:
            arguments["brainstorm"] = True
            extras.append("talking it through with you before it plans")
        # Where it runs is settled now when it can be (the card then names it); without a target the card asks.
        target = proposed_target(db, owner, task)
        if target is not None:
            arguments["execution_target_id"] = target.id
        planner = planner_preview(db, owner, target, args.harness, args.model)
        if planner and planner["model"]:
            extras.insert(0, f"{planner['label']} planning")
        summary = (
            f"Start {'Codex' if args.harness == 'codex' else 'Claude Code'} on \u201c{task.title[:200]}\u201d"
            + (f" in {(target.name or target.host_target)[:100]}" if target is not None else "")
            + (" with " + " and ".join(extras) if extras else "")
        )
    else:
        run = coordinator.load(db, owner, control.run_for(db, owner, args, tool), lock=False)
        task = db.get(Task, run.task_id)
        arguments, run_id = {"run_id": run.id, "text": args.text, "mode": args.mode}, run.id
        verb = "Interrupt and steer" if args.mode == "steer" else "Send to"
        summary = f"{verb} the agent on \u201c{(task.title if task else '')[:200]}\u201d: \u201c{args.text[:300]}\u201d"

    same = db.scalar(
        select(AgentPendingControl)
        .where(
            AgentPendingControl.owner_id == owner,
            AgentPendingControl.account_id == account,
            AgentPendingControl.tool == tool,
            AgentPendingControl.arguments == arguments,
            AgentPendingControl.status == "pending",
            or_(AgentPendingControl.expires_at.is_(None), AgentPendingControl.expires_at > now()),
        )
        .order_by(AgentPendingControl.created_at.asc())
        .limit(1)
    )
    if same is not None:
        # The model proposed the same thing again (a new chat turn does not carry the earlier pending_id).
        # If this request is the owner's plain yes to that proposal, it is the confirmation; otherwise hand the
        # existing proposal back rather than stacking another card on the remotea page.
        via = owners_yes(db, owner, same, work)
        if via:
            return control.decide(db, owner, same.id, confirm=True, via=via, actor=actor)
        return {**pending_reply(same), "next": "This was already proposed and is still waiting for the owner. " + NEXT}
    offer = None
    if tool == "control.start":
        # A changed start for the same task replaces the one still waiting (the owner asked to talk it through
        # after all, or picked another agent): one card per task, and the yes is never ambiguous between them.
        for old in db.scalars(
            select(AgentPendingControl).where(
                AgentPendingControl.owner_id == owner,
                AgentPendingControl.account_id == account,
                AgentPendingControl.tool == tool,
                AgentPendingControl.status == "pending",
                AgentPendingControl.arguments["task_id"].astext == arguments["task_id"],
            )
        ):
            old.status, old.decided_at, old.decided_via = "declined", now(), "replaced"
        if not args.brainstorm and args.reviewer is None and unshaped(task):
            offer = TALK_OFFER
    row = AgentPendingControl(
        owner_id=owner,
        account_id=account,
        work_id=work.id if work else None,
        tool=tool,
        arguments=arguments,
        summary=summary,
        run_id=run_id,
        status="pending",
        actor=actor.record(),
        decided_via="",
        expires_at=None,
    )
    db.add(row)
    db.flush()
    emit(db, owner, "agent.changed", run_id or row.id)
    return {
        **pending_reply(row),
        **({"offer": offer} if offer else {}),
        **({"planner": planner} if planner else {}),
        "next": "Nothing was sent yet. " + NEXT,
    }


def owners_yes(db, owner, row, work, *, chosen=()):
    """Is this request the owner's own plain yes to `row`? The same rule spoken_confirmation enforces: a later
    request of the same account, not the one that proposed it, whose message is a short affirmation (is_yes) or,
    when confirming with a chosen target, names it (`chosen`: that target's names), and `row` is the newest
    proposal that request could mean. Returns the channel ("voice"/"chat") or None."""
    if work is None or work.credential_id or row.work_id == work.id or row.account_id != work.account_id:
        return None
    # The yes must be unambiguous: no *different* action proposed after this one (identical twins are this one).
    later = db.scalar(
        select(AgentPendingControl.id)
        .where(
            AgentPendingControl.owner_id == owner,
            AgentPendingControl.account_id == work.account_id,
            AgentPendingControl.status == "pending",
            not_proposed_by(work),
            AgentPendingControl.created_at > row.created_at,
            not_(and_(AgentPendingControl.tool == row.tool, AgentPendingControl.arguments == row.arguments)),
        )
        .limit(1)
    )
    job = db.get(Job, work.id)
    message = _control().work_message(work)
    if later or job is None or job.created_at < row.created_at or not (is_yes(message) or names_one(message, chosen)):
        return None
    return "voice" if work.voice_session_id else "chat"


def public_pending(row):
    return encode(
        {
            "id": row.id,
            "tool": row.tool,
            "summary": row.summary,
            "run_id": row.run_id,
            "task_id": (row.arguments or {}).get("task_id") if row.tool == "control.start" else None,
            "status": row.status,
            "created_at": row.created_at,
            "expires_at": row.expires_at,
            "decided_via": row.decided_via,
            "decided_at": row.decided_at,
        }
    )


def pending_list(db, owner):
    """The remotea page's open proposals, each with readiness() so a start without a target shows the picker."""
    control = _control()
    # decide() refuses an expired row but its transaction rolls back; settle them here so they read as expired.
    db.execute(
        update(AgentPendingControl)
        .where(
            AgentPendingControl.owner_id == owner,
            AgentPendingControl.status == "pending",
            AgentPendingControl.expires_at <= now(),
        )
        .values(status="expired")
    )
    rows = db.scalars(
        select(AgentPendingControl)
        .where(
            AgentPendingControl.owner_id == owner,
            AgentPendingControl.status == "pending",
            or_(AgentPendingControl.expires_at.is_(None), AgentPendingControl.expires_at > now()),
        )
        .order_by(AgentPendingControl.created_at.desc())
        .limit(20)
    )
    return [{**public_pending(r), **control.readiness(db, owner, r)} for r in rows]


def decide(db, owner, pending_id, *, confirm, via, actor, execution_target_id=None):
    """Run (or drop) a pending control. `via` is "app" for the remotea page, else "voice"/"chat" (control_confirm).

    A start that still needs a target is refused with NEEDS_TARGET and stays pending (the transaction rolls
    back); the page's picker then confirms again with `execution_target_id`."""
    from .access import actor as account

    control = _control()
    row = db.scalar(
        select(AgentPendingControl)
        .where(AgentPendingControl.id == pending_id, AgentPendingControl.owner_id == owner)
        .with_for_update()
    )
    if row is None:
        raise DomainError("NOT_FOUND", "That pending agent action was not found.", 404)
    if row.status != "pending":
        raise DomainError(
            "PENDING_CLOSED", f"That agent action was already {row.status}.", 409, data={"status": row.status}
        )
    if row.expires_at and row.expires_at <= now():
        # Refused, so this transaction rolls back: pending_list() marks the row expired.
        raise DomainError("PENDING_EXPIRED", "That agent action expired; ask again.", 409)
    row.decided_at, row.decided_via = now(), via
    if not confirm:
        row.status = "declined"
        emit(db, owner, "agent.changed", row.run_id or row.id)
        return public_pending(row)
    # The proposer stays on record; the owner's confirmation is what lets it through.
    confirmed = Actor(actor.kind, credential_id=actor.credential_id, reason="confirmed:" + row.id)
    args = row.arguments
    if row.tool == "control.start":
        result = control.start_run(
            db,
            owner,
            row.account_id or account(db, owner),
            control.StartInput(
                task_id=args["task_id"],
                harness=args.get("harness", "claude"),
                execution_target_id=execution_target_id or args.get("execution_target_id"),
                **{
                    k: args[k]
                    for k in (
                        "model",
                        "effort",
                        "permission_profile",
                        "reviewer",
                        "worker",
                        "rounds",
                        "approve_final",
                        "brainstorm",
                    )
                    if k in args
                },
            ),
            actor=confirmed,
        )
        run = coordinator.load(db, owner, result["id"])
        coordinator.note(run, "confirmed", pending_id=row.id, proposed_by=row.actor, via=via)
        row.run_id = result["id"]
    else:
        run = coordinator.load(db, owner, args["run_id"])
        coordinator.note(run, "confirmed", pending_id=row.id, proposed_by=row.actor, via=via)
        result = control.send_message(
            db,
            owner,
            args["run_id"],
            control.MessageInput(text=args["text"], mode=args["mode"]),
            actor=confirmed,
        )
    row.status, row.result = "confirmed", {"run_id": result.get("id")}
    # Identical proposals still open (from before duplicates were folded) are settled by this one.
    for twin in db.scalars(
        select(AgentPendingControl).where(
            AgentPendingControl.owner_id == owner,
            AgentPendingControl.tool == row.tool,
            AgentPendingControl.arguments == row.arguments,
            AgentPendingControl.status == "pending",
            AgentPendingControl.id != row.id,
        )
    ):
        twin.status, twin.decided_at, twin.decided_via, twin.result = "superseded", now(), via, {"by": row.id}
    return {**public_pending(row), "run": result}


def spoken_confirmation(db, owner, args):
    """control_confirm from Dani: only a later request from the owner that is itself a short yes, for the newest
    pending action of that account (so the yes is unambiguous). Declining needs no proof."""
    control = _control()
    work = control.current_work(db)
    if work is None or work.credential_id:
        raise DomainError("CONFIRM_IN_APP", "Confirm this on the remotea page.", 403)
    row = pending_for(db, owner, work, args.pending_id)
    if args.decision == "decline" or row.status != "pending":
        return "chat"  # Declining needs no proof; a closed one is refused by decide().
    via = owners_yes(db, owner, row, work, chosen=choice_names(db, owner, row, args.execution_target_id))
    if not via:
        raise DomainError(
            "CONFIRMATION_REQUIRED",
            "Only the owner's own yes confirms this: a later message of theirs that starts with yes, "
            "okay, sure, go ahead or do it, is short, and asks for nothing else (not a question, not "
            "\u201cyes but \u2026\u201d). Ask them, or let them tap Confirm on the remotea page.",
            409,
            data={"pending_id": row.id},
        )
    return via


def choice_names(db, owner, row, choice):
    """The names the owner may answer with for `choice` (an entry of the proposal's targets): its saved name and
    host target, so "jarvis" or "run it in jarvis" confirms a start that asked where to run."""
    if not choice or row.tool != "control.start":
        return ()
    need = _control().readiness(db, owner, row).get("need") or {}
    for option in target_options(need):
        if option["execution_target_id"] == choice:
            names = {option["name"], option.get("repo", "").rstrip("/").rsplit("/", 1)[-1]}
            if option["saved"]:
                target = db.get(ExecutionTarget, choice)
                if target is not None:
                    names |= {target.name, target.host_target}
            return tuple(n for n in names if n)
    return ()


def not_proposed_by(work):
    return or_(AgentPendingControl.work_id.is_(None), AgentPendingControl.work_id != work.id)


def pending_for(db, owner, work, pending_id):
    """The named pending action, or without an id the newest one of this account not proposed by this request."""
    if pending_id:
        row = db.get(AgentPendingControl, pending_id)
    else:
        row = db.scalar(
            select(AgentPendingControl)
            .where(
                AgentPendingControl.owner_id == owner,
                AgentPendingControl.account_id == work.account_id,
                AgentPendingControl.status == "pending",
                or_(AgentPendingControl.expires_at.is_(None), AgentPendingControl.expires_at > now()),
                not_proposed_by(work),
            )
            .order_by(AgentPendingControl.created_at.desc())
            .limit(1)
        )
    if row is None or row.owner_id != owner:
        raise DomainError("NOT_FOUND", "That pending agent action was not found.", 404)
    return row


def journal_control(db, owner, tool, command_id, result):
    """Agent control in the action journal: visible, never undoable (stage F, M5)."""
    from uuid import uuid4

    from .access import actor as account
    from .work_crypto import seal

    if not get_settings().integration_encryption_key or not isinstance(result, dict):
        return
    title = result.get("summary") or (result.get("task") or {}).get("title") or tool
    entity = result.get("run_id") or result.get("id") or command_id
    after = {
        "title": str(title)[:300],
        "status": result.get("status") or result.get("state"),
        "_undo_blocked": "Agent control cannot be undone here; stop the run on the remotea page instead.",
    }
    db.add(
        ActionChange(
            id=str(uuid4()),
            owner_id=owner,
            account_id=account(db, owner),
            command_id=command_id,
            tool=tool,
            entity_kind="agent_run",
            entity_id=str(entity)[:36],
            before_ciphertext=None,
            after_ciphertext=seal(after),
        )
    )


def mutate(db, owner, tool, args, command_id):
    """domain.mutate entrance for control.* (voice, chat). start is two-phase (propose, then the owner confirms);
    message is two-phase unless owner-origin work names a run (explicit selection or open run on screen);
    status, stop and answer stay immediate."""
    result = control_command(db, owner, tool, args)
    if tool == "control.start" and isinstance(result, dict) and result.get("status") == "pending_confirmation":
        result = proposal(db, owner, result)
    if not (isinstance(result, dict) and result.get("status") == "needs_choice"):
        journal_control(db, owner, tool, command_id, result)  # needs_choice did nothing; nothing to journal.
    return result


def needs_choice(tool, error):
    return {
        "status": "needs_choice",
        "tool": tool.replace(".", "_"),
        "message": error.message,
        "candidates": error.data["candidates"],
        "next": CHOOSE.format(tool=tool.replace(".", "_")),
    }


def control_command(db, owner, tool, args):
    """E-Q6: a command whose run could be one of several returns needs_choice (each candidate as task · host · branch
    · state) instead of acting; one that acts names its recipient so Dani's sentence is grounded."""
    try:
        result = _control().control_dispatch(db, owner, tool, args)
    except DomainError as error:
        if error.code == "AMBIGUOUS_RUN" and (error.data or {}).get("candidates"):
            return needs_choice(tool, error)
        raise
    return result


def named(db, result, run_id):
    """The result with its recipient: who the command affected (or, for a proposal, will affect)."""
    run = db.get(AgentRun, run_id) if run_id else None
    if run is None or not isinstance(result, dict):
        return result
    who = recipient(db, run)
    return {
        **result,
        "recipient": who,
        "next": (NAME_IT.format(label=who["label"]) + " " + result.get("next", "")).strip(),
    }


def pending_choices(db, owner, work):
    """control_confirm without a pending_id: the distinct proposals of this account it could mean (newest first)."""
    rows = db.scalars(
        select(AgentPendingControl)
        .where(
            AgentPendingControl.owner_id == owner,
            AgentPendingControl.account_id == work.account_id,
            AgentPendingControl.status == "pending",
            or_(AgentPendingControl.expires_at.is_(None), AgentPendingControl.expires_at > now()),
            not_proposed_by(work),
        )
        .order_by(AgentPendingControl.created_at.desc())
        .limit(10)
    )
    seen, unique = set(), []
    for row in rows:
        key = (row.tool, json.dumps(row.arguments, sort_keys=True))
        if key not in seen:
            seen.add(key)
            unique.append(row)
    return unique


def pending_recipient(db, owner, row):
    """A proposal as a candidate: what it would affect (the run for a message; task, place and branch for a start)."""
    control = _control()
    run = db.get(AgentRun, row.run_id) if row.run_id else None
    if row.tool == "control.message" and run is not None:
        return {**recipient(db, run), "pending_id": row.id, "summary": row.summary}
    task = db.get(Task, (row.arguments or {}).get("task_id")) if (row.arguments or {}).get("task_id") else None
    target_id = (row.arguments or {}).get("execution_target_id")
    target = db.get(ExecutionTarget, target_id) if target_id else None
    title = (task.title if task else "a task")[:120]
    place = ((target.name or target.host_target) if target else "no repository chosen yet")[:80]
    branch = control.branch_for(db, owner, task) if task else ""
    return {
        "pending_id": row.id,
        "run_id": None,
        "task": title,
        "host": place,
        "branch": branch,
        "state": "not started",
        "summary": row.summary,
        "label": f"{title} · {place} · {branch or 'new branch'} · not started",
    }


def control_dispatch(db, owner, tool, args):
    from .access import actor as account
    from .agent_actor import current

    control = _control()
    control.agent_link.gate(db, owner)
    control.owner_control(db, owner)
    actor = current()
    if tool == "control.message":
        work = control.current_work(db)
        if work is not None and not work.credential_id:
            selected = args.run_id or args.task_id or control.device_open_run(db, owner)
            if control._is_approved_phrase(control.work_message(work)) and control._is_approved_phrase(args.text):
                from uuid import UUID as ActionUUID

                candidate_runs = (
                    [coordinator.load(db, owner, control.run_for(db, owner, args, tool))]
                    if selected
                    else list(
                        db.scalars(
                            select(AgentRun).where(
                                AgentRun.owner_id == owner, AgentRun.state.not_in(TERMINAL_RUN_STATES)
                            )
                        )
                    )
                )
                approved = control._intercept_semantic_approval(
                    db,
                    owner,
                    candidate_runs,
                    actor=Actor("human"),
                    action_id=ActionUUID(work.id),
                    work_created_at=work.created_at,
                )
                if approved is not None:
                    return approved
            # Only owner-origin work with an explicit selection can bypass the proposal step.
            if selected:
                run_id = control.run_for(db, owner, args, tool)
                return control.send_message(
                    db, owner, run_id, control.MessageInput(text=args.text, mode=args.mode), actor=actor
                )
    if tool in ("control.start", "control.message"):
        result = control.propose(db, owner, account(db, owner), tool, args, actor)
        if tool != "control.message":
            return result
        row = db.get(AgentPendingControl, result.get("pending_id") or result.get("id") or "")
        return named(db, result, (row.run_id if row is not None else None) or (result.get("run") or {}).get("id"))
    if tool == "control.confirm":
        work = control.current_work(db)
        if args.decision == "confirm" and not args.pending_id and work is not None and not work.credential_id:
            choices = pending_choices(db, owner, work)
            if len(choices) > 1:
                return {
                    "status": "needs_choice",
                    "tool": "control_confirm",
                    "message": "Several proposals are waiting for the owner's confirmation.",
                    "candidates": [pending_recipient(db, owner, r) for r in choices],
                    "next": "Nothing was confirmed. Read each waiting proposal to the owner as task · host · branch "
                    "· state and ask which one they mean. A spoken yes confirms only the newest (call "
                    "control_confirm with its pending_id after their yes); an older one is confirmed on the "
                    "remotea page, or after declining the newer ones.",
                }
        via = spoken_confirmation(db, owner, args)
        row = pending_for(db, owner, work, args.pending_id)
        confirm = args.decision == "confirm"
        target_id = chosen_target(db, owner, row, args.execution_target_id) if confirm else None
        result = control.decide(db, owner, row.id, confirm=confirm, via=via, actor=actor, execution_target_id=target_id)
        return named(db, result, (result.get("run") or {}).get("id")) if confirm else result
    if tool == "control.approve":
        run = coordinator.load(db, owner, control.run_for(db, owner, args, tool), lock=False)
        if run.state != "awaiting_approval":
            reason_text = control.REASON_TEXT.get(run.state_reason) or run.state_reason
            raise DomainError(
                "NOT_AWAITING_APPROVAL",
                f"This run is {run.state}"
                + (f" ({reason_text})" if run.state_reason else "")
                + ", not awaiting approval; only a run the judge passed can be approved here. Approving "
                "from the remotea page completes the task in any state.",
                409,
                data={"run_id": run.id, "state": run.state, "state_reason": run.state_reason},
            )
        result = control.approve(db, owner, run.id, control.ApproveInput(expected_revision=run.state_revision), actor=actor)
        return named(
            db,
            {
                "status": "approved",
                "run_id": run.id,
                "task": result["task"],
                "state": result["state"],
                "next": "The task is complete (approved by the owner, a human decision) and the run is "
                "settling; nothing else is needed.",
            },
            run.id,
        )
    if tool == "control.plan_review":
        from .agent_plan import PlanDecision, PlanReviewInput, review_plan

        run = coordinator.load(db, owner, control.run_for(db, owner, args, tool), lock=False)
        plan = coordinator.frozen(db, run)
        if run.state == "needs_you" and run.state_reason == "plan_approval":
            if args.action is None:
                raise DomainError(
                    "INVALID_ARGUMENT",
                    "This run waits for the owner's approval of the final plan: pass action approve or revise (with their note).",
                )
            body = PlanReviewInput(action=args.action, note=args.note, expected_revision=run.state_revision)
            result = review_plan(db, owner, run.id, body, actor=actor)
            return named(
                db,
                {
                    "status": "plan_" + ("approved" if args.action == "approve" else "revised"),
                    "run_id": run.id,
                    "task": result["task"],
                    "state": result["state"],
                    "next": (
                        "The plan is approved; the work starts"
                        + (" in a fresh worker session" if result["state"] == "handing_off" else "")
                        + "."
                    )
                    if args.action == "approve"
                    else "The planner is revising the plan with the owner's note.",
                },
                run.id,
            )
        if args.action is not None:
            raise DomainError(
                "NO_PLAN_APPROVAL",
                f"This run is {run.state}"
                + (f" ({run.state_reason})" if run.state_reason else "")
                + ", not waiting for the final plan's approval.",
                409,
                data={"state": run.state},
            )
        if run.state != "needs_you" or run.state_reason != "plan_review" or plan is None or not plan.proposals:
            raise DomainError(
                "NO_PLAN_REVIEW",
                f"This run is {run.state}"
                + (f" ({run.state_reason})" if run.state_reason else "")
                + ", not waiting for a plan review.",
                409,
                data={"run_id": run.id, "state": run.state, "state_reason": run.state_reason},
            )
        body = PlanReviewInput(
            decisions=[PlanDecision(**d.model_dump()) for d in args.decisions],
            verify=args.verify,
            completion_policy=args.completion_policy,
            expected_revision=run.state_revision,
        )
        result = review_plan(db, owner, run.id, body, actor=actor)
        return named(
            db,
            {
                "status": "plan_reviewed",
                "run_id": run.id,
                "task": result["task"],
                "state": result["state"],
                "plan_revision": (result.get("plan") or {}).get("revision"),
                "next": "The plan is frozen and the agent is executing against it.",
            },
            run.id,
        )
    if tool == "control.plan_it":
        from . import run_brainstorm

        run = coordinator.load(db, owner, control.run_for(db, owner, args, tool))
        run_brainstorm.plan_it(db, run, actor=actor)
        return named(
            db,
            {
                "status": "planning",
                "run_id": run.id,
                "state": run.state,
                "next": "The conversation is over and the agent is writing the plan from it. control_status "
                "shows it under plan_approval when it arrives (usually within a minute); read it to "
                "the owner then, and approve or send it back with control_plan_review.",
            },
            run.id,
        )
    if tool == "control.ideas_tasks":
        from . import run_ideas

        run = coordinator.load(db, owner, control.run_for(db, owner, args, tool))
        items = run_ideas.state(run).get("items") or []
        wrong = [n for n in args.numbers if n < 1 or n > len(items)]
        if wrong:
            raise DomainError(
                "INVALID_ARGUMENT",
                f"There {'is' if len(items) == 1 else 'are'} {len(items)} idea"
                f"{'' if len(items) == 1 else 's'} on the list; {wrong[0]} is not one of them.",
            )
        made = run_ideas.make_tasks(
            db,
            owner,
            run.id,
            run_ideas.MakeTasksInput(idea_ids=[items[n - 1]["id"] for n in dict.fromkeys(args.numbers)]),
            actor=actor,
        )
        return named(
            db,
            {
                "status": "tasks_made",
                "run_id": run.id,
                "created": made["created"],
                "next": "Tell the owner which tasks were made (an idea chosen before makes no second task). "
                "Each is an ordinary task; offer to start one with brainstorm true to shape it.",
            },
            run.id,
        )
    if tool == "control.stop":
        run_id = control.run_for(db, owner, args, tool)
        return named(db, control.stop_run(db, owner, run_id, control.StopInput(mode=args.mode), actor=actor), run_id)
    if tool == "control.answer":
        # The question or interview id names its run exactly, so an answer is never ambiguous; it still names it.
        if args.interview_id:
            from .agent_plan import InterviewAnswers, answer_interview

            result = answer_interview(db, owner, args.interview_id, InterviewAnswers(answers=args.responses), actor=actor)
        else:
            result = control.answer_question(
                db,
                owner,
                args.question_id,
                control.AnswerInput(answers=[control.AnswerItem(**a.model_dump()) for a in args.answers]),
                actor=actor,
            )
        return named(db, result, result.get("run_id") if isinstance(result, dict) else None)
    raise DomainError("INVALID_ARGUMENT", "That action is not available.")


def spoken_pending(db, owner):
    """Open control_start / control_message proposals as Dani reads them: the summary to confirm, and for a start
    without a place, the target options control_confirm accepts."""
    items = []
    for row in pending_list(db, owner):
        item = {
            "pending_id": row["id"],
            "tool": row["tool"],
            "summary": row["summary"],
            "expires_at": row["expires_at"],
            "task_id": row.get("task_id"),
            "run_id": row.get("run_id"),
        }
        if row.get("needs_target"):
            item.update(needs_target=True, targets=target_options(row.get("need") or {}))
        if row.get("problems"):
            item["problems"] = row["problems"]
        items.append(item)
    return items


def open_proposal(db, owner, account):
    """Does this account have a proposal waiting for the owner (pending, not expired)? work_runner preloads the
    confirm tools for the next turn when it does, so a bare yes needs no discovery round."""
    return (
        db.scalar(
            select(AgentPendingControl.id)
            .where(
                AgentPendingControl.owner_id == owner,
                AgentPendingControl.account_id == account,
                AgentPendingControl.status == "pending",
                or_(AgentPendingControl.expires_at.is_(None), AgentPendingControl.expires_at > now()),
            )
            .limit(1)
        )
        is not None
    )
