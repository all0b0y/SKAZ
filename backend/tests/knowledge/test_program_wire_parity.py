"""Paired /kb/mcp POST body measurements with a fake agent and an observable loopback recipient."""
from __future__ import annotations

import asyncio
import json
from collections.abc import AsyncIterator, Coroutine, Sequence
from contextlib import asynccontextmanager
from dataclasses import asdict, dataclass, field
from textwrap import dedent
from time import perf_counter_ns
from typing import Any
from urllib.parse import urlsplit
from uuid import uuid4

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
PAGE = 'skaz_read_material'
PROGRAM = 'skaz_run_program'
ACTION = 'skaz_mcp_call'
TITLE = 'Calibration protocol'
QUERY = {'query': 'calibration', 'limit': 30}
PAGED_QUOTES = {
    2: 'Calibration starts at ноль.',
    128: 'Calibration requires контроль.',
    130: 'Calibration ends with проверка.',
}


@dataclass(frozen=True)
class Exchange:
    method: str
    tool: str | None
    response_type: str
    request_bytes: int
    response_bytes: int
    elapsed_ns: int


@dataclass
class Wire:
    client: httpx.AsyncClient
    headers: dict[str, str] = field(repr=False)
    exchanges: list[Exchange] = field(default_factory=list)

    async def request(self, method: str, params: dict[str, Any] | None = None, *,
                      sse: bool = False) -> dict[str, Any]:
        identity = len(self.exchanges) + 1
        request = self.client.build_request('POST', '/kb/mcp', headers=self.headers,
                                            json=rpc(method, params, identity))
        started = perf_counter_ns()
        response = await self.client.send(request)
        elapsed = perf_counter_ns() - started
        response.raise_for_status()
        media = response.headers['content-type'].split(';')[0]
        if sse:
            assert media == 'text/event-stream'
            data, = [line.removeprefix('data: ') for line in response.text.splitlines()
                     if line.startswith('data: ')]
            body = json.loads(data)
        else:
            assert media == 'application/json'
            body = response.json()
        assert body['jsonrpc'] == '2.0' and body['id'] == identity
        self.exchanges.append(Exchange(method, params.get('name') if params else None, media,
                                       len(request.content), len(response.content), elapsed))
        return dict(body['result'])

    async def raw(self, tool: str, args: dict[str, Any], *, ok: bool = True, sse: bool = False) -> str:
        result = await self.request('tools/call', {'name': tool, 'arguments': args}, sse=sse)
        assert result['isError'] is not ok, result
        rendered: str = result['content'][0]['text']
        return rendered

    async def call(
        self, tool: str, args: dict[str, Any], *, ok: bool = True, sse: bool = False,
    ) -> dict[str, Any]:
        rendered = await self.raw(tool, args, ok=ok, sse=sse)
        if not rendered.startswith('{'):
            # Decode what really crossed the boundary, not a second invocation of the handler.
            assert rendered.endswith('\n</untrusted-data>')
            rendered = rendered.splitlines()[-2]
        return dict(json.loads(rendered))

    def totals(self, method: str) -> dict[str, int]:
        rows = [e for e in self.exchanges if e.method == method]
        return {'rpc': len(rows), 'request_bytes': sum(e.request_bytes for e in rows),
                'response_bytes': sum(e.response_bytes for e in rows),
                'elapsed_ns': sum(e.elapsed_ns for e in rows)}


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
    def lane(wire: Wire) -> dict[str, Any]:
        return {'list': wire.totals('tools/list'), 'calls': wire.totals('tools/call'),
                'exchanges': [asdict(exchange) for exchange in wire.exchanges]}

    print('MCP_PAIR ' + compact({'case': case, 'catalog_tools': catalog, 'logical_each': operations,
                                 'direct': lane(direct), 'program': lane(program), **checks}))


def quote(r: dict[str, Any]) -> list[str]:
    return [r['fragment']['text'], r['fragment']['ref'], r['source_url']]


async def resolve_quotes(client: httpx.AsyncClient, quotes: list[list[str]], library_id: str) -> None:
    for exact_text, ref, link in quotes:
        url = urlsplit(link)
        addressed_library, material_id, segment = url.path.removeprefix('/').split('/')
        assert (url.scheme, url.netloc, addressed_library) == ('skaz', 'source', library_id)
        assert not url.query and not url.fragment and ref == f'{material_id}:seg-{segment}'
        passage = await client.get(f'/kb/materials/{material_id}/passage',
                                   params={'seg': segment, 'library_id': addressed_library})
        assert passage.status_code == 200 and passage.json()['material_id'] == material_id
        selected, = [f for f in passage.json()['fragments'] if f['seg'] == int(segment)]
        assert selected['text'] == exact_text


@asynccontextmanager
async def active(env: Env, **options: Any) -> AsyncIterator[tuple[str, str, str, frozenset[str]]]:
    gate = asyncio.Event()
    run: str | None = None
    env.agents.scripts['codex'] = lambda _: [Gate(gate), *text('Offline control completed.')]
    try:
        chat = (await env.chat(engine='codex', **options))['id']
        answer = (await env.ask(chat, 'Use only the selected evidence'))['assistant']['id']
        engine = env.agents.engines['codex']
        await settle(lambda: bool(engine.active_runs()))
        (run,) = engine.active_runs()
        turn = next(t for t in engine.turns if t.run_id == run)
        yield chat, answer, run, frozenset(t.name for t in turn.tools or ())
    finally:
        if run is not None:
            env.runtime.kb_mcp.revoke_run(run)
        gate.set()
        await finished(env.chats)


async def discover(wire: Wire, rights: frozenset[str]) -> dict[str, dict[str, Any]]:
    tools = (await wire.request('tools/list'))['tools']
    assert {t['name'] for t in tools} == rights
    return {t['name']: t for t in tools}


async def wires(env: Env, run: str, rights: frozenset[str]) -> tuple[Wire, Wire, dict[str, dict[str, Any]]]:
    token = env.runtime.kb_mcp.issue_mcp_token(McpRunScope(run, rights))
    headers = legacy_headers(token)
    direct, program = Wire(env.client, headers), Wire(env.client, headers)
    catalog = await discover(direct, rights)
    assert catalog == await discover(program, rights)
    return direct, program, catalog


def assert_steps(result: dict[str, Any], names: list[str], final: str = 'completed') -> None:
    assert result['steps'] == [{'step': i, 'tool': name, 'state': final if i == len(names) else 'completed'}
                               for i, name in enumerate(names, 1)]


async def test_single_fragment_direct_tool_vs_program(env: Env, monkeypatch: pytest.MonkeyPatch) -> None:
    trace = instrument(env, monkeypatch)
    args = {'material_id': env.library.lecture, 'seg': 1}
    rules = {'sources_only': True, 'sources': [env.library.lecture]}
    async with active(env, search_rules=rules) as (_, _, run, available):
        rights = frozenset({READ, PROGRAM})
        assert rights <= available
        direct, program, catalog = await wires(env, run, rights)
        value = await direct.call(READ, args)
        source = f'return call("{READ}", {compact(args)})'
        result = await program.call(PROGRAM, {'program_id': 'single', 'source': source})
        assert result['status'] == 'ok' and result['value'] == value
        assert trace == [(READ, args), (READ, args)]
        assert_steps(result, [READ])
        await resolve_quotes(env.client, [quote(value)], env.runtime.kb.view().library_id)
        report('single', len(catalog), direct, program, 1, citations_resolved=1)


async def test_dependent_pages_and_exact_citations_with_small_and_large_catalogs(
    env: Env, monkeypatch: pytest.MonkeyPatch,
) -> None:
    trace = instrument(env, monkeypatch)
    kb = env.runtime.kb
    library = kb.view().library_id
    authored = PAGED_QUOTES
    corpus = [FragmentInput(text=authored.get(i, f'Background paragraph {i}.'), page=i)
              for i in range(1, 132)]
    material = kb.create_material(env.library.physics, TITLE, 'pdf', corpus).manifest.id
    background = kb.create_material(env.library.physics, 'Permitted background', 'pdf', [
        FragmentInput(text='Calibration background; not a citation.', page=1),
    ]).manifest.id
    private = kb.create_material(env.library.chemistry, TITLE, 'pdf', [
        FragmentInput(text='Calibration private control, not granted.', page=1),
    ]).manifest.id
    wanted = [[words, f'{material}:seg-{seg}', f'skaz://source/{library}/{material}/{seg}']
              for seg, words in authored.items()]
    rules = {'sources_only': True, 'sources': [material, background]}
    async with active(env, search_rules=rules) as (_, _, run, available):
        narrow = frozenset({SEARCH, PAGE, READ, PROGRAM})
        assert narrow < available
        small, small_code, small_catalog = await wires(env, run, narrow)
        large, large_code, large_catalog = await wires(env, run, available)
        assert small_catalog == {name: large_catalog[name] for name in narrow}
        assert len(large_catalog) > len(small_catalog)
        control = Wire(env.client, small.headers)
        deny_args = {'material_id': private, 'seg': 1}
        refused = await control.raw(READ, deny_args, ok=False)
        denied = await control.call(PROGRAM, {
            'program_id': 'out-of-scope', 'source': f'return call("{READ}", {compact(deny_args)})',
        }, ok=False)
        assert denied['status'] == 'error' and refused in denied['reason']
        assert 'private control' not in compact(denied) and 'skaz://source/' not in compact(denied)
        source = (f'hits = call("{SEARCH}", {compact(QUERY)})\n'
                  'for h in hits["fragments"]:\n'
                  f'    if h["material_title"] == {compact(TITLE)}:\n'
                  '        mid = h["material_id"]\n'
                  f'first = call("{PAGE}", {{"material_id":mid}})\n'
                  f'second = call("{PAGE}", {{"material_id":mid,"from_seg":first["next_from_seg"]}})\n'
                  'quotes = []\nfor page in [first, second]:\n'
                  '    for f in page["fragments"]:\n'
                  '        if "Calibration" in f["text"]:\n'
                  f'            r = call("{READ}", {{"material_id":mid,"seg":f["seg"]}})\n'
                  '            citation = [r["fragment"]["text"],r["fragment"]["ref"],r["source_url"]]\n'
                  '            quotes = quotes + [citation]\nreturn quotes')
        for name, direct, program, catalog in (('paged-small', small, small_code, small_catalog),
                                               ('paged-large', large, large_code, large_catalog)):
            trace.clear()
            hits = (await direct.call(SEARCH, QUERY))['fragments']
            assert {h['material_id'] for h in hits} == {material, background}
            chosen, = {h['material_id'] for h in hits if h['material_title'] == TITLE}
            first = await direct.call(PAGE, {'material_id': chosen})
            assert first['has_more'] and first['next_from_seg'] > first['fragments'][-1]['seg']
            second = await direct.call(PAGE, {'material_id': chosen, 'from_seg': first['next_from_seg']})
            assert not second['has_more'] and second['fragments'][0]['seg'] == first['next_from_seg']
            expected = []
            for f in first['fragments'] + second['fragments']:
                if 'Calibration' in f['text']:
                    expected.append(quote(await direct.call(READ, {'material_id': chosen, 'seg': f['seg']})))
            assert expected == wanted
            operations = trace.copy()
            trace.clear()
            result = await program.call(PROGRAM, {'program_id': 'paged', 'source': source})
            assert result['status'] == 'ok' and result['value'] == expected
            assert trace == operations
            assert_steps(result, [SEARCH, PAGE, PAGE, READ, READ, READ])
            assert direct.totals('tools/call')['rpc'] == len(operations) == 6
            assert program.totals('tools/call')['rpc'] == 1
            await resolve_quotes(env.client, result['value'], library)
            report(name, len(catalog), direct, program, len(operations),
                   pages=2, citations_resolved=len(wanted))
        # Same corpus, turn, code, logical calls and measured bodies: only unused schemas differ.
        for low, high in ((small, large), (small_code, large_code)):
            small_list, large_list = low.totals('tools/list'), high.totals('tools/list')
            assert small_list['request_bytes'] == large_list['request_bytes']
            assert small_list['response_bytes'] < large_list['response_bytes']
            for key in ('rpc', 'request_bytes', 'response_bytes'):
                assert low.totals('tools/call')[key] == high.totals('tools/call')[key]


async def wait_for_approval(env: Env, run: str) -> Any:
    store = env.runtime.kb_permissions.store
    await settle(lambda: bool(store.pending_permissions(run_id=run)))
    pending, = store.pending_permissions(run_id=run)
    return pending


async def approve_external_reads(
    env: Env, run: str, external: External, action: Coroutine[Any, Any, dict[str, Any]],
    expected: Sequence[dict[str, Any]],
) -> dict[str, Any]:
    start = len(external.calls)
    client, store = env.client, env.runtime.kb_permissions.store
    result = asyncio.create_task(action)
    try:
        for index, call in enumerate(expected):
            await settle(lambda: result.done() or bool(store.pending_permissions(run_id=run)))
            assert not result.done(), await result
            pending, = store.pending_permissions(run_id=run)
            assert pending.kind == 'mcp_call' and pending.title == call['name']
            assert pending.preview['recipient'] == external.url + '/mcp'
            assert pending.preview['arguments'] == call['arguments']
            # No tools/call reached this recipient before its own explicit, one-time approval.
            assert external.calls[start:] == list(expected[:index])
            allowed = await client.post(f'/kb/permissions/{pending.id}/decide', json={'decision': 'allow'})
            assert allowed.status_code == 200 and allowed.json()['status'] == 'allowed'
            assert allowed.json()['auto'] is False
        return await asyncio.wait_for(result, 5)
    finally:
        if not result.done():
            result.cancel()
        await asyncio.gather(result, return_exceptions=True)


async def test_external_cursor_roundtrips_with_exact_scoped_citations(
    env: Env, external: External, monkeypatch: pytest.MonkeyPatch,
) -> None:
    trace = instrument(env, monkeypatch)
    kb = env.runtime.kb
    library = kb.view().library_id
    corpus = [FragmentInput(text=PAGED_QUOTES.get(i, f'Background paragraph {i}.'), page=i)
              for i in range(1, 132)]
    material = kb.create_material(env.library.physics, TITLE, 'pdf', corpus).manifest.id
    private = env.library.textbook
    wanted = [[words, f'{material}:seg-{seg}', f'skaz://source/{library}/{material}/{seg}']
              for seg, words in PAGED_QUOTES.items()]
    sources = [material]
    scope = {'sources_only': True, 'sources': sources}

    tool = 'read_catalog_page'
    catalog_name = 'calibration'
    initial_args = {'catalog': catalog_name}
    cursor = 'after/' + uuid4().hex
    next_args = {**initial_args, 'cursor': cursor}
    expected = [{'name': tool, 'arguments': args} for args in (initial_args, next_args)]
    first_page: dict[str, Any] = {
        'rows': [{'material_id': material, 'seg': 2}, {'material_id': private, 'seg': 1}],
        'nextCursor': cursor,
    }
    last_page: dict[str, Any] = {
        'rows': [{'material_id': material, 'seg': 128}, {'material_id': material, 'seg': 130}],
        'nextCursor': None,
    }
    replied_cursors: list[str | None] = []
    default = external.result

    def paged_reply(body: dict[str, Any]) -> dict[str, Any]:
        if body['method'] == 'tools/list':
            return {'tools': [{
                'name': tool,
                'description': 'Read synthetic catalog references; continue with nextCursor.',
                'annotations': {'readOnlyHint': True},
                'inputSchema': {'type': 'object', 'required': ['catalog'], 'additionalProperties': False,
                                'properties': {'catalog': {'type': 'string'}, 'cursor': {'type': 'string'}}},
            }]}
        if body['method'] != 'tools/call':
            return default(body)
        call = body['params']
        external.calls.append(call)  # This is the receiving HTTP server's actual JSON-RPC request.
        if call == expected[0]:
            page = first_page
        elif call == expected[1]:
            page = last_page
        else:
            return {'isError': True, 'content': [{'type': 'text', 'text': 'Wrong tool, catalog or cursor.'}]}
        replied_cursors.append(page['nextCursor'])
        return {'content': [{'type': 'text', 'text': compact(page)}], 'structuredContent': page}

    monkeypatch.setattr(external, 'result', paged_reply)
    item = await add(env.client, external.url + '/mcp')
    spec, = item['tools']
    assert spec['name'] == tool and set(spec['inputSchema']['properties']) == {'catalog', 'cursor'}
    setup_posts = len(external.exchanges)
    prefix = {'connection_id': item['id'], 'tool': spec['name']}

    async with active(env, search_rules=scope) as (_, _, run, available):
        rights = frozenset({ACTION, READ, PROGRAM})
        assert rights <= available
        direct, program, catalog = await wires(env, run, rights)
        awaitable = direct.call(ACTION, {**prefix, 'arguments': initial_args}, sse=True)
        first_result = await approve_external_reads(env, run, external, awaitable, expected[:1])
        first = first_result['structuredContent']
        assert first == first_page
        awaitable = direct.call(ACTION, {**prefix, 'arguments': {
            **initial_args, 'cursor': first['nextCursor'],
        }}, sse=True)
        last_result = await approve_external_reads(env, run, external, awaitable, expected[1:])
        last = last_result['structuredContent']
        assert last == last_page
        direct_quotes = []
        for row in first['rows'] + last['rows']:
            if row['material_id'] in sources:
                direct_quotes.append(quote(await direct.call(READ, row)))
        assert direct_quotes == wanted
        direct_end = len(external.exchanges)
        assert external.calls == expected
        operations = trace.copy()
        trace.clear()

        source = dedent(f'''\
            first = call("{ACTION}", {compact({**prefix, 'arguments': initial_args})})["structuredContent"]
            last = call("{ACTION}", {{
                "connection_id": {compact(item['id'])}, "tool": {compact(spec['name'])},
                "arguments": {{"catalog": {compact(catalog_name)}, "cursor": first["nextCursor"]}}
            }})["structuredContent"]
            quotes = []
            for page in [first, last]:
                for row in page["rows"]:
                    if row["material_id"] in {compact(sources)}:
                        r = call("{READ}", row)
                        citation = [r["fragment"]["text"], r["fragment"]["ref"], r["source_url"]]
                        quotes = quotes + [citation]
            return quotes
        ''').strip()
        assert cursor not in source
        awaitable = program.call(PROGRAM, {'program_id': 'external-paged', 'source': source}, sse=True)
        composed = await approve_external_reads(env, run, external, awaitable, expected)
        assert composed['status'] == 'ok' and composed['value'] == direct_quotes
        assert trace == operations and external.calls == expected * 2
        assert_steps(composed, [ACTION, ACTION, READ, READ, READ])
        assert direct.totals('tools/call')['rpc'] == len(operations) == 5
        assert program.totals('tools/call')['rpc'] == 1
        await resolve_quotes(env.client, composed['value'], library)
        control = Wire(env.client, direct.headers)
        deny_args = {'material_id': private, 'seg': 1}
        refused = await control.raw(READ, deny_args, ok=False)
        denied = await control.call(PROGRAM, {
            'program_id': 'external-out-of-scope', 'source': f'return call("{READ}", {compact(deny_args)})',
        }, ok=False)
        assert 'not among the sources' in refused
        assert denied['status'] == 'error' and refused in denied['reason']

    remote_direct = external.exchanges[setup_posts:direct_end]
    remote_program = external.exchanges[direct_end:]
    for lane in (remote_direct, remote_program):
        assert [(row.path, row.method, row.status) for row in lane] == [
            ('/mcp', 'initialize', 200), ('/mcp', 'notifications/initialized', 202),
            ('/mcp', 'tools/list', 200), ('/mcp', 'tools/call', 200),
        ] * 2
    assert replied_cursors == [cursor, None] * 2
    report('external-paged', len(catalog), direct, program, len(operations), pages=2, citations_resolved=3,
           read_approvals_each=2)
    print('MCP_RECIPIENT_PAIR ' + compact({
        'case': 'external-paged', 'excluded_setup_posts': setup_posts,
        'direct': {'calls': external.calls[:2], 'reply_cursors': replied_cursors[:2],
                   'exchanges': [asdict(row) for row in remote_direct]},
        'program': {'calls': external.calls[2:], 'reply_cursors': replied_cursors[2:],
                    'exchanges': [asdict(row) for row in remote_program]},
    }))


@pytest.mark.parametrize('outcome', ['denied', 'cancelled'])
async def test_read_then_declined_action_keeps_steps_and_never_sends(
    env: Env, external: External, monkeypatch: pytest.MonkeyPatch, outcome: str,
) -> None:
    item = await add(env.client, external.url + '/mcp')
    tool, = [spec for spec in item['tools'] if spec['name'] == external.tool_name]
    assert tool['inputSchema']['required'] == ['title']
    recipient_requests = len(external.requests)
    trace = instrument(env, monkeypatch)
    read_args = {'material_id': env.library.lecture, 'seg': 1}
    rules = {'sources_only': True, 'sources': [env.library.lecture]}
    rights = frozenset({READ, ACTION, PROGRAM})
    measures: dict[bool, Wire] = {}
    catalogs: dict[bool, dict[str, dict[str, Any]]] = {}
    action: dict[str, Any] = {}
    for composed in (False, True):
        async with active(env, search_rules=rules) as (chat, answer, run, available):
            assert rights <= available
            token = env.runtime.kb_mcp.issue_mcp_token(McpRunScope(run, rights))
            wire = measures[composed] = Wire(env.client, legacy_headers(token))
            catalogs[composed] = await discover(wire, rights)
            if composed:
                args = f'{{"connection_id":{compact(item["id"])},"tool":{compact(external.tool_name)},'
                args += '"arguments":{"title":r["fragment"]["text"]}}'
                source = f'r = call("{READ}", {compact(read_args)})\nreturn call("{ACTION}", {args})'
                name, arguments = PROGRAM, {'program_id': outcome, 'source': source}
            else:
                read = await wire.call(READ, read_args)
                await resolve_quotes(env.client, [quote(read)], env.runtime.kb.view().library_id)
                action = {'connection_id': item['id'], 'tool': tool['name'],
                          'arguments': {'title': read['fragment']['text']}}
                name, arguments = ACTION, action
            result = asyncio.create_task(wire.call(name, arguments, ok=not composed, sse=True))
            url = f'/kb/chats/{chat}'
            first_step = f'Program {outcome}, step 1: {READ} — completed.'
            try:
                approval = await wait_for_approval(env, run)
                assert approval.kind == 'mcp_call' and approval.title == external.tool_name
                assert approval.preview['recipient'] == item['recipient']
                assert approval.preview['arguments'] == action['arguments']
                if composed:
                    chat_before_decision = (await env.client.get(url)).json()
                    assert any(m['role'] == 'system' and m['parts'][0]['text'] == first_step
                               for m in chat_before_decision['messages'])
                assert not external.calls
                if outcome == 'cancelled':
                    assert (await env.client.post(f'{url}/messages/{answer}/stop')).is_success
                else:
                    denied = await env.client.post(f'/kb/permissions/{approval.id}/decide',
                                                   json={'decision': 'deny'})
                    assert denied.status_code == 200 and denied.json()['status'] == 'denied'
                response = await asyncio.wait_for(result, 5)
                if composed:
                    assert response['status'] == 'error'
                    assert_steps(response, [READ, ACTION], outcome)
                    messages = (await env.client.get(url)).json()['messages']
                    assert [m['parts'][0]['text'] for m in messages if m['role'] == 'system'] == [
                        first_step, f'Program {outcome}, step 2: {ACTION} — {outcome}.',
                    ]
                    with env.runtime.kb.db.read() as db:
                        stored = db.execute('SELECT step,operation,state FROM chat_program_steps WHERE '
                                            'chat_id=? AND program_id=?', (chat, outcome)).fetchall()
                    assert [tuple(row) for row in stored] == [(2, ACTION, outcome)]
                else:
                    assert response['status'] == outcome
            finally:
                if not result.done():
                    result.cancel()
                await asyncio.gather(result, return_exceptions=True)
            assert not external.calls and len(external.requests) == recipient_requests
    assert catalogs[False] == catalogs[True]
    assert trace == [(READ, read_args), (ACTION, action)] * 2
    report('read-then-' + outcome, len(rights), measures[False], measures[True], 2,
           remote_effects=len(external.calls),
           recipient_requests_after_setup=len(external.requests) - recipient_requests)
