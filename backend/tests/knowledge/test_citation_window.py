from typing import NoReturn

import httpx
import pytest
from fastapi import FastAPI

from skaz.knowledge.library.library import INBOX_ID
from skaz.knowledge.markdown.source import FragmentInput


async def test_reader_opens_target_without_material_detail(
    kb_app: FastAPI, kb_client: httpx.AsyncClient, monkeypatch: pytest.MonkeyPatch,
) -> None:
    await kb_client.post('/kb/library', json={})
    kb = kb_app.state.runtime.kb
    saved = kb.create_material(INBOX_ID, 'A long lecture', 'recording', [
        FragmentInput(text=f'Turn {i}', start_ms=i*1000, end_ms=i*1000+950) for i in range(120)])
    mid = saved.manifest.id
    def full(*_args: object, **_kwargs: object) -> NoReturn:
        raise AssertionError('citation loaded the whole material')
    monkeypatch.setattr(kb.material_repo, 'fragments', full)
    result = await kb_client.get(f'/kb/materials/{mid}/passage', params={'seg':117})
    assert result.status_code == 200, result.text
    body = result.json()
    assert [f['seg'] for f in body['fragments']] == [115,116,117,118,119]
    assert body['fragments'][2]['start_ms'] == 116000
    assert body['fragments'][2]['text'] == 'Turn 116'
    assert (await kb_client.get(f'/kb/materials/{mid}/passage', params={'seg':999})).status_code == 404
