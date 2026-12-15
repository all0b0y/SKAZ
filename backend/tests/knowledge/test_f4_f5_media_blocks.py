"""F4–F5: a visual region or a playable excerpt must agree with the actual cited fragment."""
from __future__ import annotations

import hashlib
from typing import Any

import httpx
import pytest

from skaz.knowledge.answer_blocks import moment, page_region
from skaz.knowledge.answer_blocks.base import BlockError, Items
from skaz.knowledge.answer_blocks.md import Refs
from skaz.knowledge.chats.blocks import BlockChecker, ChatWebResults
from skaz.knowledge.chats.resolve import MaterialReader, Resolver
from skaz.knowledge.library.layout import SERVICE_DIR
from skaz.knowledge.markdown.source import FragmentInput, Origin
from skaz.knowledge.service import KnowledgeService
from skaz.knowledge.sources.document_card import CARD_NAME


def _items(kb: KnowledgeService, *, allowed: bool = True) -> Items:
    resolver = Resolver(kb, MaterialReader(kb), library_allows=lambda _: allowed)
    return Items(BlockChecker(resolver, ChatWebResults(kb, "test")))


async def test_region_needs_the_verified_page_and_scoped_nonexcluded_fragment(
    kb_app: Any, kb_client: httpx.AsyncClient,
) -> None:
    assert (await kb_client.post("/kb/library", json={})).is_success
    kb: KnowledgeService = kb_app.state.runtime.kb
    card = b'<section data-page="1">Table</section><section data-page="2">Notes</section>'
    origin = Origin.model_validate({"type": "file", "display_format": "document",
                                    "stored_sha256": hashlib.sha256(card).hexdigest()})
    doc = kb.create_material(kb.create_folder("Books").id, "Notes", "pdf", [
        FragmentInput("Table", page=1), FragmentInput("Notes", page=2), FragmentInput("Caption", page=1),
        FragmentInput("Invalid page", page=3)], origin=origin)
    path = doc.directory / SERVICE_DIR / CARD_NAME
    path.write_bytes(card)
    mid = doc.manifest.id
    data = {**page_region.SPEC.example, "material_id": mid, "page": 1, "cite": f"m:{mid}:1",
            "caption": "Table  of   values ⟦hidden⟧", "box": [0, 0.1, 1, 0.9]}
    items = _items(kb)
    block = page_region.build(data, items)
    assert items.shown == 1 and not items.hidden
    assert block.src == [0] and not block.agent and block.caption == "Table of values"
    assert block.box == [0, 0.1, 1, 0.9] and block.page == 1
    assert "Table of values" in page_region.markdown(block, Refs(["[1]"]))[-1]
    assert "[1]" in page_region.markdown(block, Refs(["[1]"]))[-1]
    invalid: list[dict[str, Any]] = [
        {"material_id": "mat-other"}, {"page": 2}, {"page": 3, "cite": f"m:{mid}:4"},
        {"cite": f"m:{mid}:2"}, {"cite": f"m:{mid}:999"}, {"caption": "⟦removed⟧"},
    ]
    for changes in invalid:
        with pytest.raises(BlockError):
            page_region.build({**data, **changes}, _items(kb))
    with pytest.raises(BlockError):
        page_region.build(data, _items(kb, allowed=False))
    (path.parent / "excluded.json").write_text("[3]")
    with pytest.raises(BlockError):
        page_region.build(data, _items(kb))
    (path.parent / "excluded.json").unlink()
    path.write_bytes(card + b"changed")
    with pytest.raises(BlockError):
        page_region.build(data, _items(kb))


async def test_moment_checks_timing_material_and_words_before_it_can_play(
    kb_app: Any, kb_client: httpx.AsyncClient,
) -> None:
    assert (await kb_client.post("/kb/library", json={})).is_success
    kb: KnowledgeService = kb_app.state.runtime.kb
    folder = kb.create_folder("Recordings")
    words = "Practice recalling the answer."
    lines = [FragmentInput(words, start_ms=1_102_000, end_ms=1_120_000),
             FragmentInput("Another passage.", start_ms=1_120_000, end_ms=1_130_000),
             FragmentInput("Second speaker.", start_ms=1_115_000, end_ms=1_118_000)]
    audio = kb.create_material(folder.id, "Lecture", "audio", lines)
    mid = audio.manifest.id
    data = {**moment.SPEC.example, "material_id": mid, "cite": f"m:{mid}:1", "text": words}
    items = _items(kb)
    block = moment.build(data, items)
    assert block.src == [0] and not block.agent and items.shown == 1
    markdown = "\n".join(moment.markdown(block, Refs(["[3]"])))
    assert words in markdown and "18:22–18:40" in markdown and "[3]" in markdown
    other = kb.create_material(folder.id, "Text", "text", lines).manifest.id
    invalid: list[dict[str, Any]] = [
        {"material_id": "mat-other"}, {"cite": f"m:{mid}:2"}, {"text": "Invented words"},
        {"start_ms": 1_101_999}, {"end_ms": 1_120_001}, {"start_ms": 1_120_000},
        {"material_id": other, "cite": f"m:{other}:1"},
    ]
    for changes in invalid:
        with pytest.raises(BlockError):
            moment.build({**data, **changes}, _items(kb))
    with pytest.raises(BlockError):
        moment.build(data, _items(kb, allowed=False))
    excluded = audio.directory / SERVICE_DIR / "excluded.json"
    excluded.write_text("[2]")
    assert moment.build(data, _items(kb)).text == words
    excluded.write_text("[3]")
    with pytest.raises(BlockError):
        moment.build(data, _items(kb))
    excluded.write_text("[1]")
    bad = _items(kb)
    with pytest.raises(BlockError):
        moment.build(data, bad)
    assert bad.hidden == 1 and not bad.shown


@pytest.mark.parametrize("box", [
    [0, 0, 1], [0, 0, 0, 1], [0, 0, 1, -1], [-0.1, 0, 1, 1],
    [0.3, 0, 0.8, 1], [0, 0.5, 1, 0.51], [True, 0, 1, 1], [0, 0, float("nan"), 1],
])
def test_rejects_unusable_crop_boxes(box: list[float]) -> None:
    with pytest.raises(ValueError):
        page_region.SPEC.schema.model_validate({**page_region.SPEC.example, "box": box})


def test_requires_bound_media_ids_citation_and_strict_numbers() -> None:
    for spec, number in ((page_region.SPEC, "page"), (moment.SPEC, "start_ms")):
        raw = spec.example.copy()
        spec.schema.model_validate(raw)
        for invalid in [False, -1, "1", 0.5]:
            with pytest.raises(ValueError):
                spec.schema.model_validate({**raw, number: invalid})
        with pytest.raises(ValueError):
            spec.schema.model_validate({**raw, "material_id": "../other"})
        raw.pop("cite")
        with pytest.raises(ValueError):
            spec.schema.model_validate({**raw, "basis": "agent"})
