"""What a search shows, and when: one paper to start with and up to three beside it.

A finding of a search in rounds is saved with ``waits`` and is not on the screen until its portion comes: the
first one when the search ends, every next one when the user asks. A paper with the idea of another one is not
counted: it comes with that one and is shown under it. Searches of earlier versions showed everything at once.

What watching a topic finds comes by itself, so it is kept small: at most five of those papers wait unopened,
and a stronger one takes the place of a weaker one, which waits for "Next papers" from then on.
"""
from __future__ import annotations

import logging
from collections.abc import Callable, Collection, Mapping, Sequence
from typing import Any

from ...native_io import disk_call
from ..agents.background_registry import BackgroundLookup
from ..ids import utc_now_ms
from ..science.ids import work_keys
from .ideas import Idea, IdeaMatcher
from .novelty import keywords
from .query_agent import QueryAgentRequired, QueryAgentUnavailable
from .store import ExploreStore, FindingRow, RunRow
from .topic_store import TopicStore
from .watch_store import WatchStore

logger = logging.getLogger(__name__)

PORTION = 4
#: Papers found by watching a topic that may wait for the user at a time.
WATCHED = 5
#: Papers of the topic that new ones are held against.
KNOWN_IDEAS = 25


def idea_of(row: FindingRow) -> Idea:
    points = [str(thesis["text"]) for thesis in row.theses if thesis.get("text")]
    return Idea(row.work_id, str(row.details["work"].get("title") or ""), points)


class Portions:
    def __init__(self, store: ExploreStore) -> None:
        self.store = store
        self.topics = TopicStore(store.db)
        self.watched = WatchStore(store.db)

    # -- blocking --------------------------------------------------------------------------------------

    def _shown(self, topic_id: str) -> list[FindingRow]:
        """Papers on the screen of the topic that the user has not put aside, the best first."""
        rows = self.topics.papers(topic_id)
        gone = self._dismissed(rows)
        return [row for row in rows if row.work_id not in gone]

    def _dismissed(self, rows: Sequence[FindingRow]) -> set[str]:
        states = self.store.work_states([row.work_id for row in rows])
        return {work_id for work_id, (_, dismissed) in states.items() if dismissed}

    def _unseen(self, run: RunRow) -> list[FindingRow]:
        """Findings that were not brought, the best first. Those folded under another paper as well."""
        rows = [row for row in self.store.run_findings(run.id, for_you=True) if row.label != "covered"
                and row.details.get("waits") is True and not row.details.get("no_text")]
        gone = self._dismissed(rows) | set(self.store.materials_of_works([row.work_id for row in rows]))
        return [row for row in rows if row.work_id not in gone]

    def waiting(self, run: RunRow) -> list[FindingRow]:
        """What "Next papers" has left. A paper folded under another one comes with it."""
        rows = self._unseen(run)
        tops = {row.work_id for row in rows if not row.details.get("same_as")}
        folded = [row for row in rows if row.details.get("same_as")]
        if folded and run.topic_id:
            tops |= {row.work_id for row in self._shown(run.topic_id)}
        alone = {row.id for row in folded if row.details["same_as"] not in tops}
        return [row for row in rows if not row.details.get("same_as") or row.id in alone]

    def _ready(self, run: RunRow) -> list[FindingRow]:
        waiting = self.waiting(run)
        if run.topic_id and waiting:
            elsewhere = self.store.papers_elsewhere(run.topic_id)
            for row in list(waiting):
                if not elsewhere.keys().isdisjoint(work_keys(row.details["work"])):
                    # Another topic has shown it meanwhile, and a paper is shown once.
                    self.store.update_details(row.id, {"waits": "elsewhere"})
                    waiting.remove(row)
        return waiting

    def bring(self, run: RunRow) -> int | None:
        """The next portion of a search. ``None``: nothing waits."""
        waiting = self._ready(run)
        if not waiting:
            return None
        rows = self.store.run_findings(run.id)
        portion = 1 + max((int(row.details.get("portion") or 0) for row in rows), default=0)
        now, brought = utc_now_ms(), waiting[:PORTION]
        for row in brought:
            self.store.update_details(row.id, {"portion": portion, "brought_at": now, "waits": False})
        self._bring_folded(rows, {row.work_id for row in brought})
        return portion

    def bring_watched(self, run: RunRow) -> int:
        """How many papers of a check are worth a place among those that wait."""
        fresh = {row.id: row for row in self._ready(run)}
        if not fresh or run.topic_id is None:
            return 0
        standing = {row.id: row for row in self.watched.unopened_papers(run.topic_id)}
        best = {row.id for row in self.store.in_order([*standing, *fresh])[:WATCHED]}
        now, brought = utc_now_ms(), [row for row in fresh.values() if row.id in best]
        for row in brought:
            self.store.update_details(row.id, {"portion": 1, "brought_at": now, "waits": False})
        self._bring_folded(self.store.run_findings(run.id), {row.work_id for row in brought})
        for row in standing.values():
            if row.id not in best:
                self._take_back(row.run_id, {row.work_id})
        return len(brought)

    def _bring_folded(self, rows: Sequence[FindingRow], tops: Collection[str]) -> None:
        for row in rows:
            if row.details.get("same_as") in tops and row.details.get("waits") is True:
                self.store.update_details(row.id, {"waits": False})

    def withdraw(self, run_id: str, portion: int) -> None:
        """The portion waits again: the user took "next" back."""
        self._take_back(run_id, {row.work_id for row in self.store.run_findings(run_id)
                                 if row.details.get("portion") == portion})

    def _take_back(self, run_id: str, tops: Collection[str]) -> None:
        for row in self.store.run_findings(run_id):
            if row.work_id in tops or row.details.get("same_as") in tops:
                self.store.update_details(row.id, {"portion": None, "brought_at": None, "waits": True})

    def _ideas(self, run: RunRow) -> tuple[list[FindingRow], list[FindingRow]]:
        """Papers of the topic to hold the new ones against, and the new ones."""
        fresh = [row for row in self.waiting(run) if not row.details.get("idea_checked")]
        if not fresh or run.topic_id is None:
            return [], fresh
        known = [row for row in self._shown(run.topic_id) if not row.details.get("same_as")]
        words = {word for row in fresh for word in keywords(idea_of(row).title)}
        known.sort(key=lambda row: -len(words & set(keywords(idea_of(row).title))))
        return known[:KNOWN_IDEAS], fresh

    def _fold(self, known: Sequence[FindingRow], fresh: Sequence[FindingRow],
              same: Mapping[str, str]) -> None:
        for row in fresh:
            changes: dict[str, Any] = {"idea_checked": True}
            if row.work_id in same:
                changes["same_as"] = same[row.work_id]
            self.store.update_details(row.id, changes)
        # Under a paper that is on the screen already the fold appears at once.
        rows = self.store.run_findings(fresh[0].run_id)
        self._bring_folded(rows, {row.work_id for row in known})

    # -- with the agent --------------------------------------------------------------------------------

    async def fold(self, run: RunRow, agents: Callable[[], BackgroundLookup] | None) -> None:
        """Without an answer the papers stand each on its own, and the next portion asks again."""
        known, fresh = await disk_call(self._ideas, run)
        if agents is None or not fresh or len(known) + len(fresh) < 2:
            return
        try:
            same = await IdeaMatcher(agents).same([idea_of(row) for row in known],
                                                  [idea_of(row) for row in fresh])
        except (QueryAgentRequired, QueryAgentUnavailable) as error:
            logger.warning("Papers with the same idea were not looked for: %s", type(error).__name__)
            return
        await disk_call(self._fold, known, fresh, same)
