"""What an update or a missing program leaves undone in this profile's agents.

``accounts-restored.json`` names the agents whose connections were put back once after an update.
``accounts-pending.json`` names (agent, provider) copies to remove when that agent's program is back.
Neither holds a key, a label or an account of the provider.
"""
from __future__ import annotations

import json
from collections.abc import Sequence
from pathlib import Path
from typing import cast

from .account_models import AGENTS, AccountAgent
from .account_providers import PROVIDERS
from .agents.tool_delivery import _directory, _owned_copy, _private_write

_RESTORED = "accounts-restored.json"
_PENDING = "accounts-pending.json"
Leftover = tuple[AccountAgent, str]


class RestoreState:
    def __init__(self, data: Path) -> None:
        self.data = data

    def _read(self, name: str) -> list[object]:
        folder = self.data.resolve() / "agents"
        try:
            raw = _owned_copy(folder / name)
            rows = json.loads(raw) if raw is not None else []
        except (OSError, ValueError):
            return []
        return rows if isinstance(rows, list) else []

    def _write(self, name: str, rows: Sequence[object]) -> None:
        path = _directory(self.data, "agents") / name
        _private_write(path, json.dumps(rows).encode() if rows else None)

    def restored(self) -> set[AccountAgent]:
        rows = self._read(_RESTORED)
        return {agent for agent in AGENTS if agent in rows}

    def finish(self, agents: set[AccountAgent]) -> None:
        self._write(_RESTORED, sorted(self.restored() | agents))

    def pending(self) -> list[Leftover]:
        return [(cast("AccountAgent", row[0]), row[1]) for row in self._read(_PENDING)
                if isinstance(row, list) and len(row) == 2 and row[0] in AGENTS and row[1] in PROVIDERS]

    def remember(self, leftovers: list[Leftover]) -> None:
        self._keep([*self.pending(), *leftovers])

    def settle(self, done: list[Leftover]) -> None:
        self._keep([row for row in self.pending() if row not in done])

    def _keep(self, rows: list[Leftover]) -> None:
        self._write(_PENDING, [list(row) for row in dict.fromkeys(rows)])
