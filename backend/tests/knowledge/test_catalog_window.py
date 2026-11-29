"""The normal materials route pages before summarising, not after reading the library."""
import pytest

from skaz.knowledge.markdown.source import FragmentInput


async def test_catalog_seeks_before_material_summaries(kb_app, kb_client, monkeypatch: pytest.MonkeyPatch):
    await kb_client.post('/kb/library', json={})
    kb = kb_app.state.runtime.kb
    folder = kb.create_folder('Course')
    for i in range(8):
        kb.create_material(folder.id, f'Lecture {i}', 'text', [FragmentInput(text=str(i))])
    other = kb.create_material(kb.folders()[0].id, 'Book', 'pdf', [FragmentInput(text='only PDF')])
    def unbounded(*a, **kw):
        raise AssertionError('paged query used a complete listing')
    monkeypatch.setattr(kb.material_repo, 'list_all', unbounded)
    monkeypatch.setattr(kb.folder_repo, 'list_all', unbounded)
    async def fetch(**opts):
        res = await kb_client.get('/kb/materials', params={'limit': 3, **opts}); res.raise_for_status()
        return res.json()
    seen = []; opts = {'folder_id': folder.id, 'order': 'name'}
    while True:
        batch = await fetch(**opts)
        assert len(batch) <= 3
        seen.extend(row['title'] for row in batch)
        if len(batch) != 3: break
        opts.update(after_key=batch[-1]['title'], after_id=batch[-1]['id'])
    assert seen == [f'Lecture {i}' for i in range(8)]
    assert [x['id'] for x in await fetch(group='documents')] == [other.manifest.id]
