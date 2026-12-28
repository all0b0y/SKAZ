"""Local date browsing, explicit discovery, and publication edits."""

from __future__ import annotations

import asyncio
import sqlite3
from datetime import UTC, datetime, timedelta
from pathlib import Path
from typing import Any, cast

import httpx
import pytest

from skaz.knowledge.api.schemas_explore_common import KbPublicationDate, KbPublicationUpdate
from skaz.knowledge.api.schemas_freshness import KbPublicationIndexQuery
from skaz.knowledge.freshness.service import FreshnessService
from skaz.knowledge.freshness.store import FreshnessStore
from skaz.knowledge.science.protocols import ScienceClient, ScienceConsentRequired, ScienceRef
from skaz.knowledge.service import KnowledgeService
from skaz.knowledge.store.schema import apply_schemas, freshness

from .test_b5_freshness import FakeScienceClient, _add_material

INDEX = "/kb/materials/publication-index"
FILTER = "/kb/materials/by-publication"


def test_upgrade_dates_preserves_previous_rows_and_is_restartable() -> None:
    db = sqlite3.connect(":memory:")
    db.executescript("""
        CREATE TABLE schema_versions(name TEXT PRIMARY KEY, version INTEGER);
        INSERT INTO schema_versions VALUES ('freshness',1);
        CREATE TABLE material_publications(material_id TEXT PRIMARY KEY, year INTEGER,
            publication_date TEXT, month INTEGER, precision TEXT NOT NULL, origin TEXT NOT NULL
            CHECK(origin IN ('openalex','arxiv','crossref','page','unknown')),
            evidence_url TEXT, updated_at TEXT NOT NULL);
        INSERT INTO material_publications VALUES
            ('sample',2024,NULL,4,'month','page',NULL,'2025-01-01T00:00:00Z');
    """)
    apply_schemas(db, (freshness,))
    # Power loss between DDL and recording the module version.
    db.execute("UPDATE schema_versions SET version=1 WHERE name='freshness'")
    apply_schemas(db, (freshness,))
    row = db.execute("SELECT year, month, checked_at, guess FROM material_publications").fetchone()
    assert row == (2024, 4, "2025-01-01T00:00:00Z", 0)
    for origin in ("file", "text", "user"):
        db.execute("UPDATE material_publications SET origin=?", (origin,))
    db.close()


async def test_no_dates_still_paginates_without_any_lookup(
    kb_app: Any, kb_client: httpx.AsyncClient, monkeypatch: pytest.MonkeyPatch,
) -> None:
    runtime = kb_app.state.runtime
    kb = runtime.kb
    kb.connect(None)
    ids = {_add_material(kb, title=f"Handout {n}", kind="text") for n in range(65)}

    def no_lookup(*args: Any, **kwargs: Any) -> None:
        pytest.fail("browsing must only read saved dates")

    monkeypatch.setattr(runtime.kb_freshness, "_lookup_publication", no_lookup)
    query: dict[str, Any] = {"dates": {"unknown": "separate", "from_date": "2025-01-01"}, "limit": 32}
    seen: list[str] = []
    for length in (32, 32, 1):
        page = (await kb_client.post(FILTER, json=query)).json()
        assert page["unknown_count"] == 65 and page["materials"] == []
        assert len(page["unknown_date"]) == length
        assert all(item["created_at"] for item in page["unknown_date"])
        seen.extend(item["material_id"] for item in page["unknown_date"])
        query["cursor"] = page["next_cursor"]
    assert query["cursor"] is None and set(seen) == ids
    monkeypatch.undo()
    batch = (await kb_client.post(INDEX, json={"limit": 32})).json()
    assert (batch["checked"], batch["found"], batch["remaining"]) == (32, 0, 33)
    again = (await kb_client.post(INDEX, json={"limit": 32, "after_id": batch["next_id"]})).json()
    assert (again["checked"], again["remaining"]) == (32, 1)


async def test_opening_dates_never_queries_catalogues_and_hidden_identifiers_stay_local(
    kb_app: Any, kb_client: httpx.AsyncClient, monkeypatch: pytest.MonkeyPatch,
) -> None:
    kb = kb_app.state.runtime.kb
    kb.connect(None)
    client = FakeScienceClient()
    service = FreshnessService(kb, science=cast(ScienceClient, client))
    monkeypatch.setattr(kb_app.state.runtime, "kb_freshness", service)
    mid = _add_material(kb, title="Paper", kind="text", text="DOI 10.1000/demo")
    _add_material(kb, title="Article", kind="text", text="DOI 10.1000/visible")
    monkeypatch.setattr(
        "skaz.knowledge.freshness.service.excluded_segs",
        lambda _, key: frozenset({1}) if key == mid else frozenset(),
    )
    response = await kb_client.get(f"/kb/materials/{mid}/publication")
    assert response.status_code == 200 and response.json()["publication"]["year"] is None
    assert (await kb_client.post(FILTER, json={"dates": {"unknown": "separate"}})).status_code == 200
    assert not client.calls
    await service.prepare_index(KbPublicationIndexQuery())
    assert [ref.doi for ref in client.calls] == ["10.1000/visible"]


async def test_manual_publication_is_scoped_to_the_library(
    ready: KnowledgeService, documents: Path,
) -> None:
    mid = _add_material(ready, title="Shared identifier", kind="text")
    service = FreshnessService(ready)
    saved = await service.update_publication(mid, KbPublicationUpdate(year=1991))
    with ready.db.read() as conn:
        material = dict(conn.execute("SELECT * FROM materials WHERE id=?", (mid,)).fetchone())
    assert ready.connect(str(documents / "Second")).state == "ready"
    material["folder_id"] = ready.folders()[0].id
    with ready.db.write() as conn:
        marks = ",".join("?" * len(material))
        conn.execute(f"INSERT INTO materials VALUES ({marks})", tuple(material.values()))
    store = FreshnessStore(ready.db)
    assert store.get_publication(mid) is None
    await service.update_publication(mid, KbPublicationUpdate(none=True))
    assert ready.connect(None).state == "ready"
    assert store.get_publication(mid) == saved


async def test_parallel_checks_of_the_same_material_only_request_one_lookup(ready: KnowledgeService) -> None:
    class SlowScience(FakeScienceClient):
        async def publication(self, ref: ScienceRef, *, run_id: str | None = None) -> KbPublicationDate:
            await asyncio.sleep(0.1)
            return await super().publication(ref, run_id=run_id)

    mid = _add_material(ready, title="Paper", kind="text", text="DOI 10.1000/demo")
    client = SlowScience()
    service = FreshnessService(ready, science=cast(ScienceClient, client))
    await asyncio.gather(service.prepare_index(KbPublicationIndexQuery()), service.publication(mid))
    assert len(client.calls) == 1


async def test_disabling_catalogues_never_delays_the_first_real_check(ready: KnowledgeService) -> None:
    mid = _add_material(ready, title="Paper", kind="text", text="DOI 10.1000/demo")
    client = FakeScienceClient(error=ScienceConsentRequired())
    service = FreshnessService(ready, science=cast(ScienceClient, client))
    await service.prepare_index(KbPublicationIndexQuery())
    assert (await service.publication(mid, local_only=True)).publication.checked_at is None
    client.error = None
    assert (await service.prepare_index(KbPublicationIndexQuery())).checked == 1
    assert (await service.publication(mid, local_only=True)).publication.checked_at is not None


async def test_manual_publication_wins_over_pending_and_later_checks(
    kb_app: Any, kb_client: httpx.AsyncClient,
) -> None:
    kb = kb_app.state.runtime.kb
    kb.connect(None)
    mid = _add_material(kb, title="Manual date", kind="text")
    url = f"/kb/materials/{mid}/publication"
    store = FreshnessStore(kb.db)
    [(_, token)] = store.pending_publications(None, 1)
    for bad in [{}, {"none": False}, {"year": 2025, "month": 2, "day": 29}, {"year": 2024, "day": 3},
                {"year": 2024, "none": True}, {"year": True}, {"year": "2020"}, {"year": 0}]:
        assert (await kb_client.put(url, json=bad)).status_code == 422
    for parts, precision in [({}, "year"), ({"month": 2}, "month"), ({"month": 2, "day": 29}, "day")]:
        result = await kb_client.put(url, json={"year": 2024, **parts})
        assert result.status_code == 200
        assert result.json()["origin"] == "user" and result.json()["precision"] == precision
    saved = store.get_publication(mid)
    assert saved and saved.date and saved.date.isoformat() == "2024-02-29"
    auto = saved.model_copy(update={"origin": "file"})
    store.save_publication(mid, auto, token=token)
    store.save_publication(mid, auto)
    assert store.get_publication(mid) == saved
    with kb.db.write() as conn:
        conn.execute("UPDATE material_access SET stamp='edited' WHERE id=?", (mid,))
    assert store.get_publication(mid) == saved
    never = (await kb_client.put(url, json={"none": True})).json()
    assert never["origin"] == "user" and never["year"] is None and never["precision"] == "unknown"
    assert (await kb_client.get(url)).json()["publication"] == never
    assert (await kb_client.post(INDEX, json={})).json()["checked"] == 0
    assert (await kb_client.put("/kb/materials/missing/publication", json={"year": 2024})).status_code == 404


async def test_failed_lookup_retries_after_thirty_days_and_keeps_the_guess(ready: KnowledgeService) -> None:
    now = datetime(2026, 1, 1, tzinfo=UTC)
    client = FakeScienceClient()
    service = FreshnessService(ready, science=cast(ScienceClient, client), clock=lambda: now)
    mid = _add_material(ready, title="Paper", origin={"type": "url", "url": "https://doi.org/10.1000/demo"})
    store = FreshnessStore(ready.db)
    store.save_publication(mid, KbPublicationDate(
        year=2011, year_end=2014, date=None, origin="text", precision="year", guess=True, evidence_url=None,
    ))
    query = KbPublicationIndexQuery()
    assert (await service.prepare_index(query)).checked == 1
    checked = store.get_publication(mid)
    assert checked and checked.guess and checked.year_end == 2014 and checked.checked_at == now
    now += timedelta(days=30) - timedelta(seconds=1)
    assert (await service.prepare_index(query)).checked == 0 and len(client.calls) == 1
    now += timedelta(seconds=1)
    assert (await service.prepare_index(query)).checked == 1 and len(client.calls) == 2
