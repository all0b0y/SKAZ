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
    return saved.material_id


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
