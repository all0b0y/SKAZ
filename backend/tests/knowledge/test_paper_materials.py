"""Paper materials queries against a disposable library. No provider or personal files."""

from pathlib import Path
from typing import Any

import httpx
import pytest

from skaz.knowledge.store.database import KnowledgeDatabase
from skaz.knowledge.store.schema import MODULES

CATALOG = "/kb/paper/materials"


def test_reading_schema_upgrade_is_additive(tmp_path: Path) -> None:
    old = tuple(module for module in MODULES if module.NAME != "paper_reading")
    path = tmp_path / "existing.sqlite3"
    db = KnowledgeDatabase(path, modules=old)
    with db.write() as conn:
        conn.execute("INSERT INTO material_activity VALUES ('old','m1','2025-01-01',NULL)")
    db.close()
    current = KnowledgeDatabase(path)
    with current.write() as conn:
        conn.execute("INSERT INTO paper_reading VALUES ('old','m1',53)")
    current.close()
    previous = KnowledgeDatabase(path, modules=old)
    with previous.read() as conn:
        assert conn.execute("SELECT opened_at FROM material_activity").fetchone()[0] == "2025-01-01"
    previous.close()
    reopened = KnowledgeDatabase(path)
    with reopened.read() as conn:
        assert conn.execute("SELECT percent FROM paper_reading").fetchone()[0] == 53
    reopened.close()


async def _add(client: httpx.AsyncClient, title: str) -> str:
    response = await client.post("/kb/materials/text", json={
        "title": title, "folder_id": "fld-inbox", "text": title + " private content", "to_wiki": False,
    })
    response.raise_for_status()
    return str(response.json()["material"]["id"])


async def test_reader_undo_is_scoped_ordered_and_one_use(kb_client: httpx.AsyncClient, kb_app: Any) -> None:
    (await kb_client.post("/kb/library", json={"path": None})).raise_for_status()
    mid = await _add(kb_client, "First")
    other = await _add(kb_client, "Second")
    fragment = kb_app.state.runtime.kb.material_repo.fragments(mid)[0]
    original = f"/kb/materials/{mid}/annotations"
    marks = []
    for color in ("blue", "rose"):
        response = await kb_client.post(original, json={
            "anchor": {"fragment_id": fragment.id, "page": fragment.page,
                       "start": 0, "end": 5, "quote": "First"},
            "color": color, "style": "underline", "comment": color,
        })
        response.raise_for_status()
        marks.append(response.json())
    mark_id = marks[0]["id"]
    path = f"{CATALOG}/{mid}/annotations/{mark_id}"
    assert (await kb_client.delete(path)).json() == marks[0]
    assert (await kb_client.get(original)).json()["annotations"] == marks[1:]
    for wrong in (f"{other}/annotations", f"{mid}/clips"):
        assert (await kb_client.post(f"{CATALOG}/{wrong}/{mark_id}/restore")).status_code == 404
    assert (await kb_client.post(path + "/restore")).json() == marks[0]
    assert (await kb_client.get(original)).json()["annotations"] == marks
    assert (await kb_client.post(path + "/restore")).status_code == 404


@pytest.mark.parametrize("sort", ["added", "title", "read", "cited", "date"])
async def test_catalog_paging(kb_client: httpx.AsyncClient, sort: str) -> None:
    (await kb_client.post("/kb/library", json={"path": None})).raise_for_status()
    ids = [await _add(kb_client, title) for title in ("Zebra", "Fox", "Лёд")]
    cursor: dict[str, str] = {}
    seen = []
    for _ in range(3):
        page = await kb_client.get(CATALOG, params={"limit": "1", "sort": sort, **cursor})
        page.raise_for_status()
        assert "private content" not in page.text
        assert len(page.json()["items"]) == 1
        row = page.json()["items"][0]
        seen.append(row["id"])
        cursor = {"after_key": row["key"], "after_id": row["id"]}
    assert sorted(ids) == sorted(seen)
    if sort == "title":
        assert seen[:2] == [ids[1], ids[0]]
    assert not (await kb_client.get(CATALOG, params={"sort": sort, **cursor})).json()["items"]
    query = await kb_client.get(CATALOG, params={"q": "ЛЕД", "kind": "note", "folder_id": "fld-inbox"})
    assert [row["id"] for row in query.json()["items"]] == ids[2:]
    assert not (await kb_client.get(CATALOG, params={"kind": "media"})).json()["items"]


async def test_years_apply_before_paging_and_count_only_in_scope(
    kb_client: httpx.AsyncClient, kb_app: Any,
) -> None:
    (await kb_client.post("/kb/library", json={"path": None})).raise_for_status()
    titles = ("Reading A", "Reading B", "Reading C", "Reading D", "Other")
    old, known, unknown, span, _ = [await _add(kb_client, title) for title in titles]
    for mid, year in [(old, 2014), (known, 2022), (span, 2023)]:
        (await kb_client.put(f"/kb/materials/{mid}/publication", json={"year": year})).raise_for_status()
    with kb_app.state.runtime.kb.db.write() as conn:
        conn.execute("DELETE FROM material_publications WHERE material_id=?", (unknown,))
        conn.execute("UPDATE material_publications SET year_end=2028 WHERE material_id=?", (span,))
    window = {"year_from": "2020", "year_to": "2026", "folder_id": "fld-inbox"}
    counts = await kb_client.get("/kb/materials/publication-counts", params=window)
    assert counts.json() == {"known": 2, "unknown": 2}
    for section in ("known", "unknown"):
        bucket = await kb_client.get("/kb/materials", params={**window, "date_section": section})
        assert len(bucket.json()) == counts.json()[section]
    params = {**window, "q": "Reading", "kind": "note", "sort": "title", "limit": "1"}
    first = (await kb_client.get(CATALOG, params=params)).json()
    assert first["more"] and first["unknown_count"] == 1
    [row] = first["items"]
    assert row["id"] == known
    cursor = {**params, "after_id": known, "after_key": row["key"]}
    second = (await kb_client.get(CATALOG, params=cursor)).json()
    assert second["more"] and [x["id"] for x in second["items"]] == [unknown]
    third = (await kb_client.get(CATALOG, params={
        **params, "after_id": unknown, "after_key": second["items"][0]["key"],
    })).json()
    assert not third["more"] and [x["id"] for x in third["items"]] == [span]
    assert first["total"] == 3 and third["items"][0]["year_end"] == 2028
    assert (await kb_client.get(CATALOG, params={"q": "2028"})).json()["items"][0]["id"] == span
    excluded = (await kb_client.get(CATALOG, params={**params, "include_unknown": "false"})).json()
    assert excluded["unknown_count"] == 1 and excluded["more"] and excluded["items"] == [row]
    assert excluded["total"] == 2
    selected = (await kb_client.get(CATALOG, params={**params, "selected": f"{old},{unknown}"})).json()
    assert selected["unknown_count"] == 1 and [x["id"] for x in selected["items"]] == [unknown]
    books = (await kb_client.get(CATALOG, params={**params, "kind": "documents"})).json()
    assert books["unknown_count"] == 0 and not books["items"]
    for invalid in ({"year_from": 1}, {"year_to": 1}, {"year_from": 2026, "year_to": 2020}):
        assert (await kb_client.get(CATALOG, params=invalid)).status_code == 422


async def test_reading_and_references(kb_client: httpx.AsyncClient, kb_app: Any) -> None:
    (await kb_client.post("/kb/library", json={"path": None})).raise_for_status()
    mid = await _add(kb_client, "First")
    other = await _add(kb_client, "Second")
    with kb_app.state.runtime.kb.db.write() as conn:
        for i, kind in enumerate(("note", "concept", "deck")):
            pid = f"page-{i}"
            conn.execute("INSERT INTO pages VALUES (?,?,?,?,NULL,'en','sha','now')", (pid, kind, pid, pid))
            conn.execute("INSERT INTO page_sources VALUES (?,?)", (pid, mid))
        conn.execute("INSERT INTO jobs VALUES ('j1','ingest',?,'running','reading',NULL,'t','t')", (other,))
        conn.execute("INSERT INTO ingest_jobs(job_id,counters) VALUES (?,?)",
                     ("j1", '{"parts_total":5,"parts_done":2}'))
    stats = (await kb_client.get(CATALOG + "/stats")).json()
    assert stats["total"] == 2 and stats["processing"] == 1 and stats["cited"] == 2
    batch = await kb_client.get(CATALOG, params={"selected": f"{mid},{other}"})
    assert {item["id"] for item in batch.json()["items"]} == {mid, other}
    filtered = await kb_client.get(CATALOG, params={"selected": f"{mid},missing"})
    assert [item["id"] for item in filtered.json()["items"]] == [mid]
    for selected in ("a,,b", ",".join(["a"] * 81), "a" * 129):
        assert (await kb_client.get(CATALOG, params={"selected": selected})).status_code == 422
    active = (await kb_client.get(CATALOG, params={"status": "processing"})).json()["items"]
    assert len(active) == 1 and active[0]["id"] == other and active[0]["progress"] == 40
    refs = (await kb_client.get(f"{CATALOG}/{mid}/refs", params={"limit": 1})).json()
    assert refs["more"] and len(refs["items"]) == 1
    rest = await kb_client.get(f"{CATALOG}/{mid}/refs", params={"after_id": refs["items"][0]["id"]})
    assert len(rest.json()["items"]) == 2 and not rest.json()["more"]
    for pct in (0, 98, 3):
        result = await kb_client.put(f"{CATALOG}/{mid}/progress", json={"percent": pct})
        result.raise_for_status()
    for order in ("read", "cited"):
        items = (await kb_client.get(CATALOG, params={"sort": order})).json()["items"]
        assert items[0]["id"] == mid and items[0]["read"] == 98 and items[0]["wiki"] == 2
        assert items[1]["read"] is None
    assert result.json() == {"percent": 98, "position": 3}
    assert items[0]["position"] == 3
    assert (await kb_client.get(CATALOG + "/stats")).json()["finished"] == 0
    completed = await kb_client.put(f"{CATALOG}/{mid}/progress", json={"percent": 100, "position": 28})
    assert completed.json() == {"percent": 100, "position": 28}
    assert (await kb_client.get(CATALOG + "/stats")).json()["finished"] == 1
    missing = await kb_client.put(f"{CATALOG}/mat-unknown/progress", json={"percent": 100})
    assert missing.status_code == 404
    for invalid in (-1, 101, "23", True):
        response = await kb_client.put(f"{CATALOG}/{mid}/progress", json={"percent": invalid})
        assert response.status_code == 422
    for params in ({"limit": "81"}, {"after_key": "foo"}, {"status": "xxx"}, {"sort": "bad"}):
        assert (await kb_client.get(CATALOG, params=params)).status_code == 422


async def test_catalog_metadata_and_mutations(kb_client: httpx.AsyncClient) -> None:
    (await kb_client.post("/kb/library", json={"path": None})).raise_for_status()
    empty = (await kb_client.get(CATALOG + "/stats")).json()
    assert empty["total"] == empty["ready"] == 0
    assert empty["updated"] is None
    mid = await _add(kb_client, "Original")
    folder = (await kb_client.post("/kb/folders", json={"name": "Field notes"})).json()
    path = f"{CATALOG}/{mid}"
    assert (await kb_client.patch(path, json={})).status_code == 422
    assert (await kb_client.patch(path, json={"title": "x" * 256})).status_code == 422
    rename = await kb_client.patch(path, json={"title": "Revised"})
    assert rename.json() == {"id": mid}
    move = await kb_client.patch(path, json={"folder_id": folder["id"]})
    assert move.json() == {"id": mid}
    lookup = (await kb_client.get(CATALOG, params={"id": mid})).json()
    assert not lookup["more"]
    record, = lookup["items"]
    assert record["title"] == "Revised" and record["folder_name"] == "Field notes"
    old = await kb_client.get(CATALOG, params={"folder_id": "fld-inbox"})
    assert old.json()["items"] == []
    removed = await kb_client.delete(f"/kb/materials/{mid}")
    removed.raise_for_status()
    assert (await kb_client.get(CATALOG, params={"id": mid})).json()["items"] == []


async def test_local_duplicate_lookup(kb_client: httpx.AsyncClient, kb_app: Any) -> None:
    (await kb_client.post("/kb/library", json={"path": None})).raise_for_status()
    mid = await _add(kb_client, "Source")
    path = CATALOG + "/duplicate"
    digest = "f" * 64
    with kb_app.state.runtime.kb.db.write() as conn:
        conn.execute("INSERT INTO material_keys VALUES (?,'url','https://example.invalid/page')", (mid,))
        conn.execute("INSERT INTO material_keys VALUES (?,'doi','10.1234/abc')", (mid,))
        conn.execute("UPDATE materials SET origin=json_set(origin,'$.sha256',?) WHERE id=?", (digest, mid))
    for payload in (
        {"url": "https://EXAMPLE.INVALID/page/#fragment"},
        {"url": "https://doi.org/10.1234/Abc"},
        {"sha256": digest},
    ):
        result = await kb_client.post(path, json=payload)
        assert result.json() == {"id": mid}
    miss = await kb_client.post(path, json={"url": "http://example.invalid/page"})
    assert miss.json() == {"id": None}
    for invalid in ({}, {"sha256": "bad"}, {"url": "x", "sha256": digest}, {"file": "bad"}):
        assert (await kb_client.post(path, json=invalid)).status_code == 422
    assert (await kb_client.get(CATALOG + "/stats")).json()["total"] == 1
