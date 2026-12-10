"""Scoped ranking, stable evidence, and bounded reads on the public agent path."""
from __future__ import annotations

from typing import NoReturn

import pytest

from skaz.knowledge.agents.tools import ToolRegistry
from skaz.knowledge.markdown.source import FragmentInput
from skaz.knowledge.service import KnowledgeService

from .test_tools import payload


async def test_rank_within_scope_and_give_each_source_a_turn(ready: KnowledgeService) -> None:
    tools = ToolRegistry(ready)
    a, b = ready.create_folder('Algorithms'), ready.create_folder('Systems')
    noisy = ready.create_material(a.id, 'Seminar', 'text', [FragmentInput(text='entropy ' * 8)] * 211)
    article = ready.create_material(
        b.id, "Paper", "pdf", [FragmentInput(text="Entropy of a language.", page=9)]
    )
    q = {'query': 'entropy', 'limit': 2}
    ranked = payload(await tools.call('skaz_search', q))['fragments']
    assert {hit['material_id'] for hit in ranked} == {noisy.manifest.id, article.manifest.id}
    for scope in ({'folder': b.id}, {'kinds': ['pdf']}, {'material_id': article.manifest.id}):
        rows = payload(await tools.call('skaz_search', {**q, **scope}))['fragments']
        assert [(x['material_id'], x['seg'], x['page']) for x in rows] == [(article.manifest.id, 1, 9)]
    assert not payload(await tools.call('skaz_search', {**q, 'folder': a.id, 'kinds': ['pdf']}))['fragments']


async def test_known_segment_does_not_load_all_fragments(
    ready: KnowledgeService, monkeypatch: pytest.MonkeyPatch,
) -> None:
    tools = ToolRegistry(ready)
    material = ready.create_material(ready.folders()[0].id, 'Lecture', 'recording', [
        FragmentInput(text=f'Line {i}', start_ms=i * 1000, end_ms=i * 1000 + 990) for i in range(99)
    ])
    def unbounded(*_args: object, **_kwargs: object) -> NoReturn:
        raise AssertionError('bounded tool called the full-document reader')
    monkeypatch.setattr(ready.material_repo, 'fragments', unbounded)
    mid = material.manifest.id
    row = payload(await tools.call('skaz_get_fragment', {'material_id': mid, 'seg': 97}))
    assert (row['previous_seg'], row['fragment']['seg'], row['next_seg']) == (96, 97, 98)
    window = payload(
        await tools.call("skaz_read_material", {"material_id": mid, "from_seg": 95, "to_seg": 99})
    )
    assert [f['seg'] for f in window['fragments']] == list(range(95, 100))
