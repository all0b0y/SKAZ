"""Independent checks for simple, straight diagram connectors on a verified crop."""
from __future__ import annotations

import io
from collections.abc import Sequence
from dataclasses import dataclass
from typing import TYPE_CHECKING

from PIL import Image

from .clips import KbClipRect

if TYPE_CHECKING:
    import numpy as np


@dataclass(frozen=True)
class Label:
    text: str
    x: float
    y: float


def _arrow(mask: np.ndarray, left: float, right: float, line: float) -> int:
    """Require two vertical box borders, a shaft, and an arrowhead at exactly one endpoint."""
    import numpy as np

    height, width = mask.shape
    x0, x1, y = round(left * width), round(right * width), round(line * height)
    if x1 - x0 < 24 or not 0 < y < height:
        return 0
    radius = max(9, min(80, height // 4))
    strip = mask[max(0, y - radius): min(height, y + radius), x0:x1]
    borders = np.flatnonzero(strip.mean(axis=0) > .78)
    if len(borders) < 2:
        return 0
    gaps = np.diff(borders)
    gap = int(gaps.argmax())
    start, end = x0 + int(borders[gap]) + 1, x0 + int(borders[gap + 1])
    if end - start < 10:
        return 0
    middle = mask[:, start:end]
    rows = np.flatnonzero(middle.mean(axis=1) > .84)
    if not len(rows) or int(rows[-1] - rows[0]) > max(6, height * .04):
        return 0
    shaft = int(rows.mean())
    if abs(shaft-y) > radius:
        return 0

    def head(pixels: np.ndarray) -> bool:
        # Arrowheads have two diagonal strokes diverging from the shaft.
        for dx in range(2, min(8, (end - start) // 3)):
            for slope in (.35, .5, .65, .85, 1.):
                extent = min((end - start) // 2, 22, int(7 / slope))
                if extent < 6:
                    continue
                hits = 0
                for step in range(2, extent):
                    off = round(step * slope)
                    if dx + step >= pixels.shape[1] or shaft-off-1 < 0:
                        continue
                    if all(pixels[r-1:r+2, dx + step].any() for r in (shaft-off, shaft+off)):
                        hits += 1
                if hits >= (extent - 2) * .8:
                    return True
        return False

    direct, reverse = head(middle[:, ::-1]), head(middle)
    return int(direct) - int(reverse)


def directed_links(png: bytes, crop: KbClipRect, words: Sequence[Label]) -> set[tuple[str, str]]:
    """When visual evidence is inconclusive do not infer edges from label order."""
    import numpy as np

    if not 2 <= len(words) <= 48:
        return set()
    with Image.open(io.BytesIO(png)) as image:
        mask = np.asarray(image.convert("L")) < 135
    links: set[tuple[str, str]] = set()
    for vertical in (False, True):
        def point(label: Label, vertical: bool = vertical) -> tuple[float, float]:
            x, y = (label.x - crop.x) / crop.w, (label.y - crop.y) / crop.h
            return (y, x) if vertical else (x, y)

        pixels = mask.T if vertical else mask
        for label in words:
            left, y = point(label)
            adjacent = [other for other in words
                        if point(other)[0] > left and abs(point(other)[1] - y) < .05]
            if not adjacent:
                continue
            other = min(adjacent, key=point)
            direction = _arrow(pixels, left, point(other)[0], y)
            if direction:
                edge = (label.text, other.text)
                links.add(edge if direction == 1 else edge[::-1])
    return links
