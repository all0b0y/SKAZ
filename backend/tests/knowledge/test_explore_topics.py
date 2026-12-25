"""Topics of Explore: a search belongs to a topic, old searches become topics, and a topic keeps its papers,
its dossier and one conversation. Fixtures only: no model and no catalogue is called."""
from __future__ import annotations

import json
import sqlite3
from types import SimpleNamespace
from typing import Any

import pytest

from skaz.knowledge.api.contract_routes import ContractFailure
from skaz.knowledge.api.schemas_explore import KbFunnelStart, KbSearchRename
from skaz.knowledge.api.schemas_explore_common import KbRunBudget
from skaz.knowledge.api.schemas_science import KbScienceText
from skaz.knowledge.api.schemas_topics import (
    KbTopicFace,
    KbTopicMerge,
    KbTopicNoteChange,
    KbTopicNoteCreate,
    KbTopicUpdate,
)
from skaz.knowledge.errors import NotFound
from skaz.knowledge.explore.topic_store import TopicConflict
from skaz.knowledge.explore.topics import TopicDesk
from skaz.knowledge.science.protocols import ScienceConsentRequired
from skaz.knowledge.store.schema import applied_versions, apply_schemas
from tests.knowledge.test_b2_funnel import parts as parts
from tests.knowledge.test_b2_funnel import run_to_end, work


@pytest.fixture
def topics(parts: SimpleNamespace) -> TopicDesk:
    async def engine() -> Any:
        return "opencode"

    return TopicDesk(parts.funnel, engine=engine)


async def search(p: SimpleNamespace, query: str, *numbers: int, **fields: Any) -> str:
    """A finished search that found the given works. Returns its id."""
    p.science.search_works = [work(n, topics=["T1"]) for n in numbers]
    return str((await run_to_end(p, KbFunnelStart(query=query, channels=["search"], **fields))).id)


async def add(p: SimpleNamespace, paper: Any) -> Any:
    """The user's Add button, with an open full text behind it."""
    p.science.texts[paper.work.id] = KbScienceText(
        work_id=paper.work.id, kind="arxiv_html", text="Section 1. Routing helps.",
        source_url="https://arxiv.org/html/1", access=paper.work.access)
    return await p.funnel.add_to_materials(paper.id)


async def only(topics: TopicDesk, **kwargs: Any) -> Any:
    (topic,) = (await topics.topics(**kwargs)).items
    return topic


# -- a search and its topic ------------------------------------------------------------------------


async def test_a_search_opens_a_topic_and_the_same_request_continues_it(
    parts: SimpleNamespace, topics: TopicDesk
) -> None:
    first = await search(parts, "KV-cache compression", 1, 2)
    topic = await only(topics)
    assert (topic.title, topic.ask, topic.state) == ("KV-cache compression", "KV-cache compression", "idle")
    assert (topic.counts.searches, topic.counts.papers, topic.counts.new) == (1, 2, 2)
    # The window opens the topic of a search it has just started.
    assert (await parts.funnel.run(first)).topic_id == topic.id

    second = await search(parts, "  kv cache   COMPRESSION? ", 1, 2, 3)
    topic = await only(topics)
    page = await topics.topic(topic.id)
    assert [item.id for item in page.searches] == [second, first]
    # A paper of the first search is not brought again, so the topic has three papers, not five.
    assert topic.counts.papers == 3
    papers = await topics.papers(topic.id)
    assert {paper.work.id for paper in papers.items} == {"work-1", "work-2", "work-3"}

    await search(parts, "Speculative decoding", 9)
    listed = (await topics.topics()).items
    assert [item.title for item in listed] == ["Speculative decoding", "KV-cache compression"]
    assert listed[0].face != listed[1].face


async def test_a_search_can_be_put_into_a_chosen_topic(parts: SimpleNamespace, topics: TopicDesk) -> None:
    await search(parts, "agents", 1)
    topic = await only(topics)
    await topics.update(topic.id, KbTopicUpdate(archived=True))
    run_id = await search(parts, "planning benchmarks", 2, topic_id=topic.id)
    topic = await only(topics)  # a search brings a topic back from the archive
    assert not topic.archived and topic.title == "agents"
    assert run_id in [item.id for item in (await topics.topic(topic.id)).searches]
    # From now on the second request leads here as well.
    await search(parts, "Planning benchmarks", 3)
    assert (await only(topics)).counts.searches == 3
    with pytest.raises(NotFound):
        await parts.funnel.start(KbFunnelStart(query="x", channels=["search"], topic_id="topic-none"))


async def test_chat_and_weekly_searches_have_no_topic(parts: SimpleNamespace, topics: TopicDesk) -> None:
    await parts.funnel.from_chat("chat-1", "search-1", "agents", [work(1, topics=["T1"])])
    await run_to_end(parts, KbFunnelStart(query="agents", channels=["search"]), free_only=True)
    assert (await topics.topics()).items == []


async def test_check_novelty_stays_in_the_topic_of_its_papers(
    parts: SimpleNamespace, topics: TopicDesk
) -> None:
    await search(parts, "agents", 1)
    await run_to_end(parts, KbFunnelStart(candidate_ids=["work-1"]))
    assert (await only(topics)).counts.searches == 2


async def test_the_old_screen_renames_and_deletes_the_topic_with_its_search(
    parts: SimpleNamespace, topics: TopicDesk
) -> None:
    run_id = await search(parts, "agents", 1)
    await parts.funnel.rename_search(run_id, KbSearchRename(name="Agents that plan"))
    topic = await only(topics)
    assert topic.title == "Agents that plan"
    # A name the user gave the topic itself is not changed by a search.
    await topics.update(topic.id, KbTopicUpdate(title="Planning"))
    await parts.funnel.rename_search(run_id, KbSearchRename(name="Other"))
    topic = await only(topics)
    assert (topic.title, topic.past_titles) == ("Planning", ["Agents that plan"])

    await topics.add_note(topic.id, KbTopicNoteCreate(kind="unclear", text="Which benchmark is fair?"))
    await parts.funnel.delete_search(run_id)
    assert (await only(topics)).counts.searches == 0  # the dossier is still there
    other = await search(parts, "speech", 2)
    await parts.funnel.delete_search(other)
    assert [item.title for item in (await topics.topics()).items] == ["Planning"]


async def test_a_refused_search_leaves_no_topic(parts: SimpleNamespace, topics: TopicDesk) -> None:
    parts.science.error = ScienceConsentRequired()
    with pytest.raises(ContractFailure):
        await parts.funnel.start(KbFunnelStart(query="agents", channels=["search"]))
    assert (await topics.topics()).items == []


# -- the upgrade -----------------------------------------------------------------------------------


def _old_run(db: sqlite3.Connection, name: str, at: str, *, owner: str = "explore", title: str = "",
             **request: Any) -> None:
    budget = KbRunBudget(unit="candidate", limit=30, used=0, remaining=30, total_used=0, batch=1,
                         free_only=False)
    db.execute(
        "INSERT INTO explore_jobs(id, owner, state, stage, title, budget_json, counters_json, created_at,"
        " updated_at) VALUES (?, ?, 'done', 'novelty', ?, ?, '{}', ?, ?)",
        (name, owner, title or request.get("query", ""), budget.model_dump_json(), at, at),
    )
    db.execute("INSERT INTO explore_runs(id, request_json) VALUES (?, ?)", (name, json.dumps(request)))


def test_searches_made_before_topics_become_topics() -> None:
    with sqlite3.connect(":memory:") as db:
        apply_schemas(db)
        db.executescript(
            "DROP INDEX explore_runs_topic; ALTER TABLE explore_runs DROP COLUMN topic_id;"
            "DROP TABLE explore_calls; DROP TABLE explore_notes; DROP TABLE explore_topics;"
        )
        _old_run(db, "one", "2026-01-01T00:00:00Z", query="long context", title="Long context in LLMs")
        _old_run(db, "again", "2026-02-01T00:00:00Z", query="Long Context")
        _old_run(db, "gap", "2026-03-01T00:00:00Z", query="RAG",
                 origin={"kind": "wiki_gap", "page_id": "page-1", "gap": "one_source"})
        _old_run(db, "chat", "2026-03-02T00:00:00Z", query="from a chat",
                 origin={"kind": "chat", "chat_id": "c", "search_id": "s"})
        _old_run(db, "week", "2026-03-03T00:00:00Z", owner="weekly", query="library")
        db.execute("INSERT INTO explore_completed_work VALUES ('gap','work-7','collect','{}','now')")
        _old_run(db, "check", "2026-04-01T00:00:00Z", title="Check novelty", candidate_ids=["work-7"])
        for _ in range(2):  # an upgrade that was cut before its version row runs again
            db.execute("UPDATE schema_versions SET version = 4 WHERE name = 'explore'")
            apply_schemas(db)
            assert applied_versions(db)["explore"] == 8
            rows = db.execute("SELECT id, title, ask, created_at FROM explore_topics ORDER BY created_at")
            topics = {row[0]: tuple(row[1:]) for row in rows}
            assert list(topics.values()) == [
                ("Long context in LLMs", "long context", "2026-01-01T00:00:00Z"),
                ("RAG", "RAG", "2026-03-01T00:00:00Z"),
            ]
            placed = dict(db.execute("SELECT id, topic_id FROM explore_runs").fetchall())
            long_context, rag = topics
            assert placed == {"one": long_context, "again": long_context, "gap": rag, "check": rag,
                              "chat": None, "week": None}
        assert db.execute("PRAGMA foreign_key_check").fetchall() == []


def test_calls_and_removed_papers_of_the_last_version_stay_after_the_upgrade() -> None:
    with sqlite3.connect(":memory:") as db:
        apply_schemas(db)
        db.executescript(
            "ALTER TABLE explore_work_states DROP COLUMN reason;"
            "ALTER TABLE explore_work_states DROP COLUMN topic_id;"
            "ALTER TABLE explore_notes DROP COLUMN block_json; DROP TABLE explore_reports;"
            "DROP TABLE explore_nights;"
            "DROP TABLE explore_calls;"
            "CREATE TABLE explore_calls(id TEXT PRIMARY KEY,"
            " chat_id TEXT NOT NULL REFERENCES chat_threads(id)"
            " ON DELETE CASCADE, request_id TEXT NOT NULL,"
            " kind TEXT NOT NULL CHECK(kind IN ('ask','search')), state TEXT NOT NULL,"
            " topic_id TEXT REFERENCES explore_topics(id) ON DELETE SET NULL,"
            " details_json TEXT NOT NULL DEFAULT '{}', created_at TEXT NOT NULL);"
            "INSERT INTO chat_threads(id, title, engine, created_at, updated_at)"
            " VALUES ('chat', 'Main', 'opencode', 'now', 'now');"
            "INSERT INTO explore_topics(id, title, face_json, created_at, updated_at)"
            " VALUES ('topic', 'Agents', '{}', 'now', 'now');"
            "INSERT INTO explore_calls VALUES"
            " ('call','chat','request','ask','done','topic','{\"text\":\"?\"}','now');"
        )
        _old_run(db, "run", "2026-01-01T00:00:00Z", query="agents")
        db.execute("UPDATE explore_runs SET topic_id = 'topic'")
        thesis = {"text": "Routing helps small models.", "label": "new", "wiki_refs": []}
        db.execute("INSERT INTO explore_findings VALUES"
                   " ('f','run',NULL,NULL,'W1','search','new','',?,'{}',NULL,'now')", (json.dumps([thesis]),))
        db.execute("INSERT INTO explore_work_states(work_id, dismissed_at, paper_json)"
                   " VALUES ('W1', 'now', '{\"title\": \"Routing\"}')")
        for _ in range(2):
            db.execute("UPDATE schema_versions SET version = 6 WHERE name = 'explore'")
            apply_schemas(db)
            call = db.execute("SELECT id, kind, topic_id, details_json FROM explore_calls").fetchone()
            assert tuple(call) == ("call", "ask", "topic", '{"text":"?"}')
            topic_id, paper = db.execute("SELECT topic_id, paper_json FROM explore_work_states").fetchone()
            assert topic_id == "topic"
            assert json.loads(paper) == {"title": "Routing", "gist": "Routing helps small models."}
        db.execute("INSERT INTO explore_calls VALUES ('new','chat','r','watch','done',NULL,'{}','now')")
        db.execute("UPDATE explore_topics SET watch = 'week'")
        assert db.execute("PRAGMA foreign_key_check").fetchall() == []


# -- what the user does with a topic ---------------------------------------------------------------


async def test_a_topic_shows_what_became_of_its_papers(parts: SimpleNamespace, topics: TopicDesk) -> None:
    await search(parts, "agents", 1, 2, 3, 4)
    topic = await only(topics)
    found = {paper.work.id: paper for paper in (await topics.papers(topic.id)).items}
    await parts.funnel.mark_seen(found["work-1"].id)
    await parts.funnel.dismiss(found["work-2"].id)
    await add(parts, found["work-3"])
    counts = (await only(topics)).counts
    assert (counts.papers, counts.new, counts.seen, counts.added, counts.dismissed) == (4, 1, 1, 1, 1)
    assert [p.work.id for p in (await topics.papers(topic.id, show="dismissed")).items] == ["work-2"]
    assert [p.work.id for p in (await topics.papers(topic.id, show="added")).items] == ["work-3"]
    assert {p.work.id for p in (await topics.papers(topic.id, show="open")).items} == {"work-1", "work-4"}
    first = await topics.papers(topic.id, limit=3)
    rest = await topics.papers(topic.id, cursor=first.next_cursor, limit=3)
    assert len(first.items) == 3 and len(rest.items) == 1 and rest.next_cursor is None


async def test_rename_pin_archive_and_face(parts: SimpleNamespace, topics: TopicDesk) -> None:
    await search(parts, "agents", 1)
    await search(parts, "speech", 2)
    agents = next(item for item in (await topics.topics()).items if item.title == "agents")
    face = KbTopicFace(shape="star", color="rose", eyes="big")
    changed = await topics.update(agents.id, KbTopicUpdate(title="Planning agents", pinned=True, face=face))
    assert (changed.title, changed.pinned, changed.face) == ("Planning agents", True, face)
    assert [item.title for item in (await topics.topics()).items] == ["Planning agents", "speech"]
    await topics.update(agents.id, KbTopicUpdate(archived=True))
    assert [item.title for item in (await topics.topics()).items] == ["speech"]
    assert [item.title for item in (await topics.topics(archived=True)).items] == ["Planning agents"]
    await topics.update(agents.id, KbTopicUpdate(archived=False))
    assert (await topics.topic(agents.id)).topic.pinned  # nothing else was lost on the way


async def test_merging_keeps_everything_and_both_names(parts: SimpleNamespace, topics: TopicDesk) -> None:
    await search(parts, "agents", 1)
    await search(parts, "planning", 2)
    planning, agents = (await topics.topics()).items
    note = KbTopicNoteCreate(kind="known", text="Routing helps", work_ids=["work-1"])
    await topics.add_note(agents.id, note)
    merged = await topics.merge(agents.id, KbTopicMerge(into=planning.id))
    assert (merged.id, merged.title, merged.past_titles) == (planning.id, "planning", ["agents"])
    assert (await only(topics)).counts.papers == 2
    # The old address still opens the topic, with the dossier of both.
    page = await topics.topic(agents.id)
    assert page.topic.id == planning.id and [n.text for n in page.notes] == ["Routing helps"]
    # And the old request still leads here.
    await search(parts, "agents", 3)
    assert (await only(topics)).counts.searches == 3
    with pytest.raises(TopicConflict):
        await topics.merge(planning.id, KbTopicMerge(into=agents.id))


async def test_deleting_a_topic_keeps_materials_and_removed_papers_stay_removed(
    parts: SimpleNamespace, topics: TopicDesk
) -> None:
    run_id = await search(parts, "agents", 1, 2)
    topic = await only(topics)
    found = {paper.work.id: paper for paper in (await topics.papers(topic.id)).items}
    added = await add(parts, found["work-1"])
    await parts.funnel.dismiss(found["work-2"].id)
    await topics.delete(topic.id)
    assert (await topics.topics()).items == [] and (await parts.funnel.searches()).items == []
    assert added.material_id and parts.kb.material_repo.get(added.material_id) is not None
    with pytest.raises(NotFound):
        await topics.topic(topic.id)
    again = await search(parts, "agents", 2, 3)
    assert again != run_id
    papers = await topics.papers((await only(topics)).id)
    assert [paper.work.id for paper in papers.items] == ["work-3"]


# -- the dossier -----------------------------------------------------------------------------------


async def test_the_dossier_can_be_written_changed_and_brought_back(
    parts: SimpleNamespace, topics: TopicDesk
) -> None:
    run_id = await search(parts, "agents", 1)
    topic = await only(topics)
    first = await topics.add_note(
        topic.id, KbTopicNoteCreate(kind="known", text="Routing helps on long tasks", work_ids=["work-1"]))
    assert (first.author, first.papers[0].work_id, first.papers[0].title) == ("user", "work-1", "Work 1")
    better = await topics.change_note(topic.id, first.id, KbTopicNoteChange(text="Routing helps, +12 %"))
    assert better.id != first.id and better.replaces == first.id
    assert better.papers == first.papers and better.kind == "known"  # only the text was changed

    async def dossier() -> list[str]:
        return [note.text for note in (await topics.topic(topic.id)).notes]

    assert await dossier() == ["Routing helps, +12 %"]
    await topics.restore_note(topic.id, first.id)
    assert await dossier() == ["Routing helps on long tasks"]
    await topics.restore_note(topic.id, better.id)
    assert await dossier() == ["Routing helps, +12 %"]
    await topics.remove_note(topic.id, better.id)
    assert await dossier() == []
    await topics.restore_note(topic.id, better.id)
    assert await dossier() == ["Routing helps, +12 %"]

    # A line rests on papers of this topic, and keeps their names after the search is gone.
    with pytest.raises(ContractFailure):
        await topics.add_note(topic.id, KbTopicNoteCreate(kind="known", text="x", work_ids=["work-404"]))
    await parts.funnel.delete_search(run_id)
    (note,) = (await topics.topic(topic.id)).notes
    assert note.papers[0].title == "Work 1"
    with pytest.raises(NotFound):
        await topics.remove_note(topic.id, "note-none")


async def test_the_overview_has_every_paper_and_what_each_step_kept(
    parts: SimpleNamespace, topics: TopicDesk
) -> None:
    await search(parts, "agents", 1, 2, 3)
    topic = await only(topics)
    found = {paper.work.id: paper for paper in (await topics.papers(topic.id)).items}
    await add(parts, found["work-1"])
    await parts.funnel.dismiss(found["work-2"].id)
    with parts.funnel.store.db.write() as connection:
        # The wiki already had the third one, so it was compared and never shown.
        connection.execute("UPDATE explore_findings SET label = 'covered' WHERE work_id = 'work-3'")
    overview = await topics.overview()
    assert {paper.work_id: paper.state for paper in overview.papers} == {
        "work-1": "added", "work-2": "dismissed", "work-3": "compared"}
    assert all(paper.year and paper.topic_id == topic.id for paper in overview.papers)
    (steps,) = overview.funnel
    assert steps.topic_id == topic.id and steps.found >= steps.on_topic >= steps.compared >= steps.shown
    assert steps.shown == 2

    await topics.update(topic.id, KbTopicUpdate(archived=True))
    assert await topics.overview() == type(overview)(papers=[], funnel=[])
