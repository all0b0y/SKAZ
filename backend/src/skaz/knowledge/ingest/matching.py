"""Which existing Concept page (if any) a new concept belongs to.

Candidates come from a snapshot of concept titles/aliases (normalised: NFC, case,
ё = е). The decision is asked from the decision layer (D1); when it
is absent or ``Undecided``, the writing agent is asked instead — the undecided concepts of a
material together, in batches (``agent_choices``) — and the job journal says so. Nothing is picked
silently.
"""
from __future__ import annotations

import re
from collections.abc import Awaitable, Callable, Sequence
from dataclasses import dataclass

from ..agents.prompting import untrusted_block
from ..decisions.ask import ask_layer
from ..decisions.protocol import ChoiceAnswer, ChoiceQuestion, DecisionLayer, Undecided
from ..service import KnowledgeService
from .drafts import ConceptDraft
from .pages import description, match_key

MAX_CANDIDATES = 5
NEW_PAGE_OPTION = "None of these: a different concept (new page)"

_TOKEN_RE = re.compile(r"[0-9a-zа-яё]+")
_RU_SUFFIXES = (
    "ами", "ями", "ого", "его", "ому", "ему", "ыми", "ими", "тью", "тей",
    "ах", "ях", "ов", "ев", "ей", "ой", "ий", "ый", "ая", "яя",
    "ое", "ее", "ые", "ие", "ую", "юю", "ом", "ем", "ам", "ям",
    "а", "я", "у", "ю", "е", "и", "ы", "о", "ь",
)
_EN_SUFFIXES = ("ement", "ment", "ing", "ed", "es", "s")


def _stem(token: str) -> str:
    if len(token) <= 4:
        return token
    suffixes = _RU_SUFFIXES if any("а" <= ch <= "я" or ch == "ё" for ch in token) else _EN_SUFFIXES
    for suffix in suffixes:
        if token.endswith(suffix) and len(token) - len(suffix) >= 4:
            return token[: -len(suffix)]
    return token


def _stems(text: str) -> frozenset[str]:
    return frozenset(_stem(tok) for tok in _TOKEN_RE.findall(text) if len(tok) >= 3)


@dataclass(frozen=True)
class Candidate:
    page_id: str
    title: str
    aliases: tuple[str, ...]
    summary: str

    def describe(self) -> str:
        names = ", ".join(self.aliases) if self.aliases else "-"
        return f"{self.title} (also: {names}): {self.summary}"


class ConceptNames:
    """One snapshot per material. Only the finalists need full records and statements."""

    def __init__(self, kb: KnowledgeService) -> None:
        self.by_name: dict[str, list[str]] = {}
        self.titles: dict[str, list[str]] = {}
        with kb.db.read() as connection:
            redirects = connection.execute(
                "SELECT DISTINCT name,page_id FROM wiki_merged_names WHERE "
                "library_id=(SELECT library_id FROM library_state WHERE id=1)").fetchall()
            rows = connection.execute(
                "SELECT p.id, p.title, p.original, a.alias FROM pages p "
                "LEFT JOIN aliases a ON a.page_id = p.id WHERE p.kind = 'concept' "
                "ORDER BY p.title COLLATE NOCASE, p.id"
            ).fetchall()
        previous = None
        for page_id, title, original, alias in rows:
            if page_id != previous:
                self.titles.setdefault(match_key(title), []).append(page_id)
            names = (alias,) if page_id == previous else (title, original, alias)
            for name in names:
                if name:
                    ids = self.by_name.setdefault(match_key(name), [])
                    if not ids or ids[-1] != page_id:
                        ids.append(page_id)
            previous = page_id
        # Only an explicit user merge can bypass the homonym question. A new owner
        # of a name or an alias removed in an external editor ends that shortcut.
        self.merged: dict[str, str] = {match_key(key): pid for key, pid in redirects
                                       if self.by_name.get(match_key(key)) == [pid]}
        self.name_stems: dict[str, frozenset[str]] = {name: _stems(name) for name in self.by_name}
        self.by_stem: dict[str, list[str]] = {}
        for name, stems in self.name_stems.items():
            for tok in stems:
                if len(tok) >= 4:
                    self.by_stem.setdefault(tok, []).append(name)

    def merged_page(self, draft: ConceptDraft) -> str | None:
        primary = draft.primary_keys()
        matches = {self.merged[key] for key in primary if key in self.merged}
        if len(matches) != 1:
            return None
        page_id = matches.pop()
        if any(other != page_id for key in primary for other in self.titles.get(key, ())):
            return None
        return page_id

    def candidates(self, draft: ConceptDraft) -> list[str]:
        # Keep the full title ahead of common aliases, even if more than five
        # pages share one of those aliases. An alias is evidence, never a merge.
        primary = [match_key(name) for name in (draft.display_title, draft.title, draft.original) if name]
        keys = list(dict.fromkeys([*primary, *sorted(draft.keys())]))
        found = dict.fromkeys(page_id for key in primary for page_id in self.titles.get(key, ()))
        found.update(dict.fromkeys(page_id for key in keys for page_id in self.by_name.get(key, ())))
        if len(found) < MAX_CANDIDATES:
            for name, ids in self.by_name.items():
                if any(((len(key) >= 3 or key in primary) and key in name)
                       or (len(name) >= 3 and name in key) for key in keys):
                    found.update(dict.fromkeys(ids))
                    if len(found) >= MAX_CANDIDATES:
                        break
        if len(found) < MAX_CANDIDATES:
            draft_stems = [_stems(key) for key in keys]
            draft_stems = [s for s in draft_stems if s]
            if draft_stems:
                candidate_names = dict.fromkeys(
                    name
                    for target in draft_stems
                    for tok in target
                    if len(tok) >= 4
                    for name in self.by_stem.get(tok, ())
                )
                scored: list[tuple[tuple[int, float], list[str]]] = []
                for name in candidate_names:
                    name_stems = self.name_stems[name]
                    if not name_stems:
                        continue
                    best: tuple[int, float] | None = None
                    for target in draft_stems:
                        shared = target & name_stems
                        if not shared or not any(len(tok) >= 4 for tok in shared):
                            continue
                        ratio = len(shared) / min(len(target), len(name_stems))
                        if ratio >= 0.5:
                            rank = (len(shared), ratio)
                            if best is None or rank > best:
                                best = rank
                    if best is not None:
                        scored.append((best, self.by_name[name]))
                scored.sort(key=lambda item: item[0], reverse=True)
                for _, ids in scored:
                    found.update(dict.fromkeys(ids))
                    if len(found) >= MAX_CANDIDATES:
                        break
        return list(found)[:MAX_CANDIDATES]


def find_candidates(kb: KnowledgeService, draft: ConceptDraft,
                    names: ConceptNames | None = None) -> list[Candidate]:
    candidates = []
    ids = (names or ConceptNames(kb)).candidates(draft)
    for record in kb.page_repo.get_many(ids):
        if record.kind != "concept":
            continue  # a page can change while a decision is being made
        blocks = kb.page_repo.blocks(record.id)
        first = next((block.text for block in blocks if block.kind == "from_source"), "")
        candidates.append(Candidate(record.id, record.title, record.aliases, description(first, 200)))
    return candidates


def concept_state(draft: ConceptDraft) -> str:
    first = next((block.text for block in draft.blocks if block.kind == "from_source"), "")
    names = ", ".join(draft.all_aliases())
    return f"{draft.display_title} (names: {names}): {description(first, 200)}"


@dataclass(frozen=True)
class MatchDecision:
    page_id: str | None
    #: Plain words for the job journal when the decision layer did not decide.
    note: str | None = None


@dataclass(frozen=True)
class AgentNeeded:
    """The decision layer did not decide: the writing agent is asked (in a batch with others)."""

    reason: str


def _match_question(draft: ConceptDraft,
                    candidates: Sequence[Candidate]) -> tuple[ChoiceQuestion, dict[str, str | None]]:
    """The question about one concept, and the page each of its options stands for."""
    titles = [candidate.title for candidate in candidates]
    needs_suffix = len(set(titles)) < len(titles) or any(t == NEW_PAGE_OPTION for t in titles)
    labels = [
        f"{candidate.title} (#{i})" if needs_suffix else candidate.title
        for i, candidate in enumerate(candidates, start=1)
    ]
    option_to_page_id: dict[str, str | None] = {
        label: candidate.page_id for label, candidate in zip(labels, candidates, strict=True)
    }
    option_to_page_id[NEW_PAGE_OPTION] = None
    described = [
        f"{label}: {candidate.describe()}" if needs_suffix else candidate.describe()
        for label, candidate in zip(labels, candidates, strict=True)
    ]
    state = "\n".join([
        untrusted_block("new concept", concept_state(draft)),
        untrusted_block("existing pages", "\n".join(described)),
    ])
    return ChoiceQuestion(state=state, options=[*labels, NEW_PAGE_OPTION],
                          question="Which existing wiki page is the same concept as the new one?"
                          ), option_to_page_id


async def decide_locally(items: Sequence[tuple[ConceptDraft, Sequence[Candidate]]],
                         decisions: DecisionLayer | None) -> list[MatchDecision | AgentNeeded]:
    """The decision layer's word for every concept, asked together. Without candidates it is a new page."""
    asked = [(index, *_match_question(draft, candidates))
             for index, (draft, candidates) in enumerate(items) if candidates]
    decided: list[MatchDecision | AgentNeeded] = [MatchDecision(None) for _ in items]
    answers = await ask_layer(decisions, [question for _index, question, _pages in asked])
    for (index, _question, pages), answer in zip(asked, answers, strict=True):
        if isinstance(answer, ChoiceAnswer) and answer.option in pages:
            decided[index] = MatchDecision(pages[answer.option])
        else:
            decided[index] = AgentNeeded(answer.reason if isinstance(answer, Undecided)
                                         else "the decision layer gave no usable answer")
    return decided


def agent_decision(draft: ConceptDraft, candidates: Sequence[Candidate], reason: str,
                   choice: int | None) -> MatchDecision:
    """The agent's choice for one item (``None``: no usable answer) as a decision with its journal note."""
    title = draft.display_title
    if choice is None or not 0 <= choice <= len(candidates):
        return MatchDecision(None, f"“{title}”: {reason}; the agent's answer was not usable, so a new page "
                                   "was created.")
    if choice == 0:
        return MatchDecision(None, f"“{title}”: {reason}; the agent chose a new page.")
    chosen = candidates[choice - 1]
    return MatchDecision(chosen.page_id, f"“{title}”: {reason}; the agent matched it to “{chosen.title}”.")


#: A batch of match items for one agent call: at most this many, and about this much text.
MATCH_BATCH_ITEMS = 12
MATCH_BATCH_CHARS = 16_000

MatchItem = tuple[str, Sequence[str]]


def match_batches(items: Sequence[MatchItem]) -> list[list[int]]:
    """Indexes of ``items`` grouped for one call each, in order (an oversized item goes alone)."""
    batches: list[list[int]] = []
    size = 0
    for index, (state, candidates) in enumerate(items):
        cost = len(state) + sum(len(text) for text in candidates) + 200
        if batches and len(batches[-1]) < MATCH_BATCH_ITEMS and size + cost <= MATCH_BATCH_CHARS:
            batches[-1].append(index)
            size += cost
        else:
            batches.append([index])
            size = cost
    return batches


#: One agent call for a batch: item number (1-based) → choice, or ``None`` when the answer is unusable.
AskBatch = Callable[[Sequence[MatchItem]], Awaitable[dict[int, int] | None]]


async def agent_choices(items: Sequence[MatchItem], ask: AskBatch) -> list[int | None]:
    """Keep every usable answer. Retry the gaps once in at most two smaller calls per batch."""
    choices: list[int | None] = [None] * len(items)

    async def fill(indices: list[int]) -> None:
        answered = await ask([items[index] for index in indices])
        if answered is None:
            return
        for number, index in enumerate(indices, start=1):
            choice = answered.get(number)
            if choice is not None and 0 <= choice <= len(items[index][1]):
                choices[index] = choice

    for batch in match_batches(items):
        await fill(batch)
        if len(batch) > 1:
            missing = [index for index in batch if choices[index] is None]
            half = (len(batch) + 1) // 2
            for start in range(0, len(missing), half):
                await fill(missing[start:start + half])
    return choices
