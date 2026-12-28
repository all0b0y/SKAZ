from pathlib import Path

import httpx
import pytest
from fastapi import FastAPI
from PIL import Image, ImageDraw

from skaz.knowledge.library.library import INBOX_ID
from skaz.knowledge.sources import figures
from skaz.knowledge.sources.drawing import read_chart
from skaz.knowledge.sources.regions import KbTextRegion, KbTextRegions, rect
from tests.knowledge.chat_support import connect
from tests.knowledge.pdf_fixtures import line, make_pdf


async def test_vector_figure(
    kb_app: FastAPI, kb_client: httpx.AsyncClient, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """[feature:media.figures] Fit tick labels on an actual imported PDF without the scan detector."""
    await connect(kb_client, kb_app.state.runtime)
    path = tmp_path / "plot.pdf"
    axes = b"100 500 m 100 300 l 300 300 l S\n"
    for n in range(3):
        step = n * 100
        axes += f"{100 + step} 300 m {100 + step} 296 l S\n".encode()
        axes += f"100 {300 + step} m 96 {300 + step} l S\n".encode()
        axes += line(str(n), 282, x=97 + step) + line(str(n * 10), 296 + step, x=82 if n == 0 else 75)
    trace = b"100 350 m 200 450 l 300 400 l S\n"
    path.write_bytes(
        make_pdf([line("A page of plain text.", 600), axes + trace + line("Figure 1. The test.", 255)])
    )
    material = kb_app.state.runtime.kb_sources.add_file(path, INBOX_ID)
    path.unlink()
    monkeypatch.setattr(figures, "_model", lambda: pytest.fail("layout on vector page"))
    url = f"/kb/materials/{material.material_id}"
    result = await kb_client.get(url + "/figures")
    assert result.status_code == 200, result.text
    (figure,) = result.json()["figures"]
    assert figure["page"] == 2 and figure["source"] == "vector"
    assert figure["data"] is not None
    data = figure["data"]
    assert data["check"]["passed"] and data["check"]["unit"] == "pt"
    assert [(p["x"], p["y"]) for p in data["series"][0]["points"]] == [(0, 5), (1, 15), (2, 10)]
    assert (await kb_client.post(url + "/figures/fig-2-1/read")).json() == figure
    text = (await kb_client.get(url + "/text-regions?page=1")).json()
    assert text["engine"] == "pdf" and text["regions"][0]["text"] == "A page of plain text."


@pytest.mark.parametrize(("unit", "passed"), [("px", True), ("pt", False)])
def test_independent_overlay_thresholds(unit: str, passed: bool) -> None:
    labels = [((x - 2, 210, x + 2, 214), str(i)) for i, x in enumerate([20, 122, 220])]
    labels += [((1, y - 2, 10, y + 2), str(i)) for i, y in enumerate([200, 110, 20])]
    data = read_chart((0, 0, 240, 240), labels, [[(20, 50), (120, 110), (220, 60)]], unit)
    assert data and data.check.passed is passed
    assert 0.5 < data.check.max_offset < 2
    assert data.check.marks == 3


async def test_scan_layout(kb_app: FastAPI, kb_client: httpx.AsyncClient, tmp_path: Path) -> None:
    await connect(kb_client, kb_app.state.runtime)
    path = tmp_path / "scan.pdf"
    path.write_bytes(make_pdf([b"q 612 0 0 792 0 0 cm /Im1 Do Q\n"], image=True))
    material = kb_app.state.runtime.kb_sources.add_file(path, INBOX_ID)
    result = await kb_client.get(f"/kb/materials/{material.material_id}/figures")
    (item,) = result.json()["figures"]
    assert item["source"] == "page" and item["data"] is None
    assert item["rect"] == {"x": 0, "y": 0, "w": 1, "h": 1}
    assert figures._model.cache_info().currsize == 1


def test_raster_bars_with_separate_numeric_recognition(monkeypatch: pytest.MonkeyPatch) -> None:
    """[feature:media.figures] Measure actual pixels, using OCR only to locate the tick labels."""
    scan = Image.new("RGB", (680, 500), "white")
    draw = ImageDraw.Draw(scan)
    words = []
    for i, value in enumerate([20, 15, 26, 10]):
        cx, cy = 160 + 140 * i, 410 - 120 * i
        draw.rectangle((cx - 30, 410 - 12 * value, cx + 30, 409), fill="#616eb0")
        for x, y, number in [(cx - 1, 435, 2010 + i), (80, cy, 10 * i)]:
            box = rect((x - 10) / 680, (y - 8) / 500, 20 / 680, 16 / 500)
            assert box
            words.append(KbTextRegion(rect=box, text=str(number), page=1, confidence=0.99))

    def ticks(image: Image.Image, page: int, *, numbers: bool) -> KbTextRegions:
        assert numbers and image.getpixel((320, 600)) == (255, 255, 255)
        return KbTextRegions(engine="tesseract", regions=words)

    monkeypatch.setattr(figures, "recognize", ticks)
    data = figures._raster_data(scan, 1)
    assert data and data.chart == "bar" and data.check.passed and data.check.unit == "px"
    assert data.check.max_offset == pytest.approx(1)
    assert [p.x for p in data.series[0].points] == [2010, 2011, 2012, 2013]
    assert [p.y for p in data.series[0].points] == [20, 15, 26, 10]
    assert all(p.error and p.how == "measured" for p in data.series[0].points)
