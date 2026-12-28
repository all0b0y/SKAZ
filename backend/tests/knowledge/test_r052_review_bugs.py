"""Gaps between the r052 interface as built and its mockup, from the December 2026 review.

These regressions run against the real routes and drawing code.
"""

from __future__ import annotations

import asyncio
import json
from pathlib import Path
from typing import Any

import httpx
import pytest
from fastapi import FastAPI
from PIL import Image, ImageDraw

from skaz.knowledge.agents.engine import AgentTurn
from skaz.knowledge.agents.fake import FakeEngine, ScriptItem
from skaz.knowledge.ingest import prompts
from skaz.knowledge.library.library import INBOX_ID
from skaz.knowledge.sources import figures
from skaz.knowledge.sources.drawing import KbChartData
from skaz.knowledge.sources.regions import KbTextRegion, KbTextRegions, rect

from .chat_support import Agents, connect, install, text
from .ingest_support import LECTURE, PatternDetector, ScriptedWiki, add_material
from .pdf_fixtures import make_pdf
from .test_ingest_pipeline import CONCEPTS_OK, NOTES_OK
from .test_wr5_engine_queue import drain


def setup_holds(ok: bool, what: str) -> None:
    """Distinguish fixture errors from a regression in the behaviour under test."""
    if not ok:
        raise RuntimeError(f"setup: {what}")


def prompt_of(turn: AgentTurn) -> str:
    return "\n".join([turn.instructions, *(message.content for message in turn.messages)])


def every_agent(runtime: Any, script: Any) -> list[FakeEngine]:
    """The same script behind the background wiki engine and every chat engine, whichever one the fix uses."""
    agents = Agents()
    for engine_id in agents.scripts:
        agents.scripts[engine_id] = script
    install(runtime, agents)
    background = FakeEngine("codex", script=script)
    runtime.kb_ingest.engines = lambda _engine_id: background
    runtime.kb_ingest.detector = PatternDetector()
    return [background, *agents.engines.values()]


def all_turns(engines: list[FakeEngine]) -> list[AgentTurn]:
    return [turn for engine in engines for turn in engine.turns]


async def finished_draft(client: httpx.AsyncClient, url: str) -> dict[str, Any]:
    async with asyncio.timeout(10):
        while (job := (await client.get(url)).json())["state"] == "running":
            await asyncio.sleep(0.01)
    return job


# reader.note ------------------------------------------------------------------------------------------------
# The mockup: "SKAZ drafts it from the whole text and your highlights … Writing the draft…".
# Keep correction, exclusion, escaping, discard and publication checks in test_ui_gaps.py.


async def test_reader_note_draft_is_written_by_the_agent(
    kb_app: FastAPI, kb_client: httpx.AsyncClient
) -> None:
    """[feature:reader.note]"""
    await kb_client.post("/kb/library", json={})
    runtime = kb_app.state.runtime
    wiki = ScriptedWiki(concepts=[CONCEPTS_OK])
    engines = every_agent(runtime, wiki._answer)
    material = add_material(runtime.kb, "Reader", "Lecture", LECTURE, kind="pdf")
    # Cover an indexed lecture here. test_reader_note_drafts.py also covers unindexed materials.
    first = await runtime.kb_ingest.request_ingest(material)
    await drain(runtime.kb_ingest)
    setup_holds(runtime.kb_ingest.job(first.id).state == "done", "the lecture is in the wiki")
    fragment = (await kb_client.get(f"/kb/materials/{material}")).json()["fragments"][0]
    quote = "мера беспорядка"
    start = fragment["text"].find(quote)
    setup_holds(start >= 0, "the quote is in the first fragment")
    marked = await kb_client.post(f"/kb/materials/{material}/annotations", json={
        "anchor": {"fragment_id": fragment["id"], "start": start, "end": start + len(quote), "quote": quote,
                   "page": None},
        "style": "highlight", "color": "green", "comment": "спросят на экзамене",
    })
    setup_holds(marked.status_code == 201, f"a highlight with a comment, got {marked.status_code}")
    notes_before = [page.id for page in runtime.kb.pages(kind="note")]
    # decision: the draft reuses the Notes writer (its prompt and answer schema), only without publishing.
    wiki.queues[prompts.NOTES_SCHEMA_TITLE] = [NOTES_OK]
    for engine in engines:
        engine.turns.clear()

    created = await kb_client.post(f"/kb/materials/{material}/note-drafts")
    setup_holds(created.status_code == 202, f"a draft job starts, got {created.status_code}")
    job = await finished_draft(kb_client, f"/kb/materials/{material}/note-drafts/{created.json()['id']}")

    assert job["state"] == "done", job
    turns = all_turns(engines)
    assert turns, "an agent writes the draft"
    assert any("спросят на экзамене" in prompt_of(turn) for turn in turns), "the highlights reach the agent"
    assert any("Температура показывает среднюю кинетическую энергию" in prompt_of(turn) for turn in turns), (
        "the whole material reaches the agent")
    # A sentence only the agent wrote: it is in no fragment of the lecture.
    assert "Это определение в духе статистической физики." in job["draft"]["body"]
    assert [page.id for page in runtime.kb.pages(kind="note")] == notes_before, "nothing is saved before Save"


# G08 · decks ------------------------------------------------------------------------------------------------
# The mockup's preview: "What is the main idea of «…»?" — "Written from the page when the deck is made."
# test_deck_builder.py also checks exact publication, citations and count.

GOOD_CARD = {
    "question": "Что измеряет энтропия?",
    "answer": "Беспорядок системы.",
    "citations": [{"seg": 1, "quote": "мера беспорядка системы"}],
}
UNFOUNDED_CARD = {
    "question": "Кто ввёл понятие энтропии?",
    "answer": "Клаузиус.",
    "citations": [{"seg": 2, "quote": "Клаузиус ввёл энтропию"}],
}


async def test_deck_preview_is_written_by_the_agent_and_checked_like_chat_cards(
    kb_app: FastAPI, kb_client: httpx.AsyncClient
) -> None:
    """[feature:wiki.deck] [feature:materials.cards]"""
    await kb_client.post("/kb/library", json={})
    runtime = kb_app.state.runtime
    material = add_material(runtime.kb, "Decks", "Lecture", LECTURE, kind="pdf")
    cards = [{**card, "citations": [{**c, "material_id": material} for c in card["citations"]]}
             for card in (GOOD_CARD, UNFOUNDED_CARD)]

    # decision: the deck dialog asks the agent for a structured answer titled "skaz_study_deck",
    # {"cards": [...]} in the shape of the chat tool's cards (study/checks.py CardIn).
    def script(turn: AgentTurn) -> list[ScriptItem]:
        if (turn.response_schema or {}).get("title") == "skaz_study_deck":
            return text(json.dumps({"cards": cards}, ensure_ascii=False))
        return text("OK.")

    engines = every_agent(runtime, script)
    request = {"sources": [material], "count": None, "kind": "qa"}
    preview = await kb_client.post("/kb/study/decks/preview", json=request)

    assert preview.status_code == 200, preview.text
    turns = [turn for turn in all_turns(engines)
             if (turn.response_schema or {}).get("title") == "skaz_study_deck"]
    assert turns, "an agent writes the cards"
    assert any("Если температура растёт, энтропия газа тоже растёт." in prompt_of(turn) for turn in turns), (
        "the whole material reaches the agent")
    # The unfounded card quotes words that are not in the lecture.
    # The check that skaz_study_make_deck runs drops it.
    shown = [{key: card[key] for key in ("front", "back", "kind", "source")}
             for card in preview.json()["cards"]]
    good = {"front": GOOD_CARD["question"], "back": GOOD_CARD["answer"], "kind": "qa", "source": material}
    assert shown == [good]


# media.figures · scans --------------------------------------------------------------------------------------
# Before the fix GET /figures rendered every whole-page scan on every call;
# the reader called it again on every page turn. About 0.1 s of inference per page on CPU, plus rendering.

SCAN_PAGE = b"q 612 0 0 792 0 0 cm /Im1 Do Q\n"


async def test_scan_layout_runs_once_per_page(
    kb_app: FastAPI, kb_client: httpx.AsyncClient, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """[feature:media.figures]"""
    await connect(kb_client, kb_app.state.runtime)
    path = tmp_path / "scan.pdf"
    path.write_bytes(make_pdf([SCAN_PAGE] * 3, image=True))
    material = kb_app.state.runtime.kb_sources.add_file(path, INBOX_ID)
    layout = figures._layout
    runs: list[int] = []

    def counted(image: Image.Image) -> Any:
        runs.append(1)
        return layout(image)

    monkeypatch.setattr(figures, "_layout", counted)
    url = f"/kb/materials/{material.material_id}/figures"
    first = await kb_client.get(url)
    setup_holds(first.status_code == 200 and len(first.json()["figures"]) == 3,
                f"three scanned pages: {first.text}")

    again = [await kb_client.get(url) for _ in range(3)]

    assert all(response.json() == first.json() for response in again)
    # decision: whether layout runs at import or on the first listing is open; it never runs twice for a page.
    assert len(runs) <= 3, f"the layout model ran {len(runs)} times for 3 pages"


# media.figures · the "Redrawn" check ------------------------------------------------------------------------
# In the old check each mark mapped to a value and straight back to the same position.
# Offsets were zero by construction. Only the tick fit was measured.
# A lost or contradicted mark must fail the overlay.

BAR_COLOR = "#616eb0"
BARS = [20, 15, 26, 10]


def bar_chart(
    monkeypatch: pytest.MonkeyPatch, *, legend: bool = False, printed: str | None = None
) -> KbChartData | None:
    """Four bars over 2010–2013, ticks 0–30 (as in test_figures.py); OCR replaced by the known tick labels."""
    scan = Image.new("RGB", (680, 500), "white")
    draw = ImageDraw.Draw(scan)
    words = []
    for i, value in enumerate(BARS):
        cx, cy = 160 + 140 * i, 410 - 120 * i
        draw.rectangle((cx - 30, 410 - 12 * value, cx + 30, 409), fill=BAR_COLOR)
        for x, y, number in [(cx - 1, 435, 2010 + i), (80, cy, 10 * i)]:
            box = rect((x - 10) / 680, (y - 8) / 500, 20 / 680, 16 / 500)
            setup_holds(box is not None, "tick label box")
            words.append(KbTextRegion(rect=box, text=str(number), page=1, confidence=0.99))
    if legend:
        # A legend key in the bars' colour, touching the last bar's right edge.
        draw.rectangle((600, 30, 640, 50), fill=BAR_COLOR)
    if printed is not None:
        # A value printed just above the first bar, whose drawn height is 20.
        box = rect(150 / 680, 148 / 500, 20 / 680, 16 / 500)
        setup_holds(box is not None, "printed label box")
        words.append(KbTextRegion(rect=box, text=printed, page=1, confidence=0.99))

    def ticks(image: Image.Image, page: int, *, numbers: bool) -> KbTextRegions:
        return KbTextRegions(engine="tesseract", regions=words)

    monkeypatch.setattr(figures, "recognize", ticks)
    return figures._raster_data(scan, 1)


def bars_read(data: KbChartData) -> list[tuple[Any, float]]:
    return [(point.x, point.y) for series in data.series for point in series.points]


def plain_chart_reads(monkeypatch: pytest.MonkeyPatch) -> None:
    plain = bar_chart(monkeypatch)
    setup_holds(plain is not None and plain.check.passed
                and bars_read(plain) == [(2010 + i, v) for i, v in enumerate(BARS)], "the plain chart reads")


def test_redrawn_never_passes_without_a_drawn_bar(monkeypatch: pytest.MonkeyPatch) -> None:
    """[feature:media.figures] Overlaying the redraw on the original finds the bar that is not in the data."""
    plain_chart_reads(monkeypatch)
    data = bar_chart(monkeypatch, legend=True)
    complete = data is not None and [x for x, _ in bars_read(data)] == [2010, 2011, 2012, 2013]
    assert data is None or complete or not data.check.passed, bars_read(data)


def test_redrawn_never_passes_against_a_printed_value(monkeypatch: pytest.MonkeyPatch) -> None:
    """[feature:media.figures]"""
    plain_chart_reads(monkeypatch)
    # decision: a number printed on a mark is independent evidence; when it disagrees with the drawing
    # beyond the tolerance, the check fails rather than picking one of them.
    data = bar_chart(monkeypatch, printed="30")
    assert data is None or not data.check.passed, bars_read(data)
