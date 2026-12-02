"""DB-free unit tests for Linear null-task handling and provider-scoped crypto errors."""

from types import SimpleNamespace

import pytest
from cryptography.fernet import Fernet
from jarvis import google_auth, linear_sync, work_crypto
from jarvis.config import get_settings
from jarvis.domain import DomainError


def test_apply_remote_returns_early_when_task_is_none():
    class MissingTaskDB:
        def scalar(self, query):
            return None

    conn = SimpleNamespace(owner_id="owner-1", workspace_id="ws-1")
    link = SimpleNamespace(
        task_id="missing-task",
        snapshot={"updatedAt": "2026-09-01T00:00:00Z"},
        sync_state="synced",
    )
    remote = {"id": "rem-1", "title": "Remote", "state": {"type": "started", "name": "In Progress"},
              "updatedAt": "2026-09-02T00:00:00Z"}
    linear_sync.apply_remote(MissingTaskDB(), conn, link, remote)
    assert link.sync_state == "synced"


def test_shared_unseal_reports_provider_specific_errors(monkeypatch):
    monkeypatch.setattr(get_settings(), "integration_encryption_key", Fernet.generate_key().decode())
    sealed = work_crypto.seal({"api_key": "lin-key"})
    assert linear_sync.linear_key(SimpleNamespace(credentials=sealed)) == "lin-key"
    assert google_auth.unseal(google_auth.seal({"refresh_token": "tok"})) == {"refresh_token": "tok"}

    with pytest.raises(DomainError) as linear_err:
        linear_sync.linear_key(SimpleNamespace(credentials="not-valid"))
    assert linear_err.value.code == "LINEAR_RECONNECT"
    assert linear_err.value.message == "Reconnect Linear in Settings."
    assert linear_err.value.status == 409

    with pytest.raises(DomainError) as google_err:
        google_auth.unseal("not-valid")
    assert google_err.value.code == "GOOGLE_RECONNECT"
    assert google_err.value.message == "Reconnect Google in Settings."
    assert google_err.value.status == 409
