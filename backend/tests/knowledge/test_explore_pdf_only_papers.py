"""A paper that is free only as a PDF is not lost by a search. A correction to stage 2, 27 December 2026.

The catalogues, the agent and the decision model are fakes: no request leaves and no model is called.
"""

from __future__ import annotations

import subprocess
import sys
from typing import Any

import pytest

from tests.knowledge.test_b2_funnel import parts as parts
from tests.knowledge.test_explore_nothing_lost import WORDS, card, silent
from tests.knowledge.test_explore_rounds import _continue, found, paper, search, shown
from tests.knowledge.test_explore_rounds import desk as desk
from tests.knowledge.test_explore_rounds import world as world


@pytest.fixture
def prints(world: Any) -> Any:
    """Papers whose only free copy is a PDF: its address is known, and a search does not download it."""
    pdfs: dict[str, str] = {}
    real = world.science.open_text_url

    async def address(work_id: str, *, run_id: Any = None) -> str | None:
        return pdfs[work_id] if work_id in pdfs else await real(work_id, run_id=run_id)

    world.science.open_text_url = address
    return pdfs


@pytest.mark.parametrize(
    "url",
    [
        "https://files.example.net/a/1.pdf",
        "https://arxiv.org/pdf/2307.12008",
        "https://repository.example.org/get?id=1&format=pdf",
    ],
)
async def test_a_paper_without_an_abstract_stays_when_a_free_pdf_is_known(
    world: Any, prints: Any, url: str
) -> None:
    """The specialist reads the PDF when the user asks, so the paper is worth showing."""
    prints["W1"] = url
    world.science.closed = {"W2"}
    world.science.words = {WORDS: [*silent(1, 2), paper(3)]}
    run = await search(world)
    rows = {one.work.id: one for one in await found(world, run.id)}
    assert set(rows) == {"W1", "W3"} and rows["W1"].read_url == url
    # Only the title is known: there is nothing to compare, so nothing is paid and nothing is claimed.
    assert "Not compared with your wiki." in rows["W1"].reason and "New compared" not in rows["W1"].reason
    assert world.novelty.checked == ["W3"] and run.budget.used == 1
    one = await card(world, run.id)
    assert (one.fit, one.new, one.no_text) == (3, 2, 1)


async def test_an_abstract_beside_a_pdf_is_compared_as_before(world: Any, prints: Any) -> None:
    prints["W1"] = "https://files.example.net/a/1.pdf"
    world.science.words = {WORDS: [paper(1)]}
    run = await search(world)
    (one,) = await found(world, run.id)
    assert world.novelty.checked == ["W1"] and "Not compared" not in one.reason


async def test_papers_known_only_by_a_pdf_survive_a_pause(world: Any, desk: Any, prints: Any) -> None:
    prints.update({f"W{n}": f"https://files.example.net/a/{n}.pdf" for n in (1, 2, 3)})
    world.science.words = {WORDS: [*silent(1, 2, 3), *(paper(n) for n in range(30, 50))]}
    run = await search(world)
    assert (run.state, run.stop_reason, run.budget.used) == ("paused", "budget", 15)
    await world.funnel.resume(run.id, _continue(run))
    assert (await world.funnel.settled(run.id)).state == "done"
    for _ in range(12):
        if (await desk.next(run.topic_id)).did != "papers":
            break
    on_screen = await shown(desk, run.topic_id)
    assert {"W1", "W2", "W3"} <= set(on_screen) and len(on_screen) == len(set(on_screen)) == 23
    assert not {"W1", "W2", "W3"} & set(world.novelty.checked)


@pytest.mark.parametrize("name", ["openalex", "client", "transport", "fulltext", "crossref", "arxiv"])
def test_a_module_of_the_catalogues_loads_on_its_own(name: str) -> None:
    """The catalogues stand below Explore and do not need it to be loaded first."""
    done = subprocess.run(
        [sys.executable, "-B", "-c", f"import skaz.knowledge.science.{name}"],
        capture_output=True,
        text=True,
        timeout=60,
    )
    assert done.returncode == 0, done.stderr[-400:]
