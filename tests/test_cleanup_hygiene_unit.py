"""DB-free unit tests for llm_gateway extraction, batch serialization, auth caching, service auth, and deduplication."""

from contextlib import contextmanager
from datetime import UTC, datetime
from types import SimpleNamespace

import httpx
import pytest
from fastapi import Request
from fastapi.responses import JSONResponse
from jarvis import api, auth, bot_access, domain, external_routes, llm_gateway, memory_learning, setup
from jarvis.config import get_settings
from jarvis.context import pipeline, service
from jarvis.context.native import extract as native_extract
from jarvis.context.routes import sources as context_sources
from jarvis.context.schema import EntityRef
from jarvis.domain import DomainError
from jarvis.models import Notification, Task


def test_llm_gateway_provider_request_defaults_and_custom_labels(monkeypatch):
    settings = get_settings()
    monkeypatch.setattr(settings, "openai_api_key", "")

    with pytest.raises(DomainError, match="Memory learning needs an OpenAI API key."):
        llm_gateway.provider_request("davin", "responses", {}, "gpt-5.6-luna", 0.05)

    with pytest.raises(DomainError, match="Voice needs an OpenAI API key."):
        llm_gateway.provider_request(
            "davin", "responses", {}, "gpt-5.6-luna", 0.05, provider_label="Voice"
        )


def test_llm_gateway_reservation_prefix_and_memory_learning_monkeypatches(monkeypatch):
    settings = get_settings()
    monkeypatch.setattr(settings, "openai_api_key", "synthetic")
    monkeypatch.setattr(settings, "anthropic_api_key", "synthetic-anth")

    reserved, closed = [], []

    @contextmanager
    def fake_scope():
        yield object()

    monkeypatch.setattr(llm_gateway, "session_scope", fake_scope)
    monkeypatch.setattr(llm_gateway.budget, "reserve", lambda db, owner, key, allowance, model, optional=True: reserved.append(key))
    monkeypatch.setattr(llm_gateway.budget, "record_usage", lambda *a, **k: None)
    monkeypatch.setattr(llm_gateway.budget, "close", lambda db, owner, key, uncertain=False: closed.append((key, uncertain)))

    original_client = httpx.Client
    transport = httpx.MockTransport(
        lambda request: httpx.Response(
            200,
            json={
                "id": "r1",
                "status": "completed",
                "service_tier": "default",
                "usage": {"input_tokens": 100, "output_tokens": 20},
                "output": [{"type": "message", "content": [{"type": "output_text", "text": '{"ok": true}'}]}],
            },
        )
    )
    monkeypatch.setattr(memory_learning.httpx, "Client", lambda **kw: original_client(transport=transport))

    data = llm_gateway.provider_request(
        "davin", "responses", {"input": "hi"}, "gpt-5.6-luna", 0.05, budget_prefix="voice"
    )
    assert data["choices"][0]["message"]["content"] == '{"ok": true}'
    assert len(reserved) == 1 and reserved[0].startswith("voice:")
    assert closed == [(reserved[0], False)]

    # Re-exports and monkeypatches on memory_learning continue to intercept profile_request & extraction_request.
    seen_extraction = []
    monkeypatch.setattr(memory_learning, "extraction_request", lambda *a, **k: seen_extraction.append(a) or {"ok": "ext"})
    assert memory_learning.profile_request("davin", "session_summary", {"messages": []}, 0.02) == {"ok": "ext"}
    assert len(seen_extraction) == 1

    seen_provider = []
    monkeypatch.setattr(memory_learning, "provider_request", lambda *a, **k: seen_provider.append(a) or {"ok": "prov"})
    monkeypatch.undo()
    monkeypatch.setattr(memory_learning, "provider_request", lambda *a, **k: seen_provider.append(a) or {"ok": "prov"})
    payload = {
        "messages": [{"role": "user", "content": "hi"}],
        "response_format": {"json_schema": {"name": "x", "strict": True, "schema": {"type": "object"}}},
        "max_completion_tokens": 500,
    }
    assert memory_learning.extraction_request("davin", "chat/completions", payload, llm_gateway.EXTRACTION_MODEL, 0.02) == {"ok": "prov"}
    assert len(seen_provider) == 1


def test_llm_gateway_pure_helpers():
    params = llm_gateway._parameters({
        "max_output_tokens": 1024,
        "service_tier": "default",
        "reasoning": {"effort": "low"},
        "text": {"format": {"name": "facts"}},
        "input": "ignored",
    })
    assert params == {
        "max_output_tokens": 1024,
        "service_tier": "default",
        "reasoning_effort": "low",
        "schema": "facts",
    }
    assert llm_gateway._answer("embeddings", {"data": [1, 2]}) == {"vectors": 2}
    assert llm_gateway._answer("responses", {"status": "incomplete", "output": []}) == {"status": "incomplete"}


def test_serial_many_and_serial_notifications_batch_queries():
    assert domain.serial_many(None, [], "davin") == []

    now_dt = datetime(2026, 1, 1, tzinfo=UTC)
    parent_ql = Task(
        id="ql-1",
        owner_id="davin",
        title="Groceries",
        is_quick_list=True,
        created_at=now_dt,
        updated_at=now_dt,
    )
    child = Task(
        id="t-child",
        owner_id="davin",
        title="Milk",
        parent_task_id="ql-1",
        is_quick_list=False,
        created_at=now_dt,
        updated_at=now_dt,
    )
    orphan_with_external_parent = Task(
        id="t-sub",
        owner_id="davin",
        title="Subtask",
        parent_task_id="p-ext",
        is_quick_list=False,
        created_at=now_dt,
        updated_at=now_dt,
    )
    empty_ql = Task(
        id="ql-2",
        owner_id="davin",
        title="Empty list",
        is_quick_list=True,
        created_at=now_dt,
        updated_at=now_dt,
    )
    external_parent = Task(
        id="p-ext",
        owner_id="davin",
        title="Normal parent",
        is_quick_list=False,
        created_at=now_dt,
        updated_at=now_dt,
    )

    class FakeScalarResult:
        def __init__(self, items):
            self._items = items

        def __iter__(self):
            return iter(self._items)

    class FakeExecResult:
        def __init__(self, rows):
            self._rows = rows

        def all(self):
            return self._rows

    class FakeDB:
        def __init__(self):
            self.scalar_calls = []
            self.execute_calls = []
            self.get_calls = []

        def scalars(self, query):
            sql = str(query)
            self.scalar_calls.append(sql)
            if "linear_issues" in sql:
                return FakeScalarResult([])
            if "FROM tasks" in sql:
                return FakeScalarResult([external_parent])
            return FakeScalarResult([])

        def execute(self, query):
            sql = str(query)
            self.execute_calls.append(sql)
            return FakeExecResult([("ql-1", 3, 1)])

        def get(self, model, key):
            self.get_calls.append((model.__name__, key))

    fake_db = FakeDB()
    serialized = domain.serial_many(
        fake_db, [parent_ql, child, orphan_with_external_parent, empty_ql], "davin"
    )
    assert [item["id"] for item in serialized] == ["ql-1", "t-child", "t-sub", "ql-2"]
    assert serialized[0]["quick_total"] == 3 and serialized[0]["quick_done"] == 1
    assert serialized[1]["quick_list_parent_id"] == "ql-1"
    assert serialized[2]["quick_list_parent_id"] is None
    assert serialized[3]["quick_total"] == 0 and serialized[3]["quick_done"] == 0
    assert all(item["source"]["provider"] == "eridani" for item in serialized)
    # 1 LinearIssue batch query + 1 missing-parents batch query; 1 grouped quick-list count query; 0 db.get calls.
    assert len(fake_db.scalar_calls) == 2
    assert len(fake_db.execute_calls) == 1
    assert fake_db.get_calls == []

    # Batch notification serialization preloads occurrences in one query.
    n1 = Notification(
        id="n1",
        owner_id="davin",
        occurrence_id="occ-1",
        category="reminder",
        title="Call",
        body="",
        scheduled_at=now_dt,
        created_at=now_dt,
    )
    n2 = Notification(
        id="n2",
        owner_id="davin",
        occurrence_id=None,
        category="reminder",
        title="Ping",
        body="",
        scheduled_at=now_dt,
        created_at=now_dt,
    )

    class FakeNotifDB:
        def __init__(self):
            self.scalar_calls = 0
            self.get_calls = 0

        def scalars(self, query):
            self.scalar_calls += 1
            return FakeScalarResult([SimpleNamespace(id="occ-1", schedule_id="sched-1")])

        def get(self, *args):
            self.get_calls += 1
            raise AssertionError("db.get must not be called per notification")

    notif_db = FakeNotifDB()
    notifs = domain.serial_notifications(notif_db, [n1, n2])
    assert notif_db.scalar_calls == 1 and notif_db.get_calls == 0
    assert notifs[0]["schedule_id"] == "sched-1" and notifs[1]["schedule_id"] is None


@pytest.mark.asyncio
async def test_security_middleware_reuses_personal_cached_identity_and_rechecks_shared(monkeypatch):
    rechecks = []
    monkeypatch.setattr(api, "authenticate", lambda req: rechecks.append(req.url.path))

    # 1. Personal workspace: cached by auth.authenticate -> middleware skips redundant DB authenticate().
    monkeypatch.setattr(auth, "_authenticate", lambda req: auth.Identity("davin", "dev-1", "csrf", "davin", "owner"))
    personal_req = Request({"type": "http", "method": "GET", "path": "/api/v1/tasks", "headers": []})

    async def personal_handler(req):
        auth.authenticate(req)
        return JSONResponse({"ok": True})

    resp = await api.security(personal_req, personal_handler)
    assert resp.status_code == 200
    assert rechecks == []

    # 2. Shared workspace: cached identity has owner_id != account_id -> middleware still runs post-handler recheck.
    monkeypatch.setattr(auth, "_authenticate", lambda req: auth.Identity("ws-1", "dev-2", "csrf", "guest", "viewer"))
    shared_req = Request({"type": "http", "method": "GET", "path": "/api/v1/notes/search", "headers": []})

    async def shared_handler(req):
        auth.authenticate(req)
        return JSONResponse({"ok": True})

    resp = await api.security(shared_req, shared_handler)
    assert resp.status_code == 200
    assert rechecks == ["/api/v1/notes/search"]


def test_context_service_search_and_brief_do_not_triple_authorize(monkeypatch):
    auth_calls = []
    caller = service.Caller(owner="davin", credential_id="", name="davin", scopes=service.SESSION_SCOPES, session=True)

    @contextmanager
    def fake_scope():
        yield object()

    def fake_authorize(db, scope=service.READ, *, write=False):
        auth_calls.append(scope)
        return caller

    monkeypatch.setattr(service, "session_scope", fake_scope)
    monkeypatch.setattr(service, "authorize", fake_authorize)
    monkeypatch.setattr(service, "_vector", lambda owner, q: [0.1, 0.2])
    monkeypatch.setattr(service, "_ranked", lambda *a, **k: ([], True))
    monkeypatch.setattr(service, "_browse", lambda *a, **k: [])
    monkeypatch.setattr(service, "_assertion_items", lambda *a, **k: ({}, 0))
    monkeypatch.setattr(service, "_raw_items", lambda *a, **k: ({}, 0))
    monkeypatch.setattr(service, "names", lambda *a, **k: {})
    monkeypatch.setattr(service, "_query_brief", lambda *a, **k: {"basis": "query", "query": "q", "sections": {}, "gaps": []})
    monkeypatch.setattr(service.briefs, "get_brief", lambda *a, **k: {"basis": "stored", "sections": {}})
    monkeypatch.setattr(service, "_claims", lambda *a, **k: ({}, []))

    # Previously each of these called authorize() 3 times; now at most 2 (entry + pre-return _again).
    service.search(service.SearchInput(entity=EntityRef(entity_type="project", entity_id="p1")))
    assert len(auth_calls) == 2

    auth_calls.clear()
    service.search(service.SearchInput(query="roadmap"))
    assert len(auth_calls) == 2

    auth_calls.clear()
    service.brief(service.BriefInput(query="roadmap"))
    assert len(auth_calls) == 2

    auth_calls.clear()
    service.brief(service.BriefInput(entity=EntityRef(entity_type="project", entity_id="p1")))
    assert len(auth_calls) == 2


def test_resumable_extractor_and_deduplicated_schemas_and_identity(monkeypatch):
    assert issubclass(pipeline.ResumableExtractor, native_extract.NativeExtractor)
    assert api.SetupStart is setup.Start
    assert api.SetupMode is setup.ModeChange
    assert api.SetupFinish is setup.Finish
    assert context_sources.external_identity is bot_access.external_identity
    assert external_routes.external_identity is bot_access.external_identity

    saved_calls = []
    cached = {
        "0": {"key": "k0", "cost": 0.15, "calls": 2, "drafts": [], "rejected": []},
        "actions": {"key": "ka"},
    }
    extractor = pipeline.resumable_extractor(cached, lambda seq, data: saved_calls.append((seq, data)), budget_usd=1.0)
    assert isinstance(extractor, pipeline.ResumableExtractor)

    monkeypatch.setattr(pipeline, "meeting_block", lambda m, c: {"seq": c.seq})
    monkeypatch.setattr(pipeline, "_chunk_key", lambda block, candidates: "k0")
    monkeypatch.setattr(pipeline.action_pass, "cache_key", lambda meeting: "ka")

    spend = native_extract.Spend(cap=1.0)
    run = SimpleNamespace(chunk=SimpleNamespace(seq=0), drafts=[], rejected=[], cost=0.0)
    extractor._chunk("davin", run, None, {}, [], spend, 10.0)
    assert run.cost == 0.15 and spend.spent == 0.15 and saved_calls == []

    out = SimpleNamespace(cost=0.0, restore=lambda s, m: setattr(out, "cost", 0.25))
    extractor._actions("davin", {}, out, spend, 10.0)
    assert out.cost == 0.25 and spend.spent == pytest.approx(0.40) and saved_calls == []
