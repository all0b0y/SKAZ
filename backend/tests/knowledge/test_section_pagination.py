"""The small views must not materialize the whole wiki or chat search to find their page."""

from typing import Any, NoReturn

import httpx
import pytest
from fastapi import FastAPI

from tests.knowledge.chat_support import Agents, install


async def test_wiki_sections_count_and_seek_even_if_previous_row_disappears(
    kb_app: FastAPI, kb_client: httpx.AsyncClient, monkeypatch: pytest.MonkeyPatch,
) -> None:
    await kb_client.post('/kb/library', json={})
    kb = kb_app.state.runtime.kb
    with kb.db.write() as c:
        c.executemany(
            "INSERT INTO pages(id,kind,title,rel_path,language,file_sha256,indexed_at) "
            "VALUES (?,?,?,?,?,?,?)",
            [
                (f"p{i:04}", "note" if i < 102 else "concept", "Same", f"{i}.md", "en", "", "")
                for i in range(106)
            ],
        )

    def forbidden(*_args: object, **_kwargs: object) -> NoReturn:
        raise AssertionError('list needs only a bounded set of IDs, kinds and titles')
    monkeypatch.setattr(kb.page_repo, '_with_lists', forbidden)
    async def get(path: str, **params: str | int | bool) -> Any:
        response = await kb_client.get('/kb/wiki/catalog' + path, params=params)
        assert response.status_code == 200, response.text
        return response.json()
    assert (await get('/counts'))['note'] == 102
    assert [p['id'] for p in await get('', ids='p0105,p0002,absent')] == ['p0105', 'p0002']
    first = await get('', kind='note', limit=50)
    assert len(first) == 50 and set(first[0]) == {'id', 'kind', 'title'}
    with kb.db.write() as c:
        c.execute('DELETE FROM pages WHERE id=?', (first[-1]['id'],))
    async def following(rows: list[dict[str, str]]) -> Any:
        return await get('', kind='note', limit=50, after_key=rows[-1]['title'], after_id=rows[-1]['id'])
    second = await following(first)
    third = await following(second)
    assert [p['id'] for p in first + second + third] == [f'p{i:04}' for i in range(102)]
    assert await following(third) == []


async def test_chat_window_filters_before_seeking_and_bounds_startup_feed(
    kb_app: FastAPI, kb_client: httpx.AsyncClient, monkeypatch: pytest.MonkeyPatch,
) -> None:
    runtime = kb_app.state.runtime
    install(runtime, Agents())
    await kb_client.post('/kb/library', json={})
    for n in range(9):
        response = await kb_client.post(
            "/kb/chats", json={"title": ("Find" if n % 2 == 0 else "Other") + f" {n}"}
        )
        assert response.status_code == 201, response.text
    with runtime.kb.db.write() as c:
        c.execute("UPDATE chat_threads SET updated_at='2026-01-01T00:00:00+00:00'")
    def forbidden(*_args: object, **_kwargs: object) -> NoReturn:
        raise AssertionError('collected every matching chat ID outside SQLite')
    monkeypatch.setattr(runtime.kb_chats.repo, 'search', forbidden)
    params: dict[str, str | int | bool] = {'q': 'Find', 'paged': True, 'limit': 2}
    ids: list[str] = []
    for size in (2, 2, 1, 0):
        response = await kb_client.get('/kb/chats', params=params)
        response.raise_for_status()
        rows = response.json()
        assert len(rows) == size
        if rows:
            ids.extend(row['id'] for row in rows)
            params.update(after_key=rows[-1]['updated_at'], after_id=rows[-1]['id'])
    assert len(set(ids)) == 5
    feed = (await kb_client.get('/kb/chats/events', params={'after': 0, 'wait': 0, 'limit': 3})).json()
    assert len(feed['chats']) == 3
    assert (await kb_client.get('/kb/chats/count')).json() == 9
