"""Build reviewable cards directly from library text, identically for preview and creation."""

from __future__ import annotations

import re
from collections.abc import Iterator, Sequence
from dataclasses import dataclass
from itertools import zip_longest
from typing import Literal

from pydantic import ValidationError

from ..chats.resolve import MaterialReader
from ..errors import KnowledgeError, NotFound
from ..ingest.checks import MIN_QUOTE_CHARS, clean_text
from ..library.layout import STUDY_KINDS
from ..markdown.text import normalize_text
from ..sources.fragments import split_long
from ..sources.guard.detector import detect_instruction
from ..wiki.edit import readable_text
from .checks import MAX_ITEMS, CardIn, CitationIn, Refused, check_card, clean_study_title
from .format import DraftCard, Question


class InvalidDeck(KnowledgeError):
    status_code = 422


@dataclass(frozen=True)
class Prompt:
    source: str
    text: str
    citation: CitationIn | None
    page_link: str = ""


@dataclass(frozen=True)
class GeneratedCard:
    source: str
    kind: Literal["qa", "cloze"]
    draft: DraftCard


@dataclass(frozen=True)
class Preview:
    title: str
    cards: list[GeneratedCard]


def _sentences(text: str) -> Iterator[str]:
    for part in re.split(r"(?<=[.!?])\s+|(?<=[。！？])|[\n\r]+", text):
        if part.strip() and not detect_instruction(part):
            yield from split_long(part, limit=650)


def _evidence(statement: str, fragment: str) -> str:
    # A short fact can occupy only part of its paragraph. Keep the neighbouring words
    # in the verbatim citation so the same minimum evidence rule still applies.
    if (len(normalize_text(statement)) < MIN_QUOTE_CHARS and len(fragment) <= 2000
            and statement in fragment and not detect_instruction(fragment)):
        return fragment
    return statement


def _material(reader: MaterialReader, key: str) -> Iterator[Prompt]:
    source = reader.source(key)
    if source is None:
        raise NotFound("This material cannot be read. Check that it is still in the library.")
    for fragment in source.fragments:
        for text in _sentences(fragment.text):
            ref = CitationIn(material_id=key, seg=fragment.seg, quote=_evidence(text, fragment.text))
            yield Prompt(key, text, ref)


def _page(reader: MaterialReader, key: str) -> Iterator[Prompt]:
    page = reader.kb.page(key)
    for entry in page.entries:
        if entry.id in ("c-in-folders", "c-concepts", "c-related"):
            continue
        # Follow the original checked quote. Never treat a generated analysis as a primary source.
        if entry.owner == "agent" and entry.citations:
            for cite in entry.citations:
                if not cite.available:
                    continue
                fragment = reader.fragment(cite.material_id, cite.seg)
                if fragment is None:
                    continue
                for text in _sentences(cite.quote or fragment.text):
                    ref = CitationIn(material_id=cite.material_id, seg=cite.seg,
                                     quote=_evidence(text, fragment.text))
                    yield Prompt(key, text, ref)
        elif entry.owner != "agent" or page.kind != "analysis":
            path = page.rel_path.removesuffix(".md")
            anchor = f"#^{entry.id}" if entry.marked else ""
            for text in _sentences(readable_text(entry.text)):
                yield Prompt(key, text, None, f"[[{path}{anchor}|{page.title}]]")


_DEFINITION = re.compile(r"^(.{1,85}?)\s+(is|are|means|refers to|—|это)\s+(.+)$", re.I)
_NUMBER = re.compile(r"(?:\b|(?<=[\u3040-\u30ff\u3400-\u9fff]))\d+(?:[.,]\d+)?%?")
_CHINESE_DEFINITION = re.compile(r"^([\u3400-\u9fff]{1,25}?)(?:是指|指的是|是)([^。！？]+)[。]?$")
_TERMS = re.compile(r"[^\W\d_][\w-]+", re.UNICODE)


def _sides(sentence: str, kind: Literal["qa", "cloze"]) -> tuple[str, str]:
    if definition := _CHINESE_DEFINITION.fullmatch(sentence):
        subject, meaning = definition.groups()
        if kind == "qa":
            return f"什么是{subject}？", meaning
        return "____" + sentence[len(subject):], subject
    facts = list(_NUMBER.finditer(sentence))
    words = list(_TERMS.finditer(sentence))
    term = facts[0] if facts else max(words, key=lambda m: len(m.group()), default=None)
    if term is None or not any(c.isalpha() for c in sentence[:term.start()] + sentence[term.end():]):
        raise Refused("No context for a term to review.")
    if kind == "cloze":
        return sentence[:term.start()] + "____" + sentence[term.end():], term.group()
    definition = _DEFINITION.match(sentence)
    if definition:
        name, verb, meaning = definition.groups()
        if verb in ("—", "это") and re.search("[А-Яа-я]", name):
            return f"Что такое «{name}»?", meaning
        return f"What does “{name}” mean?", meaning
    # For a fact without an explicit definition use the missing term as the question target.
    cue = sentence[:term.start()] + "…" + sentence[term.end():]
    question = "Which number" if facts else "Which term"
    return f"{question} completes “{cue}”?", term.group()


def generate(reader: MaterialReader, sources: Sequence[str], count: int | None,
             kind: Literal["qa", "cloze", "mix"], title: str | None) -> Preview:
    streams = []
    names = []
    for key in dict.fromkeys(sources):
        material = reader.kb.material_repo.get(key)
        if material:
            names.append(material.title)
            streams.append(_material(reader, key))
        else:
            page = reader.kb.page_repo.get(key)
            if not page or page.kind in STUDY_KINDS:
                raise NotFound("A selected source is no longer in the library.")
            names.append(page.title)
            streams.append(_page(reader, key))
    try:
        name = clean_study_title((title or "").strip() or names[0])
    except Refused as error:
        raise InvalidDeck(str(error)) from error
    if not name:
        raise InvalidDeck("Enter a deck name.")
    seen: set[str] = set()
    cards: list[GeneratedCard] = []
    # One distinct prompt per sentence, round-robin so a long first source cannot fill the deck.
    for group in zip_longest(*streams):
        for item in group:
            if item is None or item.text.casefold() in seen:
                continue
            seen.add(item.text.casefold())
            style: Literal["qa", "cloze"] = (
                "cloze" if kind == "cloze" or (kind == "mix" and len(cards) % 2) else "qa"
            )
            try:
                front, back = _sides(clean_text(item.text).replace("::", ":"), style)
                if item.citation is not None:
                    checked = check_card(reader, CardIn(question=front, answer=back,
                                                       citations=[item.citation]))
                    draft = DraftCard(checked.question, checked.answer, checked.cites, checked.links)
                else:
                    draft = DraftCard(front, back, (), (item.page_link,))
            except Refused:
                continue
            cards.append(GeneratedCard(item.source, style, draft))
            if len(cards) == (count if count is not None else MAX_ITEMS):
                return Preview(name, cards)
    if not cards:
        raise InvalidDeck("No readable statements here. Choose another source or add some text.")
    return Preview(name, cards)


def missed_cards(reader: MaterialReader, source: str, title: str, questions: Sequence[Question],
                 count: int | None) -> Preview:
    """Use the test's checked answers, never the user's wrong picks or the distractors."""
    try:
        name = clean_study_title(title)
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
    return Preview(name, cards)
