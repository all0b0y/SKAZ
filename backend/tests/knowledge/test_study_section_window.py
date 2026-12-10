from typing import Any, NoReturn

import httpx
import pytest
from fastapi import FastAPI


async def test_study_sections_do_not_read_other_wiki_pages_and_archive_survives_paging(
    kb_app: FastAPI, kb_client: httpx.AsyncClient, monkeypatch: pytest.MonkeyPatch,
) -> None:
    await kb_client.post('/kb/library', json={})
    kb = kb_app.state.runtime.kb
    with kb.db.write() as c:
        c.executemany(
            "INSERT INTO pages(id,kind,title,rel_path,language,file_sha256,indexed_at) "
            "VALUES (?,?,?,?,?,?,?)",
            [
                (
                    f"s{i:04}",
                    "deck" if i < 5 else "test" if i < 8 else "note",
                    "Same",
                    f"{i}.md",
                    "en",
                    "",
                    "",
                )
                for i in range(110)
            ],
        )
        c.execute("INSERT INTO study_shelf(page_id,opened_at) VALUES ('s0005','2020-01-01T00:00:00+00:00')")
    def forbidden(*_args: object, **_kwargs: object) -> NoReturn:
        raise AssertionError('read every wiki page for a study shelf')
    monkeypatch.setattr(kb.page_repo, 'list_all', forbidden)
    async def get(path: str, **params: str | int | bool) -> Any:
        response = await kb_client.get('/kb/study-library/' + path, params=params)
        assert response.status_code == 200, response.text
        return response.json()
    assert await get('counts') == {'decks': 5, 'tests': 2, 'archived': 1}
    a = await get('section', section='decks', limit=3)
    b = await get('section', section='decks', limit=3, after_key=a[-1]['title'], after_id=a[-1]['page_id'])
    assert [r['page_id'] for r in a+b] == [f's{i:04}' for i in range(5)]
    archived = await get('section', section='archived')
    assert [r['page_id'] for r in archived] == ['s0005'] and archived[0]['archived_by'] == 'auto'
    result = await kb_client.post("/kb/study-library/s0005/unarchive")
    result.raise_for_status()
    assert await get('counts') == {'decks': 5, 'tests': 3, 'archived': 0}
