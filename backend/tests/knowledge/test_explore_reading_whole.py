"""What a specialist reads is this paper, and all of it. Acceptance tests of the audit of 27 December 2026.

The gateway, the extraction and the reading desk are the real ones. Only the network and the agents are
played.
"""

from __future__ import annotations

import re
from datetime import UTC, datetime
from types import SimpleNamespace
from typing import Any

import pytest

from skaz.knowledge.api.schemas_science import KbScienceLocation, KbScienceWork
from tests.knowledge.test_b1_science import Bases, enable, ok_bytes, status
from tests.knowledge.test_b1_science import bases as bases
from tests.knowledge.test_b1_science import gateway as gateway
from tests.knowledge.test_b1_science import secrets as secrets
from tests.knowledge.test_b1_science import sleeps as sleeps
from tests.knowledge.test_b2_funnel import parts as parts
from tests.knowledge.test_b2_funnel import work
from tests.knowledge.test_explore_agents import Papers, main_agent, specialist, topics
from tests.knowledge.test_explore_agents import topic as topic
from tests.knowledge.test_explore_main_agent import answers, said
from tests.knowledge.test_fx2_explore_materials import finding, pdf_bytes, use_gateway
from tests.knowledge.test_fx2_explore_materials import network as network
from tests.knowledge.test_fx3_explore_discuss import env as env

HOST = "journal.example.org"
PAGE = f"https://{HOST}/articles/s41-7730"
TITLE = "Late caffeine and the timing of human sleep"
ABSTRACT = (
    "Caffeine late in the day is common, yet its effect on the timing of sleep is disputed. We gave "
    "thirty-one adults a fixed dose at three hours of the evening and recorded sleep in the laboratory. "
    "Sleep began "
    "later after every dose, and the shift was largest when the dose came one hour before bed. "
)
#: As long as a real one: on its own it passes any threshold of length that a whole page has to pass.
LONG_ABSTRACT = ABSTRACT * 9 + "These findings set a limit for the last cup of the day."
BODY = [
    f"Measurement {n} was taken in a dark room, and participant group {n} slept {n + 3} minutes less than "
    f"the group that drank water, which we confirmed twice."
    for n in range(1, 41)
]
FOREIGN = (
    "This policy explains how the library uses cookies and protects the privacy of everyone who visits it. "
)


def page_of(*blocks: str, head: str = "", foot: str = "") -> bytes:
    text = "".join(f"<p>{block}</p>" for block in blocks)
    return (
        f"<html><head><title>{TITLE}</title>{head}</head><body><article><h1>{TITLE}</h1>{text}</article>"
        f"<footer>{foot}</footer></body></html>"
    ).encode()


def foreign_page() -> bytes:
    return (
        "<html><head><title>Policies</title></head><body><article>"
        + "".join(f"<p>{FOREIGN} Rule {n} applies to every visitor.</p>" for n in range(60))
        + "</article></body></html>"
    ).encode()


def paper_at(*urls: str, abstract: str | None = LONG_ABSTRACT, arxiv_id: str | None = None) -> KbScienceWork:
    made = work(
        1,
        title=TITLE,
        abstract=abstract,
        topics=["T1"],
        locations=[KbScienceLocation(url=url, kind="open_page", open_access=True) for url in urls],
    )
    return made.model_copy(update={"id": "W4400000077", "provider_id": "W4400000077", "arxiv_id": arxiv_id})


async def known(gateway: Any, paper: KbScienceWork) -> str:
    await enable(gateway)
    gateway.store.save_works([paper], datetime.now(UTC))
    return paper.id


# -- this paper and no other page ------------------------------------------------------------------------


@pytest.mark.parametrize(
    "link",
    [
        "/web_policies.html",
        "https://www.library.example.gov/web_policies.html",
        "https://code.example.com/publisher/thesaurus/blob/master/README.md",
        "https://support.example.com/en/software/stat.html#documentation",
        "/articles/s41-9999.html",
        "/terms.txt",
    ],
)
async def test_the_paper_is_read_from_its_own_page_whatever_the_page_links_to(
    gateway: Any, bases: Bases, link: str
) -> None:
    work_id = await known(gateway, paper_at(PAGE))
    bases.on(
        HOST,
        "/articles/s41-7730",
        ok_bytes(page_of(ABSTRACT, *BODY, foot=f'<a href="{link}">More</a>'), "text/html"),
    )
    target = link if link.startswith("https") else f"https://{HOST}{link}"
    host, path = re.fullmatch(r"https://([^/]+)([^#]*).*", target).groups()  # type: ignore[union-attr]
    kind = "text/html" if ".html" in link else "text/plain"
    bases.on(host, path, ok_bytes(foreign_page() if kind == "text/html" else FOREIGN.encode() * 60, kind))

    text = await gateway.read_text(work_id)

    assert (text.kind, text.source_url) == ("open_page", PAGE)
    assert all(block in text.text for block in BODY) and "cookies" not in text.text
    # A page that is not the paper is not even asked for.
    assert path not in [request.url.path for request in bases.requests]


async def test_a_page_without_the_paper_gives_the_abstract_and_not_the_page_it_links_to(
    gateway: Any, bases: Bases
) -> None:
    work_id = await known(gateway, paper_at(PAGE))
    bases.on(
        HOST,
        "/articles/s41-7730",
        ok_bytes(
            b"<html><head><title>Checking your browser</title></head><body><p>Checking your browser</p>"
            b'<a href="/web_policies.html">Policies</a></body></html>',
            "text/html",
        ),
    )
    bases.on(HOST, "/web_policies.html", ok_bytes(foreign_page(), "text/html"))
    text = await gateway.read_text(work_id)
    assert (text.kind, text.text) == ("abstract_only", LONG_ABSTRACT)
    assert await gateway.open_text_url(work_id) is None


async def test_the_full_text_that_the_page_itself_names_is_read(gateway: Any, bases: Bases) -> None:
    """Journals name it for machines, often on another host of theirs."""
    work_id = await known(gateway, paper_at(PAGE))
    bases.on(
        HOST,
        "/articles/s41-7730",
        ok_bytes(
            page_of(
                LONG_ABSTRACT,
                foot='<a href="/web_policies.html">Policies</a>',
                head='<meta name="citation_fulltext_html_url" content="https://full.example.net/doc/88/view">',
            ),
            "text/html",
        ),
    )
    bases.on(HOST, "/web_policies.html", ok_bytes(foreign_page(), "text/html"))
    bases.on("full.example.net", "/doc/88/view", ok_bytes(page_of(ABSTRACT, *BODY), "text/html"))
    text = await gateway.read_text(work_id)
    assert (text.kind, text.source_url) == ("open_page", "https://full.example.net/doc/88/view")
    assert all(block in text.text for block in BODY)


# -- an abstract is not a full text ----------------------------------------------------------------------


@pytest.mark.parametrize(
    "around",
    [
        [],
        [
            "Buy this article for 35 USD.",
            "Related: Coffee and blood pressure. Tea and attention. Naps at work.",
        ],
        [
            "Published 3 March 2024. Received 9 October 2023. " * 4,
            "Cited by 41 articles. Share this page. " * 4,
        ],
    ],
)
async def test_a_page_with_the_abstract_alone_is_an_abstract(
    gateway: Any, bases: Bases, around: list[str]
) -> None:
    work_id = await known(gateway, paper_at(PAGE))
    bases.on(HOST, "/articles/s41-7730", ok_bytes(page_of("Abstract", LONG_ABSTRACT, *around), "text/html"))
    text = await gateway.read_text(work_id)
    assert (text.kind, text.text) == ("abstract_only", LONG_ABSTRACT)
    assert await gateway.open_text_url(work_id) is None


async def test_an_abstract_that_the_page_sets_in_parts_is_still_an_abstract(
    gateway: Any, bases: Bases
) -> None:
    """A journal gives each part a heading and its own typography; the catalogue keeps one plain line."""
    parts = {
        name: " ".join(
            f'{name} point {n}: the group\'s sleep, measured at home, was "{n + 2}" minutes '
            f"shorter - and later - than before."
            for n in range(1, 9)
        )
        for name in ("Background", "Methods", "Findings", "Interpretation")
    }
    paper = paper_at(PAGE, abstract=" ".join(f"{name} {said}" for name, said in parts.items()))
    work_id = await known(gateway, paper)
    shown = "".join(
        f"<h3>{name}</h3><p>"
        + said.replace("group's", "group\u2019s")
        .replace(" - ", " \u2013 ")
        .replace('was "', "was \u201c")
        .replace('" minutes', "\u201d minutes")
        .replace(". ", ".\n   ")
        + "</p>"
        for name, said in parts.items()
    )
    bases.on(
        HOST,
        "/articles/s41-7730",
        ok_bytes(
            f"<html><body><article><h1>{TITLE}</h1>{shown}</article></body></html>".encode(), "text/html"
        ),
    )
    assert (await gateway.read_text(work_id)).kind == "abstract_only"
    assert await gateway.open_text_url(work_id) is None


async def test_a_paper_that_begins_with_its_abstract_is_a_full_text(gateway: Any, bases: Bases) -> None:
    work_id = await known(gateway, paper_at(PAGE))
    bases.on(HOST, "/articles/s41-7730", ok_bytes(page_of(LONG_ABSTRACT, *BODY), "text/html"))
    text = await gateway.read_text(work_id)
    assert text.kind == "open_page" and all(block in text.text for block in BODY)
    assert await gateway.open_text_url(work_id) == PAGE


async def test_the_next_copy_is_tried_when_the_first_has_only_the_abstract(
    gateway: Any, bases: Bases
) -> None:
    other = "https://repository.example.edu/handle/42"
    work_id = await known(gateway, paper_at(PAGE, other))
    bases.on(HOST, "/articles/s41-7730", ok_bytes(page_of(LONG_ABSTRACT), "text/html"))
    bases.on("repository.example.edu", "/handle/42", ok_bytes(page_of(ABSTRACT, *BODY), "text/html"))
    text = await gateway.read_text(work_id)
    assert (text.kind, text.source_url) == ("open_page", other)
    assert await gateway.open_text_url(work_id) == other


# -- the whole of an arXiv page --------------------------------------------------------------------------


def _para(text: str) -> str:
    return f'<div class="ltx_para"><p class="ltx_p">{text}</p></div>'


def arxiv_page(sections: dict[str, list[str]], *, before: str = "", after: str = "") -> bytes:
    """As arXiv makes it: every section in a container of its own, none of them "the" article."""
    made = "".join(
        f'<section class="ltx_section" id="S{n}"><h2 class="ltx_title ltx_title_section">'
        f'<span class="ltx_tag">{n} </span>{name}</h2>{"".join(map(_para, texts[:2]))}'
        f'<section class="ltx_subsection" id="S{n}.SS1"><h3 class="ltx_title">Details of {name}</h3>'
        f"{''.join(map(_para, texts[2:]))}</section></section>"
        for n, (name, texts) in enumerate(sections.items(), start=1)
    )
    return (
        '<html><head><title>A paper</title></head><body><nav class="ltx_page_navbar"><nav class="ltx_TOC">'
        '<a href="#S1">Jump to the first section</a></nav></nav><div class="ltx_page_main">'
        f'<div class="ltx_page_content"><article class="ltx_document">{before}{made}{after}</article></div>'
        "</div></body></html>"
    ).encode()


def _sections(names: list[str], size: int) -> dict[str, list[str]]:
    return {
        name: [
            f"In {name.lower()} we state, as point {n}, that sample {n * 7 + len(name)} behaved, contrary "
            f"to what was expected, exactly like the control."
            for n in range(1, size + 1)
        ]
        for name in names
    }


_ROWS = "".join(
    f"<p>Prompt {n}, with commas, many, many, of them, and a long line, again, and again, so that it weighs, "
    f"by any count of commas, more than the text of the paper does.</p>"
    for n in range(80)
)
_LISTING = "".join(
    f'<div class="ltx_listingline">{n}: for each query, retrieve, rank, merge, and go on, '
    f"until nothing, or nearly nothing, is left</div>"
    for n in range(60)
)


@pytest.mark.parametrize("size", [3, 9])
@pytest.mark.parametrize(
    ("before", "after"),
    [
        pytest.param("", "", id="plain"),
        pytest.param(
            "",
            f'<section class="ltx_appendix"><h2>Appendix A Prompts</h2><div>{_ROWS}</div></section>',
            id="prompts-after",
        ),
        pytest.param(
            f'<figure class="ltx_float ltx_algorithm"><div class="ltx_listing">{_LISTING}</div></figure>',
            "",
            id="algorithm-before",
        ),
    ],
)
async def test_every_section_of_an_arxiv_paper_is_read_once_and_in_order(
    gateway: Any, bases: Bases, before: str, after: str, size: int
) -> None:
    names = ["Introduction", "Related work", "Method", "Experiments", "Limitations", "Conclusion"]
    sections = _sections(names, size)
    work_id = await known(gateway, paper_at(arxiv_id="2404.06654"))
    bases.on(
        "arxiv.org",
        "/html/2404.06654",
        ok_bytes(arxiv_page(sections, before=before, after=after), "text/html"),
    )
    text = await gateway.read_text(work_id)
    assert text.kind == "arxiv_html"
    places = [text.text.find(block) for blocks in sections.values() for block in blocks]
    assert -1 not in places, f"{places.count(-1)} of {len(places)} paragraphs are missing"
    assert places == sorted(places)
    assert all(text.text.count(block) == 1 for blocks in sections.values() for block in blocks)
    assert "Jump to the first section" not in text.text


# -- what goes to Materials ------------------------------------------------------------------------------


async def _saved(parts: SimpleNamespace, network: SimpleNamespace, page: bytes) -> tuple[Any, str]:
    found = await finding(
        parts,
        work(
            1,
            title=TITLE,
            abstract=LONG_ABSTRACT,
            topics=["T1"],
            locations=[KbScienceLocation(url=PAGE, kind="open_page", open_access=True)],
        ),
    )
    network.routes["/articles/s41-7730"] = (page, "text/html", 200)
    network.routes["/web_policies.html"] = (foreign_page(), "text/html", 200)
    use_gateway(parts, network, found)
    added = await parts.funnel.add_to_materials(found.id)
    prepared, *_ = parts.sources.prepared[0]
    return added, "\n".join(fragment.text for fragment in prepared.fragments)


@pytest.mark.parametrize(
    "link", ["/web_policies.html", "/annual-report-2025.pdf", "/articles/s41-9999/main.pdf"]
)
async def test_materials_get_this_paper_and_not_what_its_page_links_to(
    parts: SimpleNamespace, network: SimpleNamespace, link: str
) -> None:
    network.routes[link] = (pdf_bytes(), "application/pdf", 200)
    added, body = await _saved(parts, network, page_of(ABSTRACT, *BODY, foot=f'<a href="{link}">More</a>'))
    assert added.content == "full_text"
    assert all(block in body for block in BODY) and "cookies" not in body
    assert link not in [request.url.path for request in network.requests]


async def test_a_page_with_the_abstract_alone_is_saved_as_an_abstract(
    parts: SimpleNamespace, network: SimpleNamespace
) -> None:
    added, body = await _saved(
        parts, network, page_of(LONG_ABSTRACT, foot='<a href="/web_policies.html">Policies</a>')
    )
    assert added.content == "abstract_only" and "cookies" not in body


@pytest.mark.parametrize(
    ("head", "foot", "pdf"),
    [
        pytest.param(
            '<meta name="citation_pdf_url" content="https://files.example.net/get/88">',
            "",
            "/get/88",
            id="named-by-the-page",
        ),
        pytest.param(
            "", '<a href="/articles/s41-7730/main.pdf">PDF</a>', "/articles/s41-7730/main.pdf", id="below"
        ),
        pytest.param(
            "",
            '<a href="/bitstream/s41-7730/final.pdf">PDF</a>',
            "/bitstream/s41-7730/final.pdf",
            id="same-record",
        ),
    ],
)
async def test_the_pdf_of_this_paper_is_still_taken(
    parts: SimpleNamespace, network: SimpleNamespace, head: str, foot: str, pdf: str
) -> None:
    network.routes[pdf] = (pdf_bytes(), "application/pdf", 200)
    network.routes["/annual-report-2025.pdf"] = (b"%PDF-1.4 not this one", "application/pdf", 200)
    added, body = await _saved(
        parts,
        network,
        page_of(ABSTRACT, *BODY, head=head, foot='<a href="/annual-report-2025.pdf">Report</a>' + foot),
    )
    assert added.content == "pdf" and "Measured expert routing" in body


# -- a long paper, and one without a free text -----------------------------------------------------------


def _long(chars: int, end: str) -> str:
    line = "The next measurement repeats the one before it under another light. "
    return "It begins with a question about light. " + line * (chars // len(line)) + end


async def _asked(
    env: Any, topic: dict[str, Any], monkeypatch: pytest.MonkeyPatch, text: str
) -> tuple[str, Any]:
    monkeypatch.setattr(env.runtime.kb_explore, "science", Papers(text))
    turns = answers(env, said())
    talk = await main_agent(env)
    await talk.ask("Какие ограничения у статьи Routing experts?")
    result = await talk.data("skaz_ask_specialist", topic_id=topic["id"], question="Какие ограничения?")
    return str((turns or env.turns)[0].messages[-1].content), result["read"][0]


async def test_the_end_of_a_long_paper_reaches_the_specialist(
    env: Any, topic: dict[str, Any], monkeypatch: pytest.MonkeyPatch
) -> None:
    end = "The limitation is that only twelve people took part."
    prompt, read = await _asked(env, topic, monkeypatch, _long(150_000, end))
    assert end in prompt and read["what"] == "full text"


async def test_a_paper_that_does_not_fit_keeps_its_end_and_is_not_called_whole(
    env: Any, topic: dict[str, Any], monkeypatch: pytest.MonkeyPatch
) -> None:
    end = "The limitation is that only twelve people took part."
    prompt, read = await _asked(env, topic, monkeypatch, _long(390_000, end))
    assert "It begins with a question about light." in prompt and end in prompt
    assert len(prompt) < 300_000, "one question must not eat the limit of the user"
    assert "read: part of the full text" in prompt and "read: full text" not in prompt
    assert read["what"] == "part of the full text"


async def _note(env: Any, monkeypatch: pytest.MonkeyPatch, **facts: Any) -> dict[str, Any]:
    from skaz.knowledge.api.schemas_explore_common import KbRunBudget

    monkeypatch.setenv("SKAZ_AGENT_RUNTIME", "bb")
    job = env.runtime.kb_jobs.create(
        "explore",
        "Coffee",
        "collect",
        KbRunBudget(unit="candidate", limit=30, used=0, remaining=30, total_used=0, batch=1, free_only=True),
    )
    store = env.runtime.kb_explore.store
    store.create_run(job.id, area_id=None, task_id=None, request={"query": "Coffee"})
    paper = work(7, title=TITLE, abstract=ABSTRACT, topics=["T1"]).model_copy(update=facts)
    store.add_finding(
        run_id=job.id,
        task_id=None,
        area_id=None,
        work_id=paper.id,
        channel="search",
        label="new",
        reason="new",
        theses=[],
        details={"work": paper.model_dump(mode="json")},
    )
    monkeypatch.setattr(env.runtime.kb_explore, "science", Papers(ABSTRACT, kind="abstract_only"))
    (found,) = await topics(env)
    talk = await specialist(env, found["id"])
    await talk.ask("Что в этой статье сказано о методе?")
    return dict(await talk.data("skaz_topic_paper", work_id="work-7"))


@pytest.mark.parametrize(
    "facts",
    [
        {"arxiv_id": "2307.12008"},
        {
            "locations": [
                KbScienceLocation(url="https://files.example.net/a/7.pdf", kind="open_page", open_access=True)
            ]
        },
    ],
)
async def test_a_free_pdf_is_not_called_the_absence_of_a_text(
    env: Any, monkeypatch: pytest.MonkeyPatch, facts: dict[str, Any]
) -> None:
    """This catalogue lists a PDF and cannot give it, and the specialist can say so."""
    card = await _note(env, monkeypatch, **facts)
    assert card["read"] == "abstract"
    assert "PDF" in card["note"] and "no free full text" not in card["note"]
    assert "no free full text" not in card["note"]


async def test_without_any_free_copy_the_note_stays_as_it_was(
    env: Any, monkeypatch: pytest.MonkeyPatch
) -> None:
    card = await _note(env, monkeypatch)
    assert card["note"] == "There is no free full text. This is the abstract."


async def test_a_page_that_refuses_is_not_replaced_by_anything(gateway: Any, bases: Bases) -> None:
    work_id = await known(gateway, paper_at(PAGE))
    bases.on(HOST, "/articles/s41-7730", status(403))
    text = await gateway.read_text(work_id)
    assert (text.kind, text.text, text.source_url) == ("abstract_only", LONG_ABSTRACT, None)
