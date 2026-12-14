from __future__ import annotations

import base64
import io
from pathlib import Path
from typing import Any
from zipfile import ZipFile

import httpx
from PIL import Image

from skaz.knowledge.library.library import INBOX_ID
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
