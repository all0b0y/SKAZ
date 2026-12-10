from typing import Any, NoReturn

import httpx
import pytest
from fastapi import FastAPI


async def test_folder_directory_seeks_without_whole_list_and_keeps_counts(
    kb_app: FastAPI, kb_client: httpx.AsyncClient, monkeypatch: pytest.MonkeyPatch,
) -> None:
    await kb_client.post('/kb/library', json={})
    kb = kb_app.state.runtime.kb
    folders = [kb.create_folder(f'Directory {i:02}') for i in range(9)]
    def forbidden(*_args: object, **_kwargs: object) -> NoReturn:
        raise AssertionError('paged directory read the entire list')
    monkeypatch.setattr(kb.folder_repo, 'list_all', forbidden)
    async def page(**params: str | int | bool) -> Any:
        r = await kb_client.get('/kb/folders', params={'limit': 4, 'user_only': True, **params})
        assert r.status_code == 200, r.text
        return r.json()
    cursor: dict[str, str | int] = {}
    ids: list[str] = []
    while True:
        rows = await page(**cursor)
        assert len(rows) <= 4
        ids.extend(row['id'] for row in rows)
        if len(rows) < 4:
            break
        cursor = {'after_key': rows[-1]['name'], 'after_id': rows[-1]['id'], 'after_rank': 3}
    assert ids == [folder.id for folder in folders]
    assert [r['id'] for r in await page(q='08')] == [folders[-1].id]
    exact = await kb_client.get('/kb/folders', params={'id': folders[-1].id, 'limit': 1})
    assert exact.json()[0]['id'] == folders[-1].id
    totals = await kb_client.get('/kb/folders/totals')
    assert totals.status_code == 200 and totals.json()['folders'] >= 10 and totals.json()['materials'] == 0
