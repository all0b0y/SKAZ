"""OpenCode drops a configured key while it stores one of its own, so SKAZ's key must be the active one."""
from __future__ import annotations

import json
from typing import Any

import pytest

from skaz.knowledge.account_providers import Delivery, DeliveryError
from skaz.knowledge.agents.tool_delivery import reconcile_opencode


class Store:
    """``opencode auth`` 2.4.5 as SKAZ uses it: the active credential is listed first."""

    def __init__(self, rows: dict[str, list[dict[str, Any]]]) -> None:
        self.rows = rows
        self.argv: list[tuple[str, ...]] = []
        self.secrets: list[str] = []
        self.keep: set[str] = set()

    async def connections(self) -> list[dict[str, Any]]:
        return [{"id": name, "name": name, "connections": [{"type": "credential", **row} for row in rows]}
                for name, rows in self.rows.items() if rows]

    async def change_credentials(self, *args: str, stdin: bytes | None = None) -> None:
        self.argv.append(args)
        if args[0] == "import":
            for entry in json.loads(stdin or b"[]"):
                self.secrets.append(entry["value"]["key"])
                rows = self.rows.setdefault(entry["integrationID"], [])
                if not any(row["id"] == entry["id"] for row in rows):  # import keeps the current selection
                    rows.append({"id": entry["id"], "label": entry["label"], "method": "key"})
        elif args[0] == "switch":
            rows = self.rows[args[1]]
            rows.sort(key=lambda row: row["id"] != args[2])
        elif args[0] == "logout" and args[2] not in self.keep:
            self.rows[args[1]] = [row for row in self.rows[args[1]] if row["id"] != args[2]]


def _key(ident: str, key: str) -> Delivery:
    return Delivery(ident, "openrouter", "key", None, key)


async def test_skaz_key_replaces_the_older_keys_of_its_provider() -> None:
    store = Store({
        "openrouter": [{"id": "cred_old", "label": "OpenRouter", "method": "key"}],
        "anthropic": [{"id": "cred_login", "label": "Claude", "method": "oauth"}],
    })
    first = _key("a1", "sk-or-first-key")
    await reconcile_opencode(store, [first])  # type: ignore[arg-type]
    (active,) = store.rows["openrouter"]
    assert active["id"].startswith("cred_skaz") and active["label"].startswith("SKAZ-")
    assert store.rows["anthropic"] == [{"id": "cred_login", "label": "Claude", "method": "oauth"}]
    # The key goes only to stdin, never to the command line.
    assert store.secrets == ["sk-or-first-key"] and not any("sk-or" in a for args in store.argv for a in args)

    store.argv.clear()
    await reconcile_opencode(store, [first])  # type: ignore[arg-type]
    assert store.argv == []  # nothing differs: nothing runs

    await reconcile_opencode(store, [_key("a1", "sk-or-second-key")])  # type: ignore[arg-type]
    (replaced,) = store.rows["openrouter"]
    assert replaced["id"] != active["id"] and replaced["label"] == active["label"]

    await reconcile_opencode(store, [])  # type: ignore[arg-type]
    assert store.rows["openrouter"] == []


async def test_a_key_that_opencode_keeps_is_reported() -> None:
    store = Store({"openrouter": [{"id": "cred_old", "label": "OpenRouter", "method": "key"}]})
    store.keep.add("cred_old")
    with pytest.raises(DeliveryError, match="older key"):
        await reconcile_opencode(store, [_key("a1", "sk-or-first-key")])  # type: ignore[arg-type]
