"""Tests for Simple Connections device-approval sign-in, machine-bound keys, and Tailscale device sync."""

from datetime import timedelta

import pytest
from fastapi.testclient import TestClient
from jarvis import agent_link, remotea_devices
from jarvis.api import app
from jarvis.db import session_scope
from jarvis.google_auth import return_destination
from jarvis.models import now
from jarvis.session_models import RemoteaDevice, RemoteaPairing
from test_agent_link import bearer, connect, enable, frame, hello, refused, send


@pytest.fixture(autouse=True)
def reset_rate_limiters():
    remotea_devices.pair_start_attempts.buckets.clear()
    remotea_devices.pair_collect_attempts.buckets.clear()
    yield
    remotea_devices.pair_start_attempts.buckets.clear()
    remotea_devices.pair_collect_attempts.buckets.clear()


def _start(anon, **body):
    payload = {"kind": "server", "name": "k7", **body}
    r = anon.post("/api/v1/auth/device/start", json=payload)
    assert r.status_code == 200, r.text
    return r.json()


def _collect(anon, device_code):
    return anon.post("/api/v1/auth/device/collect", json={"device_code": device_code})


def _pair_machine(client, anon, *, kind="server", name="k7", machine_id=None, tailscale_node_id=None,
                  tailscale_dns_name=None, port=None):
    started = _start(
        anon,
        kind=kind,
        name=name,
        machine_id=machine_id,
        tailscale_node_id=tailscale_node_id,
        tailscale_dns_name=tailscale_dns_name,
        port=port,
    )
    assert started["verification_url"].endswith(f"/?pair={started['user_code']}")
    assert _collect(anon, started["device_code"]).json()["status"] == "pending"

    lookup = client.get(f"/api/v1/remotea/pairings/{started['user_code']}")
    assert lookup.status_code == 200, lookup.text
    pairing = lookup.json()
    assert pairing["name"] == name and pairing["kind"] == kind

    approved = client.post(f"/api/v1/remotea/pairings/{pairing['id']}/approve", json={})
    assert approved.status_code == 200, approved.text

    collected = _collect(anon, started["device_code"])
    assert collected.status_code == 200, collected.text
    data = collected.json()
    assert data["status"] == "approved"
    return started, pairing, data


def test_pairing_auto_enables_remotea_and_collects_once(client):
    anon = TestClient(app)
    assert client.get("/api/v1/remotea/status").json()["enabled"] is False

    started, _, data = _pair_machine(
        client, anon, kind="server", name="k7", machine_id="srv-k7",
        tailscale_node_id="neBHGgm8Qn11CNTRL", tailscale_dns_name="k7.tail957c2.ts.net.", port=7717,
    )
    assert client.get("/api/v1/remotea/status").json()["enabled"] is True
    assert data["link_key"].startswith("eri_bot_")
    assert data["mcp_key"].startswith("eri_bot_")
    assert data["link_key"] != data["mcp_key"]

    # Reusing the collected device code is refused.
    reuse = _collect(anon, started["device_code"])
    assert reuse.status_code == 410
    assert reuse.json()["error"]["code"] == "PAIR_ALREADY_COLLECTED"

    # Looking up an already-collected user code is refused.
    assert client.get(f"/api/v1/remotea/pairings/{started['user_code']}").status_code == 410


def test_two_servers_stay_linked_and_key_is_bound_to_one_machine(client):
    anon = TestClient(app)
    _, _, k7 = _pair_machine(
        client, anon, kind="server", name="k7", machine_id="srv-k7",
        tailscale_node_id="n-k7", tailscale_dns_name="k7.ts.net", port=7717,
    )
    _, _, desk = _pair_machine(
        client, anon, kind="server", name="desk", machine_id="srv-desk",
        tailscale_node_id="n-desk", tailscale_dns_name="desk.ts.net", port=7717,
    )

    with connect(bearer(k7["link_key"])) as ws_k7, connect(bearer(desk["link_key"])) as ws_desk:
        w1 = hello(ws_k7, server_id="srv-k7", caps=["session.report", "devices.sync"])
        s1 = ws_k7.receive_json()
        assert s1["t"] == "devices.sync"
        assert {d["tailscale_node_id"] for d in s1["devices"]} == {"n-k7", "n-desk"}

        w2 = hello(ws_desk, server_id="srv-desk", caps=["session.report", "devices.sync"])
        s2 = ws_desk.receive_json()
        assert s2["t"] == "devices.sync"
        assert w1["host_id"] != w2["host_id"]

        # Both stay connected and can report.
        send(ws_k7, "doctor", ok=1, warn=0, fail=0, items=[])
        send(ws_desk, "doctor", ok=1, warn=0, fail=0, items=[])

    # Using k7's key from another server_id is refused.
    with connect(bearer(k7["link_key"])) as ws_bad:
        ws_bad.send_json(frame("hello", server_id="srv-impostor", boot_id="boot-1", hostname="evil", machine="x", proto=1, caps=[]))
        bye = ws_bad.receive_json()
        assert bye["t"] == "bye" and bye["reason"] == "host_bound"


def test_app_key_has_narrow_scope_and_lists_servers(client):
    anon = TestClient(app)
    _pair_machine(
        client, anon, kind="server", name="k7", machine_id="srv-k7",
        tailscale_node_id="n-k7", tailscale_dns_name="k7.tail957c2.ts.net", port=7717,
    )
    _, _, desktop = _pair_machine(
        client, anon, kind="app", name="DavisPC",
        tailscale_node_id="n-davispc", tailscale_dns_name="davispc.tail957c2.ts.net",
    )

    app_headers = {"Authorization": f"Bearer {desktop['app_key']}"}
    servers_res = anon.get("/api/v1/external/remotea/servers", headers=app_headers)
    assert servers_res.status_code == 200, servers_res.text
    servers_body = servers_res.json()
    assert servers_body["me"]["tailscale_node_id"] == "n-davispc"
    assert len(servers_body["servers"]) == 1
    assert servers_body["servers"][0]["url"] == "ws://k7.tail957c2.ts.net:7717"

    # App key cannot open the agent link WS or touch tasks/runs.
    denied = refused(bearer(desktop["app_key"]))
    assert denied.status_code == 403
    assert anon.get("/api/v1/external/records/tasks", headers=app_headers).status_code == 403


def test_expired_denied_and_wrong_codes_are_refused(client):
    anon = TestClient(app)
    assert client.get("/api/v1/remotea/pairings/ZZZZ-9999").status_code == 404
    assert _collect(anon, "not-a-real-device-code-12345").status_code == 404

    denied_start = _start(anon, kind="app", name="Rogue")
    p_id = client.get(f"/api/v1/remotea/pairings/{denied_start['user_code']}").json()["id"]
    assert client.post(f"/api/v1/remotea/pairings/{p_id}/deny", json={}).status_code == 200
    assert _collect(anon, denied_start["device_code"]).status_code == 403

    expired_start = _start(anon, kind="app", name="OldLaptop")
    with session_scope() as db:
        row = db.query(RemoteaPairing).filter_by(user_code=expired_start["user_code"]).one()
        row.expires_at = now() - timedelta(seconds=1)
    assert _collect(anon, expired_start["device_code"]).status_code == 410
    assert client.get(f"/api/v1/remotea/pairings/{expired_start['user_code']}").status_code == 410


def test_non_owner_cannot_approve_or_manage_devices(client, other_user_client=None):
    anon = TestClient(app)
    started = _start(anon, kind="app", name="Visitor")
    # Unauthenticated cannot approve or list devices.
    assert anon.get(f"/api/v1/remotea/pairings/{started['user_code']}").status_code == 401
    assert anon.get("/api/v1/remotea/devices").status_code == 401

    # Shared workspace member cannot approve.
    from jarvis.models import SharedWorkspace, UserAccount, WorkspaceMember
    with session_scope() as db:
        member = UserAccount(id="viewer-1", name="Viewer")
        db.add(member)
        db.flush()
        db.add(SharedWorkspace(owner_id="viewer-1", name="Shared"))
        db.add(WorkspaceMember(owner_id="viewer-1", account_id="viewer-1", role="viewer"))
    from jarvis.auth import sign_in
    with session_scope() as db:
        sess = sign_in(db, "viewer-1", "viewer-1")
        cookie, csrf = sess["token"], sess["csrf"]
    viewer = TestClient(app)
    viewer.cookies.set("jarvis_session", cookie)
    viewer.headers["X-CSRF-Token"] = csrf
    p_id = client.get(f"/api/v1/remotea/pairings/{started['user_code']}").json()["id"]
    assert viewer.post(f"/api/v1/remotea/pairings/{p_id}/approve", json={}).status_code == 403
    assert viewer.get("/api/v1/remotea/devices").status_code == 403


def test_wanted_device_and_removal_push_sync(client):
    anon = TestClient(app)
    _, _, k7 = _pair_machine(
        client, anon, kind="server", name="k7", machine_id="srv-k7",
        tailscale_node_id="n-k7", tailscale_dns_name="k7.ts.net", port=7717,
    )
    with connect(bearer(k7["link_key"])) as ws:
        hello(ws, server_id="srv-k7", caps=["session.report", "devices.sync", "device.wanted"])
        initial = ws.receive_json()
        assert initial["t"] == "devices.sync"
        assert [d["tailscale_node_id"] for d in initial["devices"]] == ["n-k7"]

        send(ws, "device.wanted", tailscale_node_id="n-surface", name="Surface", tailscale_dns_name="surface.ts.net.")
        listed = client.get("/api/v1/remotea/devices").json()
        assert len(listed["wanted"]) == 1
        wanted = listed["wanted"][0]
        assert wanted["name"] == "Surface"

        added = client.post(f"/api/v1/remotea/wanted/{wanted['id']}/approve", json={})
        assert added.status_code == 200, added.text
        surface_id = added.json()["id"]

        # Trigger immediate tick check in test mode (in prod pg_notify calls wake()).
        with session_scope() as db:
            dev = db.get(RemoteaDevice, surface_id)
            assert dev is not None and dev.revoked_at is None
        for link in list(agent_link.LINKS.values()):
            link.loop.call_soon_threadsafe(link.wakeup.set)
        synced = ws.receive_json()
        assert synced["t"] == "devices.sync"
        assert {d["tailscale_node_id"] for d in synced["devices"]} == {"n-k7", "n-surface"}

        # Remove Surface and verify it leaves the synced list immediately.
        rem = client.post(f"/api/v1/remotea/devices/{surface_id}/remove", json={})
        assert rem.status_code == 200
        for link in list(agent_link.LINKS.values()):
            link.loop.call_soon_threadsafe(link.wakeup.set)
        after_remove = ws.receive_json()
        assert after_remove["t"] == "devices.sync"
        assert [d["tailscale_node_id"] for d in after_remove["devices"]] == ["n-k7"]


def test_google_return_destination_preserves_pair_code():
    assert return_destination("/?pair=ABCD-EFGH", "login") == "/?pair=ABCD-EFGH"
    with pytest.raises(Exception):
        return_destination("/?pair=bad!code", "login")


def test_pair_start_is_rate_limited(client):
    anon = TestClient(app)
    statuses = [anon.post("/api/v1/auth/device/start", json={"kind": "app", "name": f"m{i}"}).status_code for i in range(16)]
    assert statuses[:15] == [200] * 15
    assert statuses[15] == 429


def test_legacy_setup_code_does_not_revoke_paired_server(client):
    anon = TestClient(app)
    _, _, k7 = _pair_machine(
        client, anon, kind="server", name="k7", machine_id="srv-k7",
        tailscale_node_id="n-k7", tailscale_dns_name="k7.ts.net", port=7717,
    )
    # Minting a legacy setup code must not disconnect paired k7.
    enable(client)
    res = client.post("/api/v1/remotea/setup-code", json={})
    assert res.status_code == 200
    with connect(bearer(k7["link_key"])) as ws:
        hello(ws, server_id="srv-k7", caps=["session.report", "devices.sync"])
        assert ws.receive_json()["t"] == "devices.sync"
