"""Study read models and manual card entry for the Paper window."""
from __future__ import annotations

from dataclasses import replace
from typing import Annotated, Literal

from fastapi import APIRouter, HTTPException, Query, Response
from pydantic import BaseModel, ConfigDict, Field, field_validator

from ..errors import NotFound
from ..ids import new_id
from ..markdown.page import Block, PageDocument, parse_page, render_page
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


class CardInput(BaseModel):
    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True, hide_input_in_errors=True)
    question: str = Field(min_length=1, max_length=1000)
    answer: str = Field(min_length=1, max_length=5000)

    @field_validator("question", "answer")
    @classmethod
    def plain_text(cls, value: str) -> str:
        if (len(value.splitlines()) != 1 or any(ord(char) < 32 for char in value)
                or any(token in value for token in ("::", "[[", "]]", "%%", "^c-"))):
            raise ValueError("Use one line of plain text without card separators or wiki markers.")
        return value


def _append(study: StudyService, page_id: str, body: CardInput) -> None:
    card = Block.create(new_id("c"), "from_source", body.question + "::" + body.answer, owner="user")

    def build(document: PageDocument) -> PageDocument:
        if document.meta.kind != "deck" or document.meta.skaz_id != page_id:
            raise NotFound("This deck is no longer available.")
        changed = replace(document, parts=[*document.parts, card])
        # Do not publish a question if Markdown syntax would change its meaning on the next read.
        parsed = parse_page(render_page(changed))
        added = next((item for item in read_cards(parsed) if item.id == card.id), None)
        if not added or added.question != body.question or added.answer != body.answer:
            raise StudyError("Use plain text for both sides of the card.")
        return changed

    kb = study.kb
    with kb.writing():
        record = kb.page_repo.get(page_id)
        if not record or record.kind != "deck":
            raise NotFound("Deck not found.")
        library, path = page_path(kb, page_id)
        if not rewrite(library, path, build):
            raise StudyError("The card could not be saved.")
        reindex(kb, library, path)


@router.post("/decks/{page_id}/cards", status_code=204)
async def add_card(page_id: str, body: CardInput, study: StudyDep) -> Response:
    await kb_call(_append, study, page_id, body)
    return Response(status_code=204)
