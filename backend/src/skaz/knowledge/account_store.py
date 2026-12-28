"""Per-profile account metadata, independent of library scans and switches."""
from __future__ import annotations

import json
import sqlite3
from dataclasses import dataclass, field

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
    # NULL is an explicit disconnection. Missing rows retain the first legacy selection.
    direct: dict[str, str | None]
    paused: set[tuple[AccountAgent, str]] = field(default_factory=set)

    def copy(self) -> Book:
        return Book(self.accounts.copy(), {a: ids.copy() for a, ids in self.agents.items()},
                    self.direct.copy(), self.paused.copy())

    def remove(self, ident: str) -> None:
        row = self.accounts.pop(ident)
        if self.direct.get(row.provider) == ident:
            self.direct[row.provider] = None
        for ids in self.agents.values():
            if ident in ids:
                ids.remove(ident)

    def add(self, row: KbAccount) -> None:
        self.accounts[row.id] = row
        if row.kind == "key":
            self.direct.setdefault(row.provider, row.id)

    def aliases(self) -> dict[str, str | None]:
        return {provider: "account:" + ident if ident and self.accounts[ident].state != "refused" else None
                for provider, ident in self.direct.items()}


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
        book = Book({}, {agent: [] for agent in AGENTS}, {})
        with self.db.read() as conn:
            book.direct.update(conn.execute("SELECT provider, account_id FROM direct_accounts"))
            book.paused.update((agent, slot) for agent, slot in conn.execute(
                "SELECT agent, slot FROM paused_account_routes"))
            for row in conn.execute("SELECT * FROM provider_accounts ORDER BY rowid"):
                book.add(KbAccount.model_validate({
                    **dict(row), "agent_states": json.loads(row["agent_states"]),
                }))
            order = "SELECT agent, account_id FROM agent_accounts ORDER BY position"
            for agent, ident in conn.execute(order):
                book.agents[agent].append(ident)
        return book

    def migrate(self, labels: dict[str, str]) -> None:
        """Copy before publishing the row, delete the old key last. Each step is retryable."""
        current = self.read()
        self.vault.use_accounts(current.aliases())
        values = self.vault.stored_values()
        for provider, label in labels.items():
            value = values.get(provider)
            if not value:
                continue
            ident = "legacy-" + provider
            # A restored provider slot may coexist with a newer, already migrated account.
            # Never overwrite it, reset its check result, or make the restored key active.
            number = 1
            while (ident in current.accounts or "account:" + ident in values) and (
                values.get("account:" + ident) != value
            ):
                number += 1
                ident = f"legacy-{provider}-{number}"
            name = "account:" + ident
            if name not in values:
                self.vault.set(name, value)
            copied = self.vault.stored_values()
            if copied.get(name) != value or copied.get(provider) != value:
                raise OSError("Could not verify the migrated provider key.")
            if ident not in current.accounts:
                row = KbAccount(id=ident, provider=provider, label=label, kind="key", base_url=None,
                                key_last4=suffix(value), state="unchecked", checked_at=None)
                with self.db.write() as conn:
                    _upsert(conn, row)
                current.add(row)
            self.vault.use_accounts(current.aliases())
            self.vault.retire_legacy(provider, name)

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
                for provider, selected in after.direct.items():
                    if provider not in before.direct or selected != before.direct[provider]:
                        conn.execute("INSERT INTO direct_accounts(provider,account_id) VALUES(?,?) "
                                     "ON CONFLICT(provider) DO UPDATE SET account_id=excluded.account_id",
                                     (provider, selected))
                conn.executemany("DELETE FROM paused_account_routes WHERE agent=? AND slot=?",
                                 before.paused - after.paused)
                conn.executemany("INSERT INTO paused_account_routes(agent,slot) VALUES(?,?)",
                                 after.paused - before.paused)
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
