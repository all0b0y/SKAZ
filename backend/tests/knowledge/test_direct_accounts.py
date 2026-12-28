"""Authentication state for direct SKAZ clients. Keys and profiles are disposable."""
from __future__ import annotations

from pathlib import Path
from secrets import token_urlsafe

import pytest

from skaz.db import Database
from skaz.knowledge.account_store import AccountStore
from skaz.secrets import FileSecretStore


def test_route_pause_is_persistent_and_copy_is_independent(tmp_path: Path) -> None:
    db = Database(tmp_path / "profile.sqlite3")
    try:
        store = AccountStore(db, FileSecretStore(tmp_path / "vault", env={}))
        before = store.read()
        after = before.copy()
        after.paused.add(("codex", "openai"))
        after.paused.add(("opencode", "openai"))
        assert before.paused == set()
        store.commit(before, after, None, None, None)
        reopened = store.read()
        assert reopened.paused == after.paused
        resumed = reopened.copy()
        resumed.paused.remove(("codex", "openai"))
        store.commit(reopened, resumed, None, None, None)
        assert store.read().paused == {("opencode", "openai")}
    finally:
        db.close()


def test_migration_verifies_copy_before_publishing_or_deleting(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch,
) -> None:
    db = Database(tmp_path / "profile.sqlite3")
    try:
        vault = FileSecretStore(tmp_path / "vault", env={})
        key = token_urlsafe()
        vault.set("openrouter", key)
        store = AccountStore(db, vault)
        with monkeypatch.context() as patch:
            patch.setattr(vault, "set", lambda *args: None)
            with pytest.raises(OSError):
                store.migrate({"openrouter": "OpenRouter"})
        assert not store.read().accounts
        assert vault.stored_values() == {"openrouter": key}
        store.migrate({"openrouter": "OpenRouter"})
        assert vault.get("openrouter") == key
    finally:
        db.close()


def test_late_legacy_copy_never_overwrites_the_current_key(tmp_path: Path) -> None:
    db = Database(tmp_path / "profile.sqlite3")
    try:
        folder = tmp_path / "vault"
        vault = FileSecretStore(folder, env={})
        current, other = token_urlsafe(), token_urlsafe()
        vault.set("openrouter", current)
        store = AccountStore(db, vault)
        labels = {"openrouter": "OpenRouter"}
        store.migrate(labels)
        ident = store.read().direct["openrouter"]
        # A restored old provider slot arrives beside the managed account.
        FileSecretStore(folder, env={}).set("openrouter", other)
        store.migrate(labels)
        store.migrate(labels)
        assert store.read().direct["openrouter"] == ident
        assert vault.get("openrouter") == current
        assert set(vault.stored_values().values()) == {current, other}
        assert len(store.read().accounts) == 2
    finally:
        db.close()
