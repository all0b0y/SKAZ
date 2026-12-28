"""Per-profile account metadata, independent of library scans and switches."""
from __future__ import annotations

import json
import sqlite3
from dataclasses import dataclass

from ..db import Database
from ..secrets import SecretStore
from .account_models import AGENTS, AccountAgent, KbAccount


def suffix(value: str | None) -> str | None:
    # Short legacy values must never be disclosed in full.
    return value[-4:] if value and len(value) > 4 else None


@dataclass
class Book:
    accounts: dict[str, KbAccount]
    agents: dict[AccountAgent, list[str]]

    def copy(self) -> Book:
        return Book(self.accounts.copy(), {a: ids.copy() for a, ids in self.agents.items()})

    def remove(self, ident: str) -> None:
        del self.accounts[ident]
        for ids in self.agents.values():
            if ident in ids:
                ids.remove(ident)

    def aliases(self) -> dict[str, str]:
        # SKAZ's existing provider-scoped clients continue using the first saved account.
        aliases: dict[str, str] = {}
        for row in self.accounts.values():
            if row.kind == "key":
                aliases.setdefault(row.provider, "account:" + row.id)
        return aliases


def _upsert(conn: sqlite3.Connection, row: KbAccount) -> None:
    conn.execute(
        "INSERT INTO provider_accounts(id,provider,label,kind,base_url,key_last4,state,"
        "checked_at,agent_states) "
        "VALUES(?,?,?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET label=excluded.label,"
        "base_url=excluded.base_url,key_last4=excluded.key_last4,state=excluded.state,"
        "checked_at=excluded.checked_at,agent_states=excluded.agent_states",
        (row.id, row.provider, row.label, row.kind, row.base_url, row.key_last4, row.state, row.checked_at,
         json.dumps(row.agent_states)),
    )


class AccountStore:
    def __init__(self, db: Database, vault: SecretStore) -> None:
        self.db = db
        self.vault = vault

    def read(self) -> Book:
        book = Book({}, {agent: [] for agent in AGENTS})
        with self.db.read() as conn:
            for row in conn.execute("SELECT * FROM provider_accounts ORDER BY rowid"):
                book.accounts[row["id"]] = KbAccount.model_validate({
                    **dict(row), "agent_states": json.loads(row["agent_states"]),
                })
            order = "SELECT agent, account_id FROM agent_accounts ORDER BY position"
            for agent, ident in conn.execute(order):
                book.agents[agent].append(ident)
        return book

    def migrate(self, labels: dict[str, str]) -> None:
        """Copy before publishing the row, delete the old key last. Each step is retryable."""
        values = self.vault.stored_values()
        for provider, label in labels.items():
            value = values.get(provider)
            if not value:
                continue
            ident = "legacy-" + provider
            name = "account:" + ident
            if values.get(name) != value:
                self.vault.set(name, value)
            with self.db.write() as conn:
                _upsert(conn, KbAccount(id=ident, provider=provider, label=label, kind="key", base_url=None,
                                        key_last4=suffix(value), state="unchecked", checked_at=None))
            self.vault.delete(provider)
        self.vault.use_accounts(self.read().aliases())

    def commit(self, before: Book, after: Book, key_id: str | None,
               old_key: str | None, new_key: str | None) -> None:
        """Called after delivery. Keep the previous secret available until the last local write."""
        changed = False
        try:
            with self.db.write() as conn:
                for ident in before.accounts.keys() - after.accounts.keys():
                    conn.execute("DELETE FROM provider_accounts WHERE id=?", (ident,))
                for ident, row in after.accounts.items():
                    if row != before.accounts.get(ident):
                        _upsert(conn, row)
                for agent, ids in after.agents.items():
                    if ids == before.agents[agent]:
                        continue
                    conn.execute("DELETE FROM agent_accounts WHERE agent=?", (agent,))
                    conn.executemany("INSERT INTO agent_accounts(agent,account_id,position) VALUES(?,?,?)",
                                     ((agent, ident, i) for i, ident in enumerate(ids)))
                if key_id is not None:
                    self._write_key(key_id, new_key)
                    changed = True
        except Exception:
            if changed and key_id is not None:
                self._write_key(key_id, old_key)
            raise
        self.vault.use_accounts(after.aliases())

    def _write_key(self, ident: str, value: str | None) -> None:
        if value is None:
            self.vault.delete("account:" + ident)
        else:
            self.vault.set("account:" + ident, value)
