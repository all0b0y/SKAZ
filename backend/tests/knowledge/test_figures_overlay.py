"""Independently compare the marks captured from PDF paths and scans with the table."""

from pathlib import Path

import httpx
import pytest
from fastapi import FastAPI
from PIL import Image, ImageDraw

from skaz.knowledge.library.library import INBOX_ID
from skaz.knowledge.sources import drawing, figures
from skaz.knowledge.sources.drawing import Label, Stroke, read_chart
from skaz.knowledge.sources.regions import KbTextRegion, KbTextRegions, rect

from .chat_support import connect
from .pdf_fixtures import line, make_pdf

BOUNDS = (0, 0, 250, 250)
LABELS: list[Label] = [((x - 4, 220, x + 4, 230), str(i)) for i, x in enumerate((30, 130, 230))]
LABELS += [((2, y - 4, 12, y + 4), str(i)) for i, y in enumerate((210, 110, 10))]


def bar(x: float, top: float, bottom: float = 210) -> Stroke:
    return [(x - 10, top), (x + 10, top), (x + 10, bottom), (x - 10, bottom)]


@pytest.mark.parametrize(("deviation", "passes"), [(0.5, True), (0.51, False)])
def test_a_bar_must_reach_its_drawn_baseline(deviation: float, passes: bool) -> None:
    """The table only stores the bar top. The overlay must check its other end too."""
    data = read_chart(BOUNDS, LABELS, [bar(30, 100), bar(130, 90, 210 - deviation)], "pt")
    assert data and data.check.passed is passes
    assert data.check.max_offset == pytest.approx(deviation)


def test_an_unrecognised_mark_keeps_the_whole_vector_chart_a_draft() -> None:
    # The last rectangle ends too far from the axis to be extracted as a bar.
    data = read_chart(BOUNDS, LABELS, [bar(30, 60), bar(130, 90), bar(230, 40, 205)], "pt")
    assert data and not data.check.passed


def test_a_numeric_label_inside_a_vector_bar_is_independent_evidence() -> None:
    marks = [bar(30, 110), bar(130, 90)]
    exact = read_chart(BOUNDS, [*LABELS, ((27, 120, 33, 130), "1")], marks, "pt")
    assert exact and exact.check.passed and exact.series[0].points[0].how == "printed"
    wrong = read_chart(BOUNDS, [*LABELS, ((27, 120, 33, 130), "1.25")], marks, "pt")
    assert wrong and not wrong.check.passed and wrong.check.max_offset == pytest.approx(25)


def test_joined_paths_keep_all_their_original_segments() -> None:
    lines: list[Stroke] = [[(30, 50), (130, 150)], [(130, 150), (230, 90)]]
    data = read_chart(BOUNDS, LABELS, lines, "pt")
    assert data and data.check.passed and data.check.marks == 3
    assert list(map(len, lines)) == [2, 2]
    # A segment with decreasing x is not selected by the line reader.
    changed = read_chart(BOUNDS, LABELS, [*lines, [(230, 90), (205, 80)]], "pt")
    assert changed and not changed.check.passed


def _tick_ocr(image: Image.Image, page: int, *, numbers: bool) -> KbTextRegions:
    words = []
    for (x, y, r, b), number in LABELS:
        box = rect(x / 250, y / 250, (r - x) / 250, (b - y) / 250)
        assert box
        words.append(KbTextRegion(rect=box, text=number, page=page, confidence=0.99))
    return KbTextRegions(engine="tesseract", regions=words)


def test_separate_traces_do_not_validate_an_empty_midpoint(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(figures, "recognize", _tick_ocr)
    scan = Image.new("RGB", (250, 250), "white")
    pen = ImageDraw.Draw(scan)
    pen.line((30, 110, 230, 50), fill="#616eb0")
    plain = figures._raster_data(scan, 1)
    assert plain and plain.check.passed and plain.chart == "line"
    pen.line((30, 120, 230, 60), fill="#616eb0")
    ambiguous = figures._raster_data(scan, 1)
    assert ambiguous and not ambiguous.check.passed


def test_raster_verification_catches_a_gap_inside_a_bar(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(figures, "recognize", _tick_ocr)
    scan = Image.new("RGB", (250, 250), "white")
    pen = ImageDraw.Draw(scan)
    for x in (30, 130, 230):
        pen.rectangle((x - 10, 60, x + 10, 209), fill="#616eb0")
    plain = figures._raster_data(scan, 1)
    assert plain and plain.check.passed and plain.chart == "bar"
    pen.rectangle((120, 110, 140, 140), fill="white")
    broken = figures._raster_data(scan, 1)
    assert broken and not broken.check.passed


def test_grey_bars_are_counted_alongside_coloured_ones(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(figures, "recognize", _tick_ocr)
    scan = Image.new("RGB", (250, 250), "white")
    pen = ImageDraw.Draw(scan)
    for x, top, colour in [(30, 60, "#616eb0"), (130, 110, "#aaa"), (230, 85, "#616eb0")]:
        pen.rectangle((x - 10, top, x + 10, 209), fill=colour)
    data = figures._raster_data(scan, 1)
    assert data and data.check.passed and data.check.marks == 3
    assert [(p.x, p.y) for p in data.series[0].points] == [(0, 1.5), (1, 1.0), (2, 1.25)]


async def test_old_vector_tables_cannot_reuse_a_passed_check(
    kb_app: FastAPI, kb_client: httpx.AsyncClient, tmp_path: Path, monkeypatch: pytest.MonkeyPatch,
) -> None:
    await connect(kb_client, kb_app.state.runtime)
    path = tmp_path / "plot.pdf"
    axes = b"100 500 m 100 300 l 300 300 l S\n"
    for n in range(3):
        step = 100 * n
        axes += f"{100 + step} 300 m {100 + step} 296 l S\n".encode()
        axes += f"100 {300 + step} m 96 {300 + step} l S\n".encode()
        axes += line(str(n), 282, x=97 + step) + line(str(n * 10), 296 + step, x=82 if n == 0 else 75)
    trace = b"100 350 m 200 450 l 300 400 l S\n"
    curve = b"100 360 m 150 470 220 390 300 410 c S\n"
    path.write_bytes(make_pdf([axes + trace, axes + trace + curve]))
    with monkeypatch.context() as old:
        old.setattr(drawing, "OVERLAY_VERSION", "previous")
        material = kb_app.state.runtime.kb_sources.add_file(path, INBOX_ID)
    url = f"/kb/materials/{material.material_id}/figures"
    result = await kb_client.get(url)
    legacy, incomplete = result.json()["figures"]
    assert legacy["data"]["series"][0]["points"]
    assert not legacy["data"]["check"]["passed"] and legacy["data"]["check"]["marks"] == 0
    assert (await kb_client.post(url + "/fig-1-1/read")).json() == legacy
    assert incomplete["data"] is None  # an unread Bézier path prevents a partial reconstruction
