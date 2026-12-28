"""Study read models and manual card entry for the Paper window."""
from __future__ import annotations

from dataclasses import replace
from typing import Annotated, Literal

from fastapi import APIRouter, HTTPException, Query, Response
from pydantic import BaseModel, ConfigDict, Field, ValidationError, field_validator

from ..errors import NotFound
from ..ids import new_id
from ..markdown.page import Block, Cite, PageDocument, PageMeta, parse_page, render_page
from ..study.checks import written_card_text
from ..study.format import read_cards
from ..study.service import StudyError, StudyService
from ..wiki.pages_io import page_path, reindex, rewrite
from .deps import kb_call
from .schemas_study_library import KbStudyShelfEntry
from .study import StudyDep
from .study_library import _entry

# Paper has a separate interface. These endpoints are not part of the legacy generated wire types.
router = APIRouter(prefix="/kb/paper/study", tags=["paper"], include_in_schema=False)


class ShelfRow(KbStudyShelfEntry):
    cards: int
    last_correct: float | None = None
    last_total: int | None = None
    last_finished: str | None = None


def _section(study: StudyService, section: str, after_key: str | None, after_id: str | None,
             limit: int) -> list[ShelfRow]:
    entries = study.shelf.section(section, after_key, after_id, limit)
    if not entries:
        return []
    ids = tuple(item.page_id for item in entries)
    marks = ",".join("?" for _ in ids)
    # A study page has one from_source block per question or card. Explanations are separate.
    with study.kb.db.read() as conn:
        counts = dict(conn.execute(
            f"SELECT page_id, count(*) FROM blocks WHERE page_id IN ({marks})"
            " AND kind = 'from_source' GROUP BY page_id", ids,
        ))
        scores = {}
        if section != "decks":
            scores = {row["page"]: row for row in conn.execute(
                "WITH recent AS (SELECT coalesce(a.page_id, b.page_id) AS page, a.correct,"
                " a.total, a.finished_at, row_number() OVER (PARTITION BY coalesce(a.page_id, b.page_id)"
                " ORDER BY a.finished_at DESC, a.rowid DESC) AS position"
                " FROM study_attempts a LEFT JOIN study_blocks b ON a.block_id = b.id"
                f" WHERE a.finished_at IS NOT NULL AND coalesce(a.page_id, b.page_id) IN ({marks}))"
                " SELECT * FROM recent WHERE position = 1", ids,
            )}
    result = []
    for item in entries:
        score = scores.get(item.page_id)
        result.append(ShelfRow(
            **_entry(item).model_dump(), cards=counts.get(item.page_id, 0),
            last_correct=score["correct"] if score else None,
            last_total=score["total"] if score else None,
            last_finished=score["finished_at"] if score else None,
        ))
    return result


@router.get("/section")
async def read_section(study: StudyDep, section: Literal["decks", "tests", "archived"],
                       limit: Annotated[int, Query(ge=1, le=101)] = 50,
                       after_key: str | None = None, after_id: str | None = None) -> list[ShelfRow]:
    if (after_key is None) != (after_id is None):
        raise HTTPException(422, "The cursor needs both its title and page ID.")
    return await kb_call(_section, study, section, after_key, after_id, limit)


class CardCitation(BaseModel):
    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True)
    material_id: str = Field(min_length=1, max_length=120)
    seg: int = Field(ge=1, le=10_000_000)
    quote: str | None = Field(default=None, max_length=2000)


class CardInput(BaseModel):
    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True, hide_input_in_errors=True)
    question: str = Field(min_length=1, max_length=1000)
    answer: str = Field(min_length=1, max_length=5000)

    citations: list[CardCitation] = Field(default_factory=list, max_length=4)

    @field_validator("citations", mode="before")
    @classmethod
    def _references(cls, value: object) -> list[CardCitation]:
        valid = []
        if isinstance(value, list):
            for raw in value[:4]:
                try:
                    valid.append(CardCitation.model_validate(raw))
                except ValidationError:
                    continue  # A malformed reference cannot prevent saving the card itself.
        return valid

    @field_validator("question", "answer")
    @classmethod
    def plain_text(cls, value: str) -> str:
        if len(value.splitlines()) != 1 or any(ord(char) < 32 for char in value):
            raise ValueError("Use one line of plain text.")
        return written_card_text(value)


class NewDeckInput(CardInput):
    title: str = Field(min_length=1, max_length=200)


class NewDeck(BaseModel):
    page_id: str
    title: str


def _card(study: StudyService, body: CardInput, document: PageDocument) -> PageDocument | None:
    def pair(front: str, back: str) -> tuple[str, str]:
        return " ".join(front.casefold().split()), " ".join(back.casefold().split())

    given = pair(body.question, body.answer)
    if any(pair(card.question, card.answer) == given for card in read_cards(document)):
        return None
    reader = study._reader()
    cites: list[Cite] = []
    folders = dict.fromkeys(document.meta.folders)
    sources = dict.fromkeys(document.meta.sources)
    for ref in body.citations:
        fragment = reader.fragment(ref.material_id, ref.seg)
        if fragment is None:
            continue
        quote = fragment.text[:240] if ref.quote is None else ref.quote
        checked = reader.checked_quote(ref.material_id, ref.seg, quote)
        if not checked:
            continue
        cite = Cite(ref.material_id, ref.seg, checked)
        if cite not in cites:
            cites.append(cite)
        sources[ref.material_id] = None
        if material := study.kb.material_repo.get(ref.material_id):
            folders[material.folder_id] = None
    block = Block.create(new_id("c"), "from_source", body.question + "::" + body.answer,
                         cites=tuple(cites), owner="user")
    meta = replace(document.meta, sources=tuple(sources), folders=tuple(folders))
    changed = replace(document, meta=meta, parts=[*document.parts, block])
    # Do not publish a question if Markdown syntax would change it on the next read.
    parsed = parse_page(render_page(changed))
    added = next((item for item in read_cards(parsed) if item.id == block.id), None)
    if not added or added.question != body.question or added.answer != body.answer:
        raise StudyError("Use plain text for both sides of the card.")
    return changed


def _append(study: StudyService, page_id: str, body: CardInput) -> None:
    def build(document: PageDocument) -> PageDocument | None:
        if document.meta.kind != "deck" or document.meta.skaz_id != page_id:
            raise NotFound("This deck is no longer available.")
        return _card(study, body, document)

    kb = study.kb
    with kb.writing():
        record = kb.page_repo.get(page_id)
        if not record or record.kind != "deck":
            raise NotFound("Deck not found.")
        library, path = page_path(kb, page_id)
        if rewrite(library, path, build):
            reindex(kb, library, path)


def _new_deck(study: StudyService, body: NewDeckInput) -> NewDeck:
    with study.kb.writing():
        title = study._free_title("deck", body.title)
        meta = PageMeta(skaz_id=new_id("pg"), kind="deck", title=title, language=study._language())
        document = _card(study, body, PageDocument(meta=meta, parts=[]))
        assert document is not None
        study.kb.create_page(document)
    if study.wiki is not None:
        study.wiki.after_change()
    return NewDeck(page_id=meta.skaz_id, title=title)


@router.post("/decks", status_code=201)
async def new_deck(body: NewDeckInput, study: StudyDep) -> NewDeck:
    return await kb_call(_new_deck, study, body)


@router.post("/decks/{page_id}/cards", status_code=204)
async def add_card(page_id: str, body: CardInput, study: StudyDep) -> Response:
    await kb_call(_append, study, page_id, body)
    return Response(status_code=204)
