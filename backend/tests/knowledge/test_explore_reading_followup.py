"""Two corrections to the reading of papers, found on real pages on 27 December 2026 after stage 1.

The gateway, the extraction and the reading desk are the real ones. Only the network and the agents are
played.
"""

from __future__ import annotations

from typing import Any

import pytest

from tests.knowledge.test_b1_science import Bases, ok_bytes
from tests.knowledge.test_b1_science import bases as bases
from tests.knowledge.test_b1_science import gateway as gateway
from tests.knowledge.test_b1_science import secrets as secrets
from tests.knowledge.test_b1_science import sleeps as sleeps
from tests.knowledge.test_explore_agents import Papers, main_agent
from tests.knowledge.test_explore_agents import topic as topic
from tests.knowledge.test_explore_main_agent import answers, said
from tests.knowledge.test_explore_reading_whole import (
    BODY,
    HOST,
    LONG_ABSTRACT,
    PAGE,
    TITLE,
    known,
    page_of,
    paper_at,
)
from tests.knowledge.test_fx3_explore_discuss import env as env

PLACES = (
    "Aberdeen",
    "Bergen",
    "Cork",
    "Dresden",
    "Exeter",
    "Fribourg",
    "Ghent",
    "Hamburg",
    "Innsbruck",
    "Jena",
)
FIELDS = (
    "Acoustics",
    "Thermal Engineering",
    "Applied Chemistry",
    "Robotics",
    "Fuel Research",
    "Crystal Growth",
    "Marine Safety",
    "Road Building",
    "Surface Physics",
    "Food Science",
)
NAMES = [f"{place} Society of {field}" for field in FIELDS for place in PLACES]


def shop(rows: str) -> bytes:
    """The page of a bookshop: it knows the title of the paper and holds no word of it."""
    return (
        f"<html><head><title>{TITLE} - shop</title></head><body><h1>{TITLE}</h1><span>Price: $54</span>"
        f"<div class='brands'>{rows}</div></body></html>"
    ).encode()


@pytest.mark.parametrize("abstract", [LONG_ABSTRACT, None])
@pytest.mark.parametrize(
    "row", ["<div><a href='/b/{n}'>{name}</a></div>", "<p>{name}</p>", "<li>{name}</li>"]
)
async def test_a_list_of_names_is_not_the_text_of_a_paper(
    gateway: Any, bases: Bases, row: str, abstract: str | None
) -> None:
    work_id = await known(gateway, paper_at(PAGE, abstract=abstract))
    rows = "".join(row.format(n=n, name=name) for n, name in enumerate(NAMES))
    bases.on(HOST, "/articles/s41-7730", ok_bytes(shop(rows), "text/html"))
    text = await gateway.read_text(work_id)
    assert (text.kind, text.text, text.source_url) == ("abstract_only", abstract or "", None)
    assert await gateway.open_text_url(work_id) is None


async def test_after_a_list_of_names_the_next_open_page_is_read(gateway: Any, bases: Bases) -> None:
    other = f"https://{HOST}/copy/7730"
    work_id = await known(gateway, paper_at(PAGE, other))
    rows = "".join(f"<p>{name}</p>" for name in NAMES)
    bases.on(HOST, "/articles/s41-7730", ok_bytes(shop(rows), "text/html"))
    bases.on(HOST, "/copy/7730", ok_bytes(page_of(*BODY), "text/html"))
    text = await gateway.read_text(work_id)
    assert (text.kind, text.source_url) == ("open_page", other)
    assert all(block in text.text for block in BODY)


@pytest.mark.parametrize(
    "blocks",
    [
        [f"We slept {n} hours. The lamp was off. Nobody spoke to us." for n in range(60)],
        [
            f"睡眠の質は{n}日目の夜に測定され、参加者は同じ部屋で静かに過ごしたことが確認された。"
            for n in range(60)
        ],
        [*BODY, *NAMES],
    ],
)
async def test_a_paper_of_short_paragraphs_is_still_a_paper(
    gateway: Any, bases: Bases, blocks: list[str]
) -> None:
    work_id = await known(gateway, paper_at(PAGE))
    bases.on(HOST, "/articles/s41-7730", ok_bytes(page_of(*blocks), "text/html"))
    text = await gateway.read_text(work_id)
    assert (text.kind, text.source_url) == ("open_page", PAGE)


async def test_a_text_file_with_broken_lines_is_still_a_paper(gateway: Any, bases: Bases) -> None:
    words = " ".join(BODY).split()
    lines = "\n".join(" ".join(words[at : at + 8]) for at in range(0, len(words), 8))
    url = f"https://{HOST}/articles/7730.txt"
    work_id = await known(gateway, paper_at(url))
    bases.on(HOST, "/articles/7730.txt", ok_bytes(lines.encode(), "text/plain"))
    text = await gateway.read_text(work_id)
    assert (text.kind, text.text) == ("open_page", lines)


async def test_a_paper_saved_with_only_its_abstract_is_still_read_on_its_open_page(
    env: Any, topic: dict[str, Any], monkeypatch: pytest.MonkeyPatch
) -> None:
    """An abstract in Materials is not the whole text, and it does not close the way to the whole text."""
    (first,) = env.runtime.kb_topics.store.papers(topic["id"])
    abstract = "We studied how agents share their steps. " * 12
    monkeypatch.setattr(env.runtime.kb_explore, "science", Papers(abstract, kind="abstract_only"))
    added = await env.runtime.kb_explore.add_to_materials(first.id)
    assert added.content == "abstract_only"
    end = "The limitation is that only twelve agents took part."
    monkeypatch.setattr(env.runtime.kb_explore, "science", Papers("We begin with a question. " * 400 + end))
    answers(env, said(quote=end))
    talk = await main_agent(env)
    await talk.ask("Какие ограничения у этой статьи?")
    result = await talk.data(
        "skaz_ask_specialist", topic_id=topic["id"], question="What are the limits?", work_ids=[first.work_id]
    )
    assert end in str(env.turns[0].messages[-1].content)
    assert result["read"][0]["what"] == "full text" and result["from_the_papers"][0]["passage_found"]
