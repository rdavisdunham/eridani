"""Host, target, setup, settings, worktree, and diagnostics sub-router for remotea."""

import base64
import json
import logging
from datetime import timedelta
from typing import Annotated
from uuid import UUID

from fastapi import APIRouter, Depends, Path, Query
from pydantic import BaseModel, ConfigDict, Field
from sqlalchemy import or_, select
from sqlalchemy.dialects.postgresql import distinct_on

from . import agent_control as control
from . import agent_link, bot_access, run_merge, target_setup
from . import agent_retention as retention
from . import agent_sessions as sessions
from . import run_coordinator as coordinator
from .auth import Identity, authenticate
from .config import get_settings
from .db import session_scope
from .domain import DomainError, advisory, emit, encode, owned
from .models import BotCredential, OwnerSettings, now
from .session_models import AgentHost, AgentRun, AgentSession, AgentTurn, ExecutionTarget

logger = logging.getLogger(__name__)
User = Annotated[Identity, Depends(authenticate)]

KEY_NAME = "remotea"
KEY_SCOPES = ["agents:control", "agents:session", "sessions:read", "sessions:write", "tasks:read", "records:read"]
KEY_DAYS = 365
# The bot key a setup code carries for the coding agents a run spawns (remotea saves it as eridani-mcp-token and
# hands it to each spawn). Its name marks it: a new setup code revokes every active key with this name. Exactly
# what remotea's eridani-mcp.ts tools need: task_plan, task_step, task_interview and submit_plan (agents:session;
# task_step and submit_plan edit the task and its PRD note: tasks:write, notes:write) and session_link
# (sessions:write). bot_access.normalize adds the matching :read scopes. Never agents:control: it cannot open the
# link, and the link key never gets tasks:write.
MCP_KEY_NAME = "remotea MCP"
MCP_KEY_SCOPES = ["agents:session", "tasks:write", "notes:write", "sessions:write"]
SETUP_CODE_PREFIX = "eridani-setup:1:"
SETUP_COMMAND = "remotea eridani setup"
RECENT_EXIT_HOURS = 24


class EnableInput(BaseModel):
    model_config = ConfigDict(extra="forbid")
    rotate: bool = False


class SetupCodeInput(BaseModel):
    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True)
    # Optional: the machine name remotea reports as (the wizard asks for it otherwise).
    machine: str | None = Field(default=None, max_length=100, pattern=r"^[^\x00-\x1f]*$")


class AutoCompleteInput(BaseModel):
    model_config = ConfigDict(extra="forbid")
    enabled: bool


class RouteLabelsInput(BaseModel):
    model_config = ConfigDict(extra="forbid")
    auto_labels: list[str] = Field(max_length=20)
    human_labels: list[str] = Field(max_length=20)


class PlannerModelInput(BaseModel):
    model_config = ConfigDict(extra="forbid")
    # "strongest" (the newest Fable the computer offers), "host" (the computer's own default), or a model's id.
    value: str = Field(min_length=1, max_length=80, pattern=r"^[A-Za-z0-9._:\[\]-]+$")


class RetentionInput(BaseModel):
    model_config = ConfigDict(extra="forbid")
    days: int = Field(ge=retention.MIN_DAYS, le=retention.MAX_DAYS)


class MigrationSettings(BaseModel):
    model_config = ConfigDict(extra="forbid")
    host_id: str = Field(max_length=36)
    host_target: str = Field(pattern=r"^[A-Za-z0-9._-]{1,64}$")
    # The folder and file pattern for this repository's migrations; empty uses the host's config (eridani.json).
    dir: str | None = Field(default=None, max_length=200)
    pattern: str | None = Field(default=None, max_length=200)
    # The operator's chain head; the higher of it and the host's report wins. null clears it.
    override: int | None = Field(default=None, ge=0, le=99_999)


class RolePreferences(BaseModel):
    model_config = ConfigDict(extra="forbid")
    planner: control.RoleInput | None = None
    reviewer: control.RoleInput | None = None
    worker: control.RoleInput | None = None


def link_url():
    origin = get_settings().origin.rstrip("/")
    return origin.replace("https://", "wss://", 1).replace("http://", "ws://", 1) + agent_link.PATH


def active_keys(db, user, name=KEY_NAME):
    return list(
        db.scalars(
            select(BotCredential)
            .where(
                BotCredential.owner_id == user.owner_id,
                BotCredential.account_id == user.account_id,
                BotCredential.name == name,
                BotCredential.device_id.is_(None),
                BotCredential.revoked_at.is_(None),
                BotCredential.expires_at > now(),
            )
            .order_by(BotCredential.created_at.desc())
        )
    )


def active_key(db, user, name=KEY_NAME):
    keys = active_keys(db, user, name)
    return keys[0] if keys else None


def revoke(db, rows):
    for row in rows:
        advisory(db, "bot:" + row.id)
        row.revoked_at = row.revoked_at or now()
    return [row.id for row in rows]


def setup_code(link_key, mcp_key=None, machine=None):
    """`eridani-setup:1:` + unpadded base64url(JSON {url, link_key, mcp_key?, machine?}), what remotea's
    `remotea eridani setup` accepts (remotea eridani-setup.ts parseSetupCode). `url` is Eridani's public origin,
    which the wizard turns into the link URL and the MCP URL. A code without mcp_key keeps the host's current one."""
    payload = {
        "url": get_settings().origin.rstrip("/"),
        "link_key": link_key,
        **({"mcp_key": mcp_key} if mcp_key else {}),
        **({"machine": machine} if machine else {}),
    }
    raw = json.dumps(payload, separators=(",", ":")).encode()
    return SETUP_CODE_PREFIX + base64.urlsafe_b64encode(raw).rstrip(b"=").decode()


def mint(db, user, *, mcp=True, machine=None):
    """Mint a new link key and, with `mcp`, a new MCP key, revoking the ones they replace; return the link token
    (`token`, as before) and the setup code carrying both. Both appear in this response only: bot_credentials
    keeps their hash, and the log line names credential ids, never a token or a code."""
    tokens, revoked = {}, []
    for kind, name, scopes in (("link", KEY_NAME, KEY_SCOPES), ("mcp", MCP_KEY_NAME, MCP_KEY_SCOPES)):
        if kind == "mcp" and not mcp:
            continue
        old = active_keys(db, user, name)
        tokens[kind] = bot_access.create(db, user.owner_id, user.account_id, name, scopes, KEY_DAYS)
        revoked += revoke(db, old)
    logger.info(
        "remotea keys minted for owner %s: %s; revoked: %s",
        user.owner_id,
        ", ".join(f"{kind} {row['credential']['id']}" for kind, row in tokens.items()),
        ", ".join(revoked) or "none",
    )
    return {
        "token": tokens["link"]["token"],
        "setup_code": setup_code(tokens["link"]["token"], tokens["mcp"]["token"] if mcp else None, machine),
    }


def state(db, user):
    hosts = db.scalars(select(AgentHost).where(AgentHost.owner_id == user.owner_id).order_by(AgentHost.created_at))
    key = active_key(db, user)
    return {
        "enabled": agent_link.enabled(db, user.owner_id),
        "auto_complete": coordinator.auto_complete(db, user.owner_id),
        "auto_merge": run_merge.auto_default(db, user.owner_id),
        "quiet_bypass": coordinator.quiet_bypass(db, user.owner_id),
        "planner_model": control.planner_preference(db, user.owner_id),
        "retention_days": retention.window(db, user.owner_id).days,
        "key": bot_access.public(key) if key else None,
        # The MCP key the last setup code carried (its prefix and expiry; never the token).
        "mcp_key": bot_access.public(mcp) if (mcp := active_key(db, user, MCP_KEY_NAME)) else None,
        "setup_command": SETUP_COMMAND,
        "hosts": [agent_link.public_host(h) for h in hosts],
        "link_url": link_url(),
        "connect_command": "remotea eridani connect --url " + link_url(),
    }


def set_enabled(db, owner, value, key="remotea_enabled"):
    advisory(db, f"budget:{owner}")  # The same lock settings.update takes for owner preferences.
    row = db.get(OwnerSettings, owner)
    if row:
        row.values = {**row.values, key: value}
    else:
        db.add(OwnerSettings(owner_id=owner, values={key: value}))
    db.flush()
    emit(db, owner, "settings.changed", owner)


def owner_only(db, user):
    """remotea is personal-workspace only (stage F, D1): PERSONAL_PATHS refuses shared namespaces before
    this runs; the role check is the backstop so no member role ever drives an agent."""
    from .access import role

    if bot_access.shared(db, user.owner_id) or role(db, user.owner_id, user.account_id, lock=True) != "owner":
        raise DomainError("PERSONAL_WORKSPACE", "remotea works only in your personal workspace.", 403)


def gated(db, user):
    owner_only(db, user)
    agent_link.gate(db, user.owner_id)


def last_turns(db, ids):
    if not ids:
        return {}
    latest = {}
    for row in db.scalars(  # The agent's last response; a typed prompt (role "user") is not a response.
        select(AgentTurn)
        .where(AgentTurn.session_pk.in_(ids), AgentTurn.role == "assistant")
        .order_by(AgentTurn.session_pk, AgentTurn.seq.desc(), AgentTurn.created_at.desc())
        .ext(distinct_on(AgentTurn.session_pk))
    ):
        latest[row.session_pk] = row
    return latest


def public_turn(row, limit=None):
    text = row.text if limit is None else row.text[:limit]
    return encode(
        {
            "id": row.id,
            "seq": row.seq,
            "role": row.role,
            "text": text,
            "length": len(row.text),
            "clipped": len(text) < len(row.text),
            "truncated": row.truncated,
            "generation": row.generation,
            "source": row.source,
            "at": row.created_at,
        }
    )


def session_runs(db, rows):
    """{session pk: the run that owns it}: the session's own run_id, else a run attached to it (session_pk)."""
    ids = [r.id for r in rows]
    if not ids:
        return {}
    run_ids = {r.run_id for r in rows if r.run_id}
    found = list(db.scalars(select(AgentRun).where(or_(AgentRun.id.in_(run_ids or {""}), AgentRun.session_pk.in_(ids)))))
    by_id = {r.id: r for r in found}
    out = {r.session_pk: r for r in found if r.session_pk}
    for row in rows:
        if row.run_id in by_id:
            out[row.id] = by_id[row.run_id]
    return out


def session_origin(row, run):
    """Where a session came from: "run" (an Eridani run started it), "remotea" (opened in remotea by hand) or "other"
    (a chat the collector found outside remotea; only reported when the host's collector scope is "all")."""
    if run is not None:
        task = run.task_id
        return {
            "origin": "run",
            "run": {
                "id": run.id,
                "state": run.state,
                "origin": run.origin or "task",
                "task_id": task,
                "dismissed": run.dismissed_at is not None,
            },
        }
    return {"origin": "remotea" if row.surf or row.state else "other", "run": None}


def status(user: User):
    with session_scope() as db:
        owner_only(db, user)
        return state(db, user)


def enable(body: EnableInput, user: User):
    """Turn remotea on. The first time (no active link key) it mints the link key and the MCP key and returns both
    in a setup code; `rotate` (New link key) replaces only the link key, and its code carries no MCP key, so the
    host keeps the one it has. Enabling again with a live key mints nothing. Tokens and the code appear in this
    response only."""
    with session_scope() as db:
        owner_only(db, user)
        fresh = active_key(db, user) is None
        minted = mint(db, user, mcp=fresh) if fresh or body.rotate else {"token": None, "setup_code": None}
        set_enabled(db, user.owner_id, True)
        return {**state(db, user), **minted}


def new_setup_code(user: User, body: SetupCodeInput | None = None):
    """New setup code: replace the link key and the MCP key (revoking the earlier ones) and return the one-time code
    for `remotea eridani setup`."""
    with session_scope() as db:
        gated(db, user)
        return {**state(db, user), **mint(db, user, machine=(body.machine if body else None) or None)}


def setup(user: User):
    """The guided setup page: hosts, then targets with their readiness and fixes (agent_control.setup_report)."""
    with session_scope() as db:
        gated(db, user)
        return encode(control.setup_report(db, user.owner_id))


def probe_target(user: User, key: Annotated[str, Path(min_length=1, max_length=200)]):
    """One target's readiness facts and fixes; read from the host's last hello while remotea has no probe command
    (the response says so). `key` is a saved target id or an advertised `host:<host_id>:<host_target>`."""
    with session_scope() as db:
        gated(db, user)
        return encode(control.target_probe(db, user.owner_id, key))


def disable(user: User):
    """Stop admitting the link and revoke its key; connected hosts are closed on their next re-authorization."""
    with session_scope() as db:
        owner_only(db, user)
        set_enabled(db, user.owner_id, False)
        # The link key dies with the switch (stage F, L1), and so does the MCP key a setup code carried: turning
        # remotea on again mints both in a new setup code.
        revoked = revoke(db, [*active_keys(db, user), *active_keys(db, user, MCP_KEY_NAME)])
        if revoked:
            logger.info("remotea keys revoked for owner %s: %s", user.owner_id, ", ".join(revoked))
        return state(db, user)


def set_auto_complete(body: AutoCompleteInput, user: User):
    """Rollout flag (decision 6, default off): a met verdict completes the task without a tap."""
    with session_scope() as db:
        gated(db, user)
        set_enabled(db, user.owner_id, body.enabled, "remotea_auto_complete")
        return state(db, user)


def get_auto_start(user: User):
    """Auto-start settings (auto_start.py): the switch, the repositories it may use, its caps, and today's count."""
    from . import auto_start

    with session_scope() as db:
        gated(db, user)
        return auto_start.public(db, user.owner_id)


def set_auto_start(body: dict, user: User):
    """Off by default: tasks on the Auto route start their own run in the chosen repositories."""
    from pydantic import ValidationError

    from . import auto_start

    try:
        value = auto_start.Settings.model_validate(body)
    except ValidationError as exc:
        raise DomainError(
            "INVALID_ARGUMENT",
            "Check the auto-start settings.",
            data=exc.errors(include_url=False, include_context=False),
        ) from exc
    with session_scope() as db:
        gated(db, user)
        return auto_start.save(db, user.owner_id, value)


def set_auto_merge(body: AutoCompleteInput, user: User):
    """Default for new runs (off): a run with a real check (a verify entry or CI) merges its pull request by itself."""
    with session_scope() as db:
        gated(db, user)
        set_enabled(db, user.owner_id, body.enabled, "remotea_auto_merge")
        return state(db, user)


def get_route_labels(user: User):
    """The labels that decide a task's route (readiness.py): which mean an agent may finish it alone, and which
    mean it is the owner's to do. Matched against a task's tags and its Linear labels."""
    from . import readiness

    with session_scope() as db:
        gated(db, user)
        return readiness.public_profile(db, user.owner_id)


def set_route_labels(body: RouteLabelsInput, user: User):
    from . import readiness

    with session_scope() as db:
        gated(db, user)
        return readiness.save_profile(db, user.owner_id, body.auto_labels, body.human_labels)


def set_planner_model(body: PlannerModelInput, user: User):
    """What planning runs on when a start names no model (agent_control.planning_default). The work itself stays on
    the computer's default; a run whose planning model runs out of usage moves to that default (run_trouble.py)."""
    with session_scope() as db:
        gated(db, user)
        set_enabled(db, user.owner_id, body.value, control.PLANNER_KEY)
        return state(db, user)


def set_quiet_bypass(body: AutoCompleteInput, user: User):
    """Stage F, L8 (default off): an agent's question is urgent, so it pushes through quiet hours."""
    with session_scope() as db:
        gated(db, user)
        set_enabled(db, user.owner_id, body.enabled, "agent_quiet_bypass")
        return state(db, user)


def set_retention(body: RetentionInput, user: User):
    """How long a settled run's turns, commands, attempts, questions and interviews are kept before they are
    deleted and the run's remaining copies of content are redacted (default 90 days). Works while remotea is
    off, so the owner can shorten it after turning the feature off."""
    with session_scope() as db:
        owner_only(db, user)
        set_enabled(db, user.owner_id, body.days, retention.SETTING)
        return state(db, user)


def live_sessions(user: User, limit: int = Query(50, ge=1, le=100)):
    """Sessions the host reports, newest state first: live ones plus those that ended in the last day."""
    with session_scope() as db:
        gated(db, user)
        rows = list(
            db.scalars(
                select(AgentSession)
                .where(
                    AgentSession.owner_id == user.owner_id,
                    AgentSession.archived.is_(False),
                    AgentSession.state != "",
                    or_(AgentSession.state != "exited", AgentSession.state_since >= now() - timedelta(hours=RECENT_EXIT_HOURS)),
                )
                .order_by(AgentSession.state_since.desc().nulls_last())
                .limit(limit)
            )
        )
        hosts = {h.id: h for h in db.scalars(select(AgentHost).where(AgentHost.owner_id == user.owner_id))}
        turns = last_turns(db, [r.id for r in rows])
        titles = sessions.record_titles(db, user.owner_id, {r.record_id for r in rows})
        runs = session_runs(db, rows)
        items = []
        for row in rows:
            host = hosts.get(row.host_id)
            run = runs.get(row.id)
            items.append(
                {
                    **sessions.public(db, row, titles=titles),
                    "host": {"id": host.id, "name": host.name, "connected": agent_link.connected(host)}
                    if host
                    else None,
                    "last_turn": public_turn(turns[row.id], 2000) if row.id in turns else None,
                    **session_origin(row, run),
                }
            )
        return encode({"items": items, "server_time": now()})


def session_turns(identity: UUID, user: User, limit: int = Query(20, ge=1, le=100)):
    with session_scope() as db:
        gated(db, user)
        row = owned(db, AgentSession, str(identity), user.owner_id)
        turns = db.scalars(
            select(AgentTurn)
            .where(AgentTurn.session_pk == row.id)
            .order_by(AgentTurn.seq.desc(), AgentTurn.created_at.desc())
            .limit(limit)
        )
        return {"items": [public_turn(t) for t in turns]}


def parity(user: User):
    with session_scope() as db:
        gated(db, user)
        return agent_link.parity_summary(db, user.owner_id)


def targets(user: User):
    with session_scope() as db:
        gated(db, user)
        rows = db.scalars(
            select(ExecutionTarget)
            .where(ExecutionTarget.owner_id == user.owner_id)
            .order_by(ExecutionTarget.created_at)
        )
        adverts = control.advertised(db, user.owner_id)
        index = control.advert_index(adverts)
        return {"items": [control.public_target(t, index) for t in rows], "advertised": adverts}


def start_target_setup(body: target_setup.SetupInput, user: User):
    """Ask the host to read a repository and propose a target (target_setup.py). Nothing runs or is saved yet."""
    with session_scope() as db:
        gated(db, user)
        return target_setup.propose(db, user.owner_id, body)


def target_setup_status(op_id: str, user: User):
    with session_scope() as db:
        gated(db, user)
        return target_setup.status(db, user.owner_id, op_id[:100])


def target_setup_confirm(op_id: str, user: User):
    """The owner saw the proposal: the host tries its check in the sandbox, keeps it if it passes, and saves."""
    with session_scope() as db:
        gated(db, user)
        return target_setup.confirm(db, user.owner_id, op_id[:100])


def save_target(body: control.TargetInput, user: User):
    with session_scope() as db:
        gated(db, user)
        return control.save_target(db, user.owner_id, body)


def migrations(user: User):
    from . import migration_numbers

    with session_scope() as db:
        gated(db, user)
        return {"items": migration_numbers.listing(db, user.owner_id)}


def set_migration_settings(body: MigrationSettings, user: User):
    from . import migration_numbers

    with session_scope() as db:
        gated(db, user)
        return migration_numbers.configure(
            db, user.owner_id, body.host_id, body.host_target, dir=body.dir, pattern=body.pattern, override=body.override
        )


def unmerged(user: User):
    with session_scope() as db:
        gated(db, user)
        return control.unmerged(db, user.owner_id)


def worktrees(user: User):
    """Worktree maintenance: every managed worktree per host, its bound run, and cleanup commands for the rows that
    lose nothing (agent_control.worktree_maintenance). Read-only: Eridani never removes a worktree."""
    with session_scope() as db:
        gated(db, user)
        return control.worktree_maintenance(db, user.owner_id)


def rescan(identity: UUID, user: User):
    """Ask one host for a fresh worktrees.report now (the `worktrees.scan` command, run-less)."""
    with session_scope() as db:
        gated(db, user)
        return control.rescan_worktrees(db, user.owner_id, str(identity))


def role_preferences(user: User):
    with session_scope() as db:
        owner_only(db, user)
        row = db.get(OwnerSettings, user.owner_id)
        return (row.values if row else {}).get("remotea_roles", {"planner": None, "reviewer": None, "worker": None})


def save_role_preferences(body: RolePreferences, user: User):
    with session_scope() as db:
        gated(db, user)
        value = body.model_dump(mode="json")
        set_enabled(db, user.owner_id, value, "remotea_roles")
        return value


def model_catalog(user: User):
    with session_scope() as db:
        owner_only(db, user)
        hosts = list(db.scalars(select(AgentHost).where(AgentHost.owner_id == user.owner_id)))
        prefer = control.planner_preference(db, user.owner_id)

        def planning(host, model):
            # What a planner on this host runs on when no model is chosen (agent_control.planning_default).
            catalog = (host.caps or {}).get("model_catalog", [])
            return bool(model.get("model")) and model.get("model") == control.planning_default(
                catalog, model.get("harness"), prefer
            )

        return {
            "models": [
                {**model, "host_id": host.id, "planning_default": planning(host, model)}
                for host in hosts
                for model in (host.caps or {}).get("model_catalog", [])
                if isinstance(model, dict)
            ],
            "legacy_hosts": [
                host.id for host in hosts if "role.options" not in ((host.caps or {}).get("caps") or [])
            ],
        }


def pairing_detail(user: User, code: Annotated[str, Path(min_length=4, max_length=32)]):
    from . import remotea_devices

    with session_scope() as db:
        return remotea_devices.lookup_pairing(db, user, code)


def approve_pairing(pairing_id: UUID, user: User):
    from . import remotea_devices

    with session_scope() as db:
        return remotea_devices.approve_pairing(db, user, str(pairing_id))


def deny_pairing(pairing_id: UUID, user: User):
    from . import remotea_devices

    with session_scope() as db:
        return remotea_devices.deny_pairing(db, user, str(pairing_id))


def devices(user: User):
    from . import remotea_devices

    with session_scope() as db:
        owner_only(db, user)
        return remotea_devices.list_devices(db, user.owner_id)


def remove_device(device_id: UUID, user: User):
    from . import remotea_devices

    with session_scope() as db:
        return remotea_devices.remove_device(db, user, str(device_id))


def approve_wanted(wanted_id: UUID, user: User):
    from . import remotea_devices

    with session_scope() as db:
        owner_only(db, user)
        return remotea_devices.approve_wanted(db, user.owner_id, user.account_id, str(wanted_id))


def dismiss_wanted(wanted_id: UUID, user: User):
    from . import remotea_devices

    with session_scope() as db:
        owner_only(db, user)
        return remotea_devices.dismiss_wanted(db, user.owner_id, str(wanted_id))


HOST_ROUTE_SPECS = (
    ("/status", ["GET"], status),
    ("/enable", ["POST"], enable),
    ("/setup-code", ["POST"], new_setup_code),
    ("/setup", ["GET"], setup),
    ("/targets/{key}/probe", ["POST"], probe_target),
    ("/disable", ["POST"], disable),
    ("/auto-complete", ["POST"], set_auto_complete),
    ("/auto-start", ["GET"], get_auto_start),
    ("/auto-start", ["PUT"], set_auto_start),
    ("/auto-merge", ["POST"], set_auto_merge),
    ("/route-labels", ["GET"], get_route_labels),
    ("/route-labels", ["PUT"], set_route_labels),
    ("/planner-model", ["POST"], set_planner_model),
    ("/quiet-bypass", ["POST"], set_quiet_bypass),
    ("/retention", ["POST"], set_retention),
    ("/sessions", ["GET"], live_sessions),
    ("/sessions/{identity}/turns", ["GET"], session_turns),
    ("/parity", ["GET"], parity),
    ("/targets", ["GET"], targets),
    ("/target-setup", ["POST"], start_target_setup),
    ("/target-setup/{op_id}", ["GET"], target_setup_status),
    ("/target-setup/{op_id}/confirm", ["POST"], target_setup_confirm),
    ("/targets", ["POST"], save_target),
    ("/migrations", ["GET"], migrations),
    ("/migrations", ["POST"], set_migration_settings),
    ("/unmerged", ["GET"], unmerged),
    ("/worktrees", ["GET"], worktrees),
    ("/hosts/{identity}/rescan", ["POST"], rescan),
    ("/role-preferences", ["GET"], role_preferences),
    ("/role-preferences", ["PUT"], save_role_preferences),
    ("/model-catalog", ["GET"], model_catalog),
    ("/pairings/{code}", ["GET"], pairing_detail),
    ("/pairings/{pairing_id}/approve", ["POST"], approve_pairing),
    ("/pairings/{pairing_id}/deny", ["POST"], deny_pairing),
    ("/devices", ["GET"], devices),
    ("/devices/{device_id}/remove", ["POST"], remove_device),
    ("/wanted/{wanted_id}/approve", ["POST"], approve_wanted),
    ("/wanted/{wanted_id}/dismiss", ["POST"], dismiss_wanted),
)

router = APIRouter()
for _path, _methods, _endpoint in HOST_ROUTE_SPECS:
    router.add_api_route(_path, _endpoint, methods=_methods)
