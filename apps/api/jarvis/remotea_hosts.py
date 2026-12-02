"""Host, execution target, readiness, setup, and worktree maintenance helpers for remotea."""

import re
from typing import Literal
from uuid import UUID

from pydantic import BaseModel, ConfigDict, Field
from sqlalchemy import select

from . import agent_link
from . import agent_sessions as sessions
from . import run_coordinator as coordinator
from .agent_actor import active_run
from .domain import DomainError, emit, encode, owned
from .models import OwnerSettings, StructureRecord, Task, now
from .session_models import (
    TERMINAL_RUN_STATES,
    AgentCommand,
    AgentHost,
    AgentRun,
    AgentSessionRule,
    ExecutionTarget,
)

HARNESSES = {"claude": "opus", "codex": "gpt-5.6-sol"}
DISABLED_HARNESSES = {"opencode": "OpenCode control stays off until its adapter is tested."}
HARNESS_LABELS = {"claude": "Claude Code", "codex": "Codex"}
MODEL = r"^[A-Za-z0-9][A-Za-z0-9._:/@\[\]-]{0,79}$"

PLANNING_ALIASES = {"claude": "fable"}
PLANNING_MODELS = {"claude": re.compile(r"^claude-fable-(\d+)(?:-(\d+))?$")}
PLANNER_KEY = "remotea_planner_model"  # Owner setting: "strongest" (default), "host", or a model's id.

TARGET_FACTS = ("harnesses", "verify", "enabled", "launch", "verify_status", "mcp", "template", "prepare")
# A host-advertised verify timeout outside (0, this] is ignored: the coordinator's default deadline applies.
VERIFY_TIMEOUT_MAX = 4 * 3600

UNMERGED_KINDS = ("dirty", "unpushed", "unmerged", "unknown")
WORKTREE_FIELDS = (
    "target",
    "path",
    "branch",
    "base",
    "base_ref",
    "head",
    "active",
    "ahead",
    "behind",
    "unpushed",
    "upstream",
    "merged",
    "merged_reason",
    "uncommitted",
    "untracked",
    "ignored",
    "candidate",
    "reasons",
)
FOLDER_MISSING = "folder missing"

CONFIG_FILE = "~/.config/remotea/eridani.json"
RELOAD = "Save eridani.json; remotea reconnects within 30 seconds and its next hello carries the change."
TOO_OLD = "unknown (host too old)"
SETUP_HINT = "Settings → Connections → remotea lists every problem with its fix."
SETUP_FIX = (
    "run `remotea eridani setup` in WSL and paste a setup code from Settings → Connections → remotea "
    "(New setup code) when asked"
)


class Input(BaseModel):
    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True)


class RoleInput(Input):
    """A role's harness and model (hyperplan): the reviewer or the worker. model None = the harness default."""

    harness: str = Field(max_length=20)
    model: str | None = Field(default=None, pattern=MODEL)
    effort: str | None = Field(default=None, max_length=40)
    permission_profile: Literal["read-only", "workspace-write"] | None = None


class TargetInput(Input):
    host_id: str = Field(max_length=36)
    host_target: str = Field(pattern=r"^[A-Za-z0-9._-]{1,64}$")
    repo: str = Field(default="", max_length=1000)
    worktree_root: str = Field(default="", max_length=1000)
    name: str = Field(default="", max_length=200)
    # Save the choice for this task, or once for a record in the task's chain (its client or project).
    task_id: str | None = Field(default=None, max_length=36)
    record_id: str | None = Field(default=None, max_length=36)


def planner_preference(db, owner) -> str:
    """What the owner wants planners to run on when a start names no model (Settings, "Planning model")."""
    row = db.get(OwnerSettings, owner)
    return str((row.values if row else {}).get(PLANNER_KEY) or "strongest")


def planning_default(catalog, harness, prefer="strongest"):
    """The model a planner runs on when none was chosen, or None to use the host's default. `prefer` is the owner's
    setting: "strongest" is the newest of the harness's strongest family among those the host offers (Claude:
    Fable); "host" is the host's default; a model's id is that model where the host offers it for this harness
    (elsewhere the strongest). A choice in the Run dialog, in Dani's control_start or on a reviewer or worker
    always wins."""
    if prefer == "host":
        return None
    if prefer != "strongest" and any(
        isinstance(m, dict) and m.get("harness") == harness and m.get("model") == prefer for m in catalog or []
    ):
        return prefer
    family = PLANNING_MODELS.get(harness)
    if family is None:
        return None
    found = []
    for model in catalog or []:
        if not isinstance(model, dict) or model.get("harness") != harness:
            continue
        match = family.match(str(model.get("model") or ""))
        if match:
            found.append(((int(match.group(1)), int(match.group(2) or 0)), model["model"]))
    if found:
        return max(found)[1]
    # A host that lists the family only by its alias (a fresh Claude Code install does).
    alias = PLANNING_ALIASES.get(harness)
    return (
        alias
        if any(isinstance(m, dict) and m.get("harness") == harness and m.get("model") == alias for m in catalog or [])
        else None
    )


def direction_first(task, roles) -> bool:
    """Does a run of this task take the direction check (run_direction.on_route, before the run exists)?"""
    return task.run_route == "direction" and not (roles or {}).get("reviewer")


def readiness_drafted(task):
    from .readiness import drafted

    return drafted(task)


def chain(db, owner, task):
    """The task's record and its ancestors, nearest first."""
    from .structure import parent_chain

    record_id = sessions.record_for_task(db, owner, task.id)
    record = db.get(StructureRecord, record_id) if record_id else None
    return [record, *parent_chain(db, owner, record.parent_id)] if record else []


def public_target(target, adverts=None):
    """A saved target; with `adverts` (advertised() keyed by (host_id, host_target)) it also carries what its host
    advertised for it (harnesses, verify ids and, from caps_version 2 hosts, enabled/launch/verify_status/mcp),
    when the host said."""
    out = {
        "id": target.id,
        "host_id": target.host_id,
        "host_target": target.host_target,
        "name": target.name,
        "repo": target.repo,
        "worktree_root": target.worktree_root,
        "record_id": target.record_id,
    }
    advert = (adverts or {}).get((target.host_id, target.host_target))
    if advert:
        out.update({k: advert[k] for k in TARGET_FACTS if advert.get(k) is not None})
    return encode(out)


def clip(value, limit=300):
    return " ".join(value.split())[:limit] if isinstance(value, str) else None


def target_enabled(item):
    """caps_version 2: the harnesses the target's `launch` enables (permission, installed or not); None if unsaid."""
    value = item.get("enabled") if isinstance(item, dict) else None
    return sorted({v for v in value if isinstance(v, str)}) if isinstance(value, list) else None


def target_launch(item):
    """caps_version 2: each enabled harness's launcher probe on the target, {harness: {ready, version, error?}}."""
    value = item.get("launch") if isinstance(item, dict) else None
    if not isinstance(value, dict):
        return None
    out = {}
    for name, probe in value.items():
        if name in HARNESSES and isinstance(probe, dict) and isinstance(probe.get("ready"), bool):
            error = clip(probe.get("error"))
            out[name] = {
                "ready": probe["ready"],
                "version": clip(probe.get("version"), 100),
                **({"managed": probe["managed"]} if isinstance(probe.get("managed"), bool) else {}),
                **({"error": error} if error else {}),
            }
    return out


def target_verify_status(item):
    """caps_version 2: each verify id's readiness on the target, [{id, ready, reason?, timeout?, isolated?,
    isolation?, isolation_reason?}]; None when unsaid. `timeout` (seconds) is the entry's own limit when the host
    says it (verify_timeout); the isolation facts (remotea PR #24) are verify_isolation's."""
    value = item.get("verify_status") if isinstance(item, dict) else None
    if not isinstance(value, list):
        return None
    out = []
    for v in value[:50]:
        if not (isinstance(v, dict) and isinstance(v.get("id"), str) and isinstance(v.get("ready"), bool)):
            continue
        reason = clip(v.get("reason"))
        entry = {
            "id": str(v["id"])[:64],
            "ready": v["ready"],
            **({"reason": reason} if reason else {}),
        }
        timeout = verify_timeout(item, entry["id"])
        if timeout:
            entry["timeout"] = timeout
        entry.update(verify_isolation(v))
        out.append(entry)
    return out


def verify_timeout(item, verify_id):
    """The verify entry's timeout in seconds as the host advertised it for this target: `timeout_s` (remotea's wire
    name) or `timeout` on the entry's `verify_status` row, or on a `verify` list item sent as an object. None when the
    host did not say (remotea up to PR #24 sends `verify` as plain ids and no timeout)."""
    return advertised_seconds(item, verify_id, ("timeout_s", "timeout"))


def verify_notify_after(item, verify_id):
    """The verify entry's soft threshold in seconds (`notify_after_s` or `notify_after`), when the host says it."""
    return advertised_seconds(item, verify_id, ("notify_after_s", "notify_after"))


def advertised_seconds(item, verify_id, names):
    if not isinstance(item, dict):
        return None
    for key in ("verify_status", "verify"):
        for v in item.get(key) or []:
            if isinstance(v, dict) and v.get("id") == verify_id:
                for name in names:
                    value = v.get(name)
                    if isinstance(value, (int, float)) and not isinstance(value, bool) and 0 < value <= VERIFY_TIMEOUT_MAX:
                        return int(value)
    return None


def verify_isolation(entry):
    """The isolation facts of one verify_status entry, only those the host sent and in their wire shape."""
    out = {}
    if isinstance(entry.get("isolated"), bool):
        out["isolated"] = entry["isolated"]
    if entry.get("isolation") in ("bwrap", "none"):
        out["isolation"] = entry["isolation"]
    if clip(entry.get("isolation_reason")):
        out["isolation_reason"] = clip(entry["isolation_reason"])
    return out


def target_mcp(item):
    """Whether an agent spawned on the target gets Eridani's MCP server (remotea PR #20), {configured, reason?}."""
    value = item.get("mcp") if isinstance(item, dict) else None
    if not isinstance(value, dict) or not isinstance(value.get("configured"), bool):
        return None
    return {
        "configured": value["configured"],
        **({"reason": clip(value["reason"])} if clip(value.get("reason")) else {}),
    }


def target_template(item):
    """S-Q3: the target's template check as its host last advertised it, {ready, problems: [{check, level, reason}]}
    (fails first), or None when the host did not say. A target that is not ready is advertised with no harnesses."""
    return agent_link.target_template(item.get("template")) if isinstance(item, dict) else None


def target_prepare(item):
    """S-Q3: the target's preparation step ids (run in a new worktree before the agent starts), or None."""
    return agent_link.target_prepare(item.get("prepare")) if isinstance(item, dict) else None


def template_problem(item, host_target):
    """Why the target's template keeps any agent from starting there (its fail-level reasons), or None when it is
    ready or the host did not say. remotea advertises such a target with `harnesses: []` and rejects a spawn on it
    as `target_not_ready`, so this is said instead of "does not enable <harness>"."""
    template = target_template(item)
    if template is None or template["ready"]:
        return None
    fails = [f"{p['check']}: {p['reason']}" for p in template["problems"] if p["level"] == "fail"]
    return f"The {host_target} target is not ready: " + ("; ".join(fails) or "the host did not say why") + "."


def target_harnesses(item):
    """The harnesses one hello target enables (remotea sends a list of names, from its `launch`), or None when the
    host did not say (older hosts: the host-wide `caps.harnesses` flags decide)."""
    value = item.get("harnesses") if isinstance(item, dict) else None
    if isinstance(value, list):
        return sorted({v for v in value if isinstance(v, str)})
    if isinstance(value, dict):
        return sorted(
            k
            for k, v in value.items()
            if isinstance(k, str) and v and (not isinstance(v, dict) or v.get("spawn", True))
        )
    return None


def hello_target(host, host_target):
    """The host's hello entry for one of its targets, or None."""
    for item in ((host.caps or {}).get("targets") or []) if host is not None else []:
        if isinstance(item, dict) and item.get("id") == host_target:
            return item
    return None


def advertised(db, owner):
    """Targets hosts listed in hello (optional on the wire); the picker offers them. `harnesses` is the list the
    target can start (null when the host did not say), `verify` its verify ids; caps_version 2 hosts add `enabled`
    (permission), `launch` (launcher probes), `verify_status` and `mcp` (null when the host did not say)."""
    found = []
    for host in db.scalars(select(AgentHost).where(AgentHost.owner_id == owner)):
        for item in (host.caps or {}).get("targets") or []:
            if isinstance(item, dict) and isinstance(item.get("id"), str):
                found.append(
                    {
                        "host_id": host.id,
                        "host_name": host.name,
                        "host_target": item["id"][:64],
                        # A host row is never retired: the picker tells a live host from a stale one.
                        "host_connected": agent_link.connected(host),
                        "hello_at": (host.caps or {}).get("hello_at"),
                        "repo": str(item.get("repo") or "")[:1000],
                        "worktree_root": str(item.get("worktree_root") or item.get("worktreeRoot") or "")[:1000],
                        "harnesses": target_harnesses(item),
                        "verify": [
                            str(v.get("id") if isinstance(v, dict) else v)[:64]
                            for v in item.get("verify") or []
                            if isinstance(v, (str, dict))
                        ][:50],
                        "enabled": target_enabled(item),
                        "launch": target_launch(item),
                        "verify_status": target_verify_status(item),
                        "mcp": target_mcp(item),
                        "template": target_template(item),
                        "prepare": target_prepare(item),
                    }
                )
    return found


def advert_index(adverts):
    """advertised() keyed by (host_id, host_target), for public_target."""
    return {(a["host_id"], a["host_target"]): a for a in adverts}


def resolve_target(db, owner, task, explicit=None):
    """Explicit → the task's own target → a saved record selection → folder rules → NEEDS_TARGET."""
    if explicit:
        return owned(db, ExecutionTarget, explicit, owner)
    if task.execution_target_id:
        return owned(db, ExecutionTarget, task.execution_target_id, owner)
    records = chain(db, owner, task)
    ids = [r.id for r in records]
    if ids:
        saved = {
            t.record_id: t
            for t in db.scalars(
                select(ExecutionTarget).where(ExecutionTarget.owner_id == owner, ExecutionTarget.record_id.in_(ids))
            )
        }
        for record in records:
            if record.id in saved:
                return saved[record.id]
    targets = list(db.scalars(select(ExecutionTarget).where(ExecutionTarget.owner_id == owner)))
    rules = list(
        db.scalars(
            select(AgentSessionRule).where(
                AgentSessionRule.owner_id == owner, AgentSessionRule.record_id.in_(ids or [""])
            )
        )
    )
    candidates = []
    for record in records:
        prefixes = [r.path_prefix for r in rules if r.record_id == record.id]
        matches = {}
        for target in targets:
            repo = sessions.normalize_path(target.repo)
            if repo and any(sessions.under(repo, p) or sessions.under(p, repo) for p in prefixes):
                matches.setdefault((target.host_id, target.host_target, repo), target)
        if len(matches) == 1:
            return next(iter(matches.values()))
        if matches:
            candidates = list(matches.values())
            break
    raise DomainError(
        "NEEDS_TARGET",
        "Choose where this task's agent should run. The choice is saved.",
        409,
        data=target_choices(db, owner, task, candidates or targets, records),
    )


def target_choices(db, owner, task, targets=None, records=None):
    """The target picker's data: saved targets, what the servers advertise, and the records a choice can be
    remembered for. resolve_target sends it with NEEDS_TARGET; preflight sends it as `choices` when a target already
    resolves, so the Run dialog can offer another repository for this task."""
    if targets is None:
        targets = list(db.scalars(select(ExecutionTarget).where(ExecutionTarget.owner_id == owner)))
    if records is None:
        records = chain(db, owner, task)
    adverts = advertised(db, owner)
    index = advert_index(adverts)
    return {
        "task_id": task.id,
        "candidates": [public_target(t, index) for t in targets],
        "advertised": adverts,
        # type_id lets the picker default to the nearest record that is not the task itself (its project).
        "records": [{"id": r.id, "title": r.title, "type_id": r.type_id} for r in records],
    }


def save_target(db, owner, body):
    host = owned(db, AgentHost, body.host_id, owner)
    if body.record_id:
        owned(db, StructureRecord, body.record_id, owner)
    match = next(
        (a for a in advertised(db, owner) if a["host_id"] == host.id and a["host_target"] == body.host_target),
        {},
    )
    repo = sessions.normalize_path(body.repo or match.get("repo", ""))
    query = select(ExecutionTarget).where(
        ExecutionTarget.owner_id == owner,
        ExecutionTarget.host_id == host.id,
        ExecutionTarget.host_target == body.host_target,
    )
    query = (
        query.where(ExecutionTarget.record_id == body.record_id)
        if body.record_id
        else query.where(ExecutionTarget.record_id.is_(None))
    )
    target = db.scalar(query)
    if body.record_id and target is None:
        target = db.scalar(
            select(ExecutionTarget).where(
                ExecutionTarget.owner_id == owner, ExecutionTarget.record_id == body.record_id
            )
        )
    elif target is None and body.task_id:
        # "Only this task" with a target already saved for a record: bind the task to it, do not copy it.
        target = db.scalar(
            select(ExecutionTarget)
            .where(
                ExecutionTarget.owner_id == owner,
                ExecutionTarget.host_id == host.id,
                ExecutionTarget.host_target == body.host_target,
            )
            .order_by(ExecutionTarget.created_at)
            .limit(1)
        )
    if target is None:
        target = ExecutionTarget(
            owner_id=owner, host_id=host.id, host_target=body.host_target, record_id=body.record_id
        )
        db.add(target)
    target.host_id, target.host_target = host.id, body.host_target
    target.repo = repo or target.repo or ""
    target.worktree_root = body.worktree_root or match.get("worktree_root", "") or target.worktree_root or ""
    target.name = body.name or target.name or body.host_target
    target.updated_at = now()
    db.flush()
    if body.task_id and not body.record_id:
        from .domain import execute

        task = owned(db, Task, body.task_id, owner)
        execute(
            db,
            owner,
            f"execution-target:{task.id}:{target.id}",
            "task.update",
            {"task_id": task.id, "expected_revision": task.revision, "execution_target_id": target.id},
        )
    emit(db, owner, "agent.changed", target.id)
    return public_target(target)


def host_harness(host, harness, host_target=None):
    """Can this host start `harness` (on `host_target`)? The host must advertise `spawn` and the harness's host-wide
    spawn flag; when its hello entry for `host_target` lists `harnesses`, the target must enable it too (remotea
    refuses a harness missing from the target's `launch`). Hosts without per-target flags keep the host-wide rule."""
    caps = (host.caps or {}) if host is not None else {}
    if "spawn" not in caps.get("caps", []) or not ((caps.get("harnesses") or {}).get(harness) or {}).get("spawn"):
        return False
    enabled = target_harnesses(hello_target(host, host_target)) if host_target else None
    return enabled is None or harness in enabled


def harness_problem(host, harness, host_target=None):
    """Why `harness` cannot start on this host/target (None when it can); the message names the target. A harness
    the target enables but whose launcher failed its probe (caps_version 2) says so, with the host's error."""
    label = HARNESS_LABELS.get(harness, harness)
    if host is None:
        return "That execution target has no remotea server."
    if not agent_link.connected(host):
        return "The remotea server is not connected."
    if host_harness(host, harness, host_target):
        return None
    item = hello_target(host, host_target) if host_target else None
    template = template_problem(item, host_target)
    if template:
        return template
    probe = (target_launch(item) or {}).get(harness)
    if harness in (target_enabled(item) or []) and (probe is None or not probe["ready"]):
        why = (probe or {}).get("error") or "its launcher did not answer"
        return f"{label} is enabled on {host_target} but not installed: {why}"
    if not host_harness(host, harness):
        why = clip(((host.caps or {}).get("harnesses") or {}).get(harness, {}).get("launch_error"))
        return f"This remotea server cannot start {label} yet" + (f": {why}" if why else ".")
    return f"The {host_target} target on {host.name or 'this remotea server'} does not enable {label}."


def check_host(owner, task, host, harness, host_target=None, *, roles=None):
    """The refusals between a resolved target and a spawn; start_run raises them, a proposal reports them. `roles`
    ({reviewer, worker}: each {harness, model} or None) adds the hyperplan checks: the host must advertise
    `spawn.roles` (HOST_NO_ROLES) and must be able to start each role's harness on the target."""
    if host is None or host.owner_id != owner:
        raise DomainError(
            "NEEDS_TARGET", "That execution target has no remotea server.", 409, data={"task_id": task.id}
        )
    if not agent_link.connected(host):
        raise DomainError(
            "HOST_OFFLINE", "The remotea server is not connected.", 409, data={"host_id": host.id}
        )
    item = hello_target(host, host_target) if host_target else None
    template = template_problem(item, host_target)
    if template:
        # remotea would reject the spawn as target_not_ready: say what the template check found instead.
        raise DomainError(
            "TARGET_NOT_READY", template, 409, data={"host_target": host_target, "template": target_template(item)}
        )
    if not host_harness(host, harness, host_target):
        raise DomainError(
            "HARNESS_UNAVAILABLE",
            harness_problem(host, harness, host_target),
            409,
            data={"harness": harness, **({"host_target": host_target} if host_target else {})},
        )
    for role, spec in (roles or {}).items():
        if not spec:
            continue
        if not host_roles(host):
            raise DomainError(
                "HOST_NO_ROLES",
                "This remotea server cannot run a reviewer or a separate worker yet: "
                "update remotea (it must advertise spawn.roles).",
                409,
                data={"host_id": host.id},
            )
        if not host_harness(host, spec["harness"], host_target):
            raise DomainError(
                "HARNESS_UNAVAILABLE",
                f"{role.capitalize()}: " + harness_problem(host, spec["harness"], host_target),
                409,
                data={"harness": spec["harness"], "role": role, **({"host_target": host_target} if host_target else {})},
            )


def host_roles(host):
    """Does the host spawn per-role sessions (hello caps `spawn.roles`: read-only plan/review modes, shared worktrees)?"""
    return bool(host) and "spawn.roles" in ((host.caps or {}).get("caps") or [])


def role_spec(spec):
    """{harness, model} with the harness default filled in, or None."""
    if spec is None:
        return None
    if spec.harness in DISABLED_HARNESSES:
        raise DomainError("HARNESS_DISABLED", DISABLED_HARNESSES[spec.harness], 400)
    if spec.harness not in HARNESSES:
        raise DomainError("INVALID_ARGUMENT", "Choose Claude Code or Codex for every role.")
    return {
        "harness": spec.harness,
        "model": spec.model or HARNESSES[spec.harness],
        **({"effort": spec.effort} if spec.effort else {}),
        **({"permission_profile": spec.permission_profile} if spec.permission_profile else {}),
    }


def managed_missing(host, host_target, harnesses):
    """(harness, launcher version) for the first of `harnesses` a managed-sessions host cannot run managed on
    `host_target` (its hello launch probe, else the host-wide flag), or None. remotea gates managed runs on launcher
    versions it has verified, so a launcher that auto-updated past them turns this off until remotea catches up."""
    for harness in harnesses:
        launch = (target_launch(hello_target(host, host_target)) or {}).get(harness, {})
        wide = ((host.caps or {}).get("harnesses") or {}).get(harness) or {}
        if not launch.get("managed", wide.get("managed", False)):
            return harness, launch.get("version") or wide.get("version")
    return None


def managed_message(harness, version=None):
    name = HARNESS_LABELS.get(harness, harness)
    return (
        f"{name}{' ' + version if version else ''} on this target is not a launcher version remotea supports for "
        f"managed runs; update remotea (or use a supported {name} version), choose another harness, or start freestyle."
    )


def validate_role_options(host, harness, model, effort, permission_profile):
    catalog = [m for m in (host.caps or {}).get("model_catalog", []) if m.get("harness") == harness]
    if (
        model
        and (catalog or "role.options" in ((host.caps or {}).get("caps") or []))
        and not any(m.get("model") == model for m in catalog)
    ):
        raise DomainError(
            "MODEL_UNAVAILABLE", "This host does not advertise the selected model; choose an available model.", 409
        )
    if not effort and not permission_profile:
        return
    if "role.options" not in ((host.caps or {}).get("caps") or []):
        raise DomainError("HOST_TOO_OLD", "Update Remotea to select effort and permissions.", 409)
    offered = [
        m
        for m in (host.caps or {}).get("model_catalog", [])
        if m.get("harness") == harness and (not model or m.get("model") == model)
    ]
    if not offered or (effort and not any(effort in m.get("efforts", []) for m in offered)):
        raise DomainError("ROLE_OPTION_UNAVAILABLE", "This host does not advertise the selected model effort.", 409)
    if permission_profile and not any(permission_profile in m.get("permission_profiles", []) for m in offered):
        raise DomainError("ROLE_OPTION_UNAVAILABLE", "This host does not advertise that permission profile.", 409)


def unmerged_kind(row):
    """Why a worktree holds work that is not safe in its base yet, worst first, or None when nothing would be lost
    but the folder (merged or empty, kept only by ignored files such as node_modules or .env: that is Worktrees'
    cleanup, not unmerged work). The same order as the web's worktreeClass."""
    if row.get("candidate"):
        return None
    if not isinstance(row.get("uncommitted"), int):
        return "unknown"  # An older host's row: it cannot say.
    if row["uncommitted"] > 0 or (row.get("untracked") or 0) > 0:
        return "dirty"
    if (row.get("unpushed") or 0) > 0 or (row.get("merged") is False and not row.get("upstream")):
        return "unpushed"
    if row.get("merged") is False:
        return "unmerged"
    return None


def unmerged(db, owner):
    """Worktrees the host reports with work at risk (worktrees.report, optional on the wire), worst kind first:
    dirty (uncommitted or untracked), unpushed (commits only on the host), unmerged (pushed, not in its base yet),
    unknown (an older host). Merged or empty worktrees kept only by ignored files are left to Worktrees."""
    items = []
    for host in db.scalars(select(AgentHost).where(AgentHost.owner_id == owner)):
        report = (host.caps or {}).get("worktrees") or {}
        for row in report.get("worktrees") or []:
            if isinstance(row, dict) and (kind := unmerged_kind(row)):
                items.append(
                    {
                        "host_id": host.id,
                        "host_name": host.name,
                        "kind": kind,
                        **{
                            k: row.get(k)
                            for k in (
                                "target",
                                "path",
                                "branch",
                                "base",
                                "ahead",
                                "behind",
                                "unpushed",
                                "uncommitted",
                                "untracked",
                                "merged",
                                "merged_reason",
                                "base_ref",
                                "upstream",
                                "active",
                                "reasons",
                            )
                        },
                    }
                )
    items.sort(key=lambda i: (UNMERGED_KINDS.index(i["kind"]), i["target"] or "", i["branch"] or i["path"] or ""))
    return encode({"items": items})


def shell_quote(value):
    """remotea's `q()` in cleanupCommands: single quotes, an inner quote closed, escaped and reopened."""
    return "'" + str(value).replace("'", "'\\''") + "'"


def branch_dir(branch):
    """remotea's branchDir: `user/eng-12-login` -> `user--eng-12-login`."""
    return re.sub(r"[^A-Za-z0-9._-]", "-", branch.replace("/", "--"))


def cleanup_commands(repo, row):
    """The commands a person runs on the host to reclaim one worktree that loses nothing, as `remotea eridani
    worktrees` prints them (worktrees.ts cleanupCommands): a recovery ref first, then `git worktree remove`. A row
    whose folder is already gone needs only `git worktree prune`. None unless the host reported the row as a
    candidate (nothing would be lost) or folder-missing, or when the repository is unknown."""
    if not repo or not isinstance(row.get("path"), str):
        return None
    reasons = row.get("reasons") or []
    gone = any(isinstance(r, str) and r.startswith(FOLDER_MISSING) for r in reasons)
    if gone and not row.get("active") and not row.get("writer"):
        return [f"git -C {shell_quote(repo)} worktree prune"]
    if row.get("candidate") is not True or row.get("active") or row.get("writer"):
        return None
    commands = []
    if isinstance(row.get("head"), str) and isinstance(row.get("branch"), str) and row["branch"]:
        commands.append(
            f"git -C {shell_quote(repo)} update-ref refs/remotea/recovery/{branch_dir(row['branch'])} {row['head']}"
        )
    commands.append(f"git -C {shell_quote(repo)} worktree remove {shell_quote(row['path'])}")
    return commands


def worktree_maintenance(db, owner):
    """GET /remotea/worktrees: every managed worktree each host reported (worktrees.report, candidates included), with
    its host, the run bound to it (the writer's, else the latest run on that path or branch), and for a row the host
    says loses nothing the exact cleanup commands. Eridani never removes a worktree: remotea has no command for it."""
    hosts, items = [], []
    for host in db.scalars(select(AgentHost).where(AgentHost.owner_id == owner).order_by(AgentHost.created_at)):
        caps = host.caps or {}
        report = caps.get("worktrees") or {}
        repos = {
            t["id"]: t.get("repo")
            for t in caps.get("targets") or []
            if isinstance(t, dict) and isinstance(t.get("id"), str)
        }
        rows = [r for r in report.get("worktrees") or [] if isinstance(r, dict)]
        hosts.append(
            {
                "id": host.id,
                "name": host.name or host.machine or "remotea",
                "connected": agent_link.connected(host),
                "report_at": report.get("at"),
                "rescan": "worktrees.scan" in (caps.get("caps") or []),
                "count": len(rows),
            }
        )
        runs = list(
            db.scalars(
                select(AgentRun)
                .where(AgentRun.owner_id == owner, AgentRun.host_id == host.id)
                .order_by(AgentRun.created_at.desc())
                .limit(500)
            )
        )
        by_id = {r.id: r for r in runs}
        for row in rows:
            writer = row.get("writer") if isinstance(row.get("writer"), dict) else None
            run = by_id.get(str((writer or {}).get("run_id") or "")) or next(
                (
                    r
                    for r in runs
                    if (row.get("path") and r.worktree == row.get("path"))
                    or (row.get("branch") and r.branch == row.get("branch"))
                ),
                None,
            )
            task = db.get(Task, run.task_id) if run is not None and run.task_id else None
            item = {
                "host_id": host.id,
                "host_name": host.name or host.machine or "remotea",
                "repo": repos.get(row.get("target")),
                **{k: row.get(k) for k in WORKTREE_FIELDS},
                "run": {
                    "id": run.id,
                    "state": run.state,
                    "settled": run.state in TERMINAL_RUN_STATES,
                    "task_id": run.task_id,
                    "task_title": task.title if task else None,
                }
                if run
                else None,
                "cleanup": cleanup_commands(repos.get(row.get("target")), row),
            }
            if "writer" in row:  # Absent from an older host: the page then cannot rule out a live writer.
                item["writer"] = writer
            items.append(item)
    return encode({"hosts": hosts, "items": items})


def rescan_worktrees(db, owner, host_id):
    """POST /remotea/hosts/{id}/rescan: ask the host for a fresh worktrees.report now (`worktrees.scan`, run-less).
    One scan waits at a time per host; a second request returns the one already queued."""
    host = db.get(AgentHost, host_id)
    if host is None or host.owner_id != owner:
        raise DomainError("NOT_FOUND", "No such remotea server.", 404)
    if "worktrees.scan" not in ((host.caps or {}).get("caps") or []):
        raise DomainError(
            "HOST_TOO_OLD",
            "This remotea server cannot rescan on request; it reports its worktrees "
            "after each change and every few minutes. Update remotea.",
            409,
        )
    waiting = db.scalar(
        select(AgentCommand)
        .where(
            AgentCommand.host_id == host.id,
            AgentCommand.kind == "worktrees.scan",
            AgentCommand.run_id.is_(None),
            AgentCommand.status.in_(("queued", "sent")),
            AgentCommand.expires_at > now(),
        )
        .limit(1)
    )
    if waiting is not None:
        return {"op_id": waiting.op_id, "queued": False, "connected": agent_link.connected(host)}
    # The run fence is informational for worktrees.scan (remotea ignores a stale one) but must be present.
    row = coordinator.command(
        db, None, "worktrees.scan", {"owner_id": owner, "run_id": "rescan", "generation": 0}, host_id=host.id, source="app"
    )
    row.payload = {k: v for k, v in row.payload.items() if k != "owner_id"}
    row.digest = agent_link.digest(row.payload)
    return {"op_id": row.op_id, "queued": True, "connected": agent_link.connected(host)}


def proposed_target(db, owner, task):
    """resolve_target for a proposal: the target, or None when the owner still has to choose (read-only)."""
    try:
        return resolve_target(db, owner, task)
    except DomainError:
        return None  # readiness() says why; confirm resolves again.


def readiness_for(db, owner, task, harness="claude", execution_target_id=None, *, roles=None):
    """What stands between a task and a run on it, checked without acting: no target chosen (`needs_target`, with
    the picker's data in `need`), or the target's server offline or unable to start the harness (`problems`)."""
    out = {"needs_target": False, "need": None, "target": None, "problems": []}
    try:
        if task is None or task.owner_id != owner:
            raise DomainError("NOT_FOUND", "That task is no longer available.", 404)
        target = resolve_target(db, owner, task, execution_target_id)
        out["target"] = {"id": target.id, "name": target.name or target.host_target, "repo": target.repo}
        host = db.get(AgentHost, target.host_id) if target.host_id else None
        specs = {
            k: ({"harness": v.get("harness", "claude"), "model": v.get("model")} if isinstance(v, dict) else None)
            for k, v in (roles or {}).items()
        }
        check_host(owner, task, host, harness, target.host_target, roles=specs or None)
    except DomainError as error:
        if error.code == "NEEDS_TARGET" and isinstance(error.data, dict) and "candidates" in error.data:
            return {**out, "needs_target": True, "need": error.data}
        out["problems"].append({"code": error.code, "message": error.message, "blocking": True})
        return out
    out["problems"] += target_problems(task, hello_target(host, target.host_target) if host is not None else None)
    return out


def target_problems(task, item):
    """What the target's hello says will go wrong (caps_version 2 / remotea PR #20), as readiness problems:
    MCP_UNCONFIGURED (agents get no Eridani tools, so they cannot submit a plan: blocks a start unless it is a
    freestyle run, `freestyle_ok`) and VERIFY_NOT_READY (the task's verify command, or every one the target offers,
    is not ready on the host: a warning, `blocking: false`, since the run still starts and records the failure)."""
    problems = []
    mcp = target_mcp(item)
    if mcp is not None and not mcp["configured"]:
        problems.append(
            {
                "code": "MCP_UNCONFIGURED",
                "blocking": True,
                "freestyle_ok": True,
                "message": "Agents on this target have no Eridani tools: "
                f"{mcp.get('reason') or 'the host did not say why'}.",
            }
        )
    used, ready = verify_use(task, target_verify_status(item))
    if ready is False:
        reasons = "; ".join(f"{s['id']}: {s.get('reason') or 'not ready'}" for s in used if not s["ready"])
        problems.append(
            {
                "code": "VERIFY_NOT_READY",
                "blocking": False,
                "message": f"This target's verify command is not ready ({reasons}).",
            }
        )
    return problems


def verify_use(task, status):
    """(the verify_status rows a run would use, whether that is ready): the task's verify id when it names one, else
    any id the target offers (agent_plan.pick_verify prefers a ready one). (rows, None) when the host did not say."""
    if not status:
        return [], None
    wanted = (task.verify or {}).get("verify_id") if task is not None and isinstance(task.verify, dict) else None
    used = [s for s in status if s["id"] == wanted] if wanted else status
    if not used:
        return [], None
    return used, (used[0]["ready"] if wanted else any(s["ready"] for s in used))


def target_capabilities(db, owner, task, execution_target_id=None):
    """(harnesses, harness_reasons, harness_note): which harnesses the task's target can start and why not. The
    resolved target decides; while none resolves, the union over the picker's candidates (saved and advertised), with
    a note saying so. Another host's capabilities never make the resolved target look ready."""
    try:
        target = resolve_target(db, owner, task, execution_target_id)
    except DomainError as error:
        if error.code != "NEEDS_TARGET" or not isinstance(error.data, dict):
            return {name: False for name in HARNESSES}, {}, None
        pairs = {(t["host_id"], t["host_target"]) for t in error.data.get("candidates") or []} | {
            (t["host_id"], t["host_target"]) for t in error.data.get("advertised") or []
        }
        hosts = {h.id: h for h in db.scalars(select(AgentHost).where(AgentHost.owner_id == owner))}
        out = {
            name: any(
                hid in hosts and agent_link.connected(hosts[hid]) and host_harness(hosts[hid], name, ht)
                for hid, ht in pairs
            )
            for name in HARNESSES
        }
        reasons = {
            name: f"No target offered for this task can start {HARNESS_LABELS.get(name, name)}."
            for name, ok in out.items()
            if not ok
        }
        return out, reasons, "No target is chosen yet; these are what any offered target can start."
    host = db.get(AgentHost, target.host_id) if target.host_id else None
    reasons = {
        name: harness_problem(
            host if host is not None and host.owner_id == owner else None, name, target.host_target
        )
        for name in HARNESSES
    }
    return (
        {name: reason is None for name, reason in reasons.items()},
        {name: reason for name, reason in reasons.items() if reason},
        None,
    )


def target_readiness(db, owner, task, execution_target_id=None):
    """The resolved target's verify and MCP readiness as its host last advertised it (caps_version 2 / PR #20):
    `verify_status` (all its ids), `verify_ready` for the ids a run would use (verify_use: the task's verify id, else
    whether any id the target offers is ready, since the default pick prefers a ready one; null when the host did
    not say or there are none), `verify_reasons` {id: reason} for those not ready, `mcp` {configured, reason?}
    (null when unsaid) and `template` {ready, problems} (S-Q3; null when unsaid). Nothing while no target resolves."""
    empty = {"verify_status": None, "verify_ready": None, "verify_reasons": {}, "mcp": None, "template": None}
    try:
        target = resolve_target(db, owner, task, execution_target_id)
    except DomainError:
        return empty
    host = db.get(AgentHost, target.host_id) if target.host_id else None
    item = hello_target(host, target.host_target) if host is not None and host.owner_id == owner else None
    status = target_verify_status(item)
    if status is None:
        return {**empty, "mcp": target_mcp(item), "template": target_template(item)}
    used, ready = verify_use(task, status)
    return {
        "verify_status": status,
        "verify_ready": ready,
        "verify_reasons": {s["id"]: s.get("reason") or "not ready" for s in used if not s["ready"]},
        "mcp": target_mcp(item),
        "template": target_template(item),
    }


def preflight(
    db,
    owner,
    task_id,
    harness="claude",
    execution_target_id=None,
    *,
    reviewer_harness=None,
    worker_harness=None,
):
    """The Run dialog's view of a start before it happens: readiness_for plus the run already on the task, whether
    the interview would run (start_run's rule), which harnesses the task's target can spawn (`harness_reasons` says
    why not; `harness_note` is set while no target resolves), the target's verify and MCP readiness
    (target_readiness), `choices` (the target picker's data while a target resolves), the task's title, and `roles`: whether the target's host can spawn hyperplan roles
    (`spawn.roles`; null while no target resolves). `reviewer_harness` / `worker_harness` add a HARNESS_UNAVAILABLE
    (or HOST_NO_ROLES) problem with `role` for a role the target cannot start."""
    task = owned(db, Task, task_id, owner)
    out = readiness_for(db, owner, task, harness, execution_target_id)
    active = active_run(db, task.id, lock=True)
    # Criteria the readiness pass drafted are not the owner's plan: the interview still runs by default.
    planned = bool(task.success_criteria) and bool(task.verify) and not readiness_drafted(task)
    harnesses, reasons, note = target_capabilities(db, owner, task, execution_target_id)
    roles = None
    try:
        target = resolve_target(db, owner, task, execution_target_id)
        host = db.get(AgentHost, target.host_id) if target.host_id else None
        roles = host_roles(host) if host is not None and host.owner_id == owner else False
        for role, wanted in (("reviewer", reviewer_harness), ("worker", worker_harness)):
            if not wanted or (role == "worker" and wanted == harness):
                continue
            if not roles:
                out["problems"].append(
                    {
                        "code": "HOST_NO_ROLES",
                        "role": role,
                        "blocking": True,
                        "message": "This remotea server cannot run a reviewer or a separate worker yet: "
                        "update remotea (it must advertise spawn.roles).",
                    }
                )
            elif wanted in HARNESSES and not harnesses.get(wanted, False):
                out["problems"].append(
                    {
                        "code": "HARNESS_UNAVAILABLE",
                        "role": role,
                        "blocking": True,
                        "message": f"{role.capitalize()}: " + (reasons.get(wanted) or "unavailable"),
                    }
                )
        if host is not None and host.owner_id == owner and coordinator.host_cap(db, host.id, "managed.sessions"):
            missing = managed_missing(
                host, target.host_target, [harness, *[h for h in (reviewer_harness, worker_harness) if h]]
            )
            if missing:
                # start_run refuses this (MANAGED_UNAVAILABLE) unless the run is freestyle; say so before Start.
                out["problems"].append(
                    {
                        "code": "MANAGED_UNAVAILABLE",
                        "blocking": True,
                        "freestyle_ok": True,
                        "message": managed_message(*missing),
                    }
                )
    except DomainError:
        pass
    return {
        **out,
        "task": {"id": task.id, "title": task.title},
        # The picker's data while a target resolves: the dialog's "Change" offers another repository.
        "choices": target_choices(db, owner, task) if out.get("target") and active is None else None,
        "active_run": {"id": active.id, "state": active.state} if active is not None else None,
        "interview": not task.prd_note_id and not planned and not direction_first(task, {"reviewer": reviewer_harness}),
        "harnesses": harnesses,
        "harness_reasons": reasons,
        "harness_note": note,
        "roles": roles,
        **target_readiness(db, owner, task, execution_target_id),
    }


def problem(code, message, fix, blocks=True):
    """One setup problem as the page, the probe, control_status and Dani all say it. `blocks`: a run cannot start
    (or cannot finish its planning turn) until it is fixed; otherwise it starts but works worse."""
    return {"code": code, "message": message, "fix": fix, "blocks": blocks}


def verify_fix(reason):
    """The plain-language fix for a verify entry the host says is not ready (reason text from remotea's hello)."""
    text = (reason or "").lower()
    if "bwrap" in text or "bubblewrap" in text:
        return (
            'The entry demands isolation "bwrap" and the sandbox does not work on this host: install bubblewrap '
            '(sudo apt install bubblewrap) or set isolation "none" on the entry. ' + RELOAD
        )
    if "path" in text:
        return (
            "Its program is not on the service PATH (systemd's minimal PATH; uv in ~/.local/bin is the usual "
            "case): use scripts/verify-quick.sh (or scripts/verify.sh) or an absolute program, or set env.PATH on the entry in "
            f"{CONFIG_FILE}. {RELOAD}"
        )
    if "cwd" in text:
        return f"Its cwd does not exist in the repository: fix cwd on the entry in {CONFIG_FILE}. {RELOAD}"
    return f"Fix the verify entry in {CONFIG_FILE} (program, cwd, env). {RELOAD}"


def host_setup(host):
    """Step 1 of the setup page: is the host connected and healthy? Its build line and its problems."""
    build = agent_link.build_identity(host)
    name = host.name or host.machine or "remotea"
    out = {
        "id": host.id,
        "name": name,
        "connected": agent_link.connected(host),
        "last_seen_at": host.last_seen_at,
        "hello_at": (host.caps or {}).get("hello_at"),
        "version": host.version,
        "build": build["build"],
        "build_dirty": build["build_dirty"],
        "caps_version": build["caps_version"],
        "degraded_reason": build["degraded_reason"],
        # `remotea doctor`'s warn/fail lines with their fixes (null: the host does not send it).
        "doctor": agent_link.host_doctor(host),
        "doctor_supported": "doctor" in ((host.caps or {}).get("caps") or []),
        "problems": [],
    }
    if not out["connected"]:
        out["problems"].append(
            problem(
                "HOST_OFFLINE",
                f"The remotea server {name} is not connected.",
                "In WSL, check it with `systemctl --user status remotea` and start it with "
                f"`systemctl --user start remotea`; if it was never linked, {SETUP_FIX}.",
            )
        )
    if build["degraded_reason"]:
        out["problems"].append(
            problem(
                "HOST_DEGRADED",
                f"Host journal degraded: {build['degraded_reason']}",
                "remotea refuses starts, messages and stops until its journal can write again: free disk space (or fix "
                "the journal folder's permissions) on the host, then `systemctl --user restart remotea`.",
            )
        )
    return encode(out)


def target_setup(db, owner, host, host_target, saved=None):
    """Steps 2 and 3 of the setup page for one target (a host's `host_target`, saved or only advertised): what the
    host's last hello said about it and what stands in a run's way, each problem with its fix. The harness checks
    are harness_problem's (the refusals start_run and the Run dialog give); facts an older host did not send are
    null and read "unknown (host too old)"."""
    label = (saved.name if saved is not None and saved.name else None) or host_target
    host = host if host is not None and host.owner_id == owner else None
    item = hello_target(host, host_target) if host is not None else None
    live = host is not None and agent_link.connected(host)
    out = {
        "host_id": host.id if host is not None else None,
        "host_name": (host.name or "remotea") if host else None,
        "host_target": host_target,
        "name": label,
        "repo": str((item or {}).get("repo") or (saved.repo if saved is not None else ""))[:1000],
        "execution_target_id": saved.id if saved is not None else None,
        "key": saved.id if saved is not None else f"host:{host.id if host else ''}:{host_target}",
        "advertised": item is not None,
        "harnesses": {},
        "verify": None,
        "mcp": None,
        "template": None,
        "prepare": None,
        "problems": [],
        "notes": [],
    }
    if host is None:
        out["problems"].append(
            problem(
                "HOST_MISSING",
                f"{label} has no remotea server.",
                f"{SETUP_FIX[0].upper()}{SETUP_FIX[1:]}, then pick this repository again.",
            )
        )
        return finish_target(out)
    if not live:
        out["problems"].append(
            problem(
                "HOST_OFFLINE",
                f"The remotea server {out['host_name']} is not connected.",
                "Start remotea in WSL: `systemctl --user start remotea`.",
            )
        )
    if item is None:
        out["problems"].append(
            problem(
                "TARGET_NOT_ADVERTISED",
                f"{out['host_name']} does not list the {host_target} target.",
                f'Add a target with id "{host_target}" to targets[] in {CONFIG_FILE} (`remotea eridani setup '
                f"--add-repo {host_target}=<path>` does it). {RELOAD}",
            )
        )
        return finish_target(out)
    enabled, launch = target_enabled(item), target_launch(item)
    template = target_template(item)
    out["template"], out["prepare"] = template, target_prepare(item)
    not_ready = template_problem(item, host_target)
    if not_ready:
        # The host advertises it with no harnesses: the template's own reasons, not "no coding agent can start".
        out["problems"].append(
            problem(
                "TARGET_NOT_READY",
                not_ready,
                f"Fix what the template check names on the host (`remotea doctor` shows the same check; `remotea eridani "
                f"targets list` re-checks after an edit), in {CONFIG_FILE}. {RELOAD}",
            )
        )
    for p in (template or {}).get("problems") or []:
        if p["level"] == "warn" and not p["check"].startswith("verify."):  # Verify warns are VERIFY_NOT_READY below.
            out["notes"].append(f"Template {p['check']}: {p['reason']}.")
    for name in HARNESSES:
        why = harness_problem(host, name, host_target)
        probe = (launch or {}).get(name)
        label_h = HARNESS_LABELS.get(name, name)
        out["harnesses"][name] = {
            "label": label_h,
            "ready": why is None,
            "enabled": (name in enabled) if enabled is not None else None,
            "version": (probe or {}).get("version"),
            "error": (probe or {}).get("error"),
            "launch": "probed"
            if probe is not None
            else TOO_OLD
            if launch is None
            else "not probed"
            if name in (enabled or [])
            else "not enabled",
            "reason": why,
        }
        if live and enabled is not None and name in enabled and why is not None and not not_ready:
            out["problems"].append(
                problem(
                    "HARNESS_NOT_INSTALLED",
                    f"{label_h} is enabled but not installed: {why}",
                    f"Install {label_h} where the service finds it (its login shell's PATH), or remove {name} from the "
                    f"target's launch in {CONFIG_FILE}. {RELOAD}",
                    blocks=False,
                )
            )
    if live and not not_ready and not any(h["ready"] for h in out["harnesses"].values()):
        out["problems"].append(
            problem(
                "NO_HARNESS",
                f"No coding agent can start on {label}.",
                f"Add launch.claude (or launch.codex) to the {host_target} target in {CONFIG_FILE} and install that "
                f"agent on the host. {RELOAD}",
            )
        )
    status = target_verify_status(item)
    out["verify"] = status
    if status is None:
        out["notes"].append(f"Verify readiness: {TOO_OLD}.")
    elif not status:
        out["problems"].append(
            problem(
                "NO_VERIFY",
                f"{label} has no verify command, so a run cannot check its work with tests.",
                f"Add a verify[] entry to the target in {CONFIG_FILE} (for jarvis, id \"quick\" running "
                f"scripts/verify-quick.sh with timeout 600 and an isolated test database; GitHub CI is the final "
                f"verification). {RELOAD}",
                blocks=False,
            )
        )
    for entry in status or []:
        if not entry["ready"]:
            out["problems"].append(
                problem(
                    "VERIFY_NOT_READY",
                    f"Verify {entry['id']} is not ready: {entry.get('reason') or 'the host did not say why'}",
                    verify_fix(entry.get("reason")),
                    blocks=False,
                )
            )
        elif entry.get("isolated") is False and entry.get("isolation") != "none":
            # Not chosen: the sandbox is unavailable on this host (an entry that sets "none" chose it).
            out["notes"].append(
                f"Verify {entry['id']} runs without a sandbox: "
                f"{entry.get('isolation_reason') or 'the host did not say why'}."
            )
    out["mcp"] = target_mcp(item)
    if out["mcp"] is None:
        out["notes"].append(f"Eridani tools for agents (MCP): {TOO_OLD}.")
    elif not out["mcp"]["configured"]:
        out["problems"].append(
            problem(
                "MCP_NOT_CONFIGURED",
                f"Agents on {label} get no Eridani tools: {out['mcp'].get('reason') or 'the host did not say why'}",
                f"{SETUP_FIX[0].upper()}{SETUP_FIX[1:]}: it saves the MCP key to ~/.config/remotea/eridani-mcp-token. "
                "Without it the agent cannot submit its plan.",
            )
        )
    return finish_target(out)


def finish_target(out):
    out["ready"] = not any(p["blocks"] for p in out["problems"])
    out["line"] = setup_line(out["name"], out.get("host_name"), out["problems"]) if not out["ready"] else None
    return encode(out)


def setup_line(name, host_name, problems):
    """One spoken line for an unready host or target (control_status, Dani): its blocking problems, then the first
    fix."""
    blocking = [p for p in problems if p["blocks"]]
    if not blocking:
        return None
    where = name + (f" on {host_name}" if host_name else "")
    return f"{where}: " + "; ".join(p["message"].rstrip(".") for p in blocking) + f". Fix: {blocking[0]['fix']}"


def setup_report(db, owner):
    """The guided setup page (GET /remotea/setup): each host (connected? build? degraded?), then each target its hosts
    advertise or the owner saved (one entry per host and host_target), with its readiness and fixes. `lines` holds
    one line per unready host or target, the way control_status says them; `ready` is true when a connected,
    healthy host has at least one ready target."""
    hosts = list(db.scalars(select(AgentHost).where(AgentHost.owner_id == owner).order_by(AgentHost.created_at)))
    by_id = {h.id: h for h in hosts}
    saved = {}
    for row in db.scalars(
        select(ExecutionTarget).where(ExecutionTarget.owner_id == owner).order_by(ExecutionTarget.created_at)
    ):
        saved.setdefault((row.host_id, row.host_target), row)
    pairs = []
    for h in hosts:
        for item in (h.caps or {}).get("targets") or []:
            if isinstance(item, dict) and isinstance(item.get("id"), str) and (h.id, item["id"]) not in pairs:
                pairs.append((h.id, item["id"]))
    pairs += [pair for pair in saved if pair not in pairs]
    targets = [target_setup(db, owner, by_id.get(hid), ht, saved.get((hid, ht))) for hid, ht in pairs]
    host_rows = [host_setup(h) for h in hosts]
    lines = []
    if not hosts:
        lines.append(f"No remotea server has connected yet. Fix: {SETUP_FIX}.")
    lines += [setup_line(h["name"], None, h["problems"]) for h in host_rows if h["problems"]]
    offline = {h["id"] for h in host_rows if not h["connected"]}
    # An offline host's targets would only repeat the host's own line.
    lines += [
        t["line"]
        for t in targets
        if t["line"]
        and not (t["host_id"] in offline and {p["code"] for p in t["problems"] if p["blocks"]} == {"HOST_OFFLINE"})
    ]
    if hosts and not targets:
        lines.append(
            "No execution target is configured. Fix: run `remotea eridani setup --scan <folder>` in WSL to "
            f"add your repositories, or add targets[] to {CONFIG_FILE}."
        )
    ready = any(h["connected"] and not h["problems"] for h in host_rows) and any(t["ready"] for t in targets)
    return {"ready": ready, "hosts": host_rows, "targets": targets, "lines": lines}


def target_probe(db, owner, key):
    """POST /remotea/targets/{key}/probe: one target's readiness. remotea has no probe command yet, so this reads the
    facts from the host's last hello and says so (`source: "hello"`, `hello_at`, `note`). `key` is a saved
    execution target id or an advertised target's `host:<host_id>:<host_target>`."""
    if key.startswith("host:"):
        _, host_id, host_target = (key.split(":", 2) + ["", ""])[:3]
        host, saved = db.get(AgentHost, host_id), None
        if host is None or host.owner_id != owner or hello_target(host, host_target) is None:
            raise DomainError("NOT_FOUND", "That remotea target is no longer advertised.", 404)
    else:
        try:
            UUID(key)
        except ValueError:
            raise DomainError("NOT_FOUND", "That execution target is not available.", 404) from None
        saved = owned(db, ExecutionTarget, key, owner)
        host, host_target = (db.get(AgentHost, saved.host_id) if saved.host_id else None), saved.host_target
    offline = host is not None and not agent_link.connected(host)
    note = (
        "This remotea server has no readiness probe yet, so these are the facts from its last hello"
        + (" (it is offline)" if offline else "")
        + ". Saving eridani.json makes remotea reconnect with fresh "
        "facts within 30 seconds; `remotea eridani status --probe` in WSL checks now."
    )
    return {
        "source": "hello",
        "hello_at": (host.caps or {}).get("hello_at") if host is not None else None,
        "note": note,
        "host": host_setup(host) if host is not None and host.owner_id == owner else None,
        "target": target_setup(db, owner, host, host_target, saved),
    }
