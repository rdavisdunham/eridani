"""Device-approval sign-in and Tailscale device access control for remotea servers and apps."""

from __future__ import annotations

import hashlib
import json
import logging
import re
import secrets
from datetime import timedelta
from typing import Literal

from fastapi import APIRouter, Request
from pydantic import BaseModel, ConfigDict, Field
from sqlalchemy import delete, select

from . import bot_access
from .auth import digest
from .client_ip import client_ip
from .config import get_settings
from .db import session_scope
from .domain import DomainError, advisory, emit, encode
from .models import BotCredential, now
from .rate_limit import SlidingWindowRateLimiter
from .session_models import AgentHost, RemoteaDevice, RemoteaPairing, RemoteaWantedDevice

logger = logging.getLogger(__name__)

PAIRING_TTL = timedelta(minutes=10)
POLL_INTERVAL_SECONDS = 2
WANTED_WINDOW = timedelta(hours=24)
APP_KEY_NAME = "remotea app"
APP_KEY_SCOPES = ["remotea:app"]
USER_CODE_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"
USER_CODE_RE = re.compile(r"^[A-Z0-9]{8}$")
CONTROL_CHARS_RE = re.compile(r"[\x00-\x1f\x7f]")

pair_start_attempts = SlidingWindowRateLimiter(limit=15, window_seconds=60.0)
pair_collect_attempts = SlidingWindowRateLimiter(limit=120, window_seconds=60.0)

auth_router = APIRouter(prefix="/api/v1/auth/device", tags=["Device pairing"])


class PairStartInput(BaseModel):
    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True)
    kind: Literal["server", "app"]
    name: str = Field(min_length=1, max_length=120)
    machine_id: str | None = Field(default=None, max_length=120)
    tailscale_node_id: str | None = Field(default=None, max_length=120)
    tailscale_dns_name: str | None = Field(default=None, max_length=255)
    port: int | None = Field(default=None, ge=1, le=65535)


class PairCollectInput(BaseModel):
    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True)
    device_code: str = Field(min_length=16, max_length=200)


def _clean_text(value: str | None, limit: int) -> str | None:
    if value is None:
        return None
    cleaned = CONTROL_CHARS_RE.sub("", value).strip()[:limit]
    return cleaned or None


def _clean_dns(value: str | None) -> str | None:
    cleaned = _clean_text(value, 255)
    return cleaned.rstrip(".").lower() if cleaned else None


def _generate_user_code() -> str:
    raw = "".join(secrets.choice(USER_CODE_ALPHABET) for _ in range(8))
    return f"{raw[:4]}-{raw[4:]}"


def normalize_user_code(value: str) -> str:
    compact = re.sub(r"[\s-]+", "", (value or "").upper())
    if not USER_CODE_RE.fullmatch(compact):
        raise DomainError("INVALID_ARGUMENT", "Enter the 8-character code shown on your device.")
    return f"{compact[:4]}-{compact[4:]}"


def _notify_all_hosts(db, owner_id: str) -> None:
    from .agent_link import notify_host

    for host_id in db.scalars(select(AgentHost.id).where(AgentHost.owner_id == owner_id)):
        notify_host(db, host_id)


def _revoke_device_keys(db, device_id: str) -> list[str]:
    rows = list(
        db.scalars(
            select(BotCredential).where(
                BotCredential.device_id == device_id,
                BotCredential.revoked_at.is_(None),
            )
        )
    )
    revoked = []
    clock = now()
    for row in rows:
        advisory(db, "bot:" + row.id)
        row.revoked_at = row.revoked_at or clock
        revoked.append(row.id)
    return revoked


def _public_pairing(row: RemoteaPairing) -> dict:
    return encode(
        {
            "id": row.id,
            "user_code": row.user_code,
            "kind": row.kind,
            "name": row.name,
            "machine_id": row.machine_id,
            "tailscale_node_id": row.tailscale_node_id,
            "tailscale_dns_name": row.tailscale_dns_name,
            "port": row.port,
            "status": row.status,
            "expires_at": row.expires_at,
        }
    )


def _public_device(row: RemoteaDevice, host: AgentHost | None = None) -> dict:
    from .agent_link import connected, host_doctor

    data = {
        "id": row.id,
        "kind": row.kind,
        "name": row.name,
        "machine_id": row.machine_id,
        "tailscale_node_id": row.tailscale_node_id,
        "tailscale_dns_name": row.tailscale_dns_name,
        "port": row.port,
        "created_at": row.created_at,
        "updated_at": row.updated_at,
        "last_seen_at": (host.last_seen_at if host and host.last_seen_at else row.last_seen_at),
        "connected": connected(host) if host is not None else False,
    }
    if host is not None:
        data.update(
            {
                "host_id": host.id,
                "server_id": host.server_id,
                "version": host.version,
                "doctor": host_doctor(host),
                "targets": [
                    {"id": t.get("id"), "repo": t.get("repo"), "ready": (t.get("template") or {}).get("ready", True)}
                    for t in ((host.caps or {}).get("targets") or [])
                    if isinstance(t, dict)
                ],
            }
        )
    return encode(data)


def _public_wanted(row: RemoteaWantedDevice) -> dict:
    return encode(
        {
            "id": row.id,
            "host_id": row.host_id,
            "tailscale_node_id": row.tailscale_node_id,
            "name": row.name,
            "tailscale_dns_name": row.tailscale_dns_name,
            "first_seen_at": row.first_seen_at,
            "last_seen_at": row.last_seen_at,
        }
    )


def _server_url(device: RemoteaDevice, host: AgentHost | None = None) -> str | None:
    dns = device.tailscale_dns_name
    port = device.port or 7717
    if not dns:
        return None
    return f"ws://{dns}:{port}"


def _active_device_for_bot(db, bot: BotCredential) -> RemoteaDevice | None:
    if not bot.device_id:
        return None
    dev = db.get(RemoteaDevice, bot.device_id)
    if dev is None or dev.revoked_at is not None:
        raise DomainError("ACCESS_REVOKED", "This device was removed.", 401)
    return dev


def build_devices_sync(db, owner_id: str) -> dict:
    """Build the authoritative added-device list pushed to linked servers over `devices.sync`."""
    rows = list(
        db.scalars(
            select(RemoteaDevice)
            .where(
                RemoteaDevice.owner_id == owner_id,
                RemoteaDevice.revoked_at.is_(None),
                RemoteaDevice.tailscale_node_id.is_not(None),
            )
            .order_by(RemoteaDevice.created_at)
        )
    )
    devices = [
        {
            "id": row.id,
            "kind": row.kind,
            "name": row.name,
            "tailscale_node_id": row.tailscale_node_id,
            "tailscale_dns_name": row.tailscale_dns_name,
            "updated_at": int((row.updated_at or row.created_at).timestamp() * 1000),
        }
        for row in rows
        if row.tailscale_node_id
    ]
    canonical = json.dumps(devices, sort_keys=True, separators=(",", ":"), ensure_ascii=False)
    rev = hashlib.sha256(canonical.encode()).hexdigest()[:16]
    return {"devices": devices, "revision": rev}


def start_pairing(request: Request, body: PairStartInput) -> dict:
    ip = client_ip(request)
    if not pair_start_attempts.allow(ip):
        raise DomainError("RATE_LIMITED", "Too many pairing requests. Try again in a minute.", 429)
    name = _clean_text(body.name, 120)
    if not name:
        raise DomainError("INVALID_ARGUMENT", "Machine name is required.")
    origin = get_settings().origin.rstrip("/")
    device_code = secrets.token_urlsafe(32)
    user_code = _generate_user_code()
    clock = now()
    expires = clock + PAIRING_TTL
    with session_scope() as db:
        # Opportunistically clean up stale uncollected pairings older than 1 day.
        db.execute(delete(RemoteaPairing).where(RemoteaPairing.expires_at < clock - timedelta(days=1)))
        for _ in range(5):
            exists = db.scalar(
                select(RemoteaPairing.id).where(
                    RemoteaPairing.user_code == user_code,
                    RemoteaPairing.status == "pending",
                    RemoteaPairing.expires_at > clock,
                )
            )
            if not exists:
                break
            user_code = _generate_user_code()
        row = RemoteaPairing(
            device_code_hash=digest(device_code),
            user_code=user_code,
            kind=body.kind,
            name=name,
            machine_id=_clean_text(body.machine_id, 120),
            tailscale_node_id=_clean_text(body.tailscale_node_id, 120),
            tailscale_dns_name=_clean_dns(body.tailscale_dns_name),
            port=body.port if body.kind == "server" else None,
            client_ip=ip[:64],
            status="pending",
            created_at=clock,
            expires_at=expires,
        )
        db.add(row)
        db.flush()
    return encode(
        {
            "device_code": device_code,
            "user_code": user_code,
            "verification_url": f"{origin}/?pair={user_code}",
            "expires_at": expires,
            "interval_seconds": POLL_INTERVAL_SECONDS,
        }
    )


def collect_pairing(request: Request, body: PairCollectInput) -> dict:
    from .remotea_host_routes import KEY_DAYS, KEY_NAME, KEY_SCOPES, MCP_KEY_NAME, MCP_KEY_SCOPES, link_url

    ip = client_ip(request)
    if not pair_collect_attempts.allow(ip):
        raise DomainError("RATE_LIMITED", "Too many polling requests. Slow down.", 429)
    code_hash = digest(body.device_code)
    clock = now()
    with session_scope() as db:
        row = db.scalar(select(RemoteaPairing).where(RemoteaPairing.device_code_hash == code_hash).with_for_update())
        if row is None:
            raise DomainError("NOT_FOUND", "That pairing code is not valid.", 404)
        if row.collected_at is not None or row.status == "collected":
            raise DomainError("PAIR_ALREADY_COLLECTED", "This pairing code was already used.", 410)
        if row.status == "denied":
            raise DomainError("PAIR_DENIED", "This device request was denied.", 403)
        if row.expires_at <= clock:
            raise DomainError("PAIR_EXPIRED", "This pairing code expired. Start again on the device.", 410)
        if row.status == "pending":
            return {"status": "pending", "interval_seconds": POLL_INTERVAL_SECONDS}
        if row.status != "approved" or not row.device_id or not row.owner_id or not row.account_id:
            raise DomainError("PAIR_INVALID", "This pairing is not in a collectible state.", 400)
        device = db.get(RemoteaDevice, row.device_id, with_for_update=True)
        if device is None or device.revoked_at is not None:
            raise DomainError("ACCESS_REVOKED", "This device was removed before collecting keys.", 401)
        revoked = _revoke_device_keys(db, device.id)
        origin = get_settings().origin.rstrip("/")
        result: dict = {
            "status": "approved",
            "device_id": device.id,
            "kind": device.kind,
            "name": device.name,
            "web_url": origin,
            "link_url": link_url(),
            "mcp_url": f"{origin}/api/v1/external/mcp/",
        }
        if device.kind == "server":
            link_key = bot_access.create(
                db, row.owner_id, row.account_id, f"{KEY_NAME} ({device.name})"[:80], KEY_SCOPES, KEY_DAYS, device_id=device.id
            )
            mcp_key = bot_access.create(
                db, row.owner_id, row.account_id, f"{MCP_KEY_NAME} ({device.name})"[:80], MCP_KEY_SCOPES, KEY_DAYS, device_id=device.id
            )
            result["link_key"] = link_key["token"]
            result["mcp_key"] = mcp_key["token"]
        else:
            app_key = bot_access.create(
                db, row.owner_id, row.account_id, f"{APP_KEY_NAME} ({device.name})"[:80], APP_KEY_SCOPES, KEY_DAYS, device_id=device.id
            )
            result["app_key"] = app_key["token"]
        row.status = "collected"
        row.collected_at = clock
        device.last_seen_at = clock
        db.flush()
        logger.info(
            "remotea pairing collected for owner %s device %s (%s); revoked prior keys: %s",
            row.owner_id,
            device.id,
            device.kind,
            ", ".join(revoked) or "none",
        )
        return encode(result)


def lookup_pairing(db, user, user_code: str) -> dict:
    from .remotea_host_routes import owner_only

    owner_only(db, user)
    code = normalize_user_code(user_code)
    row = db.scalar(
        select(RemoteaPairing)
        .where(RemoteaPairing.user_code == code)
        .order_by(RemoteaPairing.created_at.desc())
        .limit(1)
    )
    if row is None:
        raise DomainError("NOT_FOUND", "No device request matches that code.", 404)
    if row.status == "collected" or row.collected_at is not None:
        raise DomainError("PAIR_ALREADY_COLLECTED", "This pairing code has already been used.", 410)
    if row.status == "denied":
        raise DomainError("PAIR_DENIED", "This device request was denied.", 410)
    if row.expires_at <= now():
        raise DomainError("PAIR_EXPIRED", "This pairing code has expired.", 410)
    return _public_pairing(row)


def _upsert_device(
    db,
    owner_id: str,
    account_id: str,
    *,
    kind: str,
    name: str,
    machine_id: str | None = None,
    tailscale_node_id: str | None = None,
    tailscale_dns_name: str | None = None,
    port: int | None = None,
) -> RemoteaDevice:
    clock = now()
    existing = None
    if tailscale_node_id:
        existing = db.scalar(
            select(RemoteaDevice).where(
                RemoteaDevice.owner_id == owner_id,
                RemoteaDevice.kind == kind,
                RemoteaDevice.tailscale_node_id == tailscale_node_id,
                RemoteaDevice.revoked_at.is_(None),
            )
        )
    if existing is None and machine_id:
        existing = db.scalar(
            select(RemoteaDevice).where(
                RemoteaDevice.owner_id == owner_id,
                RemoteaDevice.kind == kind,
                RemoteaDevice.machine_id == machine_id,
                RemoteaDevice.revoked_at.is_(None),
            )
        )
    if existing is None:
        existing = RemoteaDevice(
            owner_id=owner_id,
            account_id=account_id,
            kind=kind,
            name=name,
            machine_id=machine_id,
            tailscale_node_id=tailscale_node_id,
            tailscale_dns_name=tailscale_dns_name,
            port=port,
            created_at=clock,
            updated_at=clock,
        )
        db.add(existing)
    else:
        existing.name = name
        if machine_id:
            existing.machine_id = machine_id
        if tailscale_node_id:
            existing.tailscale_node_id = tailscale_node_id
        if tailscale_dns_name:
            existing.tailscale_dns_name = tailscale_dns_name
        if port is not None:
            existing.port = port
        existing.updated_at = clock
    db.flush()
    if tailscale_node_id:
        db.execute(
            delete(RemoteaWantedDevice).where(
                RemoteaWantedDevice.owner_id == owner_id,
                RemoteaWantedDevice.tailscale_node_id == tailscale_node_id,
            )
        )
    return existing


def approve_pairing(db, user, pairing_id: str) -> dict:
    from .remotea_host_routes import owner_only, set_enabled

    owner_only(db, user)
    row = db.get(RemoteaPairing, pairing_id, with_for_update=True)
    if row is None:
        raise DomainError("NOT_FOUND", "That device request was not found.", 404)
    if row.status == "collected" or row.collected_at is not None:
        raise DomainError("PAIR_ALREADY_COLLECTED", "This pairing code has already been used.", 410)
    if row.status == "denied":
        raise DomainError("PAIR_DENIED", "This device request was denied.", 410)
    if row.expires_at <= now():
        raise DomainError("PAIR_EXPIRED", "This pairing code has expired.", 410)
    if row.status == "approved" and row.owner_id == user.owner_id and row.device_id:
        device = db.get(RemoteaDevice, row.device_id)
        return {"pairing": _public_pairing(row), "device": _public_device(device) if device else None}
    if row.status != "pending":
        raise DomainError("PAIR_INVALID", "This device request cannot be approved.", 400)
    set_enabled(db, user.owner_id, True)
    device = _upsert_device(
        db,
        user.owner_id,
        user.account_id,
        kind=row.kind,
        name=row.name,
        machine_id=row.machine_id,
        tailscale_node_id=row.tailscale_node_id,
        tailscale_dns_name=row.tailscale_dns_name,
        port=row.port,
    )
    row.status = "approved"
    row.owner_id = user.owner_id
    row.account_id = user.account_id
    row.device_id = device.id
    row.approved_at = now()
    db.flush()
    _notify_all_hosts(db, user.owner_id)
    emit(db, user.owner_id, "agent.changed", device.id)
    return {"pairing": _public_pairing(row), "device": _public_device(device)}


def deny_pairing(db, user, pairing_id: str) -> dict:
    from .remotea_host_routes import owner_only

    owner_only(db, user)
    row = db.get(RemoteaPairing, pairing_id, with_for_update=True)
    if row is None:
        raise DomainError("NOT_FOUND", "That device request was not found.", 404)
    if row.status != "pending":
        raise DomainError("PAIR_INVALID", "Only pending requests can be denied.", 400)
    row.status = "denied"
    db.flush()
    return _public_pairing(row)


def list_devices(db, owner_id: str) -> dict:
    devices = list(
        db.scalars(
            select(RemoteaDevice)
            .where(RemoteaDevice.owner_id == owner_id, RemoteaDevice.revoked_at.is_(None))
            .order_by(RemoteaDevice.kind.desc(), RemoteaDevice.created_at)
        )
    )
    hosts_by_server = {
        h.server_id: h for h in db.scalars(select(AgentHost).where(AgentHost.owner_id == owner_id))
    }
    cutoff = now() - WANTED_WINDOW
    wanted = list(
        db.scalars(
            select(RemoteaWantedDevice)
            .where(
                RemoteaWantedDevice.owner_id == owner_id,
                RemoteaWantedDevice.dismissed_at.is_(None),
                RemoteaWantedDevice.last_seen_at >= cutoff,
            )
            .order_by(RemoteaWantedDevice.last_seen_at.desc())
        )
    )
    return {
        "devices": [
            _public_device(d, hosts_by_server.get(d.machine_id) if d.kind == "server" and d.machine_id else None)
            for d in devices
        ],
        "wanted": [_public_wanted(w) for w in wanted],
    }


def list_servers_for_app(db, bot: BotCredential) -> dict:
    me = _active_device_for_bot(db, bot)
    devices = list(
        db.scalars(
            select(RemoteaDevice)
            .where(
                RemoteaDevice.owner_id == bot.owner_id,
                RemoteaDevice.kind == "server",
                RemoteaDevice.revoked_at.is_(None),
            )
            .order_by(RemoteaDevice.created_at)
        )
    )
    hosts_by_server = {
        h.server_id: h for h in db.scalars(select(AgentHost).where(AgentHost.owner_id == bot.owner_id))
    }
    servers = []
    for d in devices:
        host = hosts_by_server.get(d.machine_id) if d.machine_id else None
        item = _public_device(d, host)
        item["url"] = _server_url(d, host)
        servers.append(item)
    return encode(
        {
            "me": _public_device(me) if me is not None else None,
            "servers": servers,
        }
    )


def remove_device(db, user, device_id: str) -> dict:
    from .remotea_host_routes import owner_only

    owner_only(db, user)
    device = db.get(RemoteaDevice, device_id, with_for_update=True)
    if device is None or device.owner_id != user.owner_id:
        raise DomainError("NOT_FOUND", "That device was not found.", 404)
    if device.revoked_at is None:
        device.revoked_at = now()
        device.updated_at = now()
    revoked = _revoke_device_keys(db, device.id)
    db.flush()
    _notify_all_hosts(db, user.owner_id)
    emit(db, user.owner_id, "agent.changed", device.id)
    logger.info("remotea device %s removed for owner %s; revoked keys: %s", device.id, user.owner_id, ", ".join(revoked) or "none")
    return {"removed": True, "id": device.id, "revoked_keys": len(revoked)}


def record_wanted(
    db,
    owner_id: str,
    host_id: str | None,
    tailscale_node_id: str,
    name: str,
    tailscale_dns_name: str | None = None,
) -> dict:
    node_id = _clean_text(tailscale_node_id, 120)
    if not node_id:
        raise DomainError("INVALID_ARGUMENT", "Missing Tailscale node ID.")
    already = db.scalar(
        select(RemoteaDevice.id).where(
            RemoteaDevice.owner_id == owner_id,
            RemoteaDevice.tailscale_node_id == node_id,
            RemoteaDevice.revoked_at.is_(None),
        )
    )
    if already:
        return {"recorded": False, "reason": "already_added"}
    clean_name = _clean_text(name, 120) or node_id
    clean_dns = _clean_dns(tailscale_dns_name)
    clock = now()
    row = db.scalar(
        select(RemoteaWantedDevice).where(
            RemoteaWantedDevice.owner_id == owner_id,
            RemoteaWantedDevice.tailscale_node_id == node_id,
        )
    )
    if row is None:
        row = RemoteaWantedDevice(
            owner_id=owner_id,
            host_id=host_id,
            tailscale_node_id=node_id,
            name=clean_name,
            tailscale_dns_name=clean_dns,
            first_seen_at=clock,
            last_seen_at=clock,
        )
        db.add(row)
    else:
        row.host_id = host_id or row.host_id
        row.name = clean_name
        if clean_dns:
            row.tailscale_dns_name = clean_dns
        row.last_seen_at = clock
        if row.dismissed_at is not None and clock - row.dismissed_at > timedelta(minutes=5):
            row.dismissed_at = None
    db.flush()
    emit(db, owner_id, "agent.changed", row.id)
    return {"recorded": True, "id": row.id}


def approve_wanted(db, owner_id: str, account_id: str, wanted_id: str) -> dict:
    row = db.get(RemoteaWantedDevice, wanted_id, with_for_update=True)
    if row is None or row.owner_id != owner_id:
        raise DomainError("NOT_FOUND", "That connection request was not found.", 404)
    device = _upsert_device(
        db,
        owner_id,
        account_id,
        kind="app",
        name=row.name,
        tailscale_node_id=row.tailscale_node_id,
        tailscale_dns_name=row.tailscale_dns_name,
    )
    db.flush()
    _notify_all_hosts(db, owner_id)
    emit(db, owner_id, "agent.changed", device.id)
    return _public_device(device)


def dismiss_wanted(db, owner_id: str, wanted_id: str) -> dict:
    row = db.get(RemoteaWantedDevice, wanted_id, with_for_update=True)
    if row is None or row.owner_id != owner_id:
        raise DomainError("NOT_FOUND", "That connection request was not found.", 404)
    row.dismissed_at = now()
    db.flush()
    emit(db, owner_id, "agent.changed", row.id)
    return {"dismissed": True, "id": row.id}


@auth_router.post("/start")
def pair_start(request: Request, body: PairStartInput):
    return start_pairing(request, body)


@auth_router.post("/collect")
def pair_collect(request: Request, body: PairCollectInput):
    return collect_pairing(request, body)
