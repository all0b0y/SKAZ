"""Source coordinates must win over the PDF paint order."""

from __future__ import annotations

from skaz.knowledge.sources import document_card, pdf_layout
from skaz.knowledge.sources.pdf_layout import Run

from .pdf_fixtures import line, make_pdf


def test_single_unmapped_glyph_does_not_shift_an_entire_mapped_font() -> None:
    font = {"/ToUnicode": object()}
    values = ["Цена по периодам", "Период", "Цена, \x00", "Код", "Апрель", "21 750", "У-215"]
    result = pdf_layout.repair([Run(s, 0, i * 30, 12, 80, font) for i, s in enumerate(values)])
    assert not result.decoded
    assert [r.text for r in result.runs] == [s.replace("\x00", "�") for s in values]


def test_decor_preserves_text_and_does_not_produce_a_figure() -> None:
    page = b"0.7 0.8 0.9 rg 20 550 550 140 re f 0 g\n" + line("Observation", 610)
    extraction, card = document_card.build_card(make_pdf([page]), "Test")
    assert "Observation" in extraction.paragraphs[0].text
    assert not document_card.card_pages(card)[0].findall("figure")


def bars(values: list[int]) -> bytes:
    page = line("Trips", 732)
    for i, name in enumerate(["March", "April", "May"]):
        x = 60 + i * 150
        height = [110, 180, 155][i]
        page += f"0.1 0.4 0.5 rg {x} 220 90 {height} re f 0 g\n".encode()
        page += line(str(values[i]), 230 + height, x=x + 35) + line(name, 192, x=x + 25)
    return make_pdf([page])


def test_bars_pair_categories_by_position_not_operator_order() -> None:
    extraction, card = document_card.build_card(bars([22, 36, 31]), "Test")
    text = "\n".join(row.text for row in extraction.paragraphs)
    for pair in ("March 22", "April 36", "May 31"):
        assert pair in text
    assert text.index("March 22") < text.index("April 36") < text.index("May 31")
    assert "March 36" not in text
    (figure,) = document_card.card_pages(card)[0].findall("figure")
    assert figure.get("data-chart")


def test_wrong_height_cannot_verify_a_printed_value() -> None:
    extraction, card = document_card.build_card(bars([22, 71, 31]), "Test")
    assert not any("March 71" in row.text or "April 71" in row.text for row in extraction.paragraphs)
    assert not any(node.get("data-chart") for node in document_card.card_pages(card)[0].findall("figure"))


def test_presentation_cache_needs_matching_rendered_points() -> None:
    from skaz.knowledge.sources.drawing import KbChartData

    pairs = (("March", 22.0), ("April", 36.0), ("May", 31.0))
    extraction, card = document_card.build_card(bars([22, 36, 31]), "Deck", chart_sources={1: [pairs]})
    chart = document_card.card_pages(card)[0].find("figure")
    assert (
        chart is not None
        and KbChartData.model_validate_json(chart.attrib["data-chart"]).check.source_verified
    )
    assert any(row.text == "April 36" for row in extraction.paragraphs)
    conflict = (("March", 22.0), ("April", 39.0), ("May", 31.0))
    extraction, card = document_card.build_card(bars([22, 36, 31]), "Deck", chart_sources={1: [conflict]})
    assert not any("April 36" in row.text or "April 39" in row.text for row in extraction.paragraphs)
    assert b" data-chart=" not in card


def test_digital_words_keep_individual_boxes() -> None:
    import json

    _, card = document_card.build_card(make_pdf([line("The blue house", 665)]), "Text")
    values = json.loads(document_card.card_pages(card)[0].attrib["data-native"])
    assert [item[1] for item in values] == ["The", "blue", "house"]
    boxes = [list(map(float, item[0].split(","))) for item in values]
    assert boxes[0][2] < boxes[1][0] < boxes[1][2] < boxes[2][0]
