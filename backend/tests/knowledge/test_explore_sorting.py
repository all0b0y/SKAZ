"""Papers that piled up in a topic: the advice, the decision with one press, and what stays of a removed one.

The catalogues, the agent and the decision model are fakes: no request leaves and no model is called.
"""
from __future__ import annotations

import asyncio
from types import SimpleNamespace
from typing import Any

import pytest

from skaz.knowledge.answer_blocks import canvas
from skaz.knowledge.api.contract_routes import ContractFailure
from skaz.knowledge.api.schemas_calls import KbPaperRemoved, KbTopicSort
from skaz.knowledge.api.schemas_science import KbScienceText
from skaz.knowledge.api.schemas_topics import KbTopicMerge, KbTopicNoteChange, KbTopicNoteCreate
from skaz.knowledge.explore.actions import AgentActions
from skaz.knowledge.explore.calls import Call, CallStore
from skaz.knowledge.explore.topic_store import TopicConflict
from skaz.knowledge.explore.topics import TopicDesk
from tests.knowledge.test_b2_funnel import parts as parts
from tests.knowledge.test_explore_rounds import desk as desk
from tests.knowledge.test_explore_rounds import paper, search
from tests.knowledge.test_explore_rounds import world as world


@pytest.fixture
def actions(world: SimpleNamespace, desk: TopicDesk) -> AgentActions:
    async def remove(material_id: str) -> None:
        with world.kb.db.write() as db:
            db.execute("DELETE FROM materials WHERE id = ?", (material_id,))

    return AgentActions(desk, CallStore(world.kb.db), None, remove)  # type: ignore[arg-type]


async def piled(world: SimpleNamespace, desk: TopicDesk, *papers: Any) -> tuple[str, str]:
    """A topic where these papers are on the screen, and its conversation."""
    world.science.words = {("openalex", "agent memory"): list(papers)}
    world.science.texts = {one.id: KbScienceText(
        work_id=one.id, kind="arxiv_html", text=f"Section 1. {one.title}.",
        source_url=f"https://arxiv.org/html/{one.id}", access=one.access) for one in papers}
    run = await search(world)
    while (await desk.topic(run.topic_id)).searches[0].waiting:
        await desk.next(run.topic_id)
    return run.topic_id, (await desk.open_chat(run.topic_id)).chat_id


async def finished(actions: AgentActions, call: Call) -> Call:
    for _ in range(200):
        now = actions.calls.get(call.id)
        if now.state != "running":
            return now
        await asyncio.sleep(0.01)
    raise AssertionError("the papers were not added")


async def states(desk: TopicDesk, topic_id: str) -> dict[str, str]:
    return {one.work.id: one.state for one in (await desk.papers(topic_id, limit=100)).items}


# -- the advice --------------------------------------------------------------------------------------------


async def test_advice_is_asked_once_and_changes_nothing(
    world: SimpleNamespace, desk: TopicDesk, actions: AgentActions
) -> None:
    topic_id, _ = await piled(world, desk, paper(1), paper(2), paper(3))
    await desk.add_note(topic_id, KbTopicNoteCreate(kind="known", text="Память делят на две части"))
    before = await states(desk, topic_id)
    quiet = await actions.sorter.sorting(topic_id, advise=False)
    assert quiet.total == 3 and [one.advice for one in quiet.items] == [None] * 3
    order = [one.paper.work.id for one in quiet.items]

    world.agent.answers["sort-papers"] = {"advice": [
        {"paper": 1, "keep": True, "why": "Показывает,  как память стареет."},
        {"paper": 3, "keep": False, "why": "Повторяет первую."}, {"paper": 9, "keep": True, "why": "?"}]}
    advised = await actions.sorter.sorting(topic_id, advise=True)
    assert [(one.paper.work.id, one.advice, one.why) for one in advised.items] == [
        (order[0], "keep", "Показывает, как память стареет."), (order[1], None, ""),
        (order[2], "remove", "Повторяет первую.")]
    (asked,) = world.agent.prompts("sort-papers")
    assert "память агентов" in asked and "Память делят на две части" in asked
    assert await states(desk, topic_id) == before

    # Only the paper without advice goes to the agent again.
    world.agent.answers["sort-papers"] = {"advice": [{"paper": 1, "keep": True, "why": "Новые числа."}]}
    again = await actions.sorter.sorting(topic_id, advise=True)
    assert [one.advice for one in again.items] == ["keep", "keep", "remove"]
    assert len(world.agent.prompts("sort-papers")) == 2
    await actions.sorter.sorting(topic_id, advise=True)
    assert len(world.agent.prompts("sort-papers")) == 2


async def test_without_an_agent_the_user_sorts_alone(
    world: SimpleNamespace, desk: TopicDesk, actions: AgentActions
) -> None:
    topic_id, _ = await piled(world, desk, paper(1))
    world.funnel.agents = None
    silent = await actions.sorter.sorting(topic_id, advise=True)
    assert silent.silent and [one.advice for one in silent.items] == [None]


# -- the decision ------------------------------------------------------------------------------------------


async def test_one_press_keeps_and_removes_and_undo_brings_everything_back(
    world: SimpleNamespace, desk: TopicDesk, actions: AgentActions
) -> None:
    world.agent.answers["ideas"] = {"same": [{"paper": 3, "as": 2}]}
    topic_id, chat_id = await piled(world, desk, paper(1), paper(2), paper(3), paper(4))
    waiting = await actions.sorter.sorting(topic_id, advise=False)
    assert [one.paper.work.id for one in waiting.items] == ["W1", "W2", "W4"]  # W3 stands under W2
    for one in (await desk.papers(topic_id)).items:
        await world.funnel.mark_seen(one.id)
    before = await states(desk, topic_id)

    call = await actions.sorter.sort(topic_id, KbTopicSort(chat_id=chat_id, keep=["W1"], remove=[
        KbPaperRemoved(work_id="W2", reason="Не про агентов")]))
    done = await finished(actions, call)
    told = done.view()
    assert told.kind == "sort" and told.can_undo and told.sorted is not None
    assert told.sorted.model_dump() == {"to_keep": 1, "kept": 1, "failed": 0, "removed": 1}
    assert await states(desk, topic_id) == {**before, "W1": "materials", "W2": "dismissed", "W3": "dismissed"}
    aside = {one.work_id: one for one in (await desk.topic(topic_id)).aside}
    assert set(aside) == {"W2", "W3"} and aside["W2"].reason == "Не про агентов"
    assert aside["W3"].reason.startswith("The same idea as «A paper about subject number 2")

    assert (await actions.undo(call.id)).state == "undone"
    assert await states(desk, topic_id) == before and (await desk.topic(topic_id)).aside == []
    with pytest.raises(TopicConflict):
        await actions.undo(call.id)


async def test_a_paper_that_could_not_be_added_goes_on_waiting(
    world: SimpleNamespace, desk: TopicDesk, actions: AgentActions, monkeypatch: pytest.MonkeyPatch
) -> None:
    topic_id, chat_id = await piled(world, desk, paper(1), paper(2))
    real = world.funnel.add_to_materials

    async def add(finding_id: str) -> Any:
        if world.funnel.store.finding(finding_id).work_id == "W1":
            raise ContractFailure(503, "science_unavailable")
        return await real(finding_id)

    monkeypatch.setattr(world.funnel, "add_to_materials", add)
    call = await actions.sorter.sort(topic_id, KbTopicSort(chat_id=chat_id, keep=["W1", "W2"]))
    told = (await finished(actions, call)).view().sorted
    assert told is not None and (told.kept, told.failed) == (1, 1)
    left = await states(desk, topic_id)
    assert left["W1"] in ("new", "seen") and left["W2"] == "materials"
    with pytest.raises(TopicConflict):  # decided about already, in another window
        await actions.sorter.sort(topic_id, KbTopicSort(chat_id=chat_id, keep=["W2"]))


async def test_quit_in_the_middle_leaves_the_rest_waiting_and_undo_possible(
    world: SimpleNamespace, desk: TopicDesk, actions: AgentActions, monkeypatch: pytest.MonkeyPatch
) -> None:
    topic_id, chat_id = await piled(world, desk, paper(1), paper(2))
    real = world.funnel.add_to_materials

    async def add(finding_id: str) -> Any:
        if world.funnel.store.finding(finding_id).work_id == "W2":
            await asyncio.sleep(60)
        return await real(finding_id)

    monkeypatch.setattr(world.funnel, "add_to_materials", add)
    call = await actions.sorter.sort(topic_id, KbTopicSort(chat_id=chat_id, keep=["W1", "W2"]))
    async with asyncio.timeout(5):
        while not actions.calls.get(call.id).details["added"]:
            await asyncio.sleep(0.01)
    await actions.aclose()
    actions.calls.recover()
    cut = actions.calls.get(call.id).view()
    assert cut.state == "done" and cut.sorted is not None and (cut.sorted.kept, cut.sorted.to_keep) == (1, 2)
    await actions.undo(call.id)
    assert "materials" not in (await states(desk, topic_id)).values()


# -- what stays of a removed paper -------------------------------------------------------------------------


async def test_a_trace_says_what_the_paper_was_and_outlives_its_search(
    world: SimpleNamespace, desk: TopicDesk
) -> None:
    topic_id, _ = await piled(world, desk, paper(1, doi="10.1000/one"), paper(2))
    (one,) = [found for found in (await desk.papers(topic_id)).items if found.work.id == "W1"]
    await world.funnel.dismiss(one.id)
    (trace,) = (await desk.topic(topic_id)).aside
    assert (trace.title, trace.reason, trace.url) == (
        "A paper about subject number 1", "", "https://doi.org/10.1000/one")
    assert trace.gist == "A paper about subject number 1 claims something" and trace.year and trace.author

    (run_id,) = desk.store.run_ids(topic_id)
    await world.funnel.delete_search(run_id)
    assert [left.work_id for left in (await desk.topic(topic_id)).aside] == ["W1"]
    again = await search(world, topic_id=topic_id)
    assert again.counters.new == 1  # W2 only
    await desk.return_paper(topic_id, "W1")
    assert (await desk.topic(topic_id)).aside == []
    with pytest.raises(ContractFailure):
        await desk.return_paper(topic_id, "W1")


async def test_traces_move_with_a_merged_topic(world: SimpleNamespace, desk: TopicDesk) -> None:
    topic_id, _ = await piled(world, desk, paper(1))
    (one,) = (await desk.papers(topic_id)).items
    await world.funnel.dismiss(one.id)
    world.agent.answers["plan"] = {**world.agent.answers["plan"], "title": "Recall"}
    other = await search(world, "припоминание")
    await desk.merge(topic_id, KbTopicMerge(into=other.topic_id))
    assert [left.work_id for left in (await desk.topic(other.topic_id)).aside] == ["W1"]


# -- a drawing kept from an answer -------------------------------------------------------------------------


async def test_a_kept_drawing_stands_in_the_dossier_and_survives_a_new_name(
    world: SimpleNamespace, desk: TopicDesk
) -> None:
    topic_id, _ = await piled(world, desk, paper(1))
    block, _ = canvas.build(canvas.EXAMPLE)
    note = await desk.add_note(topic_id, KbTopicNoteCreate(
        kind="saved", text="Как читает агент", canvas=block.model_dump(mode="json", by_alias=True)))
    renamed = await desk.change_note(topic_id, note.id, KbTopicNoteChange(text="Два способа чтения"))
    (kept,) = (await desk.topic(topic_id)).notes
    assert kept.id == renamed.id and kept.canvas == block
    with pytest.raises(ContractFailure):
        await desk.add_note(topic_id, KbTopicNoteCreate(
            kind="saved", text="?", canvas={"kind": "canvas", "title": None, "components": [{"id": "root"}]}))
