"""Selective image text on a PDF containing both scans and real text."""

from pathlib import Path

import httpx
import pytest
from fastapi import FastAPI
from PIL import Image

from skaz.knowledge.library.library import INBOX_ID
from skaz.knowledge.sources import regions
from skaz.knowledge.sources.clips import KbClipRect
from skaz.knowledge.sources.reader import ReaderInvalid

from .pdf_fixtures import line, make_pdf


@pytest.mark.parametrize("available", [True, False])
async def test_picture_and_caption(
    kb_app: FastAPI,
    kb_client: httpx.AsyncClient,
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    available: bool,
) -> None:
    """[feature:media.area] Preserve native text and add just the words in the picture."""
    await kb_client.post("/kb/library", json={})
    path = tmp_path / "caption.pdf"
    path.write_bytes(
        make_pdf(
            [
                line("Only digital text here.", 710),
                b"q 300 0 0 300 40 340 cm /Im1 Do Q\n"
                + line("Printed label", 540)
                + line("A caption below the picture.", 270),
            ],
            image=True,
        )
    )
    saved = kb_app.state.runtime.kb_sources.add_file(path, INBOX_ID)
    url = f"/kb/materials/{saved.material_id}/text-regions"
    path.unlink()
    calls = []

    def read(image: Image.Image, page: int) -> regions.KbTextRegions:
        calls.append(page)
        assert image.width < image.height
        if not available:
            raise ReaderInvalid("No local text recognition.")
        return regions.KbTextRegions(
            engine="tesseract",
            regions=[
                regions.KbTextRegion(
                    text=text, page=page, confidence=0.91, rect=KbClipRect(x=x, y=y, w=0.04, h=0.01)
                )
                for text, x, y in [("Scanned", 0.23, 0.38), ("Printed", 0.13, 0.306), ("Outside", 0.83, 0.38)]
            ],
        )

    monkeypatch.setattr(regions, "recognize", read)
    result = await kb_client.get(url)
    assert result.status_code == 200, result.text
    assert calls == [2]
    data = result.json()
    assert data["engine"] == ("tesseract" if available else "pdf")
    words = [r["text"] for r in data["regions"]]
    assert words == ["Only digital text here.", "Printed label", "A caption below the picture."] + (
        ["Scanned"] if available else []
    )
    if available:
        word = data["regions"][-1]
        assert word["page"] == 2 and word["confidence"] == 0.91 and word["rect"]["x"] == 0.23
