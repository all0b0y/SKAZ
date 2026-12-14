"""Evidence and validation for source-backed deck previews."""

from __future__ import annotations

import hashlib
from collections.abc import Iterator, Sequence
from dataclasses import dataclass
from typing import Literal

from pydantic import ValidationError

from ..chats.resolve import MaterialReader
from ..errors import KnowledgeError, NotFound
from ..ingest.checks import MIN_QUOTE_CHARS
from ..library.layout import STUDY_KINDS
from ..markdown.text import normalize_text, quote_in_fragment
from ..wiki.edit import readable_text
from .checks import CardIn, CitationIn, Refused, card_text, check_card, clean_study_title
from .format import DraftCard, Question

DeckKind = Literal["qa", "cloze", "mix"]


class InvalidDeck(KnowledgeError):
    status_code = 422


class StalePreview(KnowledgeError):
    status_code = 409

    def __init__(self) -> None:
        super().__init__("The source or preview changed. Preview the cards again before creating the deck.")


class PreviewMismatch(StalePreview):
    status_code = 412


@dataclass(frozen=True)
class GeneratedCard:
    source: str
    kind: Literal["qa", "cloze"]
    draft: DraftCard


@dataclass(frozen=True)
class DeckRequest:
    sources: tuple[str, ...]
    count: int | None
    kind: DeckKind


@dataclass(frozen=True)
class Preview:
    title: str
    cards: tuple[GeneratedCard, ...]
    request: DeckRequest
    version: bytes

    @property
    def etag(self) -> str:
        # The title can change without changing the cards shown to the user.
        data = (sorted(self.request.sources), self.request.count, self.request.kind, self.version, self.cards)
        return f'"{hashlib.sha256(repr(data).encode()).hexdigest()}"'


@dataclass(frozen=True)
class Passage:
    source: str  # The selected page or material shown in Preview.
    cite_id: str  # The actual material behind a wiki citation, or the user's own page.
    seg: int
    text: str
    page_link: str | None = None
    min_quote: int = MIN_QUOTE_CHARS


@dataclass(frozen=True)
class Selection:
    title: str
    version: bytes
    passages: tuple[Passage, ...] = ()
    mistakes: tuple[GeneratedCard, ...] = ()


def deck_title(title: str) -> str:
    try:
        name = clean_study_title(title)
    except Refused as error:
        raise InvalidDeck(str(error)) from error
    if not name:
        raise InvalidDeck("Enter a deck name.")
    return name


def _page(reader: MaterialReader, key: str) -> Iterator[Passage]:
    page = reader.kb.page(key)
    if page.kind in STUDY_KINDS:
        raise NotFound("A selected source is no longer in the library.")
    for number, entry in enumerate(page.entries, 1):
        if entry.id in ("c-in-folders", "c-concepts", "c-related"):
            continue
        if entry.owner == "agent" and entry.citations:
            # A selected wiki page grants only its cited passages, never the whole material.
            for cite in entry.citations:
                if not cite.available:
                    continue
                fragment = reader.fragment(cite.material_id, cite.seg)
                if fragment is None:
                    continue
                quote = reader.checked_quote(cite.material_id, cite.seg, cite.quote or fragment.text)
                if quote:
                    yield Passage(key, cite.material_id, cite.seg, quote)
        elif entry.owner != "agent" or page.kind != "analysis":
            path = page.rel_path.removesuffix(".md")
            anchor = f"#^{entry.id}" if entry.marked else ""
            link = f"[[{path}{anchor}|{page.title}]]"
            text = readable_text(entry.text)
            yield Passage(key, key, number, text, link, min(MIN_QUOTE_CHARS, len(normalize_text(text))))


def selection(reader: MaterialReader, request: DeckRequest) -> Selection:
    """Read allowed, corrected evidence and version the exact text and destinations of the links."""
    library = reader.kb.require()
    digest = hashlib.sha256(str(library.root).encode())
    passages: list[Passage] = []
    titles: dict[str, str] = {}
    material_ids: set[str] = set()
    for key in sorted(request.sources):
        if reader.kb.material_repo.get(key):
            source = reader.source(key)
            if source is None:
                raise NotFound("This material cannot be read. Check that it is still in the library.")
            titles[key] = source.title
            rows = [Passage(key, key, f.seg, f.text) for f in source.fragments]
        else:
            rows = list(_page(reader, key))
            page = reader.kb.page_repo.get(key)
            # Opening a malformed/missing wiki file can show its last indexed
            # copy. Never send that copy to an agent or save cards based on it.
            if page is None or reader.kb._file_changed(library, page):
                raise NotFound("A selected page is missing or unreadable. Check the page and retry.")
            titles[key] = page.title
            digest.update(repr((page.id, page.rel_path, page.file_sha256)).encode())
        for row in rows:
            digest.update(repr(row).encode())
            if row.page_link is None:
                material_ids.add(row.cite_id)
            if row.text.strip():
                passages.append(row)
    for key in sorted(material_ids):
        source = reader.source(key)
        if source:
            digest.update(repr((key, source.title, source.folder_name, source.files.source_path.stem,
                                [(f.seg, f.page, f.start_ms) for f in source.fragments])).encode())
    if not passages:
        raise InvalidDeck("No readable statements here. Choose another source or add some text.")
    return Selection(titles[request.sources[0]], digest.digest(), tuple(passages))


def checked_card(
    reader: MaterialReader, card: CardIn, batch: Sequence[Passage], kind: DeckKind,
) -> GeneratedCard:
    """Require each citation to belong to this request before reading anything by agent-supplied id."""
    if card.basis != "source" or not card.citations:
        raise Refused("A card needs a citation from the selected sources.")
    materials: list[CitationIn] = []
    links: dict[str, None] = {}
    source = ""
    for ref in card.citations:
        row = next((p for p in batch if p.cite_id == ref.material_id and p.seg == ref.seg
                    and quote_in_fragment(ref.quote, p.text)), None)
        if row is None:
            raise Refused("The citation is outside the selected evidence.")
        source = source or row.source
        if row.page_link is None:
            materials.append(ref)
        else:
            if len(normalize_text(ref.quote)) < row.min_quote:
                raise Refused("The page quote is too short.")
            links.setdefault(row.page_link, None)

    if materials:
        checked = check_card(reader, card.model_copy(update={"citations": materials}))
        draft = DraftCard(checked.question, checked.answer, checked.cites,
                          (*checked.links, *links), checked.explanation)
    else:
        # A page block has a wiki link, not a fabricated material fragment. Its exact
        # words have been checked above. The question and answer use the chat checks.
        question, answer, explanation = card_text(card)
        draft = DraftCard(question, answer, (), tuple(links), explanation)
    style: Literal["qa", "cloze"] = "cloze" if "____" in draft.question else "qa"
    if kind != "mix" and kind != style:
        raise Refused("The card does not match the chosen kind.")
    if style == "cloze" and (
        draft.question.count("____") != 1 or not draft.question.replace("____", "").strip()
    ):
        raise Refused("A fill-in card needs context and a single blank.")
    return GeneratedCard(source, style, draft)


def missed_cards(reader: MaterialReader, source: str, questions: Sequence[Question],
                 count: int | None) -> tuple[GeneratedCard, ...]:
    """Use the test's checked answers, never the user's wrong picks or the distractors."""
    try:
        cards: list[GeneratedCard] = []
        for item in questions[:count]:
            candidate = CardIn(
                question=item.question, answer=", ".join(item.answers), basis=item.basis,
                citations=[CitationIn(material_id=c.material_id, seg=c.seg, quote=c.quote)
                           for c in item.cites if c.quote],
                explanation=item.explanation,
            )
            checked = check_card(reader, candidate, allow_agent=item.basis == "agent")
            draft = DraftCard(checked.question, checked.answer, checked.cites, checked.links,
                              checked.explanation, checked.basis)
            cards.append(GeneratedCard(source, "qa", draft))
    except (Refused, ValidationError) as error:
        raise InvalidDeck("A test answer could not be checked against its sources.") from error
    if not cards:
        raise InvalidDeck("No missed questions in the finished attempt.")
    return tuple(cards)
