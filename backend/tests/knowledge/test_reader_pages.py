from __future__ import annotations

import base64
import io
from pathlib import Path
from typing import Any
from zipfile import ZipFile

import httpx
import pytest
from PIL import Image

from skaz.knowledge.library.library import INBOX_ID
from skaz.knowledge.markdown.source import FragmentInput
from skaz.knowledge.sources import document_card
from skaz.knowledge.sources.slide_notes import pptx_notes
from tests.knowledge.pdf_fixtures import line, make_pdf


async def test_page_image(kb_app: Any, kb_client: httpx.AsyncClient, tmp_path: Path) -> None:
    """[feature:reader.view] Load a real page at thumbnail size and verify bounds."""
    await kb_client.post("/kb/library", json={})
    pdf = tmp_path / "handout.pdf"
    pdf.write_bytes(make_pdf([line("Introduction", 600), line("Test yourself", 400)]))
    sources = kb_app.state.runtime.kb_sources
    mid = sources.add_file(pdf, INBOX_ID).material_id
    base = f"/kb/materials/{mid}"
    result = await kb_client.get(f"{base}/pages/2?width=250")
    assert result.status_code == 200
    view = result.json()
    assert view["page"] == 2 and view["width"] == 250
    with Image.open(io.BytesIO(base64.b64decode(view["image"].split(",")[1]))) as image:
        assert image.size == (view["width"], view["height"])
    assert (await kb_client.get(f"{base}/pages/0")).status_code == 422
    assert (await kb_client.get(f"{base}/pages/3")).status_code in (404, 422)
    assert (await kb_client.get(f"{base}/slides")).status_code == 404


async def test_pdf_passage_checks_the_whole_cited_page_only(
    kb_app: Any, kb_client: httpx.AsyncClient,
) -> None:
    await kb_client.post("/kb/library", json={})
    kb = kb_app.state.runtime.kb
    # An average of exactly fourteen letters is fine, punctuation and digits do not count.
    normal = [FragmentInput(text="abcdefghijklmn! 123", page=1) for _ in range(8)]
    # Only the first five words of page 2 raise its average above 14. They fall outside
    # the final citation window, but must still count toward the page's reading quality.
    glued = [FragmentInput(text="twinabsencesarereal", page=2) for _ in range(5)]
    tail = [FragmentInput(text="abcdefghijklmn", page=2) for _ in range(200)]
    saved = kb.create_material(INBOX_ID, "Notes", "book", [*normal, *glued, *tail])
    path = f"/kb/materials/{saved.manifest.id}/passage"
    first = (await kb_client.get(path, params={"seg": 8})).json()
    assert not first["poorly_read"] and not first["illustrated"]
    assert [f["seg"] for f in first["fragments"]] == list(range(1, 9))
    last = (await kb_client.get(path, params={"seg": 213})).json()
    assert last["poorly_read"]
    assert [f["seg"] for f in last["fragments"]] == list(range(14, 214))


async def test_read_again_uses_the_verified_page_without_overwriting_a_citation(
    kb_app: Any, kb_client: httpx.AsyncClient, tmp_path: Path, monkeypatch: pytest.MonkeyPatch,
) -> None:
    await kb_client.post("/kb/library", json={})
    pdf = tmp_path / "handout.pdf"
    pdf.write_bytes(make_pdf([line("Introduction", 600), line("twinabsencesarereal", 400)]))
    mid = kb_app.state.runtime.kb_sources.add_file(pdf, INBOX_ID).material_id
    base = f"/kb/materials/{mid}"
    original = (await kb_client.get(f"{base}/passage?seg=2")).json()
    assert original["poorly_read"] and original["illustrated"]

    def local_ocr(image: Image.Image) -> str:
        assert image.width > 0 and image.height > 0
        return "twin absences are real"

    monkeypatch.setattr(document_card, "_ocr", local_ocr)
    result = await kb_client.post(f"{base}/pages/2/read")
    assert result.status_code == 200
    assert result.json() == {"page": 2, "text": "twin absences are real", "poorly_read": False}
    assert (await kb_client.get(f"{base}/passage?seg=2")).json() == original
    assert (await kb_client.post(f"{base}/pages/0/read")).status_code == 422
    assert (await kb_client.post(f"{base}/pages/3/read")).status_code in (404, 422)
    monkeypatch.setattr(document_card, "_ocr", lambda _: "twinabsencesarereal")
    assert (await kb_client.post(f"{base}/pages/2/read")).json()["poorly_read"]
    monkeypatch.setattr(document_card, "_ocr", lambda _: None)
    assert (await kb_client.post(f"{base}/pages/2/read")).status_code == 422


def test_presentation_notes_follow_slide_order() -> None:
    """[feature:media.slides] The slide index, display number and notes index need not match."""
    data = io.BytesIO()
    with ZipFile(data, "w") as z:
        z.writestr("ppt/presentation.xml", '<doc xmlns:r="r"><sldId r:id="s"/></doc>')
        z.writestr("ppt/_rels/presentation.xml.rels",
                   '<r><rel Id="s" Type="x/slide" Target="slides/slide2.xml"/></r>')
        z.writestr("ppt/slides/slide2.xml", "<slide/>")
        z.writestr("ppt/slides/_rels/slide2.xml.rels",
                   '<r><rel Id="n" Type="x/notesSlide" Target="../notesSlides/notesSlide3.xml"/></r>')
        z.writestr("ppt/notesSlides/notesSlide3.xml",
                   '<notes><sp><ph type="body"/><p><t>Ask </t><t>why</t></p></sp>'
                   '<sp><ph type="sldNum"/><p><t>2</t></p></sp></notes>')
    assert pptx_notes(data.getvalue()) == ["Ask why"]
