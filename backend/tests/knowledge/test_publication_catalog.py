"""A publication window filters the whole catalogue, separately from import order and page size."""

from typing import Any, NoReturn

import httpx
import pytest
from fastapi import FastAPI

from tests.knowledge.test_b5_freshness import _add_material


async def test_date_catalog_bounds_preparation_and_can_reach_every_unknown(
    kb_app: FastAPI, kb_client: httpx.AsyncClient, monkeypatch: pytest.MonkeyPatch,
) -> None:
    await kb_client.post('/kb/library', json={})
    kb = kb_app.state.runtime.kb
    expected = [_add_material(kb, title=f'Paper {n:02}', kind='text') for n in range(8)]
    last = _add_material(
        kb, title="Late metadata", html='<html><head><meta name="date" content="2024-02-29"></head></html>'
    )

    def no_list(*_args: object, **_kwargs: object) -> NoReturn:
        raise AssertionError('the publication page used a whole-library material list')
    monkeypatch.setattr(kb.material_repo, 'list_all', no_list)
    cursor = None
    checked = []
    while True:
        res = await kb_client.post('/kb/materials/publication-index', json={'after_id': cursor, 'limit': 2})
        assert res.status_code == 200, res.text
        batch = res.json()
        checked.append(batch["checked"])
        cursor = batch["next_id"]
        if cursor is None:
            break
        assert len(checked) <= 5
    assert max(checked) <= 2 and sum(checked) == 9
    assert (await kb_client.post("/kb/materials/publication-index", json={})).json() == {
        "checked": 0,
        "next_id": None,
        "found": 0,
        "remaining": 0,
    }

    async def page(bucket: str, **cursor: str | int | bool) -> Any:
        res = await kb_client.get(
            "/kb/materials",
            params={
                "date_section": bucket,
                "year_from": 2024,
                "year_to": 2024,
                "order": "name",
                "limit": 3,
                **cursor,
            },
        )
        res.raise_for_status()
        return res.json()

    assert [m['id'] for m in await page('known')] == [last]
    found: list[str] = []
    key: dict[str, str] = {}
    while batch := await page('unknown', group='text', **key):
        assert len(batch) <= 3
        found.extend(m["id"] for m in batch)
        key = {"after_id": batch[-1]["id"], "after_key": batch[-1]["title"]}
        assert len(found) <= len(expected)
    assert found == expected
