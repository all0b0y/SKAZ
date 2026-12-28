"""Publication dates are part of intake, before a library or Explore screen is read."""

from __future__ import annotations

from datetime import UTC, date, datetime
from io import BytesIO
from pathlib import Path
from unittest.mock import AsyncMock
from zipfile import ZipFile

import httpx
import pytest
from fastapi import FastAPI
from pypdf import PdfWriter

from skaz.knowledge.freshness.dates import parse_partial_date, publication_bounds
from skaz.knowledge.freshness.store import FreshnessStore
from skaz.knowledge.library.library import INBOX_ID
from skaz.knowledge.markdown.source import Origin
from skaz.knowledge.science.store import ScienceStore
from skaz.knowledge.service import KnowledgeService
from skaz.knowledge.sources.intake import Original, prepare_html
from skaz.knowledge.sources.service import SourceService
from tests.knowledge.pdf_fixtures import line, make_pdf


@pytest.mark.parametrize("dc_date, expected, guess", [
    ("2017-05", (2017, 5, None), False),
    (None, (2019, 3, date(2019, 3, 4)), True),
])
def test_pdf_dates_survive_conversion_to_a_reading_card(
    ready: KnowledgeService, tmp_path: Path, dc_date: str | None,
    expected: tuple[int, int, date | None], guess: bool,
) -> None:
    pdf = make_pdf([line("A document with a publication date in metadata.", 700)])
    writer = PdfWriter(clone_from=BytesIO(pdf))
    writer.add_metadata({"/CreationDate": "D:20190304153000Z"})
    if dc_date:
        writer.xmp_metadata = f"""<x:xmpmeta xmlns:x="adobe:ns:meta/">
          <rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#">
          <rdf:Description rdf:about="" xmlns:dc="http://purl.org/dc/elements/1.1/">
          <dc:date><rdf:Seq><rdf:li>{dc_date}</rdf:li></rdf:Seq></dc:date>
          </rdf:Description></rdf:RDF></x:xmpmeta>""".encode()
    path = tmp_path / "paper.pdf"
    writer.write(path)
    added = SourceService(ready).add_file(path, INBOX_ID)
    pub = FreshnessStore(ready.db).get_publication(added.material_id)
    assert pub and (pub.year, pub.month, pub.date) == expected
    assert pub.origin == "file" and pub.guess is guess and pub.checked_at


def test_docx_dc_date_without_a_title(ready: KnowledgeService, tmp_path: Path) -> None:
    path = tmp_path / "note.docx"
    with ZipFile(path, "w") as doc:
        doc.writestr("[Content_Types].xml", "<Types/>")
        doc.writestr("docProps/core.xml", '<core xmlns:dc="http://purl.org/dc/elements/1.1/">'
                     "<dc:date>2021</dc:date></core>")
        doc.writestr("word/document.xml", '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">'
                     "<w:body><w:p><w:r><w:t>Text from 2010.</w:t></w:r></w:p></w:body></w:document>")
    added = SourceService(ready).add_file(path, INBOX_ID)
    pub = FreshnessStore(ready.db).get_publication(added.material_id)
    assert pub and pub.year == 2021 and pub.origin == "file" and not pub.guess


def test_text_years_are_guesses_and_a_missing_date_stays_missing(ready: KnowledgeService) -> None:
    source = SourceService(ready)
    store = FreshnessStore(ready.db)
    material = source.add_text("The first report appeared in 2011. A revision followed in 2014.", INBOX_ID)
    pub = store.get_publication(material.material_id)
    assert pub and pub.origin == "text" and pub.guess and pub.checked_at
    assert publication_bounds(pub) == (date(2011, 1, 1), date(2014, 12, 31))
    material = source.add_text("No year here. See https://example.org/2022/results", INBOX_ID)
    missing = store.get_publication(material.material_id)
    assert missing and missing.checked_at and missing.precision == "unknown" and not missing.guess


@pytest.mark.parametrize("head", [
    '<meta name="citation_publication_date" content="2020/02/29">',
    '<meta property="article:published_time" content="2020-02-29T09:00:00Z">',
    '<script type="application/ld+json">{"@type":"Article","datePublished":"2020-02-29"}</script>',
])
async def test_page_date_is_saved_before_returning_from_import(ready: KnowledgeService, head: str) -> None:
    html = f"<html><head>{head}</head><body><article><p>History since 2001.</p></article></body></html>"
    prepared = prepare_html(html, origin=Origin(type="url", url="https://example.org/article"),
                            fallback="Article", original=Original("original.html", data=html.encode()))
    added = await SourceService(ready).add_prepared(prepared, INBOX_ID, to_wiki=False)
    pub = FreshnessStore(ready.db).get_publication(added.material_id)
    assert pub and pub.date == date(2020, 2, 29) and pub.origin == "page" and not pub.guess


async def test_catalogue_at_intake_needs_consent_and_a_science_identifier(
    kb_app: FastAPI, kb_client: httpx.AsyncClient, monkeypatch: pytest.MonkeyPatch,
) -> None:
    await kb_client.post("/kb/library", json={})
    runtime = kb_app.state.runtime
    kb = runtime.kb
    lookup = AsyncMock(return_value=parse_partial_date("2013", origin="crossref"))
    monkeypatch.setattr(runtime.kb_science, "publication", lookup)

    async def add(text: str) -> str:
        response = await kb_client.post("/kb/materials/text", json={
            "text": text, "folder_id": INBOX_ID, "to_wiki": False,
        })
        response.raise_for_status()
        return str(response.json()["material"]["id"])

    store = FreshnessStore(kb.db)
    pending = store.get_publication(await add("Study DOI 10.1234/paper-a"))
    assert pending and pending.precision == "unknown" and pending.checked_at is None
    ScienceStore(kb.db, kb.settings).set_enabled(True, datetime.now(UTC))
    await add("A paper without a permanent identifier.")
    lookup.assert_not_awaited()
    pub = store.get_publication(await add("Study DOI 10.1234/paper-b"))
    assert pub and pub.year == 2013 and pub.origin == "crossref" and pub.checked_at
    lookup.assert_awaited_once()
    assert lookup.await_args and lookup.await_args.args[0].doi == "10.1234/paper-b"
    other = store.get_publication(await add("See arXiv:2012.01234 for the calculation."))
    assert other and other.year == 2013 and lookup.await_count == 2
    assert lookup.await_args and lookup.await_args.args[0].arxiv_id == "2012.01234"
