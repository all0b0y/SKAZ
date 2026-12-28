"""Local OCR must not confuse a successful process with a trustworthy transcription."""

from __future__ import annotations

import shutil
import subprocess
import sys
from typing import Any

import pytest
from PIL import Image, ImageDraw

from skaz.knowledge.sources import document_card, regions

from .pdf_fixtures import make_pdf

FAILED_LANGUAGE = b"Failed loading language 'rus'\n"
HEADER = "level\tpage_num\tblock_num\tpar_num\tline_num\tword_num\tleft\ttop\twidth\theight\tconf\ttext\n"


def _tsv(words: list[tuple[int, int, str]]) -> bytes:
    return (
        HEADER
        + "".join(
            f"5\t1\t1\t1\t{n}\t{i}\t{10 * i}\t{12 * n}\t8\t8\t{score}\t{text}\n"
            for i, (n, score, text) in enumerate(words, 1)
        )
    ).encode()


def picture() -> Image.Image:
    image = Image.new("RGB", (120, 80), "white")
    ImageDraw.Draw(image).text((5, 5), "A123", fill="black")
    return image


def test_missing_language_keeps_english_and_rejects_uncertain_line(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(sys, "platform", "linux")
    monkeypatch.setattr(shutil, "which", lambda _: "/usr/bin/tesseract")
    words = [(1, 92, "Visitors"), (1, 98, "85203"), (2, 21, "Pe3sepBHaa"), (2, 98, "BT-4057")]
    monkeypatch.setattr(
        subprocess, "run", lambda *a, **kw: subprocess.CompletedProcess([], 0, _tsv(words), FAILED_LANGUAGE)
    )
    assert document_card._ocr(picture()) == "Visitors 85203"
    result = regions.recognize(picture(), 4)
    assert [r.text for r in result.regions] == ["Visitors", "85203"]
    assert result.issue == "language"


def test_vision_timeout_budget_and_ocr_issue_on_card(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(sys, "platform", "darwin")
    monkeypatch.setattr(shutil, "which", lambda _: "/usr/bin/tesseract")
    calls = []

    def run(cmd: list[str], **kwargs: Any) -> subprocess.CompletedProcess[bytes]:
        if cmd[0].endswith("osascript"):
            calls.append(kwargs["timeout"])
            raise subprocess.TimeoutExpired(cmd, 5)
        return subprocess.CompletedProcess(
            cmd, 0, _tsv([(1, 20, "TeKCTOBoro"), (1, 90, "BT-4057")]), FAILED_LANGUAGE
        )

    monkeypatch.setattr(subprocess, "run", run)
    monkeypatch.setattr(document_card, "_bitmap", lambda _: picture())
    data = make_pdf([b"q 612 0 0 792 0 0 cm /Im1 Do Q\n"] * 4, image=True)
    extracted, card = document_card.build_card(data, "Scans")
    assert not extracted.paragraphs and b"BT-4057" not in card
    assert len(calls) == 1 and calls[0] <= 6
    assert len(extracted.ocr_issues) == 4


def test_vision_word_geometry_preserves_lines_and_rotated_retry_order() -> None:
    from skaz.knowledge.sources import local_ocr, recognition

    words = local_ocr._vision('["Резерв",0.5,0.2,0.1,0.07,0.9,0]\n["ВТ-4057",0.5,0.5,0.1,0.16,0.9,0]', False)
    boxes = regions.as_regions(words, 6)
    assert all(word.engine == "vision" for word in boxes.regions)
    assert boxes.regions[0].rect != boxes.regions[1].rect
    assert recognition._lines(boxes) == "Резерв ВТ-4057"


def test_scan_budget_caps_local_concurrency_and_time(monkeypatch: pytest.MonkeyPatch) -> None:
    from skaz.knowledge.sources import local_ocr

    monkeypatch.setattr(sys, "platform", "linux")
    monkeypatch.setattr(shutil, "which", lambda _: "/usr/bin/tesseract")
    calls = []

    def run(cmd: list[str], **kwargs: Any) -> subprocess.CompletedProcess[bytes]:
        assert kwargs["env"]["OMP_THREAD_LIMIT"] == "1"
        calls.append(kwargs["timeout"])
        return subprocess.CompletedProcess(cmd, 0, _tsv([(1, 99, "Visitors")]), b"")

    monkeypatch.setattr(subprocess, "run", run)
    budget = local_ocr.Budget()
    assert document_card._read_scan(picture(), budget)[0] == "Visitors"
    assert 5 < calls[0] <= 15
    budget.remaining = 0
    unavailable = document_card._read_scan(picture(), budget)[1]
    assert unavailable is not None and unavailable.issue == "timeout"
    assert len(calls) == 1
