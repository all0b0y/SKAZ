"""One local OCR policy for scanned cards, imported images and selected areas."""

from __future__ import annotations

import csv
import io
import json
import math
import os
import re
import shutil
import subprocess
import sys
import tempfile
import time
from collections.abc import Callable
from contextvars import ContextVar
from dataclasses import dataclass, field
from pathlib import Path
from typing import Literal

from PIL import Image

WindowsWord = tuple[str, float, float, float, float, int]
Engine = Literal["vision", "tesseract", "windows"]
Box = tuple[float, float, float, float]
PAGE_SECONDS = 20.0
TESSERACT_SECONDS = 15.0
DOCUMENT_SECONDS = 90.0
VISION_SECONDS = 5.0


@dataclass(frozen=True)
class Word:
    text: str
    box: Box
    confidence: float | None
    line: int


@dataclass(frozen=True)
class Reading:
    engine: Engine
    words: tuple[Word, ...] = ()
    issue: str | None = None

    @property
    def text(self) -> str:
        lines: dict[int, str] = {}
        for w in self.words:
            lines[w.line] = (lines.get(w.line, "") + " " + w.text).strip()
        return "\n".join(lines.values())


@dataclass
class Budget:
    remaining: float = DOCUMENT_SECONDS
    unavailable: set[str] = field(default_factory=set)
    last: Reading | None = None


current_budget: ContextVar[Budget | None] = ContextVar("ocr_limits", default=None)


def _word(
    text: str, x: float, y: float, w: float, h: float, score: float | None, line: int, turn: int = 0
) -> Word:
    if not all(map(math.isfinite, (x, y, w, h))) or w <= 0 or h <= 0:
        raise ValueError("Bad OCR bounds")
    if score is not None and not 0 <= score <= 1:
        raise ValueError("Bad OCR confidence")
    # Rotate a box from the OCR orientation back to the unchanged source.
    for _ in range(turn):
        x, y, w, h = 1 - y - h, x, h, w
    return Word(text, (x, y, w, h), score, line)


def _tsv(output: str, width: int, height: int, *, missing: bool, numbers: bool, turn: int) -> Reading:
    if output.strip() and not output.startswith("level\t"):
        # Some Tesseract installations ignore the TSV output setting.
        if missing:
            return Reading("tesseract", issue="language")
        return Reading(
            "tesseract",
            tuple(
                Word(line, (0, 0, 1, 1), None, i)
                for i, line in enumerate(output.strip().splitlines())
                if line.strip()
            ),
        )
    lines: dict[tuple[str, ...], list[Word]] = {}
    for row in csv.DictReader(io.StringIO(output), delimiter="\t", quoting=csv.QUOTE_NONE):
        if row["level"] != "5" or not (word := row["text"].strip()):
            continue
        key = tuple(row[k] for k in ("block_num", "par_num", "line_num"))
        batch = lines.setdefault(key, [])
        batch.append(
            _word(
                word,
                float(row["left"]) / width,
                float(row["top"]) / height,
                float(row["width"]) / width,
                float(row["height"]) / height,
                float(row["conf"]) / 100,
                len(lines),
                turn,
            )
        )
    words = []
    issue = None
    for batch in lines.values():
        scores = [word.confidence or 0.0 for word in batch]
        text = " ".join(word.text for word in batch)
        if not numbers and not any(c.isalnum() for c in text):
            # A stray punctuation mark is a common output for vertical text.
            continue
        weak = min(scores) < (0.55 if missing else 0.30) or sum(scores) / len(scores) < (
            0.84 if missing else 0.65
        )
        # A high score for the digits does not establish the script of an adjacent code.
        uncertain_code = bool(re.search(r"\b[A-Za-z]{1,4}[-‐‑]\d{2,}", text)) and missing
        mixed_word = bool(re.search("[а-яё][a-z]|[a-z][а-яё]", text, re.I))
        if not numbers and (weak or uncertain_code or mixed_word):
            issue = "language" if missing else "low_confidence"
            continue
        words.extend(batch)
    if not words and not numbers:
        issue = "language" if missing else "low_confidence"
    return Reading("tesseract", tuple(words), issue)


def _vision(output: str, numbers: bool) -> Reading:
    words = []
    issue = None
    for i, line in enumerate(output.splitlines()):
        if not line.strip():
            continue
        text, x, y, w, h, score, *row = json.loads(line)
        if not numbers and score < 0.65:
            issue = "low_confidence"
            continue
        if text.strip():
            words.append(_word(text, x, y, w, h, score, int(row[0]) if row else i))
    return Reading("vision", tuple(words), issue)


def read(
    image: Image.Image,
    vision: str,
    windows: Callable[[Path, float], list[WindowsWord] | None],
    *,
    numbers: bool = False,
) -> Reading:
    """Bound the entire document, skip a stalled native engine on subsequent pages."""
    budget = current_budget.get() or Budget()
    start = time.monotonic()
    deadline = start + min(PAGE_SECONDS, budget.remaining)
    try:
        if budget.remaining <= 0:
            result = Reading("tesseract", issue="timeout")
        else:
            result = _attempt(image, vision, windows, numbers, budget, deadline)
        budget.last = result
        return result
    finally:
        budget.remaining -= time.monotonic() - start


def _attempt(
    image: Image.Image,
    vision: str,
    windows: Callable[[Path, float], list[WindowsWord] | None],
    numbers: bool,
    budget: Budget,
    deadline: float,
) -> Reading:
    binary = shutil.which("tesseract")
    extrema = image.convert("RGB").getextrema()
    uniform = all(isinstance(pair, tuple) and pair[0] == pair[1] for pair in extrema)
    if uniform and not binary:
        return Reading("tesseract", issue="blank")
    best = Reading("tesseract", issue="unavailable")
    with tempfile.TemporaryDirectory(prefix="skaz-ocr-") as folder:
        path = Path(folder) / "scan.png"
        image.save(path, "PNG", compress_level=1)
        # Prefer word-level text for clipping. Native Vision covers missing local languages.
        commands: list[tuple[Engine, list[str]]] = []
        if binary:
            options = (
                ["-l", "eng", "--psm", "6", "-c", "tessedit_char_whitelist=0123456789.,-+"]
                if numbers
                else ["-l", "rus+eng", "--psm", "11"]
            )
            commands.append(
                ("tesseract", [binary, str(path), "stdout", *options, "-c", "tessedit_create_tsv=1"])
            )
        if sys.platform == "darwin" and not uniform:
            commands.append(
                ("vision", ["/usr/bin/osascript", "-l", "JavaScript", "-e", vision, str(path), "boxes"])
            )
        for engine, cmd in commands:
            if engine in budget.unavailable:
                continue
            try:
                for turn in [0, 1, 3, 2] if engine == "tesseract" and not numbers and not uniform else [0]:
                    sample = image
                    if turn:
                        sample = image.transpose(
                            {
                                1: Image.Transpose.ROTATE_90,
                                2: Image.Transpose.ROTATE_180,
                                3: Image.Transpose.ROTATE_270,
                            }[turn]
                        )
                        sample.save(path, "PNG", compress_level=1)
                    elif engine == "vision":
                        image.save(path, "PNG", compress_level=1)
                    # Tesseract's nested OpenMP workers compete with the renderer
                    # and PDF extraction on a busy host. Keep one thread per scan.
                    environment = None
                    if engine == "tesseract":
                        environment = {**os.environ, "OMP_THREAD_LIMIT": "1"}
                    cap = TESSERACT_SECONDS if engine == "tesseract" else VISION_SECONDS
                    timeout = min(cap, deadline - time.monotonic())
                    if timeout <= 0:
                        return best if best.words else Reading(engine, issue="timeout")
                    proc = subprocess.run(
                        cmd, capture_output=True, timeout=timeout, check=True, env=environment
                    )
                    output = proc.stdout.decode("utf-8", "replace")
                    if engine == "vision":
                        scan = _vision(output, numbers)
                    else:
                        error = proc.stderr if isinstance(proc.stderr, bytes) else b""
                        missing = any(
                            msg in error.lower()
                            for msg in (b"failed loading language", b"error opening data file")
                        )
                        scan = _tsv(output, *sample.size, missing=missing, numbers=numbers, turn=turn)
                    if scan.words and not scan.issue:
                        return scan
                    if len(scan.words) > len(best.words) or (not best.words and scan.issue):
                        best = scan
                    if scan.words or scan.issue == "language" or numbers or uniform:
                        break
            except subprocess.TimeoutExpired:
                if engine == "vision":
                    budget.unavailable.add(engine)
                if not best.words and best.issue != "language":
                    best = Reading(engine, issue="timeout")
            except (
                OSError,
                ValueError,
                TypeError,
                KeyError,
                AttributeError,
                csv.Error,
                subprocess.SubprocessError,
            ):
                if not best.words and best.issue == "unavailable":
                    best = Reading(engine, issue="corrupt")
        if sys.platform == "win32" and not uniform and (timeout := deadline - time.monotonic()) > 0:
            image.save(path, "PNG", compress_level=1)
            native = windows(path, timeout)
            if native:
                return Reading(
                    "windows",
                    tuple(
                        _word(
                            t, x / image.width, y / image.height, w / image.width, h / image.height, None, i
                        )
                        for t, x, y, w, h, i in native
                    ),
                )
    if uniform:
        return Reading("tesseract", issue="blank")
    return best
