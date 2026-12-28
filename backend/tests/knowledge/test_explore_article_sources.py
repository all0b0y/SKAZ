"""Offline checks for the links actually requested and the text handed to Explore."""

from __future__ import annotations

from datetime import UTC, datetime
from typing import Any

import httpx
import pytest

from skaz.knowledge.api.schemas_science import KbScienceLocation
from skaz.knowledge.science.client import ScienceGateway
from skaz.knowledge.science.fulltext import MIN_TEXT_LETTERS
from tests.knowledge.test_b1_science import Bases, enable, ok_bytes, status
from tests.knowledge.test_b1_science import bases as bases
from tests.knowledge.test_b1_science import gateway as gateway
from tests.knowledge.test_b1_science import secrets as secrets
from tests.knowledge.test_b1_science import sleeps as sleeps
from tests.knowledge.test_b2_funnel import work
from tests.knowledge.test_explore_agents import Papers, main_agent
from tests.knowledge.test_explore_agents import topic as topic
from tests.knowledge.test_explore_main_agent import answers, calls, said
from tests.knowledge.test_fx3_explore_discuss import env as env

HOST = "archive.example"
ROOT = f"https://{HOST}"
BODY = "We counted cells and compared their shapes in each of the samples. " * 40


async def register(
    gateway: ScienceGateway, path: str, *, abstract: str | None = None, doi: str | None = None,
) -> str:
    await enable(gateway)
    paper = work(8, abstract=abstract, doi=doi, locations=[
        KbScienceLocation(url=ROOT + path, kind="open_page", open_access=True),
    ])
    gateway.store.save_works([paper], datetime.now(UTC))
    return paper.id


@pytest.mark.parametrize("path", ["/entry/7165/view", "/index.php?id=7165"])
async def test_only_the_final_record_identifies_a_file(
    gateway: ScienceGateway, bases: Bases, path: str,
) -> None:
    work_id = await register(gateway, "/entry/8001")
    bases.on(HOST, "/entry/8001", lambda _: httpx.Response(302, headers={"location": path}))
    page = b"""
        <a href="/files/8001/full.txt">before redirect</a>
        <a href="/files/71659/full.txt">another number</a>
        <a href="/files/x7165.txt">another identifier</a>
        <a href="/files/99.txt#7165">fragment</a>
        <a href="/files/7165.txt">copy</a>"""
    bases.on(HOST, path.split("?")[0], ok_bytes(page, "text/html"))
    bases.on(HOST, "/files/7165.txt", ok_bytes(BODY.encode(), "text/plain"))

    assert (await gateway.read_text(work_id)).text == BODY.strip()
    assert await gateway.open_text_url(work_id) == ROOT + "/files/7165.txt"
    assert [r.url.path for r in bases.requests] == ["/entry/8001", path.split("?")[0], "/files/7165.txt"] * 2


async def test_doi_is_decoded_and_compared_whole(gateway: ScienceGateway, bases: Bases) -> None:
    work_id = await register(gateway, "/article/view/28", doi="10.4321/d.123")
    page = b"""
        <a href="/article/other.pdf">other</a>
        <a href="/view/28/body.pdf">short</a>
        <a href="/files/10.4321/d.1230.pdf">different</a>
        <a href="/files/10.4321%2FD.123.pdf">same</a>"""
    bases.on(HOST, "/article/view/28", ok_bytes(page, "text/html"))
    bases.on(HOST, "/files/10.4321/D.123.pdf", ok_bytes(b"%PDF-1.6", "application/pdf"))

    assert await gateway.read_pdf(work_id) is not None
    assert [r.url.path for r in bases.requests] == ["/article/view/28", "/files/10.4321/D.123.pdf"]


async def test_doi_suffix_is_not_a_separate_record_number(gateway: ScienceGateway, bases: Bases) -> None:
    work_id = await register(gateway, "/article/10.4321/70559", doi="10.4321/70559")
    page = b"""
        <a href="/file/10.4322/70559.pdf">different registrant</a>
        <a href="/file/70559.pdf">suffix alone</a>
        <a href="/print?doi=10.4321%2F70559" type="application/pdf">this paper</a>"""
    bases.on(HOST, "/article/10.4321/70559", ok_bytes(page, "text/html"))
    bases.on(HOST, "/print", ok_bytes(b"%PDF-1.6", "application/pdf"))

    assert await gateway.read_pdf(work_id) is not None
    assert [r.url.path for r in bases.requests] == ["/article/10.4321/70559", "/print"]


async def test_do_not_follow_ambiguous_record_addresses(gateway: ScienceGateway, bases: Bases) -> None:
    work_id = await register(gateway, "/items/16450")
    page = b"""
        <a href="/files/16450/%2e%2e/99775.pdf">different directory</a>
        <a href="/items/16450/file.pdf?id=99775">different record</a>
        <a href="/print?id=16450&amp;format=pdf">this paper</a>"""
    bases.on(HOST, "/items/16450", ok_bytes(page, "text/html"))
    bases.on(HOST, "/print", ok_bytes(b"%PDF-1.6", "application/pdf"))

    assert (await gateway.read_text(work_id)).kind == "abstract_only"
    assert await gateway.read_pdf(work_id) is not None
    assert [r.url.path for r in bases.requests] == ["/items/16450", "/items/16450", "/print"]


async def test_named_link_precedes_alternates_and_pdf_stays_on_click(
    gateway: ScienceGateway, bases: Bases,
) -> None:
    work_id = await register(gateway, "/items/9011", abstract=BODY)
    page = b"""
        <link rel="alternate" type="application/atom+xml" href="/feed">
        <link rel="alternate" hreflang="es" type="text/html" href="/es">
        <link rel="alternate" type="application/pdf" href="/print">
        <link rel="alternate" type="text/markdown; charset=UTF-8" href="/source">
        <meta name="citation_pdf_url" content="/original">
        <meta name="citation_fulltext_html_url" content="/web">"""
    bases.on(HOST, "/items/9011", ok_bytes(page, "text/html"))
    bases.on(HOST, "/web", ok_bytes(f"<article><p>{BODY}</p></article>".encode(), "text/html"))
    bases.on(HOST, "/source", ok_bytes((BODY * 3).encode(), "text/markdown"))
    bases.on(HOST, "/original", status(404))
    bases.on(HOST, "/print", ok_bytes(b"%PDF-1.6", "application/pdf"))

    assert (await gateway.read_text(work_id)).source_url == ROOT + "/source"
    assert [r.url.path for r in bases.requests] == ["/items/9011", "/web", "/source"]
    pdf = await gateway.read_pdf(work_id)
    assert pdf and pdf.url == ROOT + "/print"
    assert [r.url.path for r in bases.requests[3:]] == ["/items/9011", "/original", "/print"]


async def test_unavailable_pdf_leaves_the_article_on_the_page(
    gateway: ScienceGateway, bases: Bases,
) -> None:
    work_id = await register(gateway, "/items/5012")
    page = (f'<html><head><meta name="citation_pdf_url" content="/get"></head>'
            f'<body><article><p>{BODY}</p></article></body></html>')
    bases.on(HOST, "/items/5012", ok_bytes(page.encode(), "text/html"))
    bases.on(HOST, "/get", status(503))

    assert await gateway.read_pdf(work_id) is None
    assert (await gateway.read_text(work_id)).text == BODY.strip()
    assert [r.url.path for r in bases.requests].count("/get") == 1


async def test_annotated_plain_text_uses_the_same_threshold(gateway: ScienceGateway, bases: Bases) -> None:
    work_id = await register(gateway, "/download.txt", abstract=BODY)
    summary = BODY[:700].upper() + "\nResearch design\n" + BODY[700:]
    bases.on(HOST, "/download.txt", ok_bytes(summary.encode(), "text/plain"))
    assert (await gateway.read_text(work_id)).kind == "abstract_only"
    assert await gateway.open_text_url(work_id) is None

    article = BODY + "β" * MIN_TEXT_LETTERS
    bases.on(HOST, "/download.txt", ok_bytes(article.encode(), "text/plain"))
    assert (await gateway.read_text(work_id)).text == article
    assert await gateway.open_text_url(work_id) == ROOT + "/download.txt"


async def test_short_text_file_with_no_catalogue_abstract_keeps_its_old_threshold(
    gateway: ScienceGateway, bases: Bases,
) -> None:
    work_id = await register(gateway, "/note.md")
    note = "# A short communication\n" + BODY[:500]
    bases.on(HOST, "/note.md", ok_bytes(note.encode(), "text/markdown"))
    assert (await gateway.read_text(work_id)).text == note.strip()


async def test_arxiv_location_without_a_separate_identifier_is_still_read(
    gateway: ScienceGateway, bases: Bases,
) -> None:
    await enable(gateway)
    path = "/html/2501.07158"
    url = "https://arxiv.org" + path
    paper = work(9, locations=[KbScienceLocation(url=url, kind="arxiv_html", open_access=True)])
    gateway.store.save_works([paper], datetime.now(UTC))
    bases.on("arxiv.org", path, ok_bytes(f"<html><body><p>{BODY}</p></body></html>".encode(), "text/html"))
    assert (await gateway.read_text(paper.id)).source_url == url
    assert await gateway.open_text_url(paper.id) == url


async def test_the_gateway_keeps_the_actual_end_of_a_large_article(
    gateway: ScienceGateway, bases: Bases,
) -> None:
    work_id = await register(gateway, "/data/paper.txt")
    article = BODY * 140 + "The final paragraph."
    bases.on(HOST, "/data/paper.txt", ok_bytes(article.encode(), "text/plain"))
    assert (await gateway.read_text(work_id)).text == article


async def test_two_long_papers_share_space_and_omitted_words_cannot_prove_a_claim(
    env: Any, topic: dict[str, Any], monkeypatch: pytest.MonkeyPatch,
) -> None:
    (first,) = env.runtime.kb_topics.store.papers(topic["id"])
    second = work(2, title="A second analysis")
    env.runtime.kb_explore.store.add_finding(
        run_id=first.run_id, task_id=None, area_id=None, work_id=second.id, channel="search",
        label="new", reason="new", theses=[], details={"work": second.model_dump(mode="json")},
    )
    middle = "The result is uncertain because our samples were biased."
    end = "Further experiments are needed to assess the effect."
    paper = "First observation." + BODY * 55 + middle + BODY * 55 + end
    monkeypatch.setattr(env.runtime.kb_explore, "science", Papers(paper))
    answers(env, said(quote=middle), said(quote=end))
    talk = await main_agent(env)
    await talk.ask("Compare these papers.")
    answer = await talk.data("skaz_ask_specialist", topic_id=topic["id"], question="How do they differ?",
                             work_ids=[first.work_id, second.id])
    assert len(env.turns) == 2 and answer["from_the_papers"][0]["passage_found"]
    for turn in env.turns:
        assert sum(len(m.content) for m in turn.messages) + len(turn.instructions) < 300_000
        prompt = turn.messages[0].content
        assert prompt.count(end) == prompt.count("First observation.") == 2
        assert middle not in prompt
    assert [item["what"] for item in answer["read"]] == ["part of the full text"] * 2
    (card,) = await calls(env, talk)
    assert all(r["part"] and not r["full_text"] for r in card["answer"]["read"])
