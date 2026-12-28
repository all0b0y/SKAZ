"""Checked, not yet written results of one ingest run.

The duplicate filter (WR3, decision 9c) lives here: it never stops a job. A statement that nearly
repeats one already kept for the same concept (or a same-titled Notes section) is not added; the kept
statement takes its source refs, so the second place in the source is not lost. A quote shared by
different concepts is no duplicate: they are different pages.
"""
from __future__ import annotations

import re
from collections.abc import Sequence
from dataclasses import dataclass, field, replace

from ..errors import NameRejected
from ..library.names import FORBIDDEN_CHARACTERS, fitting_name, validate_name
from .checks import CheckedBlock
from .pages import match_key
from .repetition import is_short, mark, same


def merge_refs(kept: CheckedBlock, other: CheckedBlock) -> CheckedBlock:
    """``kept`` with the citations and links of its repeat ``other`` added, in order, once each."""
    return replace(kept, segs=tuple(dict.fromkeys((*kept.segs, *other.segs))),
                   links=tuple(dict.fromkeys((*kept.links, *other.links))),
                   quotes=tuple(dict.fromkeys((*kept.quotes, *other.quotes))))


def place_block(target: list[CheckedBlock], block: CheckedBlock, groups: Sequence[list[CheckedBlock]], *,
                exact_short: bool) -> bool:
    """Append ``block`` to ``target`` unless it nearly repeats a statement of the same kind in
    ``groups`` (``target`` usually among them); then that statement takes its refs. A short statement
    repeats only word for word; with ``exact_short`` false (Notes) it must also cite the same
    fragments, so a label such as "Example:" before each new example stays. ``True`` when appended."""
    short = is_short(block.text)
    marked = mark(block.text)
    if marked:
        for group in groups:
            for index, kept in enumerate(group):
                if kept.kind != block.kind or not same(marked, mark(kept.text)):
                    continue
                if short and not exact_short and (not block.segs or set(block.segs) != set(kept.segs)):
                    continue
                group[index] = merge_refs(kept, block)
                return False
    target.append(block)
    return True


@dataclass
class DraftSection:
    title: str
    blocks: list[CheckedBlock] = field(default_factory=list)


@dataclass
class ConceptDraft:
    #: The name in the wiki language, as the source's term is translated (never "corrected").
    title: str
    #: The source's own term when it differs (another language/notation).
    original: str | None
    aliases: list[str] = field(default_factory=list)
    blocks: list[CheckedBlock] = field(default_factory=list)
    related: list[str] = field(default_factory=list)

    def __post_init__(self) -> None:
        # Models often write "перевод (original)" into the title themselves; SKAZ adds the original.
        if self.original:
            tail = f"({match_key(self.original)})"
            for at, char in enumerate(self.title):
                if at and char == "(" and match_key(self.title[at:]) == tail:
                    self.title = self.title[:at].strip()
                    break
            # "Скидка на второй заказ (скидку на второй)": the same words in another form are no original
            # term. As another name it still finds the page, but it can't make two concepts one.
            if any(one.startswith(other) or other.startswith(one)
                   for one in _words(self.original) for other in _words(self.title)):
                if match_key(self.original) != match_key(self.title):
                    self.aliases.append(self.original)
                self.original = None

    @property
    def display_title(self) -> str:
        """``перевод (original)`` (decision 9), or just the title when both are the same."""
        if self.original and match_key(self.original) != match_key(self.title):
            return f"{self.title} ({self.original})"
        return self.title

    def primary_keys(self) -> set[str]:
        return {match_key(name) for name in (self.title, self.display_title, self.original) if name}

    def keys(self) -> set[str]:
        return self.primary_keys() | {match_key(alias) for alias in self.aliases if alias.strip()}

    @property
    def sourced(self) -> bool:
        return any(block.kind == "from_source" for block in self.blocks)

    def repeated_draft(self, drafts: Sequence[ConceptDraft]) -> ConceptDraft | None:
        """A shared alias alone cannot identify a concept, e.g. two meanings of 'ML'."""
        if not self.sourced:
            return None
        primary = self.primary_keys()
        keys = self.keys()
        alternatives = []
        for draft in drafts:
            if not draft.sourced:
                continue
            if self.original and draft.original and match_key(self.original) != match_key(draft.original):
                continue
            other = draft.primary_keys()
            if primary & other:
                return draft
            if other & keys or primary & draft.keys():
                alternatives.append(draft)
        return alternatives[0] if len(alternatives) == 1 else None

    def all_aliases(self) -> list[str]:
        """Aliases for the page: the wiki-language title, the original and every synonym."""
        names = [self.title, *([self.original] if self.original else []), *self.aliases]
        unique: dict[str, str] = {}
        for name in names:
            key = match_key(name)
            if key and key not in unique:
                unique[key] = name
        return list(unique.values())

    def add(self, block: CheckedBlock) -> bool:
        """Add a statement unless it repeats one of this concept (then only its refs are added)."""
        return place_block(self.blocks, block, [self.blocks], exact_short=True)

    def take_detail(self, detail: ConceptDraft) -> int:
        """A detail that gets no page of its own: its statements move here. It is not another name of
        this concept, so it adds no alias; a statement that doesn't name it says so first."""
        merged = 0
        for block in detail.blocks:
            named = any(_names(name, block.text) for name in (detail.title, detail.original) if name)
            merged += not self.add(block if named else replace(block, text=f"{detail.title}: {block.text}"))
        own = self.keys()
        for title in detail.related:
            if title not in self.related and match_key(title) not in own:
                self.related.append(title)
        return merged

    def absorb(self, other: ConceptDraft) -> int:
        """The same concept listed again (a later part, or a repeat): union of names, new statements
        in order. Returns how many of ``other``'s statements were repeats merged into kept ones."""
        if not other.sourced:
            return 0
        if not self.original and other.original:
            self.original = other.original
        known = self.keys()
        for alias in other.all_aliases():
            if match_key(alias) not in known:
                known.add(match_key(alias))
                self.aliases.append(alias)
        merged = sum(1 for block in other.blocks if not self.add(block))
        for title in other.related:
            if title not in self.related:
                self.related.append(title)
        return merged


def _words(text: str) -> set[str]:
    """The beginnings of the longer words: enough to see that a text names a concept in another form."""
    return {word[:5] for word in re.findall(r"\w+", match_key(text)) if len(word) > 3}


def _names(name: str, text: str) -> bool:
    """Whether ``text`` has every word of ``name``, a longer one in any of its forms. One word in common is
    not enough: "It shrinks the weights" says nothing of L2, though "L2 weights" shares a word with it."""
    present = re.findall(r"\w+", match_key(text))
    wanted = re.findall(r"\w+", match_key(name))
    return bool(wanted) and all(
        word in present or (len(word) > 3 and any(other.startswith(word[:min(5, len(word) - 1)])
                                                  for other in present)) for word in wanted)


def page_name(draft: ConceptDraft) -> str:
    """The file name of a new concept page. One too long for a file loses the source's own term, then its
    end; both stay names of the page. Raises ``NameRejected`` when nothing usable is left."""
    try:
        return validate_name(file_name(draft.display_title))
    except NameRejected:
        return validate_name(fitting_name(file_name(draft.title)))


def file_name(title: str) -> str:
    """A page file name from a concept title: characters a name can't hold become spaces, a slash
    between two words a hyphen (A/B-тест is "A-B-тест", not "A B-тест"), and the hash of C# a sharp sign:
    "C" is another language."""
    joined = re.sub(r"(?<=\w)#", "♯", re.sub(r"(?<=\w)/(?=\w)", "-", title))
    cleaned = "".join(" " if char in FORBIDDEN_CHARACTERS else char for char in joined)
    return " ".join(cleaned.split()).lstrip(".").strip()
