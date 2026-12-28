"""Access and publication stamps shared by automatic recall, dispatch and background work."""
from __future__ import annotations

import json
import logging
import sqlite3
from collections.abc import Iterator
from contextlib import ExitStack, contextmanager
from dataclasses import dataclass

from ..me import MeError
from ..me.access import graph_store
from ..me.graph import GraphState, GraphUnavailable
from ..me.observations import Admission
from ..me.turn import projection_version
from ..service import KnowledgeService

SETTING = "chat_memory"


@dataclass(frozen=True)
class MemoryAccess:
    """A graph snapshot. None means either legacy mode or an inaccessible graph, never implicit consent."""

    state: GraphState | None
    legacy: bool = False
    admitted: frozenset[Admission] = frozenset()

    def enabled(self, conn: sqlite3.Connection) -> bool:
        if not self.legacy and (self.state is None or not self.state.controls.enabled):
            return False
        row = conn.execute("SELECT value FROM settings WHERE key = ?", (SETTING,)).fetchone()
        return row is None or json.loads(row[0]) is True

    def hidden_personal(self, chat_id: str) -> tuple[str, ...]:
        """Suppression is scoped to the current profile. Forgetting one copy leaves the other."""
        if self.state is None:
            return ()
        personal = self.state.controls.personal
        return tuple(
            rows[-1].text for rows in self.state.entries.values()
            if rows[-1].area == "personal" and not rows[-1].deleted
            and (not personal or not rows[-1].enabled)
            and rows[-1].scope in (None, chat_id)
        )

    def version(self, conn: sqlite3.Connection, *, dispatch: bool = False) -> str:
        revision = conn.execute("SELECT value FROM settings WHERE key = 'memory.revision'").fetchone()
        graph = self.state
        if graph is None:
            key = "legacy" if self.legacy else "offline"
        else:
            key = projection_version(graph, self.admitted if dispatch else frozenset())
        return f"{key}/{revision[0] if revision else '0'}/{int(self.enabled(conn))}"

    def dispatch_version(self, conn: sqlite3.Connection) -> str:
        """Changes to admission invalidate prompts, independently of background extraction."""
        return self.version(conn, dispatch=True)


@contextmanager
def memory_access(kb: KnowledgeService, *, protect: bool = False,
                  required: bool = False) -> Iterator[MemoryAccess]:
    """Acquire graph before SQLite. Do not hold the graph while ranking, rendering or calling a model."""
    graph = graph_store(kb)
    with ExitStack() as stack:
        state = None
        if graph is not None:
            try:
                state = stack.enter_context(graph.protected_snapshot()) if protect else graph.open()
            except MeError:
                if required:
                    raise
                # The remaining operations still work with both memories turned off.
                state = None
        yield MemoryAccess(state, graph is None, graph.admitted if graph is not None else frozenset())


def memory_enabled(kb: KnowledgeService) -> bool:
    with memory_access(kb) as access, kb.db.read() as connection:
        return access.enabled(connection)


def maintain_memory(kb: KnowledgeService) -> None:
    """Run retention without granting the background reader access to the profile."""
    graph = graph_store(kb)
    if graph is not None and not graph.needs_migration():
        try:
            graph.maintain_replies()
        except GraphUnavailable as error:
            # Unrelated dossier maintenance stays available. The next tick retries.
            logging.getLogger(__name__).warning("Me maintenance deferred: %s", error.code)
