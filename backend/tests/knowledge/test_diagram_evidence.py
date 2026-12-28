"""Rendered marks must agree with the submitted links before a redraw is trusted."""
import io

import pytest
from PIL import Image, ImageDraw

from skaz.knowledge.sources.clips import KbClipRect
from skaz.knowledge.sources.diagram_evidence import Label, directed_links
from skaz.knowledge.sources.diagram_labels import DiagramLabelError, validate_diagram, verified_links

FLOW = 'flowchart LR\nN1["Input"]\nN2["Review"]\nN3["Ship"]\nN1 --> N2\nN2 --> N3'
LABELS = ["Input", "Review", "Ship"]


def _crop(flip: bool, vertical: bool, heads: bool) -> bytes:
    im = Image.new("RGB", (620, 200), "white")
    canvas = ImageDraw.Draw(im)
    for index in range(3):
        x = 10 + index * 220
        canvas.rectangle((x, 15, x+160, 185), outline="black", width=3)
    for end in (230, 450):
        canvas.line([(end-60, 100), (end, 100)], fill="black", width=2)
        if heads:
            canvas.line([(end-18, 91), (end, 100), (end-18, 109)], fill="black", width=2)
    if flip:
        im = im.transpose(Image.Transpose.FLIP_LEFT_RIGHT)
    if vertical:
        im = im.transpose(Image.Transpose.ROTATE_270)
    stream = io.BytesIO()
    im.save(stream, "PNG")
    return stream.getvalue()


@pytest.mark.parametrize("vertical", [False, True])
def test_arrowheads_verify_direction_not_label_order(vertical: bool) -> None:
    rect = KbClipRect(x=0.1, y=0.12, w=0.6, h=0.7)
    labels = []
    for index, word in enumerate(LABELS):
        center = (90+index*220)/620
        x, y = (.5, center) if vertical else (center, .5)
        labels.append(Label(word, rect.x + x*rect.w, rect.y+y*rect.h))
    arrows = directed_links(_crop(False, vertical, True), rect, labels)
    assert arrows == {("Input", "Review"), ("Review", "Ship")}
    assert directed_links(_crop(True, vertical, True), rect, labels) == {(b, a) for a, b in arrows}
    assert not directed_links(_crop(False, vertical, False), rect, labels)
    graph, _ = validate_diagram(FLOW, "\n".join(LABELS))
    assert verified_links(graph, arrows, LABELS)
    with pytest.raises(DiagramLabelError, match="direction"):
        verified_links(graph.replace("N2 --> N3", "N3 --> N2"), arrows, LABELS)
    assert not verified_links(graph + "\nN1 --> N3", arrows, LABELS)
    assert not verified_links(graph, set(), LABELS)
    assert not verified_links(graph, arrows, [*LABELS, "Next"])
