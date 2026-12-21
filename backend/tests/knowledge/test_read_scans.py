"""Text recognition adds guarded fragments only for pages that had none."""

from __future__ import annotations

from typing import Any

import httpx
import pytest
from PIL import Image

from skaz.knowledge.library.library import INBOX_ID
from skaz.knowledge.markdown.source import Origin
from skaz.knowledge.sources import document_card, recognition
from skaz.knowledge.sources.clips import KbClipRect
from skaz.knowledge.sources.intake import Original, prepare_pdf
from skaz.knowledge.sources.regions import KbTextRegion, KbTextRegions

from .pdf_fixtures import line, make_pdf

SCAN = b"q 612 0 0 792 0 0 cm /Im1 Do Q\n"


async def sample(kb_app: Any, pages: list[bytes], monkeypatch: pytest.MonkeyPatch) -> str:
    monkeypatch.setattr(document_card, "_ocr", lambda image: None)
    pdf = make_pdf(pages, image=True)
    prepared = prepare_pdf(
        pdf,
        origin=Origin(type="file", file_name="history.pdf"),
        fallback="History",
        original=Original("original.pdf", data=pdf),
    )
    saved = await kb_app.state.runtime.kb_sources.add_prepared(prepared, INBOX_ID, to_wiki=False)
    mid = saved.material_id
    assert isinstance(mid, str) and mid
    return mid


@pytest.mark.parametrize("mixed", [True, False])
async def test_recognize_missing_text(
    kb_app: Any, kb_client: httpx.AsyncClient, monkeypatch: pytest.MonkeyPatch, mixed: bool
) -> None:
    """[feature:reader.ocr] A new passage is indexed and old quote targets keep their segment IDs."""
    await kb_client.post("/kb/library", json={})
    material_id = await sample(
        kb_app, [SCAN, line("Already readable after the scan.", 716)] if mixed else [SCAN], monkeypatch
    )
    url = "/kb/materials/" + material_id
    before = (await kb_client.get(url)).json()
    assert before["status"] == ("ready" if mixed else "failed")
    calls = []

    def read(image: Image.Image, number: int) -> KbTextRegions:
        assert min(image.size) > 10
        calls.append(number)
        return KbTextRegions(
            engine="tesseract",
            regions=[
                KbTextRegion(
                    text=text,
                    page=number,
                    confidence=0.9,
                    rect=KbClipRect(x=0.1 + i * 0.35, y=0.1, w=0.3, h=0.1),
                )
                for i, text in enumerate(["Remember", "history."])
            ],
        )

    monkeypatch.setattr(recognition, "recognize", read)
    started = await kb_client.post(url + "/recognition-check")
    assert started.status_code == 202, started.text
    job = started.json()
    assert job["kind"] == "corrections" and job["material_id"] == material_id
    await kb_app.state.runtime.kb_wiki.jobs.wait(job["id"])
    done = (await kb_client.get("/kb/jobs/" + job["id"])).json()
    assert done["state"] == "done", done
    assert calls == [1]
    result = (await kb_client.get(url)).json()
    assert result["status"] == "ready" and not result["failure_reason"]
    assert result["fragments"][:-1] == before["fragments"]
    assert result["fragments"][-1]["page"] == 1 and result["fragments"][-1]["text"] == "Remember history."
    assert (await kb_client.post(url + "/recognition-check")).status_code == 422
    assert calls == [1]


async def test_empty_scan_leaves_input_intact(
    kb_app: Any, kb_client: httpx.AsyncClient, monkeypatch: pytest.MonkeyPatch
) -> None:
    await kb_client.post("/kb/library", json={})
    mid = await sample(kb_app, [SCAN], monkeypatch)
    url = "/kb/materials/" + mid
    before = (await kb_client.get(url)).json()
    monkeypatch.setattr(recognition, "recognize", lambda *_: KbTextRegions(engine="vision", regions=[]))
    started = await kb_client.post(url + "/recognition-check")
    assert started.status_code == 202, started.text
    job_id = started.json()["id"]
    await kb_app.state.runtime.kb_wiki.jobs.wait(job_id)
    done = (await kb_client.get("/kb/jobs/" + job_id)).json()
    assert done["state"] == "failed" and "No readable text" in done["error"]
    assert (await kb_client.get(url)).json() == before


async def test_retry_one_partial_page_keeps_existing_ids_and_refreshes_boxes(
    kb_app: Any,
    kb_client: httpx.AsyncClient,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from skaz.knowledge.sources import local_ocr, regions

    await kb_client.post("/kb/library", json={})
    old = local_ocr.Reading("tesseract", (local_ocr.Word("Visitors", (0, 0, 0.1, 0.1), 0.9, 1),), "language")
    monkeypatch.setattr(document_card, "_read_scan", lambda *_: (old.text, old))
    pdf = make_pdf([SCAN, SCAN], image=True)
    prepared = prepare_pdf(
        pdf,
        origin=Origin(type="file", file_name="mixed.pdf"),
        fallback="Scans",
        original=Original("original.pdf", data=pdf),
    )
    sources = kb_app.state.runtime.kb_sources
    saved = await sources.add_prepared(prepared, INBOX_ID, to_wiki=False)
    mid = saved.material_id
    url = "/kb/materials/" + mid
    before = (await kb_client.get(url)).json()
    assert before["origin"]["ocr_issues"] == {"1": "language", "2": "language"}
    calls = []

    def read(image: Image.Image, number: int) -> KbTextRegions:
        calls.append(number)
        return KbTextRegions(
            engine="tesseract",
            regions=[
                KbTextRegion(
                    text=value,
                    page=number,
                    confidence=0.99,
                    rect=KbClipRect(x=0.1, y=0.1 + i * 0.3, w=0.3, h=0.1),
                )
                for i, value in enumerate(("Visitors", "ВТ-4057"))
            ],
        )

    monkeypatch.setattr(recognition, "recognize", read)
    assert (await kb_client.post(url + "/recognition-check?page=3")).status_code == 422
    started = await kb_client.post(url + "/recognition-check?page=2")
    assert started.status_code == 202, started.text
    await kb_app.state.runtime.kb_wiki.jobs.wait(started.json()["id"])
    after = (await kb_client.get(url)).json()
    assert calls == [2]
    assert after["fragments"][:-1] == before["fragments"]
    assert after["fragments"][-1]["text"] == "ВТ-4057"
    assert after["origin"]["ocr_issues"] == {"1": "language"}
    assert [w.text for w in regions.text_regions(sources, mid, 2).regions] == ["Visitors", "ВТ-4057"]
    assert (await kb_client.post(url + "/recognition-check?page=2")).status_code == 422


async def test_cancel_local_retry_preserves_existing_pages(
    kb_app: Any,
    kb_client: httpx.AsyncClient,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    import asyncio
    import threading

    await kb_client.post("/kb/library", json={})
    mid = await sample(kb_app, [SCAN, line("previous citation", 300)], monkeypatch)
    url = "/kb/materials/" + mid
    before = (await kb_client.get(url)).json()
    reading = threading.Event()
    release = threading.Event()

    def blocked(*_: Any) -> KbTextRegions:
        reading.set()
        assert release.wait(timeout=8)
        return KbTextRegions(engine="vision", regions=[])

    monkeypatch.setattr(recognition, "recognize", blocked)
    job = (await kb_client.post(url + "/recognition-check")).json()["id"]
    try:
        assert await asyncio.to_thread(reading.wait, 8)
        cancel = f"/recognition-check/{job}/cancel"
        assert (await kb_client.post(url + "-other" + cancel)).status_code == 409
        request = asyncio.create_task(kb_client.post(url + cancel))
        await asyncio.sleep(0.1)
    finally:
        release.set()
    response = await request
    assert response.status_code == 200, response.text
    assert response.json()["state"] == "interrupted"
    assert (await kb_client.get(url)).json() == before
