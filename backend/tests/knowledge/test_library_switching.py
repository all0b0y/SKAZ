"""Several libraries, one open at a time. What belongs to a library leaves with it and comes back with it:
topics, page history, removed connections, processing jobs, notices, study progress. Nothing of one library is
shown in another or lost on the way, and SKAZ does not switch while it records or processes."""
from __future__ import annotations

import asyncio
import sqlite3
import threading
from pathlib import Path
from typing import Any

import httpx
import pytest

from skaz.config import AppConfig
from skaz.knowledge.api.schemas_topics import KbTopicPaperRef
from skaz.knowledge.errors import LibraryBusy, LibraryUnavailable
from skaz.knowledge.explore.topic_rules import _create
from skaz.knowledge.explore.topic_store import TopicStore
from skaz.knowledge.ingest.jobs import JobRepository
from skaz.knowledge.library.library import INBOX_ID
from skaz.knowledge.markdown.page import Block, PageDocument, PageMeta
from skaz.knowledge.markdown.source import FragmentInput
from skaz.knowledge.service import KnowledgeService
from skaz.knowledge.store import known_libraries
from skaz.knowledge.store.database import KnowledgeDatabase
from skaz.knowledge.store.library_shelf import KEYED, MOVED, REBUILT, SHARED
from skaz.knowledge.store.wiki_history import versions
from skaz.knowledge.wiki.connections import remember_removed

NOW = "2026-12-28T10:00:00.000Z"


def concept(kb: KnowledgeService, page_id: str, title: str) -> str:
    kb.create_page(PageDocument(
        meta=PageMeta(skaz_id=page_id, kind="concept", title=title, language="en"),
        parts=[Block.create("c-one", "explanation", f"{title} explained.")]))
    return page_id


def topic(kb: KnowledgeService, title: str) -> str:
    with kb.db.write() as connection:
        return _create(connection, title=title, ask=title, now=NOW)


def titles(kb: KnowledgeService) -> list[str]:
    return [item.title for item in TopicStore(kb.db).topics()]


def rows(kb: KnowledgeService, sql: str) -> list[tuple[Any, ...]]:
    with kb.db.read() as connection:
        return [tuple(row) for row in connection.execute(sql)]


@pytest.fixture
def first(documents: Path) -> str:
    return str(documents / "SKAZ")


@pytest.fixture
def second(documents: Path) -> str:
    return str(documents / "Work" / "SKAZ")


# -- which table belongs where ---------------------------------------------------------------------


def test_every_table_says_whose_it_is(ready: KnowledgeService) -> None:
    """A new table must be placed on purpose: left out, it would show one library's rows in another."""
    with ready.db.read() as connection:
        virtual = {row[0] for row in connection.execute(
            "SELECT name FROM sqlite_master WHERE sql LIKE 'CREATE VIRTUAL TABLE%'")}
        tables = {row[0] for row in connection.execute("SELECT name FROM sqlite_master WHERE type = 'table'")
                  if not row[0].startswith("sqlite_")
                  and not any(row[0] == name or row[0].startswith(f"{name}_") for name in virtual)}
        keyed = {name for name in tables
                 if any(column[1] == "library_id"
                        for column in connection.execute(f"PRAGMA table_info({name})"))}
    groups = (*MOVED, *KEYED, *REBUILT, *SHARED)
    assert len(groups) == len(set(groups))
    assert set(groups) == tables
    assert set(KEYED) == keyed


def test_nothing_that_stays_points_at_what_leaves(ready: KnowledgeService) -> None:
    with ready.db.read() as connection:
        crossing = [(name, link[2]) for name in (*KEYED, *REBUILT, *SHARED)
                    for link in connection.execute(f"PRAGMA foreign_key_list({name})") if link[2] in MOVED]
    assert crossing == []


# -- there and back --------------------------------------------------------------------------------


def test_topics_with_their_dossiers_stay_in_their_library(ready: KnowledgeService, first: str,
                                                          second: str) -> None:
    older, newer = topic(ready, "KV-cache compression"), topic(ready, "Speculative decoding")
    paper = KbTopicPaperRef(work_id="work-1", title="A paper", url=None)
    TopicStore(ready.db).add_note(older, kind="known", text="It fits in memory.", papers=[paper],
                                  author="user")
    before = titles(ready)

    assert ready.connect(second).state == "ready"
    assert titles(ready) == []
    topic(ready, "Taxes")

    assert ready.connect(first).state == "ready"
    assert titles(ready) == before
    assert [note.text for note in TopicStore(ready.db).notes(older)] == ["It fits in memory."]
    assert TopicStore(ready.db).topic(newer).title == "Speculative decoding"

    ready.connect(second)
    assert titles(ready) == ["Taxes"]


def test_a_connection_the_user_removed_is_remembered_after_a_visit_elsewhere(
        ready: KnowledgeService, first: str, second: str) -> None:
    pair = (concept(ready, "pg-a", "Alpha"), concept(ready, "pg-b", "Beta"))
    remember_removed(ready.db, [pair])
    ready.connect(second)
    assert rows(ready, "SELECT * FROM wiki_connection_checks") == []
    ready.connect(first)
    assert rows(ready, "SELECT page_a, page_b, outcome FROM wiki_connection_checks") == [(*pair, "removed")]


def test_page_history_survives_a_visit_elsewhere(ready: KnowledgeService, first: str, second: str) -> None:
    page_id = concept(ready, "pg-sleep", "Sleep")
    path = ready.library_root / "Wiki"
    page = next(path.rglob("Sleep.md"))
    page.write_text(page.read_text(encoding="utf-8").replace("Sleep explained.", "Sleep heals."),
                    encoding="utf-8")
    ready.rescan()
    kept = versions(ready.db, page_id)
    assert len(kept) == 2
    ready.connect(second)
    ready.connect(first)
    assert versions(ready.db, page_id) == kept


def test_notices_and_jobs_stay_in_their_library(ready: KnowledgeService, first: str, second: str) -> None:
    jobs = JobRepository(ready.db)
    material = ready.create_material(INBOX_ID, "Lecture", "text", [FragmentInput(text="hello")])
    waiting = jobs.create(material.manifest.id, state="queued")
    ready.notify("wiki_done", "The lecture is ready")

    ready.connect(second)
    assert ready.notifications() == [] and jobs.list_all() == []
    # The other library's work is not started here, where its material does not exist.
    assert jobs.claim_next() is None

    ready.connect(first)
    assert [item.title for item in ready.notifications()] == ["The lecture is ready"]
    claimed = jobs.claim_next()
    assert claimed is not None and claimed.id == waiting.id


def test_what_left_is_there_after_a_restart(ready: KnowledgeService, kb_config: AppConfig, first: str,
                                            second: str) -> None:
    topic(ready, "KV-cache compression")
    ready.connect(second)
    ready.close()
    again = KnowledgeService(kb_config.data_dir, documents_dir=kb_config.documents_dir,
                             documents_sandbox=kb_config.documents_sandbox)
    try:
        again.start()
        assert again.view().root == second and titles(again) == []
        again.connect(first)
        assert titles(again) == ["KV-cache compression"]
    finally:
        again.close()


def test_a_topic_whose_chat_was_deleted_meanwhile_comes_back_without_it(
        ready: KnowledgeService, first: str, second: str) -> None:
    topic_id = topic(ready, "KV-cache compression")
    with ready.db.write() as connection:
        connection.execute("INSERT INTO chat_threads(id, title, engine, created_at, updated_at)"
                           " VALUES ('chat-1', 'Topic', 'codex', ?, ?)", (NOW, NOW))
        TopicStore(ready.db).set_chat(connection, topic_id, "chat-1")
        connection.execute("INSERT INTO explore_reports(id, chat_id, body_json, created_at)"
                           " VALUES ('rep-1', 'chat-1', '{}', ?)", (NOW,))
    ready.connect(second)
    with ready.db.write() as connection:
        connection.execute("DELETE FROM chat_threads WHERE id = 'chat-1'")
    assert ready.connect(first).state == "ready"
    assert rows(ready, "SELECT title, chat_id FROM explore_topics") == [("KV-cache compression", None)]
    assert rows(ready, "SELECT * FROM explore_reports") == []  # it would have gone with its chat
    assert rows(ready, "PRAGMA foreign_key_check") == []


def test_what_an_older_skaz_put_away_is_brought_up_to_date(ready: KnowledgeService, first: str,
                                                           second: str) -> None:
    topic(ready, "KV-cache compression")
    ready.connect(second)
    put_away = ready.shelf.path(next(item.library_id for item in ready.libraries() if not item.current))
    with sqlite3.connect(put_away) as old:
        old.execute("DROP TABLE explore_nights")
        old.execute("UPDATE schema_versions SET version = 7 WHERE name = 'explore'")
    old.close()
    assert ready.connect(first).state == "ready"
    assert titles(ready) == ["KV-cache compression"]


# -- when it does not work out ---------------------------------------------------------------------


def test_a_failed_switch_leaves_the_open_library_as_it_was(
        ready: KnowledgeService, second: str, first: str, monkeypatch: pytest.MonkeyPatch) -> None:
    topic(ready, "KV-cache compression")
    material = ready.create_material(INBOX_ID, "Lecture", "text", [FragmentInput(text="uniqueprobe")])

    def full(*_args: object) -> None:
        raise sqlite3.OperationalError("database or disk is full")

    with monkeypatch.context() as patch:
        patch.setattr(known_libraries, "opened", full)
        with pytest.raises(LibraryUnavailable):
            ready.connect(second)
    view = ready.view()
    assert (view.state, view.root, view.indexing) == ("ready", first, False)
    assert titles(ready) == ["KV-cache compression"]
    assert [item.id for item in ready.materials()] == [material.manifest.id]
    assert ready.search("uniqueprobe").fragments
    # What was put away by the failed try is not mistaken for the current state later.
    topic(ready, "Added after the failure")
    ready.connect(second)
    ready.connect(first)
    assert sorted(titles(ready)) == ["Added after the failure", "KV-cache compression"]
    with pytest.raises(sqlite3.IntegrityError), ready.db.write() as connection:  # links are guarded again
        connection.execute("INSERT INTO explore_notes(id, topic_id, kind, text, author, created_at)"
                           " VALUES ('n', 'nobody', 'known', '', 'user', '')")


@pytest.mark.parametrize("table", ["jobs", "explore_jobs"])
def test_running_work_keeps_the_library_open(ready: KnowledgeService, first: str, second: str,
                                             table: str) -> None:
    with ready.db.write() as connection:
        if table == "jobs":
            connection.execute("INSERT INTO jobs(id, kind, state, created_at, updated_at)"
                               " VALUES ('job-1', 'ingest', 'running', ?, ?)", (NOW, NOW))
        else:
            connection.execute(
                "INSERT INTO explore_jobs(id, owner, state, stage, budget_json, counters_json, created_at,"
                " updated_at) VALUES ('job-1', 'explore', 'queued', 'collecting', '{}', '{}', ?, ?)",
                (NOW, NOW))
    with pytest.raises(LibraryBusy):
        ready.connect(second)
    assert ready.view().root == first and ready.view().state == "ready"
    assert ready.connect(first).state == "ready"  # the same library is no switch
    with ready.db.write() as connection:
        connection.execute(f"UPDATE {table} SET state = 'done'")
    assert ready.connect(second).state == "ready"


def test_the_refusal_names_what_is_going_on(ready: KnowledgeService, second: str) -> None:
    going = ["Recording “Lecture 3”", "Processing 2 materials"]
    ready.work.append(lambda: going)
    with pytest.raises(LibraryBusy) as refused:
        ready.connect(second)
    assert "Recording “Lecture 3”" in refused.value.message
    assert "Processing 2 materials" in refused.value.message
    assert ready.working() == going
    going.clear()
    assert ready.connect(second).state == "ready"


def test_a_scan_that_waited_its_turn_does_not_bring_the_old_library_back(
        ready: KnowledgeService, second: str) -> None:
    ready.create_material(INBOX_ID, "Lecture", "text", [FragmentInput(text="uniqueprobe")])
    asked = threading.Event()
    library = ready.require()

    def scan() -> None:
        asked.set()
        ready._open_and_scan(library.root, library.library_id)

    with ready.writing():
        waiting = threading.Thread(target=scan)
        waiting.start()
        asked.wait(5)
        ready.connect(second)
    waiting.join(10)
    assert ready.view().root == second and ready.materials() == []


async def test_while_the_user_waits_nothing_queued_is_started(kb_app: Any, kb_client: httpx.AsyncClient,
                                                              second: str) -> None:
    """Fifty queued materials must not keep the user waiting: they stay queued in their library."""
    await kb_client.post("/kb/library", json={})
    runtime = kb_app.state.runtime
    kb, ingest = runtime.kb, runtime.kb_ingest
    material = kb.create_material(INBOX_ID, "Lecture", "text", [FragmentInput(text="hello")])
    ingest.jobs.create(material.manifest.id, state="queued")
    assert (await kb_client.get("/kb/library/known", params={"waiting": True})).status_code == 200
    await ingest._start_queued()
    assert ingest.jobs.queued_count() == 1 and ingest.active_jobs() == set()
    assert (await switch(kb_client, second)).status_code == 200
    assert not kb.held and ingest.jobs.queued_count() == 0


# -- the list --------------------------------------------------------------------------------------


def test_the_list_keeps_opened_libraries_and_finds_a_moved_one(ready: KnowledgeService, documents: Path,
                                                               first: str, second: str) -> None:
    ready.connect(second)
    listed = ready.libraries()
    assert [(item.root, item.current, item.available) for item in listed] == [
        (second, True, True), (first, False, True)]
    moved = documents / "Moved"
    Path(first).rename(moved)
    assert [item.available for item in ready.libraries()] == [True, False]
    topic(ready, "Taxes")
    ready.connect(str(moved))
    listed = ready.libraries()
    assert [(item.root, item.current) for item in listed] == [(str(moved), True), (second, False)]


def test_another_library_in_the_place_of_a_known_one_is_not_it(ready: KnowledgeService, documents: Path,
                                                               first: str, second: str) -> None:
    ready.connect(second)
    Path(first).rename(documents / "Moved")
    with OtherSkaz(documents) as other:
        other.connect(first)
    assert [item.available for item in ready.libraries()] == [True, False]


class OtherSkaz:
    """A second SKAZ with its own data: it makes a library that the first one has never seen."""

    def __init__(self, documents: Path) -> None:
        self.kb = KnowledgeService(documents.parent / "other-data", documents_dir=documents,
                                   documents_sandbox=documents)

    def __enter__(self) -> KnowledgeService:
        return self.kb

    def __exit__(self, *_error: object) -> None:
        self.kb.close()


def test_a_profile_from_before_the_list_knows_its_library(tmp_path: Path) -> None:
    path = tmp_path / "knowledge.sqlite3"
    KnowledgeDatabase(path).close()
    with sqlite3.connect(path) as old:
        old.execute("DROP TABLE known_libraries")
        old.execute("DELETE FROM schema_versions WHERE name = 'known_libraries'")
        old.execute("INSERT INTO library_state VALUES (1, '/Volumes/Disk/SKAZ', 'lib-1', ?)", (NOW,))
    old.close()
    database = KnowledgeDatabase(path)
    try:
        assert [(item.library_id, item.root) for item in known_libraries.listed(database)] == [
            ("lib-1", "/Volumes/Disk/SKAZ")]
    finally:
        database.close()


# -- the app ---------------------------------------------------------------------------------------


async def switch(client: httpx.AsyncClient, path: str) -> httpx.Response:
    """As the window does it: first whatever runs here ends. A library that was just opened settles the
    recordings it was left with, and for that moment another one is refused."""
    async with asyncio.timeout(5):
        while (await client.get("/kb/library/known", params={"waiting": True})).json()["working"]:
            await asyncio.sleep(0.01)
    return await client.post("/kb/library", json={"path": path})


async def test_the_app_lists_libraries_and_refuses_while_it_works(
        kb_app: Any, kb_client: httpx.AsyncClient, first: str, second: str) -> None:
    runtime = kb_app.state.runtime
    assert (await kb_client.get("/kb/library/known")).json() == {"libraries": [], "working": []}
    await kb_client.post("/kb/library", json={})
    job = JobRepository(runtime.kb.db).create(None, state="running")

    refused = await kb_client.post("/kb/library", json={"path": second})
    assert refused.status_code == 409 and "wait" in refused.json()["detail"].lower()
    known = (await kb_client.get("/kb/library/known")).json()
    assert known["working"] and [item["root"] for item in known["libraries"]] == [first]

    JobRepository(runtime.kb.db).finish(job.id, "done")
    opened = await switch(kb_client, second)
    assert opened.status_code == 200 and opened.json()["state"] == "ready"
    known = (await kb_client.get("/kb/library/known")).json()
    assert known["working"] == []
    # SKAZ's own folder is called SKAZ in every place, so a library goes by the folder the user chose.
    assert [(item["root"], item["name"], item["place"], item["current"]) for item in known["libraries"]] == [
        (second, "Work", Path(second).parents[1].name, True), (first, "SKAZ", "Documents", False)]
    assert opened.json()["name"] == "Work"


async def test_a_running_recording_is_named_and_keeps_its_library(
        kb_app: Any, kb_client: httpx.AsyncClient, second: str) -> None:
    await kb_client.post("/kb/library", json={})
    runtime = kb_app.state.runtime
    started = await runtime.kb_speech.start_recording(None, "Lecture 3")
    runtime.native_tasks[started.session_id] = object()
    try:
        refused = await kb_client.post("/kb/library", json={"path": second})
        assert refused.status_code == 409 and "Lecture 3" in refused.json()["detail"]
    finally:
        runtime.native_tasks.clear()


async def test_work_is_named_so_that_the_user_knows_what_to_wait_for(
        kb_app: Any, kb_client: httpx.AsyncClient) -> None:
    await kb_client.post("/kb/library", json={})
    kb = kb_app.state.runtime.kb
    jobs = JobRepository(kb.db)

    async def working() -> list[str]:
        return (await kb_client.get("/kb/library/known")).json()["working"]

    def material(title: str) -> str:
        return kb.create_material(INBOX_ID, title, "text", [FragmentInput(text="hello")]).manifest.id

    assert await working() == []
    first = jobs.create(material("Lecture"))
    assert await working() == ["Processing “Lecture”"]
    jobs.create(material("Seminar"))
    jobs.create(None, kind="connections")
    assert await working() == ["Processing 2 materials", "Finding connections"]
    with kb.db.write() as connection:
        connection.execute("UPDATE jobs SET state = 'done'")
        for number, (owner, state, title) in enumerate((
                ("explore", "running", "KV-cache"), ("weekly", "queued", ""),
                ("explore", "paused", "Later"))):
            connection.execute(
                "INSERT INTO explore_jobs(id, owner, state, stage, title, budget_json, counters_json,"
                " created_at, updated_at) VALUES (?, ?, ?, 'collecting', ?, '{}', '{}', ?, ?)",
                (f"job-{number}", owner, state, title, NOW, NOW))
    assert jobs.get(first.id) is not None
    assert await working() == ["Searching for papers: “KV-cache”", "The weekly check"]


async def test_recordings_are_looked_up_in_the_library_that_is_open(
        kb_app: Any, kb_client: httpx.AsyncClient, first: str, second: str) -> None:
    await kb_client.post("/kb/library", json={})
    speech = kb_app.state.runtime.kb_speech
    started = await speech.start_recording(None, "Lecture 3")
    await speech.end_recording(started.material_id, "stop")
    assert speech._session_map() == {started.session_id: started.material_id}
    assert (await switch(kb_client, second)).status_code == 200
    assert speech._session_map() == {}
    assert (await switch(kb_client, first)).status_code == 200
    assert speech._session_map() == {started.session_id: started.material_id}
