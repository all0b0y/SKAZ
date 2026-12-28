"""The rounds in which a search asks the catalogues.

First broad words, then up to three further phrases for what those missed, then the citations of the papers
that answer best. Every round asks OpenAlex and arXiv, and only short phrases and public ids leave.

A round is saved with the run before it is asked (``request["rounds"]``) and each of its requests leaves a
mark with the ids it brought, so a paused search goes on from the next request. When one catalogue does not
answer, the search goes on with the other. A correction of the user adds one more round of words. The rules
here are pure; ``service`` does the asking.
"""
from __future__ import annotations

from collections import Counter
from collections.abc import Iterable, Mapping, Sequence
from typing import Any, Literal, TypedDict

from ..api.schemas_science import KbScienceWork
from ..science.ids import is_openalex_work, work_keys

#: Works taken from one request: the broad round, and every round after it.
FIRST = {"openalex": 40, "arxiv": 20}
NEXT = {"openalex": 20, "arxiv": 10}
CITED_LIMIT = 15
CITING_LIMIT = 15
#: Works whose citations are followed when the agent named none.
SEEDS = 3
#: How fast a place in a list loses its worth (reciprocal rank fusion).
_RANK = 60

Part = Literal["openalex", "arxiv", "cited", "citing"]


class Round(TypedDict):
    kind: Literal["words", "citations"]
    #: words: what is sent.
    terms: list[str]
    #: citations: the papers whose citations are followed.
    seeds: list[str]
    #: citations: works that several of the found ones rest on.
    cited: list[str]


def words_round(terms: Iterable[str]) -> Round:
    return {"kind": "words", "terms": list(terms), "seeds": [], "cited": []}


def parts_of(round_: Round) -> tuple[Part, ...]:
    if round_["kind"] == "words":
        return ("openalex", "arxiv") if round_["terms"] else ()
    return (*(("cited",) if round_["cited"] else ()), *(("citing",) if round_["seeds"] else ()))


def mark(index: int, part: Part) -> str:
    return f"@round:{index}:{part}"


def limit_of(index: int, part: Part) -> int:
    if part == "cited":
        return CITED_LIMIT
    return CITING_LIMIT if part == "citing" else (FIRST if index == 0 else NEXT)[part]


def ranking(brought: Mapping[str, Sequence[str]]) -> dict[str, float]:
    """work id → its worth: a work high in several answers stands above one that is high in a single one."""
    worth: dict[str, float] = {}
    for ids in brought.values():
        for place, work_id in enumerate(ids):
            worth[work_id] = worth.get(work_id, 0.0) + 1 / (_RANK + place)
    return worth


def citations_round(closest: Sequence[str], works: Mapping[str, Mapping[str, Any]],
                    worth: Mapping[str, float]) -> Round:
    """Follow the closest works, and fetch what the found ones cite in common."""
    best = sorted(works, key=lambda work_id: -worth.get(work_id, 0.0))
    seeds = [work_id for work_id in closest if is_openalex_work(work_id)] or [
        work_id for work_id in best if is_openalex_work(work_id)][:SEEDS]
    counts: Counter[str] = Counter()
    for work_id, work in works.items():
        # What the closest papers rest on says more than what any found paper rests on.
        counts.update(dict.fromkeys(work.get("referenced_ids") or (), 2 if work_id in seeds else 1))
    cited = [ref for ref, count in counts.most_common() if count >= 3 and ref not in works][:CITED_LIMIT]
    return {"kind": "citations", "terms": [], "seeds": seeds, "cited": cited}


class Found:
    """The works of one search, each paper once, whichever catalogue brought it."""

    def __init__(self, works: Mapping[str, Mapping[str, Any]]) -> None:
        self._ids: dict[str, str] = {}
        for work_id, work in works.items():
            self.add(work_id, work)

    def add(self, work_id: str, work: Mapping[str, Any]) -> None:
        for key in work_keys(work):
            self._ids.setdefault(key, work_id)

    def same(self, work: Mapping[str, Any]) -> str | None:
        """The id under which this paper is here already."""
        return next((self._ids[key] for key in sorted(work_keys(work)) if key in self._ids), None)


def merged(kept: KbScienceWork, other: KbScienceWork) -> KbScienceWork | None:
    """What a second record of the same paper adds: a free copy, an abstract, citations. ``None``: nothing."""
    seen = {location.url for location in kept.locations}
    changes: dict[str, Any] = {}
    if more := [location for location in other.locations if location.url not in seen]:
        changes["locations"] = [*kept.locations, *more]
    for name in ("doi", "arxiv_id", "abstract"):
        if not getattr(kept, name) and getattr(other, name):
            changes[name] = getattr(other, name)
    if other.cited_by_count > kept.cited_by_count:
        changes["cited_by_count"] = other.cited_by_count
    for name in ("referenced_ids", "topic_ids"):
        if not getattr(kept, name) and getattr(other, name):
            changes[name] = getattr(other, name)
    if kept.access.paid and not other.access.paid:
        changes["access"] = other.access
    return kept.model_copy(update=changes) if changes else None
