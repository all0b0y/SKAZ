"""Verified PDF crops, page-local evidence and successful-only diagram persistence."""
from __future__ import annotations

import asyncio
import io
import sqlite3
from contextlib import closing
from pathlib import Path
from unittest.mock import AsyncMock
from uuid import uuid4

import httpx
import pytest
from fastapi import FastAPI
from PIL import Image

from skaz.knowledge.agents.redraw_choice import RedrawChoice
from skaz.knowledge.library.library import INBOX_ID
from skaz.knowledge.service import KnowledgeService
from skaz.knowledge.sources import document_card, figures, pages
from skaz.knowledge.sources.card_window import open_card
from skaz.knowledge.sources.clips import KbClipRect
from skaz.knowledge.sources.service import SourceService
from skaz.knowledge.store.schema import MODULES, applied_versions, apply_schemas, card_diagrams, card_ranges
from tests.knowledge.chat_support import connect
from tests.knowledge.pdf_fixtures import line, make_pdf

FLOW = 'flowchart LR\nN1["Alpha"]\nN2["Beta"]\nN1 --> N2'


CHOICE = RedrawChoice(engine="codex", model="test-model")


def _body() -> dict[str, object]:
    return {"choice": CHOICE.model_dump(), "operation": uuid4().hex}


def test_add_diagram_store_to_existing_card_index_and_resume_interrupted_upgrade() -> None:
    with sqlite3.connect(":memory:") as db:
        db.execute("PRAGMA foreign_keys=ON")
        db.execute("CREATE TABLE materials(id TEXT PRIMARY KEY)")
        db.execute("INSERT INTO materials VALUES ('doc')")
        apply_schemas(db, [card_ranges])
        db.execute("INSERT INTO card_heads VALUES ('doc','revision','stamp',1)")
        db.execute("INSERT INTO card_layouts VALUES ('doc',1,'revision',1,'[]')")
        modules = [m for m in MODULES if m.NAME in ("card_ranges", "card_diagrams")]
        for _ in range(2):
            db.execute("DELETE FROM schema_versions WHERE name='card_diagrams'")
            apply_schemas(db, modules)
            assert applied_versions(db)["card_diagrams"] == card_diagrams.VERSION
            assert db.execute("SELECT digest FROM card_heads").fetchone() == ("revision",)
            assert db.execute("SELECT regions FROM card_layouts").fetchone() == ("[]",)
            assert db.execute("PRAGMA foreign_key_check").fetchall() == []


@pytest.mark.parametrize("installed", [True, False])
def test_diagram_upgrade_preserves_regions_and_retries_interrupted_versions(installed: bool) -> None:
    with closing(sqlite3.connect(":memory:")) as db:
        db.executescript("""
            PRAGMA foreign_keys=ON;
            CREATE TABLE materials(id TEXT PRIMARY KEY);
            INSERT INTO materials VALUES ('doc');
            CREATE TABLE card_diagrams (
                material_id TEXT NOT NULL REFERENCES materials(id) ON DELETE CASCADE,
                figure_id TEXT NOT NULL, region INTEGER NOT NULL CHECK (region >= -1),
                digest TEXT NOT NULL, version INTEGER NOT NULL, checksum BLOB NOT NULL,
                mermaid TEXT NOT NULL, labels INTEGER NOT NULL CHECK (labels > 0),
                PRIMARY KEY(material_id, figure_id, region)
            ) WITHOUT ROWID;
        """)
        saved = [("doc", "fig-2-1", region, "revision", 1, b"checksum", FLOW, 2) for region in (-1, 2)]
        db.executemany("INSERT INTO card_diagrams VALUES (?,?,?,?,?,?,?,?)", saved)
        apply_schemas(db, [])
        upgraded = [(*row, "", "") for row in saved]
        for attempt in range(2):
            # A first install or the subsequent migration can stop just before its version commit.
            if installed or attempt:
                db.execute("INSERT OR REPLACE INTO schema_versions VALUES ('card_diagrams', 1)")
            apply_schemas(db, [card_diagrams])
            assert db.execute("PRAGMA foreign_key_list(card_diagrams)").fetchall() == []
            assert db.execute("SELECT * FROM card_diagrams ORDER BY region").fetchall() == upgraded
            assert applied_versions(db)["card_diagrams"] == 3
        db.execute("DELETE FROM materials")
        assert db.execute("SELECT * FROM card_diagrams ORDER BY region").fetchall() == upgraded


def test_diagram_revision_follows_extraction_and_page_scoped_ocr() -> None:
    origin = {"sha256": "pdf", "extraction_version": 2, "ocr_refresh": {"2": "first"}}
    key = figures.diagram_revision(origin, 2)
    assert key != figures.diagram_revision({**origin, "extraction_version": 3}, 2)
    assert key != figures.diagram_revision({**origin, "sha256": "changed"}, 2)
    assert key != figures.diagram_revision({**origin, "ocr_refresh": {"2": "changed"}}, 2)
    assert key == figures.diagram_revision({**origin, "ocr_refresh": {"2": "first", "3": "new"}}, 2)


def test_missing_version_row_and_delayed_version_commit_preserve_variants() -> None:
    with closing(sqlite3.connect(":memory:")) as db:
        # A v2 install could finish DDL without recording the new schema version.
        db.executescript(card_diagrams._LEGACY)
        row = ("doc", "fig-2-1", -1, "revision", 1, b"checksum", FLOW, 2)
        db.execute("INSERT INTO card_diagrams VALUES (?,?,?,?,?,?,?,?)", row)
        apply_schemas(db, [card_diagrams])
        assert db.execute("SELECT * FROM card_diagrams").fetchall() == [(*row, "", "")]
        # Replay v1→v3 and v2→v3 after a successful table swap. Do not collapse
        # multiple paid results for one crop even if the version row is stale.
        second = (*row, "another", '{"variant":"another"}')
        db.execute("INSERT INTO card_diagrams VALUES (?,?,?,?,?,?,?,?,?,?)", second)
        for old in (1, 2):
            db.execute("UPDATE schema_versions SET version=? WHERE name='card_diagrams'", (old,))
            apply_schemas(db, [card_diagrams])
            assert db.execute("SELECT * FROM card_diagrams ORDER BY variant").fetchall() == [
                (*row, "", ""), second,
            ]
            assert applied_versions(db)["card_diagrams"] == card_diagrams.VERSION


@pytest.fixture
async def document(kb_app: FastAPI, kb_client: httpx.AsyncClient, tmp_path: Path,
                   monkeypatch: pytest.MonkeyPatch) -> tuple[SourceService, str, str]:
    await connect(kb_client, kb_app.state.runtime)
    sources: SourceService = kb_app.state.runtime.kb_sources
    CHOICE.save(kb_app.state.runtime.kb_background_agents.settings)
    monkeypatch.setattr(document_card, "_ocr", lambda _image: "Alpha Beta")
    path = tmp_path / "flow.pdf"
    path.write_bytes(make_pdf([
        line("Elsewhere is on another page.", 610),
        line("The process begins here.", 700) + b"72 420 105 100 re S\n210 420 105 100 re S\n"
        + b"177 470 m 210 470 l S\n200 475 m 210 470 l S\n200 465 m 210 470 l S\n"
        + line("Alpha", 480, x=88) + line("Beta", 480, x=228),
    ]))
    # A diagram test must not start a separate background wiki ingest and agent process.
    mid = sources.add_file(path, INBOX_ID, to_wiki=False).material_id
    path.unlink()
    url = f"/kb/materials/{mid}/figures"
    [figure] = (await kb_client.get(url)).json()["figures"]
    assert figure["source"] == "vector" and figure["page"] == 2 and figure["data"] is None
    return sources, mid, url


async def test_diagram_uses_one_verified_page_and_reuses_the_checked_result(
    document: tuple[SourceService, str, str], kb_client: httpx.AsyncClient, monkeypatch: pytest.MonkeyPatch,
) -> None:
    sources, mid, url = document
    [original] = (await kb_client.get(url)).json()["figures"]
    assert "diagram" in original and original["diagram"] is None
    agent = AsyncMock(return_value=FLOW)
    monkeypatch.setattr("skaz.knowledge.agents.figure_diagram.redraw_diagram", agent)
    action = url + "/fig-2-1/diagram"
    first, second = await asyncio.gather(
        kb_client.post(action, json=_body()), kb_client.post(action, json=_body()),
    )
    assert first.status_code == second.status_code == 200, first.text
    result = first.json()
    assert result == second.json() and result["agent"] == "Codex" and result["reason"] is None
    assert result["matched"] == result["total"] == 2 and "Alpha" in result["mermaid"]
    agent.assert_awaited_once()
    assert agent.await_args is not None
    sent = agent.await_args.kwargs
    assert sent["page"] == 2 and sent["material_id"] == mid and sent["figure_id"] == "fig-2-1"
    assert "The process begins here." not in sent["page_text"] and "Elsewhere" not in sent["page_text"]
    assert "Alpha" in sent["page_text"] and "Beta" in sent["page_text"]
    with open_card(sources.kb, pages.document(sources, mid)) as card:
        assert sent["digest"] == card.digest
        with (
            Image.open(io.BytesIO(pages._verified_image(card, 2))) as page,
            Image.open(io.BytesIO(sent["png"])) as crop,
        ):
            assert crop.format == "PNG" and crop.width < page.width and crop.height < page.height
            assert abs(crop.width - page.width * original["rect"]["w"]) <= 2
    kb = sources.kb
    with closing(KnowledgeService(kb.data_dir, documents_dir=kb.documents_dir,
                                  documents_sandbox=kb.documents_sandbox)) as reopened:
        reopened.start()
        restored = figures.list_figures(SourceService(reopened), mid).figures[0].diagram
        assert restored and restored.model_dump() == result
    assert (await kb_client.get(url)).json()["figures"][0]["diagram"] == result
    assert (await kb_client.post(url + "/fig-2-1/read")).json()["diagram"] == result
    assert (await kb_client.post(action, json=_body())).json() == result
    agent.assert_awaited_once()
    # Force the scan to recreate the index row, even when incremental startup reused it.
    with kb.db.write() as db:
        db.execute("DELETE FROM materials WHERE id=?", (mid,))
    kb.rescan()
    assert (await kb_client.get(url)).json()["figures"][0]["diagram"] == result
    with kb.db.write() as db:
        db.execute("UPDATE card_diagrams SET digest='obsolete'")
    assert (await kb_client.get(url)).json()["figures"][0]["diagram"] is None
    deleted = await kb_client.delete(f"/kb/materials/{mid}")
    assert deleted.status_code == 200, deleted.text
    with kb.db.read() as db:
        assert db.execute("SELECT count(*) FROM card_diagrams").fetchone()[0] == 0
    assert (await kb_client.post(action, json=_body())).status_code == 404
    agent.assert_awaited_once()


async def test_unverified_labels_never_reach_the_response_or_cache(
    document: tuple[SourceService, str, str], kb_client: httpx.AsyncClient, monkeypatch: pytest.MonkeyPatch,
) -> None:
    _, _, url = document
    assert (await kb_client.post(url + "/fig-2-1/regions/0/diagram", json=_body())).status_code == 422
    from skaz.knowledge.agents.figure_diagram import DiagramAgentError

    agent = AsyncMock(side_effect=[
        FLOW.replace("Beta", "Elsewhere"), "", DiagramAgentError("Unavailable."), FLOW,
    ])
    monkeypatch.setattr("skaz.knowledge.agents.figure_diagram.redraw_diagram", agent)
    action = url + "/fig-2-1/diagram"
    for _ in range(3):
        rejected = await kb_client.post(action, json=_body())
        assert rejected.status_code == 200
        assert rejected.json()["mermaid"] is None and rejected.json()["reason"]
        assert "Elsewhere" not in rejected.text
        assert (await kb_client.get(url)).json()["figures"][0]["diagram"] is None
    assert (await kb_client.post(action, json=_body())).json()["matched"] == 2
    assert agent.await_count == 4


async def test_changed_card_during_redraw_discards_the_result(
    document: tuple[SourceService, str, str], kb_client: httpx.AsyncClient, monkeypatch: pytest.MonkeyPatch,
) -> None:
    sources, mid, url = document
    assert (await kb_client.post(url + "/fig-1-1/diagram", json=_body())).status_code == 404
    card = sources.kb.require().locate_material(mid) / ".skaz" / document_card.CARD_NAME

    async def change(*_args: object, **_kwargs: object) -> str:
        with card.open("ab") as file:
            file.write(b"changed")
        return FLOW

    monkeypatch.setattr("skaz.knowledge.agents.figure_diagram.redraw_diagram", change)
    assert (await kb_client.post(url + "/fig-2-1/diagram", json=_body())).status_code == 422
    with sources.kb.db.read() as db:
        assert db.execute("SELECT count(*) FROM card_diagrams").fetchone()[0] == 0


async def test_scan_uses_only_the_selected_picture_region(
    kb_app: FastAPI, kb_client: httpx.AsyncClient, tmp_path: Path, monkeypatch: pytest.MonkeyPatch,
) -> None:
    await connect(kb_client, kb_app.state.runtime)
    sources: SourceService = kb_app.state.runtime.kb_sources
    CHOICE.save(kb_app.state.runtime.kb_background_agents.settings)
    box = KbClipRect(x=0.25, y=0.25, w=0.5, h=0.5)
    monkeypatch.setattr(figures, "_layout", lambda _: [
        figures.KbPageRegion(kind="text", label=None, rect=box),
        figures.KbPageRegion(kind="picture", label=None, rect=box, diagram_candidate=True),
    ])
    # 1. Scan without OCR text stays source="page", rejecting text region redraw.
    monkeypatch.setattr(document_card, "_ocr", lambda _image: None)
    path = tmp_path / "scan.pdf"
    path.write_bytes(make_pdf([b"q 612 0 0 792 0 0 cm /Im1 Do Q\n"], image=True))
    mid = sources.add_file(path, INBOX_ID, to_wiki=False).material_id
    monkeypatch.setattr(document_card, "recognize_image", lambda _webp: "Alpha Beta")
    url = f"/kb/materials/{mid}/figures"
    prefix = url + "/fig-1-1"
    assert (await kb_client.post(prefix + "/diagram", json=_body())).status_code == 422
    assert (await kb_client.post(prefix + "/regions/0/diagram", json=_body())).status_code == 422
    assert (await kb_client.post(prefix + "/regions/4/diagram", json=_body())).status_code == 404
    agent = AsyncMock(return_value=FLOW)
    monkeypatch.setattr("skaz.knowledge.agents.figure_diagram.redraw_diagram", agent)
    result = await kb_client.post(prefix + "/regions/1/diagram", json=_body())
    assert result.status_code == 200 and result.json()["matched"] == 2
    [figure] = (await kb_client.get(url)).json()["figures"]
    assert figure["source"] == "page"
    assert figure["diagram"] is None and figure["regions"][0]["diagram"] is None
    assert figure["regions"][1]["diagram"] == result.json()
    agent.assert_awaited_once()

    # 2. Scan WITH OCR text emits only cropped picture (no full-page screenshot or text box).
    monkeypatch.setattr(document_card, "_ocr", lambda _image: "Alpha Beta")
    ocr_path = tmp_path / "scan_ocr.pdf"
    ocr_path.write_bytes(make_pdf([b"q 612 0 0 792 0 0 cm /Im1 Do Q\n\n"], image=True))
    ocr_mid = sources.add_file(ocr_path, INBOX_ID, to_wiki=False).material_id
    ocr_url = f"/kb/materials/{ocr_mid}/figures"
    [cropped] = (await kb_client.get(ocr_url)).json()["figures"]
    assert cropped["source"] == "raster"
    assert [r["kind"] for r in cropped["regions"]] == ["picture"]
    assert cropped["rect"]["y"] < box.y
    ocr_result = await kb_client.post(ocr_url + "/fig-1-1/diagram", json=_body())
    assert ocr_result.status_code == 200 and ocr_result.json()["matched"] == 2
    [after] = (await kb_client.get(ocr_url)).json()["figures"]
    assert after["diagram"] == ocr_result.json()
    assert agent.await_count == 2



async def test_variant_retry_and_reject_only_target(
    document: tuple[SourceService, str, str], kb_client: httpx.AsyncClient, monkeypatch: pytest.MonkeyPatch,
) -> None:
    _, _, url = document
    agent = AsyncMock(return_value=FLOW)
    monkeypatch.setattr("skaz.knowledge.agents.figure_diagram.redraw_diagram", agent)
    action = url + "/fig-2-1/diagram"
    one = (await kb_client.post(action, json=_body())).json()
    new = {**_body(), "orientation": "90x"}
    rotated = (await kb_client.post(action, json=new)).json()
    assert rotated["variant"] != one["variant"] and not rotated["edges_verified"]
    assert len((await kb_client.get(url)).json()["figures"][0]["diagrams"]) == 2
    assert (await kb_client.post(action, json=new)).json() == rotated
    assert agent.await_count == 2
    assert (await kb_client.post(action, json={**new, "retry": True})).json() == rotated
    assert agent.await_count == 3
    assert (await kb_client.delete(url + "/fig-2-1/diagrams/-1/" + rotated["variant"])).json()
    assert (await kb_client.get(url)).json()["figures"][0]["diagrams"] == [one]
    changed = {**_body(), "choice": {"engine": "opencode", "model": "other"}}
    assert (await kb_client.post(action, json=changed)).status_code == 409
    assert agent.await_count == 3


async def test_cancel_does_not_save_diagram(
    document: tuple[SourceService, str, str], kb_client: httpx.AsyncClient, monkeypatch: pytest.MonkeyPatch,
) -> None:
    _, _, url = document
    entered = asyncio.Event()

    async def wait(*_args: object, **_kwargs: object) -> str:
        entered.set()
        await asyncio.Event().wait()
        return FLOW

    monkeypatch.setattr("skaz.knowledge.agents.figure_diagram.redraw_diagram", wait)
    body = _body()
    job = asyncio.create_task(kb_client.post(url + "/fig-2-1/diagram", json=body))
    await asyncio.wait_for(entered.wait(), timeout=15)
    assert (await kb_client.delete(url + "/fig-2-1/requests/" + str(body["operation"]))).json()
    result = await asyncio.wait_for(job, timeout=5)
    assert result.json()["reason"] == "Redraw cancelled."
    assert not (await kb_client.get(url)).json()["figures"][0]["diagrams"]
