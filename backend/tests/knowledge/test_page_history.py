"""[feature:wiki.history] Page and note revisions, including index rebuilds."""

import sqlite3
from typing import Any

import httpx
import pytest

from skaz.knowledge.markdown.page import Block, PageDocument, PageMeta
from skaz.knowledge.service import KnowledgeService
from skaz.knowledge.store.schema import wiki_history as schema
from skaz.knowledge.wiki.edit import add_note
from skaz.knowledge.wiki.history import history
from skaz.knowledge.wiki.pages_io import PageChanging
from tests.knowledge.wiki_support import ENTROPY_TITLE, two_sources


async def test_restore_respects_other_changes(kb_app: Any, kb_client: httpx.AsyncClient) -> None:
    await kb_client.post("/kb/library", json={})
    kb = kb_app.state.runtime.kb
    kb.create_page(PageDocument(
        meta=PageMeta(skaz_id="pg-test", kind="concept", title="Sleep", language="en"),
        parts=[Block.create("c-one", "explanation", "Wake up.")],
    ))
    url = "/kb/wiki/pages/pg-test"
    history = f"{url}/history"
    assert (await kb_client.get("/kb/wiki/pages/no-page/history")).status_code == 404
    assert (await kb_client.post(f"{history}/88/restore")).status_code == 404
    await kb_client.post(f"{url}/blocks", json={"text": "My observation."})
    await kb_client.put(f"{url}/blocks/c-one", json={"text": "Wake up early."})
    kb_app.state.runtime.kb_wiki.rescan()
    records = (await kb_client.get(history)).json()["versions"]
    assert [v["version"] for v in records] == [3, 2, 1]
    assert records[0]["removed"] == ["Wake up."]
    assert records[0]["added"] == ["Wake up early."]
    assert records[-1]["by"] == "agent"
    restored = (await kb_client.post(f"{history}/1/restore")).json()
    assert [b["text"] for b in restored["blocks"]] == ["Wake up early."]
    assert (await kb_client.get(history)).json()["versions"][0]["by"] == "user"
    await kb_client.post(f"{url}/blocks", json={"text": "Still mine."})
    restored = (await kb_client.post(f"{history}/2/restore")).json()
    assert [b["text"] for b in restored["blocks"]] == ["Wake up.", "Still mine."]
    assert (await kb_client.delete(url)).status_code == 200
    with kb.db.read() as conn:
        assert not conn.execute("SELECT 1 FROM wiki_history WHERE page_id=?", ("pg-test",)).fetchone()


async def test_a_version_names_the_material_it_came_from(kb_app: Any, kb_client: httpx.AsyncClient) -> None:
    """The second source's change names the second source only; the user's edit names none."""
    await kb_client.post("/kb/library", json={})
    runtime = kb_app.state.runtime
    case = await two_sources(runtime.kb, conflict=False, runtime=runtime)
    url = f"/kb/wiki/pages/{case.concept_id('Энтропия (entropy)')}"
    page = (await kb_client.get(url)).json()
    await kb_client.post(f"{url}/blocks", json={"text": "My observation."})
    versions = (await kb_client.get(f"{url}/history")).json()["versions"]
    assert [item["id"] for item in versions[-1]["materials"]] == [case.lecture]
    named = [item for version in versions[:-1] for item in version["materials"]]
    assert {(item["id"], item["title"]) for item in named} == {(case.textbook, "Учебник")}
    assert versions[0]["by"] == "user" and versions[0]["materials"] == []
    own = next(block for block in page["blocks"] if block["owner"] == "agent" and block["citations"])
    await kb_client.put(f"{url}/blocks/{own['id']}", json={"text": "Rewritten by me."})
    assert (await kb_client.get(f"{url}/history")).json()["versions"][0]["materials"] == []
    await kb_client.delete(f"/kb/materials/{case.textbook}")
    after = (await kb_client.get(f"{url}/history")).json()["versions"]
    assert case.textbook not in {item["id"] for version in after for item in version["materials"]}


async def test_a_deleted_material_does_not_return_with_an_old_version(ready: KnowledgeService) -> None:
    case = await two_sources(ready, conflict=True)
    page = case.concept_id(ENTROPY_TITLE)
    first = history(ready, page)[-1]["version"]
    add_note(ready, page, "My observation.")
    case.service.delete_material(case.textbook)
    was = [entry.text for entry in ready.page(page).entries]
    before = history(ready, page)[1]["version"]
    with pytest.raises(PageChanging, match="deleted material"):
        case.service.restore_page(page, before)
    entries = ready.page(page).entries
    assert [entry.text for entry in entries] == was
    assert not any(cite.material_id == case.textbook for entry in entries for cite in entry.citations)
    # What the user took away from a source that is still here does come back, with its folder list right.
    own = next(entry for entry in entries if entry.id.startswith(f"c-{case.lecture.removeprefix('mat-')}"))
    case.service.update_block(page, own.id, "Rewritten by me.")
    case.service.restore_page(page, history(ready, page)[1]["version"])
    assert own.text in [entry.text for entry in ready.page(page).entries]
    assert first == 1


def test_versions_written_before_sources_were_kept_stay() -> None:
    connection = sqlite3.connect(":memory:")
    connection.executescript("""
        CREATE TABLE wiki_history (page_id TEXT NOT NULL, version INTEGER NOT NULL, at TEXT NOT NULL,
            author TEXT NOT NULL, summary TEXT NOT NULL, added TEXT NOT NULL, removed TEXT NOT NULL,
            sha TEXT NOT NULL, snapshot BLOB NOT NULL, PRIMARY KEY(page_id,version)) WITHOUT ROWID;
        INSERT INTO wiki_history VALUES ('pg-1', 1, 't', 'agent', 'Page created', '["A."]', '[]', 'x', x'00');
    """)
    schema.UPGRADES[2](connection)
    schema.UPGRADES[2](connection)  # a start cut short before the version was written
    assert connection.execute("SELECT page_id, summary, materials FROM wiki_history").fetchall() == [
        ("pg-1", "Page created", "[]")]
