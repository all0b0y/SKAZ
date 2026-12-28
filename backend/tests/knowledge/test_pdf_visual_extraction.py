"""Regression tests for Phase A audit polish and Phase B PDF/scan visual extraction."""
from __future__ import annotations

import hashlib
import json
from contextlib import asynccontextmanager
from dataclasses import replace
from pathlib import Path
from typing import Any
from unittest.mock import AsyncMock

import httpx
import pytest
from fastapi import FastAPI
from PIL import Image

from skaz.knowledge.extensions.credentials import Redactor
from skaz.knowledge.extensions.tools import Call, attach_bb
from skaz.knowledge.ingest.drafts import ConceptDraft
from skaz.knowledge.ingest.matching import ConceptNames, find_candidates
from skaz.knowledge.library.layout import SERVICE_DIR
from skaz.knowledge.library.library import INBOX_ID
from skaz.knowledge.markdown.source import FragmentInput, Origin
from skaz.knowledge.mcp.bb_capabilities import _mcp_call
from skaz.knowledge.permissions.source_scope import SourceScope, refuse_args
from skaz.knowledge.permissions.store import PermissionRecord, RunRef
from skaz.knowledge.service import KnowledgeService
from skaz.knowledge.sources import document_card, figures
from skaz.knowledge.sources.clips import KbClipRect
from skaz.knowledge.sources.service import SourceService
from tests.knowledge.chat_support import connect
from tests.knowledge.pdf_fixtures import line, make_pdf
from tests.knowledge.test_index_scale import synthetic_scan


def test_concept_names_uses_precomputed_stem_index(ready: KnowledgeService) -> None:
    from skaz.knowledge.index import indexer

    scan = synthetic_scan(1, 1, 2, blocks=1)
    scan = replace(
        scan,
        pages=[
            replace(
                scan.pages[0],
                title="Квантовая запутанность",
                meta=replace(scan.pages[0].meta, title="Квантовая запутанность", aliases=()),
            ),
            replace(
                scan.pages[1],
                title="Reinforcement learning",
                meta=replace(scan.pages[1].meta, title="Reinforcement learning", aliases=()),
            ),
        ],
    )
    indexer.replace_index(ready.db, scan)
    names = ConceptNames(ready)
    assert "запутанност" in names.by_stem
    assert "reinforc" in names.by_stem
    assert find_candidates(ready, ConceptDraft("Квантовой запутанности", None), names)[0].title == (
        "Квантовая запутанность"
    )
    assert find_candidates(ready, ConceptDraft("Reinforced learned", None), names)[0].title == (
        "Reinforcement learning"
    )


async def test_attach_bb_decodes_text_files_and_keeps_binary_metadata(
    kb_app: FastAPI, monkeypatch: pytest.MonkeyPatch,
) -> None:
    runtime = kb_app.state.runtime
    ref = RunRef(
        run_id="run-bb-file", chat_id="chat-bb-file", message_id="msg-bb-file", engine="codex",
    )
    tool_spec = {
        "name": "export",
        "description": "Export data",
        "inputSchema": {"type": "object", "properties": {}},
    }
    monkeypatch.setattr(
        runtime.kb_extensions,
        "active_mcp",
        lambda cid: {"id": cid, "recipient": "https://mcp.example.com/sse", "tools": [tool_spec]},
    )

    class _Remote:
        url = "https://mcp.example.com/sse"

        async def tools(self) -> list[dict[str, Any]]:
            return [tool_spec]

        redact = Redactor()

        rpc = AsyncMock(return_value={
            "content": [
                {
                    "type": "resource",
                    "resource": {"uri": "mem://note.txt", "mimeType": "text/plain", "text": "hello text"},
                },
                {
                    "type": "image",
                    "mimeType": "image/png",
                    "data": "iVBORw0KGgo=",
                },
            ],
        })

    @asynccontextmanager
    async def _fake_session(_url: str, **_kwargs: Any) -> Any:
        yield _Remote()

    monkeypatch.setattr(runtime.kb_extensions.transport, "session", _fake_session)

    class _FakeBroker:
        store = type("S", (), {"mcp_uncertain": staticmethod(lambda *_: False)})

        async def request(self, *_args: Any, **_kwargs: Any) -> Any:
            return type("V", (), {
                "status": "allowed",
                "reason": None,
                "permission": type("P", (), {"id": "perm-1", "preview": {}})(),
            })()

        async def settle(self, *_args: Any, **_kwargs: Any) -> None:
            return None

    tools = attach_bb(
        runtime.kb_extensions, _FakeBroker(), lambda _rid: ref,  # type: ignore[arg-type]
        sources=runtime.kb_sources, turn=lambda _ref: None, earlier=lambda _ref: [],
    )
    call_tool = next(tool for tool in tools if tool.name == "skaz_mcp_call")
    from skaz.knowledge.agents.tools import ToolContext

    assert call_tool.run is not None
    result = await call_tool.run(
        ToolContext(run_id=ref.run_id),
        Call(connection_id="c1", tool="export", arguments={}),
    )
    assert result["status"] == "ok"
    assert result["content"][0]["text"] == "hello text"
    assert result["content"][0]["mimeType"] == "text/plain"
    assert result["content"][1]["binary"] is True
    assert result["content"][1]["mimeType"] == "image/png"


def test_source_scope_wiki_refusal_wording_and_pretty_mcp_call_preview() -> None:
    scope = SourceScope(only=frozenset({"mat-ok"}), excluded=frozenset())

    class _Create:
        def model_dump(self) -> dict[str, Any]:
            return {"title": "Page", "citations": [{"material_id": "mat-bad"}]}

    wiki_msg = refuse_args("skaz_wiki_create_page", _Create(), scope)
    study_msg = refuse_args("skaz_study_make_deck", _Create(), scope)
    assert wiki_msg is not None and "wiki pages" in wiki_msg and "cards or questions" not in wiki_msg
    assert study_msg is not None and "cards or questions" in study_msg

    record = PermissionRecord(
        id="p-1", run_id="r-1", chat_id="c-1", message_id="m-1", engine="codex", kind="mcp_call",
        page_id=None, title="search",
        preview={"recipient": "https://mcp.example.com", "arguments": {"a": 1, "b": 2}},
        status="pending", reason=None, auto=False, applied=False,
        created_at="2026-01-01T00:00:00Z", decided_at=None,
    )
    card = _mcp_call(record, True)
    expected_args = json.dumps({"a": 1, "b": 2}, ensure_ascii=False, indent=2)
    assert isinstance(card["detail"], str) and expected_args in card["detail"]


def test_text_pdf_with_hr_and_prose_callout_stays_pure_text(
    ready: KnowledgeService, tmp_path: Path,
) -> None:
    long_line_1 = (
        "This is a long prose callout box containing multiple full sentences of regular "
        "academic text explaining emotional regulation."
    )
    long_line_2 = (
        "The box is purely decorative typography around readable prose rather than a "
        "chart, diagram, table, or embedded illustration."
    )
    page_stream = (
        line("Title of the article", 740)
        + b"72 720 m 540 720 l S\n"
        + b"72 560 468 120 re S\n"
        + line(long_line_1, 640, x=80)
        + line(long_line_2, 600, x=80)
    )
    pdf_bytes = make_pdf([page_stream])
    _, card_bytes = document_card.build_card(pdf_bytes, "Article")
    section = document_card.card_pages(card_bytes)[0]
    assert document_card._page_visual_asset(section) is None
    assert section.findall("figure") == []

    path = tmp_path / "article.pdf"
    path.write_bytes(pdf_bytes)
    sources = SourceService(ready)
    mid = sources.add_file(path, INBOX_ID, to_wiki=False).material_id
    assert figures.list_figures(sources, mid).figures == []


def _store_legacy_whole_page(
    kb: KnowledgeService, folder_name: str, text_fragments: list[FragmentInput],
) -> str:
    import base64
    import io

    img = Image.new("RGB", (400, 600), "white")
    buf = io.BytesIO()
    img.save(buf, "WEBP")
    webp = buf.getvalue()
    asset_id = hashlib.sha256(webp).hexdigest()
    b64 = base64.b64encode(webp).decode("ascii")
    html = (
        '<!doctype html><html><body>'
        '<section data-page="1" data-width="400" data-height="600" data-blocked="0">'
        f'<figure data-asset="{asset_id}" data-box="0.00,0.00,400.00,600.00">'
        f'<svg width="400" height="600"><use href="#asset-{asset_id}"/></svg></figure>'
        '</section>'
        '<svg width="0" height="0"><defs>'
        f'<image id="asset-{asset_id}" width="400" height="600" href="data:image/webp;base64,{b64}"/>'
        '</defs></svg></body></html>'
    ).encode()
    origin = Origin.model_validate({
        "type": "file",
        "display_format": "document",
        "stored_sha256": hashlib.sha256(html).hexdigest(),
        "page_count": 1,
    })
    doc = kb.create_material(
        kb.create_folder(folder_name).id, "Old Scan", "pdf", text_fragments, origin=origin,
    )
    (doc.directory / SERVICE_DIR / document_card.CARD_NAME).write_bytes(html)
    return doc.manifest.id


async def test_legacy_whole_page_hides_text_only_and_crops_visuals_in_order(
    kb_app: FastAPI, kb_client: httpx.AsyncClient, monkeypatch: pytest.MonkeyPatch,
) -> None:
    await connect(kb_client, kb_app.state.runtime)
    kb: KnowledgeService = kb_app.state.runtime.kb
    sources: SourceService = kb_app.state.runtime.kb_sources

    # 1. Text-only old whole page returns 0 figures.
    text_only_id = _store_legacy_whole_page(
        kb, "Legacy-TextOnly", [FragmentInput("Paragraph one.", page=1)],
    )
    monkeypatch.setattr(figures, "_layout", lambda _: [
        figures.KbPageRegion(kind="text", rect=KbClipRect(x=0.1, y=0.1, w=0.8, h=0.4), label=None),
    ])
    assert figures.list_figures(sources, text_only_id).figures == []

    # 2. Mixed old whole page returns only padded table/picture/chart crops in reading order.
    mixed_id = _store_legacy_whole_page(
        kb,
        "Legacy-Mixed",
        [
            FragmentInput("Intro paragraph above the table.", page=1),
            FragmentInput("Table 1. Summary of measurements.", page=1),
            FragmentInput("Discussion below the table.", page=1),
        ],
    )
    table_box = KbClipRect(x=0.1, y=0.3, w=0.8, h=0.2)
    pic_box = KbClipRect(x=0.1, y=0.55, w=0.5, h=0.2)
    chart_box = KbClipRect(x=0.1, y=0.8, w=0.6, h=0.15)
    monkeypatch.setattr(figures, "_layout", lambda _: [
        figures.KbPageRegion(kind="text", rect=KbClipRect(x=0.1, y=0.05, w=0.8, h=0.15), label=None),
        figures.KbPageRegion(kind="table", rect=table_box, label=None),
        figures.KbPageRegion(kind="picture", rect=pic_box, label=None),
        figures.KbPageRegion(kind="chart", rect=chart_box, label=None),
    ])
    res = await kb_client.get(f"/kb/materials/{mixed_id}/figures")
    assert res.status_code == 200
    items = res.json()["figures"]
    assert [f["regions"][0]["kind"] for f in items] == ["table", "picture", "chart"]
    assert all(f["source"] == "raster" for f in items)
    assert items[0]["rect"]["y"] < table_box.y
    assert items[0]["after_seg"] == 1  # placed right after intro, before "Table 1..."

    # A crop marked only as a picture is not evidence of a flowchart.
    request = {"choice": {"engine": "opencode", "model": "some", "effort": None},
               "orientation": "0", "operation": "a1b2c3d4e5f6"}
    monkeypatch.setattr(document_card, "recognize_image", lambda _webp: "Alpha Beta")
    agent = AsyncMock(return_value='flowchart LR\nN1["Alpha"]\nN2["Beta"]\nN1 --> N2')
    monkeypatch.setattr("skaz.knowledge.agents.figure_diagram.redraw_diagram", agent)
    for n in (1, 2, 3):
        result = await kb_client.post(f"/kb/materials/{mixed_id}/figures/fig-1-{n}/diagram", json=request)
        assert result.status_code == 422 and isinstance(result.json()["detail"], str)
    agent.assert_not_awaited()


def test_dedupe_visual_scored_merges_cross_class_and_nested_panels() -> None:
    outer_pic = figures.KbPageRegion(
        kind="picture", rect=KbClipRect(x=0.18, y=0.22, w=0.62, h=0.52), label=None,
    )
    outer_chart = figures.KbPageRegion(
        kind="chart", rect=KbClipRect(x=0.18, y=0.23, w=0.62, h=0.51), label=None,
    )
    top_panel_pic = figures.KbPageRegion(
        kind="picture", rect=KbClipRect(x=0.19, y=0.23, w=0.61, h=0.24), label=None,
    )
    top_panel_chart = figures.KbPageRegion(
        kind="chart", rect=KbClipRect(x=0.19, y=0.23, w=0.61, h=0.24), label=None,
    )
    bot_panel = figures.KbPageRegion(
        kind="chart", rect=KbClipRect(x=0.19, y=0.51, w=0.61, h=0.23), label=None,
    )
    deduped = figures._dedupe_visual_scored([
        (0.85, outer_pic),
        (0.80, outer_chart),
        (0.70, top_panel_pic),
        (0.68, top_panel_chart),
        (0.65, bot_panel),
    ])
    assert len(deduped) == 1
    assert deduped[0].kind == "chart"
    assert deduped[0].rect.y <= 0.22 and deduped[0].rect.h >= 0.52


def test_booktabs_horizontal_rules_route_to_whole_layout_detector() -> None:
    # Two aligned wide horizontal rules (>= 0.25 * width, 10..0.55*h apart) signal a booktabs table.
    page_stream = (
        line("Table 1: Summary", 700, x=72)
        + b"72 680 m 540 680 l S\n"
        + line("Model A   91.2   92.4", 650, x=72)
        + b"72 620 m 540 620 l S\n"
    )
    _, card_bytes = document_card.build_card(make_pdf([page_stream]), "Booktabs")
    section = document_card.card_pages(card_bytes)[0]
    assert document_card._page_visual_asset(section) is not None
    # Native text blocks inside whole=True must preserve data-box for spatial placement/hiding.
    boxes = [el.get("data-box") for el in section.iter() if el.get("data-text") == "1"]
    assert boxes and all(box for box in boxes)


async def test_spatial_captions_and_hidden_segs_preserve_reading_order(
    kb_app: FastAPI, kb_client: httpx.AsyncClient, monkeypatch: pytest.MonkeyPatch,
) -> None:
    import base64
    import io

    await connect(kb_client, kb_app.state.runtime)
    kb: KnowledgeService = kb_app.state.runtime.kb
    img = Image.new("RGB", (400, 600), "white")
    buf = io.BytesIO()
    img.save(buf, "WEBP")
    webp = buf.getvalue()
    asset_id = hashlib.sha256(webp).hexdigest()
    b64 = base64.b64encode(webp).decode("ascii")
    # Page layout:
    #   y=0.05..0.09: Intro prose
    #   y=0.14..0.28: Chart + garbled axis ticks inside y=0.22..0.26
    #   y=0.30..0.34: Figure 1 caption (BELOW chart -> chart sits BEFORE caption)
    #   y=0.45..0.49: Table 1 caption (ABOVE table -> table sits AFTER caption)
    #   y=0.52..0.66: Table + garbled cell row inside y=0.56..0.60
    #   y=0.72..0.76: Discussion prose
    html = (
        '<!doctype html><html><body>'
        '<section data-page="1" data-width="400" data-height="600" data-blocked="0">'
        f'<figure data-asset="{asset_id}" data-box="0.00,0.00,400.00,600.00">'
        f'<svg width="400" height="600"><use href="#asset-{asset_id}"/></svg></figure>'
        '<p data-text="1" data-box="40.00,30.00,360.00,54.00">Intro prose above the figure.</p>'
        '<p data-text="1" data-box="80.00,132.00,300.00,156.00">0 10 20 30 axis ticks</p>'
        '<p data-text="1" data-box="40.00,180.00,360.00,204.00">Figure 1: Growth curve.</p>'
        '<p data-text="1" data-box="40.00,270.00,360.00,294.00">Table 1: Ablation results.</p>'
        '<p data-text="1" data-box="60.00,336.00,340.00,360.00">Row1 12.3 45.6 78.9</p>'
        '<p data-text="1" data-box="40.00,432.00,360.00,456.00">Discussion below the table.</p>'
        '</section>'
        '<svg width="0" height="0"><defs>'
        f'<image id="asset-{asset_id}" width="400" height="600" href="data:image/webp;base64,{b64}"/>'
        '</defs></svg></body></html>'
    ).encode()
    origin = Origin.model_validate({
        "type": "file",
        "display_format": "document",
        "stored_sha256": hashlib.sha256(html).hexdigest(),
        "page_count": 1,
    })
    frags = [
        FragmentInput("Intro prose above the figure.", page=1),
        FragmentInput("0 10 20 30 axis ticks", page=1),
        FragmentInput("Figure 1: Growth curve.", page=1),
        FragmentInput("Table 1: Ablation results.", page=1),
        FragmentInput("Row1 12.3 45.6 78.9", page=1),
        FragmentInput("Discussion below the table.", page=1),
    ]
    doc = kb.create_material(kb.create_folder("Spatial").id, "Paper", "pdf", frags, origin=origin)
    (doc.directory / SERVICE_DIR / document_card.CARD_NAME).write_bytes(html)
    monkeypatch.setattr(figures, "_layout", lambda _: [
        figures.KbPageRegion(kind="chart", rect=KbClipRect(x=0.1, y=0.14, w=0.8, h=0.14), label=None),
        figures.KbPageRegion(kind="table", rect=KbClipRect(x=0.1, y=0.52, w=0.8, h=0.14), label=None),
    ])
    items = (await kb_client.get(f"/kb/materials/{doc.manifest.id}/figures")).json()["figures"]
    assert [f["regions"][0]["kind"] for f in items] == ["chart", "table"]
    chart_fig, table_fig = items
    assert chart_fig["caption"] == "Figure 1: Growth curve."
    assert chart_fig["hidden_segs"] == [2]
    assert chart_fig["after_seg"] == 1  # right after Intro, BEFORE Figure 1 caption
    assert table_fig["caption"] == "Table 1: Ablation results."
    assert table_fig["hidden_segs"] == [5]
    assert table_fig["after_seg"] == 4  # right AFTER Table 1 caption (above table)


def test_match_paragraph_boxes_skips_stray_tokens_and_preserves_order() -> None:
    lines = [
        ((10.0, 10.0, 50.0, 20.0), "1"),
        ((40.0, 60.0, 300.0, 74.0), "Introduction to the method."),
        ((40.0, 80.0, 300.0, 94.0), "Second sentence continues."),
        ((40.0, 200.0, 300.0, 214.0), "Table 1: Main results."),
    ]
    matched_noise, idx = document_card._match_paragraph_boxes(
        "Unrelated paragraph mentioning 1 somewhere inside.", lines, 0
    )
    assert matched_noise == [] and idx == 0
    matched_intro, idx = document_card._match_paragraph_boxes(
        "Introduction to the method. Second sentence continues.", lines, idx
    )
    assert matched_intro == [lines[1][0], lines[2][0]] and idx == 3
    matched_cap, idx = document_card._match_paragraph_boxes("Table 1: Main results.", lines, idx)
    assert matched_cap == [lines[3][0]] and idx == 4


def test_hidden_inside_hides_sandwiched_form_xobject_labels_only() -> None:
    def _frag(seg: int, text: str) -> Any:
        return type("F", (), {"seg": seg, "text": text})()

    f1 = _frag(1, "Attention Visualizations")
    f2 = _frag(2, "<EOS> <pad> <pad> <pad>")
    f3 = _frag(3, "This is a real multi-sentence paragraph. It must stay visible.")
    f4 = _frag(4, "Figure 3: Attention weights.")
    positioned = [
        (KbClipRect(x=0.1, y=0.08, w=0.4, h=0.03), f1),
        (KbClipRect(x=0.1, y=0.40, w=0.6, h=0.05), f4),
    ]
    fig_rect = KbClipRect(x=0.15, y=0.12, w=0.7, h=0.25)
    hidden = figures._hidden_inside(
        fig_rect,
        positioned,
        "Figure 3: Attention weights.",
        page_fragments=[f1, f2, f3, f4],
        kind="picture",
    )
    assert hidden == [2]


def test_pipe_captions_match_and_prose_does_not() -> None:
    assert figures._FIGURE_CAPTION.match("Figure 1 | AIME accuracy during training")
    assert figures._TABLE_CAPTION.match("Table 2 | An interesting aha moment")
    assert figures._TABLE_CAPTION.match("Таблица 1 | Результаты")
    assert figures._FIGURE_CAPTION.match("Figure 1 shows the trend") is None
    assert figures._TABLE_CAPTION.match("Table 2 shows that LoRA matches") is None


async def test_after_seg_never_references_sibling_hidden_seg(
    kb_app: FastAPI, kb_client: httpx.AsyncClient, monkeypatch: pytest.MonkeyPatch,
) -> None:
    import base64
    import io

    await connect(kb_client, kb_app.state.runtime)
    kb: KnowledgeService = kb_app.state.runtime.kb
    img = Image.new("RGB", (400, 600), "white")
    buf = io.BytesIO()
    img.save(buf, "WEBP")
    webp = buf.getvalue()
    asset_id = hashlib.sha256(webp).hexdigest()
    b64 = base64.b64encode(webp).decode("ascii")
    html = (
        '<!doctype html><html><body>'
        '<section data-page="1" data-width="400" data-height="600" data-blocked="0">'
        f'<figure data-asset="{asset_id}" data-box="0.00,0.00,400.00,600.00">'
        f'<svg width="400" height="600"><use href="#asset-{asset_id}"/></svg></figure>'
        '<p data-text="1" data-box="40.00,120.00,360.00,144.00">0 1 2 3 axis ticks inside fig1</p>'
        '<p data-text="1" data-box="40.00,420.00,360.00,444.00">Figure 2 | Bottom plot.</p>'
        '</section>'
        '<svg width="0" height="0"><defs>'
        f'<image id="asset-{asset_id}" width="400" height="600" href="data:image/webp;base64,{b64}"/>'
        '</defs></svg></body></html>'
    ).encode()
    origin = Origin.model_validate({
        "type": "file",
        "display_format": "document",
        "stored_sha256": hashlib.sha256(html).hexdigest(),
        "page_count": 1,
    })
    frags = [
        FragmentInput("0 1 2 3 axis ticks inside fig1", page=1),
        FragmentInput("Figure 2 | Bottom plot.", page=1),
    ]
    doc = kb.create_material(kb.create_folder("Sibling").id, "TwoFigs", "pdf", frags, origin=origin)
    (doc.directory / SERVICE_DIR / document_card.CARD_NAME).write_bytes(html)
    monkeypatch.setattr(figures, "_layout", lambda _: [
        figures.KbPageRegion(kind="chart", rect=KbClipRect(x=0.1, y=0.10, w=0.8, h=0.20), label=None),
        figures.KbPageRegion(kind="table", rect=KbClipRect(x=0.1, y=0.45, w=0.8, h=0.20), label=None),
    ])
    items = (await kb_client.get(f"/kb/materials/{doc.manifest.id}/figures")).json()["figures"]
    all_hidden = {s for item in items for s in item["hidden_segs"]}
    assert 1 in all_hidden
    assert all(item["after_seg"] not in all_hidden for item in items)
