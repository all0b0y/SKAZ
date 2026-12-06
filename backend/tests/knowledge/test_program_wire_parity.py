"""Offline paired measurements at the same /kb/mcp body boundary (no provider or token estimates)."""
from __future__ import annotations

import asyncio
import json
from dataclasses import asdict, dataclass, field
from typing import Any

import httpx
import pytest

from skaz.knowledge.agents.fake import Gate
from skaz.knowledge.agents.tools import ToolContext, ToolOutcome
from skaz.knowledge.markdown.source import FragmentInput
from skaz.knowledge.mcp.tokens import McpRunScope
from tests.knowledge.chat_support import finished, text
from tests.knowledge.ingest_support import settle
from tests.knowledge.test_chats_api import Env
from tests.knowledge.test_chats_api import env as env_fixture
from tests.knowledge.test_mcp import legacy_headers, rpc
from tests.knowledge.test_tools_files041 import add
from tests.knowledge.tools_files_fixture import External
from tests.knowledge.tools_files_fixture import external as external_fixture

env = env_fixture
external = external_fixture
SEARCH = 'skaz_search'
READ = 'skaz_get_fragment'
PROGRAM = 'skaz_run_program'
ACTION = 'skaz_mcp_call'
TITLES = ['Evidence A', 'Evidence B', 'Evidence C']
QUERY = {'query': 'calibration', 'limit': 30}


@dataclass
class Count:
    rpc: int = 0
    request_bytes: int = 0
    response_bytes: int = 0


@dataclass
class Wire:
    client: httpx.AsyncClient
    headers: dict[str, str] = field(repr=False)
    calls: Count = field(default_factory=Count)
    discovery: Count = field(default_factory=Count)

    async def request(self, method: str, params: dict[str, Any] | None = None) -> dict[str, Any]:
        bucket = self.discovery if method == 'tools/list' else self.calls
        request = self.client.build_request('POST', '/kb/mcp', headers=self.headers,
                                            json=rpc(method, params, bucket.rpc + 1))
        response = await self.client.send(request)
        response.raise_for_status()
        assert response.headers['content-type'].startswith('application/json')
        bucket.rpc += 1
        bucket.request_bytes += len(request.content)
        bucket.response_bytes += len(response.content)
        return dict(response.json()['result'])

    async def call(self, name: str, args: dict[str, Any], *, ok: bool = True) -> dict[str, Any]:
        result = await self.request('tools/call', {'name': name, 'arguments': args})
        assert result['isError'] is not ok, result
        rendered = result['content'][0]['text']
        if not rendered.startswith('{'):
            # Decode the tool's actual wire result, not a second invocation of its handler.
            assert rendered.endswith('\n</untrusted-data>')
            rendered = rendered.splitlines()[-2]
        return dict(json.loads(rendered))


def compact(value: object) -> str:
    return json.dumps(value, ensure_ascii=False, separators=(',', ':'))


def instrument(env: Env, monkeypatch: pytest.MonkeyPatch) -> list[tuple[str, dict[str, Any]]]:
    seen: list[tuple[str, dict[str, Any]]] = []
    registry = env.runtime.kb_tools
    original = registry.call

    async def watch(name: str, arguments: dict[str, Any], context: ToolContext | None = None) -> ToolOutcome:
        if name != PROGRAM:
            seen.append((name, arguments))
        outcome: ToolOutcome = await original(name, arguments, context)
        return outcome

    monkeypatch.setattr(registry, 'call', watch)
    return seen


def report(case: str, catalog: int, direct: Wire, program: Wire, operations: int, **checks: int) -> None:
    assert direct.discovery == program.discovery
    print('MCP_PAIR ' + compact({'case': case, 'catalog_tools': catalog,
          'logical_each': operations, 'catalog_each': asdict(direct.discovery),
          'direct': asdict(direct.calls), 'program': asdict(program.calls), **checks}))


def quote(r: dict[str, Any]) -> list[str]:
    return [r['fragment']['text'], r['fragment']['ref'], r['source_url']]


async def active(env: Env, **options: Any) -> tuple[str, str, str, asyncio.Event, frozenset[str]]:
    gate = asyncio.Event()
    env.agents.scripts['codex'] = lambda _: [Gate(gate), *text('Offline control completed.')]
    chat = (await env.chat(engine='codex', **options))['id']
    answer = (await env.ask(chat, 'Use only the selected evidence'))['assistant']['id']
    engine = env.agents.engines['codex']
    await settle(lambda: bool(engine.active_runs()))
    (run,) = engine.active_runs()
    turn = next(t for t in engine.turns if t.run_id == run)
    return chat, answer, run, gate, frozenset(t.name for t in turn.tools or ())


async def wires(env: Env, run: str, rights: frozenset[str]) -> tuple[Wire, Wire, int]:
    token = env.runtime.kb_mcp.issue_mcp_token(McpRunScope(run, rights))
    headers = {**legacy_headers(token), 'Accept': 'application/json'}
    direct, program = Wire(env.client, headers), Wire(env.client, headers)
    catalog = (await direct.request('tools/list'))['tools']
    assert catalog == (await program.request('tools/list'))['tools']
    assert {t['name'] for t in catalog} == rights
    return direct, program, len(catalog)


@pytest.mark.parametrize(('case', 'sources', 'wide_catalog'), [
    ('single', 3, False), ('three-small', 3, False), ('three-large-catalog', 3, True),
    ('three-large-library', 18, True),
])
async def test_same_citations_and_measured_wire(
    env: Env, monkeypatch: pytest.MonkeyPatch, case: str, sources: int, wide_catalog: bool,
) -> None:
    trace = instrument(env, monkeypatch)
    kb = env.runtime.kb
    library = kb.view().library_id
    ids: list[str] = []
    wanted: list[list[str]] = []
    for i in range(sources):
        title = TITLES[i] if i < len(TITLES) else f'Background {i}'
        words = f'Calibration {i}: образец для измерения.'
        mid = kb.create_material(env.library.physics, title, 'pdf', [FragmentInput(text=words, page=1)]).manifest.id
        ids.append(mid)
        if i < len(TITLES):
            wanted.append([words, f'{mid}:seg-1', f'skaz://source/{library}/{mid}/1'])
    _, _, run, gate, available = await active(env, search_rules={'sources_only': True, 'sources': ids})
    narrow = frozenset({SEARCH, READ, PROGRAM})
    assert narrow <= available
    rights = available if wide_catalog else narrow
    if wide_catalog:
        assert len(rights) > len(narrow)
    try:
        direct, program, catalog = await wires(env, run, rights)
        if case == 'single':
            args = {'material_id': ids[0], 'seg': 1}
            value = await direct.call(READ, args)
            assert quote(value) == wanted[0]
            source = f'return call("{READ}", {compact(args)})'
            expected: Any = value
        else:
            found = await direct.call(SEARCH, QUERY)
            assert len(found['fragments']) == sources and not found['has_more']
            expected = []
            for hit in found['fragments']:
                if hit['material_title'] in TITLES:
                    r = await direct.call(READ, {'material_id': hit['material_id'], 'seg': hit['seg']})
                    expected.append(quote(r))
            assert sorted(expected) == sorted(wanted)
            source = (f'hits = call("{SEARCH}", {compact(QUERY)})\nquotes = []\n'
                      'for h in hits["fragments"]:\n'
                      f'    if h["material_title"] in {compact(TITLES)}:\n'
                      f'        r = call("{READ}", {{"material_id":h["material_id"],"seg":h["seg"]}})\n'
                      '        quotes = quotes + [[r["fragment"]["text"],r["fragment"]["ref"],r["source_url"]]]\n'
                      'return quotes')
        operations = trace.copy()
        trace.clear()
        result = await program.call(PROGRAM, {'program_id': 'paired', 'source': source})
        assert result['status'] == 'ok' and result['value'] == expected
        assert trace == operations and [step['tool'] for step in result['steps']] == [op for op, _ in operations]
        assert all(step['state'] == 'completed' for step in result['steps'])
        assert direct.calls.rpc == len(operations) and program.calls.rpc == 1
        report(case, catalog, direct, program, len(operations), sources=sources,
               citations=1 if case == 'single' else len(wanted))
    finally:
        env.runtime.kb_mcp.revoke_run(run)
        gate.set()
        await finished(env.chats)


async def test_cancelled_write_same_outcome_no_remote_call(
    env: Env, external: External, monkeypatch: pytest.MonkeyPatch,
) -> None:
    item = await add(env.client, external.url + '/mcp')
    args = {'connection_id': item['id'], 'tool': 'save_note', 'arguments': {'title': 'Not sent'}}
    trace = instrument(env, monkeypatch)
    measurements: list[Wire] = []
    for indirect in (False, True):
        chat, answer, run, gate, available = await active(env)
        rights = frozenset({ACTION, PROGRAM})
        assert rights <= available
        token = env.runtime.kb_mcp.issue_mcp_token(McpRunScope(run, rights))
        wire = Wire(env.client, {**legacy_headers(token), 'Accept': 'application/json'})
        assert {t['name'] for t in (await wire.request('tools/list'))['tools']} == rights
        measurements.append(wire)
        name, arguments = (PROGRAM, {'program_id': 'cancelled', 'source': f'return call("{ACTION}", {compact(args)})'}) if indirect else (ACTION, args)
        pending = asyncio.create_task(wire.call(name, arguments, ok=not indirect))
        try:
            await settle(lambda: bool(env.runtime.kb_permissions.store.pending_permissions(run_id=run)))
            assert not external.calls
            stopped = await env.client.post(f'/kb/chats/{chat}/messages/{answer}/stop')
            assert stopped.is_success
            result = await asyncio.wait_for(pending, 5)
            if indirect:
                assert result['status'] == 'error' and result['steps'] == [{'step': 1, 'tool': ACTION, 'state': 'cancelled'}]
                with env.runtime.kb.db.read() as db:
                    stored = db.execute('SELECT state FROM chat_program_steps WHERE chat_id=? AND program_id=?',
                                        (chat, 'cancelled')).fetchall()
                assert [r[0] for r in stored] == ['cancelled']
            else:
                assert result['status'] == 'cancelled'
            assert not external.calls
        finally:
            env.runtime.kb_mcp.revoke_run(run)
            gate.set()
            if not pending.done():
                pending.cancel()
            await asyncio.gather(pending, return_exceptions=True)
            await finished(env.chats)
    assert trace == [(ACTION, args), (ACTION, args)]
    report('cancel-before-approval', len(rights), *measurements, operations=1, remote_effects=len(external.calls))
