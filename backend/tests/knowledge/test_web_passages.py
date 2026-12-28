"""A citation must point to what was actually read, across both chat adapters."""
from __future__ import annotations

import json
from collections.abc import Iterator

import pytest

from skaz.knowledge.answer_blocks.part import BlockPart
from skaz.knowledge.api.chats import Presenter
from skaz.knowledge.chats.model import TextPart, WebCitePart, part_from_json, part_to_json
from skaz.knowledge.chats.parsing import StreamParser, WebCiteToken
from skaz.knowledge.chats.resolve import MaterialReader
from skaz.knowledge.chats.text import agent_text
from skaz.knowledge.mcp.bb_projection import project_answer
from skaz.knowledge.permissions.search_rules import WebRules
from skaz.knowledge.permissions.web_passages import passage_refs
from skaz.knowledge.service import KnowledgeService

from .test_browser_policy import PAGE
from .test_browser_tools import CHILD, Browsing
from .test_web_read import payload

PARAGRAPH = "В опыте участвовали 74 человека. В контрольную группу вошли 36 из них."
UNAVAILABLE = (TextPart("[Web source unavailable]"),)


@pytest.fixture
def browser(ready: KnowledgeService) -> Iterator[Browsing]:
    session = Browsing(ready)
    try:
        yield session
    finally:
        session.browser.close()
        session.reader.close()
        session.broker.close()


def test_never_quote_clipped_edges_or_two_word_menu_items() -> None:
    text = f"the end of an earlier sentence. {PARAGRAPH}\n\nTwo words.\n A final fact is true! Later it"
    refs = passage_refs(text, starts_mid=True, ends_mid=True)
    assert [text[r["start"]:r["end"]] for r in refs] == [PARAGRAPH, "A final fact is true!"]
    assert not passage_refs("Only part of a statement", ends_mid=True)
    assert not passage_refs("tail of one sentence.", starts_mid=True)
    text = ("The score increased by 1.25 points. " * 100).strip()
    pieces = [text[r["start"]:r["end"]] for r in passage_refs(text)]
    assert len(pieces) > 1 and all(p.endswith("points.") for p in pieces)
    assert " ".join(pieces) == text
    assert len(passage_refs((PARAGRAPH + "\n") * 90)) <= 24


async def test_find_prioritizes_the_match_and_paging_preserves_whole_sentences(
        browser: Browsing, ready: KnowledgeService) -> None:
    text = ("Complete sentence in navigation list.\n" * 150 + "This is my lead.\n"
            + "Another sentence in navigation list.\n" * 150 + PARAGRAPH * 3)
    browser.desktop.pages[PAGE] = {"text": text}
    first = await browser.open_page()
    match = payload(await browser.read(snapshot_id=first["snapshot_id"], find="my lead"))
    ref = next(r for r in match["passages"] if "my lead" in r["lead"])
    part, = project_answer(MaterialReader(ready), None, "chat", ref["cite"])
    assert isinstance(part, WebCitePart) and part.text == "This is my lead."
    rest = payload(await browser.read(snapshot_id=first["snapshot_id"], offset=first["next_offset"]))
    assert first["text"] + rest["text"] == text
    assert first["text"].rstrip().endswith(".")
    assert rest["passages"][0]["lead"].startswith("Another sentence")


async def test_issued_passage_projects_offline_only_in_origin_chat(
        browser: Browsing, ready: KnowledgeService) -> None:
    browser.desktop.pages[PAGE] = {"title": "Results", "text": "МЕНЮ\n" + PARAGRAPH + "\nUnrelated text."}
    read = await browser.open_page()
    reader = MaterialReader(ready)
    token = read["passages"][0]["cite"]
    key = token[3:-1]
    stream = StreamParser()
    assert [item for ch in token for item in stream.feed(ch)] == [WebCiteToken(key)]
    assert project_answer(reader, None, "other", token) == UNAVAILABLE
    assert project_answer(reader, None, "chat", "⟦w:wp-aaaaaaaaaaaa⟧") == UNAVAILABLE
    assert not project_answer(reader, None, "chat", token[:-1] + "|fake quote⟧")
    with ready.db.read() as db:
        assert db.execute("SELECT count(*) FROM web_citations").fetchone()[0] == 0
    browser.desktop.pages[PAGE]["text"] = "Changed after the first read."
    await browser.read()
    browser.browser.close()
    n = len(browser.desktop.requests)
    parts = project_answer(reader, None, "chat", "36 из 74." + token)
    expected = WebCitePart(key, "Results", PAGE, PARAGRAPH, read["fetched_at"])
    assert parts == (TextPart("36 из 74."), expected)
    assert part_from_json(part_to_json(expected)) == expected
    assert Presenter(ready).part(expected).model_dump() == part_to_json(expected)
    assert agent_text(parts) == "36 из 74." + token
    assert project_answer(reader, None, "chat", token) == (expected,)
    assert project_answer(reader, None, "other", token) == UNAVAILABLE
    assert len(browser.desktop.requests) == n
    with ready.db.write() as db:
        assert db.execute("SELECT count(*) FROM web_citations").fetchone()[0] == 1
        db.execute("DELETE FROM chat_threads WHERE id='chat'")
        assert db.execute("SELECT count(*) FROM web_citations").fetchone()[0] == 0
    assert project_answer(reader, None, "chat", token) == UNAVAILABLE
    with ready.db.read() as db:
        assert db.execute("SELECT count(*) FROM web_citations").fetchone()[0] == 0


def test_adjacent_unverified_citations_share_one_notice_without_creating_a_source(
    ready: KnowledgeService,
) -> None:
    reader = MaterialReader(ready)
    marker = "⟦w:wp-aaaaaaaaaaaa⟧"
    native = "\ue200cite\ue202turn0search0\ue201"
    group = f"{marker}{marker}, {native} citeturn1view1"
    assert project_answer(reader, None, "chat", group) == UNAVAILABLE
    assert project_answer(reader, None, "chat", f"One {group}. Two {marker}.") == (
        TextPart("One [Web source unavailable]. Two [Web source unavailable]."),
    )
    assert not project_answer(reader, None, "chat", "⟦w:wp-aaaaaaaaaaaa|made up⟧")
    with ready.db.read() as db:
        assert db.execute("SELECT count(*) FROM web_citations").fetchone()[0] == 0


async def test_follow_cites_final_page_and_rechecks_permissions(
        browser: Browsing, ready: KnowledgeService) -> None:
    browser.desktop.pages[PAGE]["links"] = [{"title": "Full paper", "url": CHILD}]
    browser.desktop.pages[CHILD] = {"text": PARAGRAPH}
    root = await browser.open_page()
    assert not root["passages"]
    child = payload(await browser.read(snapshot_id=root["snapshot_id"], follow=1))
    token = child["passages"][0]["cite"]
    reader = MaterialReader(ready)
    browser.rules.set_global(WebRules(never=("python.org",)))
    assert project_answer(reader, None, "chat", token) == UNAVAILABLE
    with ready.db.read() as db:
        assert db.execute("SELECT count(*) FROM web_citations").fetchone()[0] == 0
    browser.rules.set_global(WebRules())
    part, = project_answer(reader, None, "chat", token)
    assert isinstance(part, WebCitePart) and part.url == CHILD and part.text == PARAGRAPH


async def test_block_keeps_separate_checked_paragraphs_on_one_page(
        browser: Browsing, ready: KnowledgeService) -> None:
    other = "The next trial included more participants."
    browser.desktop.pages[PAGE] = {"text": PARAGRAPH + "\n\n" + other}
    result = await browser.open_page()
    steps = [{"title": f"Step {i}", "cite": ref["cite"]} for i, ref in enumerate(result["passages"])]
    data = {"type": "steps", "steps": [*steps, {"title": "Unsupported", "cite": "w:wp-0123456789ab"}]}
    text = "```skaz-block\n" + json.dumps(data) + "\n```"
    block, = project_answer(MaterialReader(ready), None, "chat", text)
    assert isinstance(block, BlockPart) and block.hidden == 1
    assert part_from_json(part_to_json(block)) == block
    sources = Presenter(ready).part(block).model_dump()["sources"]
    assert [s["passage"]["text"] for s in sources] == [PARAGRAPH, other]
    assert all(s["url"] == PAGE for s in sources)
    assert "w:wp-" in agent_text((block,))


async def test_html_reader_and_continuation_use_verbatim_offsets(
        browser: Browsing, ready: KnowledgeService) -> None:
    await browser.open_page()
    page = payload(await browser.read(mode="html"))
    piece = payload(await browser.read(mode="html", snapshot_id=page["snapshot_id"], offset=8))
    assert len(browser.html_requests) == 1
    for data in (page, piece):
        ref = data["passages"][0]
        part, = project_answer(MaterialReader(ready), None, "chat", ref["cite"])
        assert isinstance(part, WebCitePart) and part.url == PAGE
        assert part.text == data["text"][ref["start"]:ref["end"]]
        assert part.text.startswith("Plain text by static reader.")
