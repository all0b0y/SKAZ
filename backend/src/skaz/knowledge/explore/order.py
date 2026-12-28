"""Which paper comes first, and why it is here.

A paper is ordered by how closely it answers the request, then by what it adds to the wiki, then by whether
it is like the papers the user kept, then by its weight. No score is shown: ``why_here`` says the same in
words, and only what SKAZ knows for a fact.
"""
from __future__ import annotations

from collections.abc import Mapping, Sequence
from dataclasses import dataclass
from datetime import date
from typing import Any

from ..api.schemas_explore import KbFindingLabel
from ..api.schemas_explore_common import KbExplorePageRef
from ..science.ids import plain_title
from .novelty import keywords, reason_for

#: Citations worth a sentence: that many in all, and that many for every year since the paper came out.
CITED, CITED_A_YEAR = 20, 10
#: Common references that make two papers about the same thing.
SHARED_REFERENCES = 4

_FIT = {5: "Exactly on your question.", 4: "Close to your question.", 3: "Related to your question."}


def _age(work: Mapping[str, Any], today: date) -> float | None:
    """Years since the paper came out. The middle of the year stands for an unknown day."""
    published = work.get("publication") or {}
    year = published.get("year")
    if year is None:
        return None
    day = date.fromisoformat(str(published["date"])[:10]) if published.get("date") else date(
        int(year), int(published.get("month") or 7), 1)
    return max((today - day).days / 365.25, 0.0)


def weight(work: Mapping[str, Any], today: date) -> float:
    """Citations for every year of the paper's life, so that a fresh paper is not behind only for its age."""
    age = _age(work, today)
    return round(int(work.get("cited_by_count") or 0) / ((5.0 if age is None else age) + 0.5), 2)


@dataclass(frozen=True)
class Liked:
    """What the user did with the papers of the topic so far, each as ``KbScienceWork`` in JSON."""

    kept: Sequence[Mapping[str, Any]] = ()
    set_aside: Sequence[Mapping[str, Any]] = ()


def _likeness(work: Mapping[str, Any], other: Mapping[str, Any]) -> float:
    """0 to 1: one cites the other, both rest on the same papers, or their titles speak of the same."""
    refs, others = set(work.get("referenced_ids") or ()), set(other.get("referenced_ids") or ())
    if other["id"] in refs or work["id"] in others:
        return 1.0
    shared = min(len(refs & others) / SHARED_REFERENCES, 1.0)
    words, their = set(keywords(str(work.get("title") or ""))), set(keywords(str(other.get("title") or "")))
    return max(shared, len(words & their) / len(words | their) if words | their else 0.0)


def taste(work: Mapping[str, Any], liked: Liked) -> float:
    """Above zero: more like what the user kept. Below: more like what they put aside."""
    near, far = (max((_likeness(work, other) for other in papers), default=0.0)
                 for papers in (liked.kept, liked.set_aside))
    return round(near - far, 2)


def cited_paper(work: Mapping[str, Any], liked: Liked) -> str | None:
    """The title of a paper the user kept that this one builds on."""
    refs = set(work.get("referenced_ids") or ())
    return next((str(other["title"]) for other in liked.kept if other["id"] in refs), None)


def why_here(work: Mapping[str, Any], *, fit: int | None, label: KbFindingLabel,
             refs: Sequence[KbExplorePageRef], liked: Liked, today: date) -> str:
    """One to three short sentences instead of a score."""
    if work.get("is_retracted"):
        return f"Retracted. {reason_for(label, refs)}"
    parts = [_FIT.get(fit or 0, ""), reason_for(label, refs)]
    cited, age = int(work.get("cited_by_count") or 0), _age(work, today)
    if (kept := cited_paper(work, liked)) and plain_title(kept):
        parts.append(f"Builds on «{kept}», which you added.")
    elif cited >= CITED and weight(work, today) >= CITED_A_YEAR and age is not None:
        parts.append(f"Cited {cited:,} times since {work['publication']['year']}.")
    elif age is not None and age < 1:
        parts.append(f"Published in {work['publication']['year']}.")
    return " ".join(part for part in parts if part)
