"""One desktop installation supplies a skill and its separately approved MCP calls."""
from __future__ import annotations

import asyncio
import io
import json
from pathlib import Path
from typing import Any
from uuid import uuid4
from zipfile import ZIP_DEFLATED, ZipFile, ZipInfo

import httpx
import pytest

from skaz.knowledge.agents.engine import AgentEngine
from skaz.knowledge.agents.registry import EngineRegistry
from skaz.knowledge.mcp.tokens import McpRunScope
from tests.knowledge.chat_support import LECTURE, Agents, finished
from tests.knowledge.ingest_support import settle
from tests.knowledge.test_chats_api import Env as ChatEnv
from tests.knowledge.test_mcp import legacy_headers
from tests.knowledge.test_p_api import Env
from tests.knowledge.test_program_wire_parity import Wire, active, resolve_quotes
from tests.knowledge.test_program_wire_parity import env as env
from tests.knowledge.test_tools_files041 import TOOLS, add, data
from tests.knowledge.test_tools_files_calls041 import OfflineVendor
from tests.knowledge.test_tools_files_calls041 import loopback as loopback
from tests.knowledge.test_tools_files_calls041 import tool_env as tool_env
from tests.knowledge.tools_files_fixture import External
from tests.knowledge.tools_files_fixture import external as external

ROOT = ('---\nname: Lesson unit\ndescription: Check the chosen lecture against the package.\n---\n'
        'Read [the reference](references/term.txt) and use the connected unit lookup.\n')
CHECK = TOOLS + '/package/check'
READER, ACTION = 'skaz_skill_read', 'skaz_mcp_call'
REF = 'references/term.txt'


def bundle(url: str, marker: str, extra: tuple[str | ZipInfo, str] | None = None) -> bytes:
    buffer = io.BytesIO()
    with ZipFile(buffer, 'w', compression=ZIP_DEFLATED) as archive:
        archive.writestr('SKILL.md', ROOT)
        archive.writestr('manifest.json', json.dumps({'version': 1, 'mcp': {'url': url}}))
        archive.writestr(REF, marker)
        if extra is not None:
            archive.writestr(*extra)
    return buffer.getvalue()


async def checked(client: httpx.AsyncClient, archive: bytes) -> dict[str, Any]:
    reply = await client.post(CHECK, content=archive, headers={'Content-Type': 'application/zip'})
    return dict(data(reply))


async def install(client: httpx.AsyncClient, ticket: dict[str, Any]) -> dict[str, Any]:
    return dict(data(await client.post(TOOLS, json={
        'url': ticket['url'], 'check_id': ticket['check_id'], 'acknowledge_unverified': True,
    }), 201))


def object_in(text: str) -> dict[str, Any]:
    raw = text if text.startswith('{') else text.splitlines()[-2]
    return dict(json.loads(raw))


async def test_checked_package_reaches_codex_and_acp_with_one_install(
    tool_env: Env, loopback: None, external: External, tmp_path: Path, monkeypatch: pytest.MonkeyPatch,
) -> None:
    client, rt = tool_env.client, tool_env.runtime
    reference = 'stored-unit-' + uuid4().hex
    remote_value = 'recipient-unit-' + uuid4().hex
    url = external.url + '/mcp'
    external.tool_name = 'read_unit'
    original = external.result

    def reply(body: dict[str, Any]) -> dict[str, Any]:
        if body['method'] == 'tools/list':
            listing = original(body)
            listing['tools'][0]['inputSchema']['properties']['source'] = {'type': 'object'}
            return listing
        if body['method'] != 'tools/call':
            return original(body)
        external.calls.append(body['params'])
        return {'content': [{'type': 'text', 'text': remote_value}]}

    monkeypatch.setattr(external, 'result', reply)
    ticket = await checked(client, bundle(url, reference))
    assert ticket['mcp_recipient'] == url and external.requests == []
    not_confirmed = await client.post(TOOLS, json={'url': ticket['url'], 'check_id': ticket['check_id']})
    assert not_confirmed.status_code == 422 and external.requests == []
    package = await install(client, ticket)
    assert external.calls == []
    settings = data(await client.get(TOOLS))
    child, = settings['mcp']
    assert child['recipient'] == url and child['active']
    independent = await add(client, url)  # same recipient must keep a distinct, independent lifecycle
    assert independent['id'] != child['id']

    engines: dict[str, AgentEngine] = dict(Agents().engines)
    peers = {engine: OfflineVendor(rt, engine, tmp_path / engine) for engine in ('codex', 'opencode')}
    for key, peer in peers.items():
        (tmp_path / key).mkdir()
        engines[key] = peer
    rt.kb_agents.registry = EngineRegistry(engines, rt.kb.settings, cache_s=0)
    question = 'Check the unit using the selected lesson.'
    assert all(value not in question and value not in ROOT for value in (reference, remote_value))

    async def adapter_roundtrip(engine: str, peer: OfflineVendor) -> None:
        lesson = tool_env.library.lecture
        chat = data(await client.post('/kb/chats', json={
            'engine': engine, 'search_rules': {'sources_only': True, 'sources': [lesson]},
        }), 201)['id']
        args = {'title': 'unit for the selected lecture', 'source': {'material_id': lesson}}
        # A previous standalone connection's chat grant cannot authorize a package call.
        rt.kb_permissions.store.grant(chat, 'mcp_call', '2026-01-01T00:00:00Z')

        async def step(name: str, arguments: dict[str, Any], *, approve: bool = False) -> str:
            peer.call = {'name': name, 'arguments': arguments}
            before, replies = len(external.calls), len(peer.tool_text)
            sent = data(await client.post(f'/kb/chats/{chat}/messages', json={'text': question}), 202)
            if approve:
                store = rt.kb_permissions.store
                await settle(lambda: bool(store.pending_permissions()), timeout=9)
                pending, = store.pending_permissions()
                assert pending.message_id == sent['assistant']['id'] and pending.chat_id == chat
                assert pending.title == 'read_unit' and pending.kind == 'mcp_call'
                assert pending.preview['arguments'] == args and pending.preview['recipient'] == url
                assert len(external.calls) == before
                decision = f'/kb/permissions/{pending.id}/decide'
                assert (await client.post(decision, json={'decision': 'allow_chat'})).status_code == 422
                applied = data(await client.post(decision, json={'decision': 'allow'}))
                assert not applied['auto'] and applied['status'] == 'allowed'
            await finished(rt.kb_chats, timeout=14)
            assert len(peer.tool_text) == replies + 1
            return peer.tool_text[-1]

        spec = object_in(await step(READER, {'skill_id': package['id']}))
        assert spec['instructions'] == ROOT and spec['mcp_connection_id'] == child['id']
        read = object_in(await step(READER, {'skill_id': package['id'], 'path': REF}))
        assert read['path'] == REF and read['text'] == reference
        call = {'connection_id': spec['mcp_connection_id'], 'tool': 'read_unit', 'arguments': args}
        before = len(external.calls)
        disallowed = await step(ACTION, {**call, 'arguments': {
            **args, 'source': {'material_id': tool_env.library.textbook},
        }})
        assert 'not among the sources' in disallowed and len(external.calls) == before
        assert remote_value in await step(ACTION, call, approve=True)
        q = object_in(await step('skaz_get_fragment', {'material_id': lesson, 'seg': 2}))
        assert q['fragment']['text'] == LECTURE[1]
        quotes = [[LECTURE[1], q['fragment']['ref'], q['source_url']]]
        await resolve_quotes(client, quotes, rt.kb.view().library_id)
        outside = await step('skaz_get_fragment', {'material_id': tool_env.library.textbook, 'seg': 1})
        assert 'not among the sources' in outside and 'skaz://source/' not in outside
        blocked = await step(READER, {'skill_id': package['id'], 'path': '../SKILL.md'})
        assert reference not in blocked and ROOT not in blocked
    for engine, peer in peers.items():
        await adapter_roundtrip(engine, peer)
    assert external.calls == [{'name': 'read_unit', 'arguments': {
        'title': 'unit for the selected lecture', 'source': {'material_id': tool_env.library.lecture},
    }}] * 2

    # Removing either package row removes its pair, without deleting another connection to that URL.
    legacy = await add_legacy_skill(client, rt)
    assert (await client.delete(TOOLS + '/' + child['id'])).status_code == 204
    settings = data(await client.get(TOOLS))
    assert [row['id'] for row in settings['mcp']] == [independent['id']]
    assert {row['id'] for row in settings['skills']} == {'humanizer', legacy}


async def add_legacy_skill(client: httpx.AsyncClient, rt: Any) -> str:
    # The unchanged attachment path uses the same legacy install method as chat-assisted setup.
    item = rt.kb_extensions.install_attachment('separate-test-skill', ROOT.encode())
    assert item['id'] in {row['id'] for row in data(await client.get(TOOLS))['skills']}
    return str(item['id'])


async def test_disabling_package_rejects_open_mcp_calls_even_if_enabled_again(
    env: ChatEnv, external: External, loopback: None,
) -> None:
    client, rt = env.client, env.runtime
    ticket = await checked(client, bundle(external.url + '/mcp', 'readable reference'))
    package = await install(client, ticket)
    child, = data(await client.get(TOOLS))['mcp']
    transport = httpx.AsyncClient(base_url=rt.kb_mcp.url.removesuffix('/kb/mcp'), trust_env=False)
    async with active(env) as (_, _, run, available), transport:
        assert {ACTION, READER} <= available
        token = rt.kb_mcp.issue_mcp_token(McpRunScope(run, frozenset({ACTION, READER})))
        wire = Wire(transport, legacy_headers(token))
        args = {'connection_id': child['id'], 'tool': 'save_note', 'arguments': {'title': 'not sent'}}
        reference = {'skill_id': package['id'], 'path': REF}
        assert (await wire.call(READER, reference, sse=True))['text'] == 'readable reference'
        request = asyncio.create_task(wire.raw(ACTION, args, ok=False, sse=True))
        try:
            store = rt.kb_permissions.store
            await settle(lambda: bool(store.pending_permissions(run_id=run)))
            pending, = store.pending_permissions(run_id=run)
            assert not external.calls
            data(await client.patch(TOOLS + '/' + package['id'], json={'active': False}))
            settings = data(await client.get(TOOLS))
            assert not next(r for r in settings['skills'] if r['id'] == package['id'])['active']
            assert not settings['mcp'][0]['active']
            assert 'disabled or unavailable' in await wire.raw(READER, reference, ok=False, sse=True)
            assert 'inactive' in await wire.raw(ACTION, args, ok=False, sse=True)
            assert not external.calls
            data(await client.patch(TOOLS + '/' + child['id'], json={'active': True}))
            data(await client.post(f'/kb/permissions/{pending.id}/decide', json={'decision': 'allow'}))
            assert 'changed' in await asyncio.wait_for(request, 5)
            assert not external.calls
        finally:
            if not request.done():
                request.cancel()
            await asyncio.gather(request, return_exceptions=True)


@pytest.mark.parametrize('bad_entry', ['../secret.txt', '/secret.txt', 'references\\term2.txt',
                                     'references/term.sh', 'link', 'large'])
async def test_package_rejects_unsafe_container_before_contacting_the_declared_mcp(
    tool_env: Env, external: External, bad_entry: str,
) -> None:
    info = ZipInfo('references/link.txt')
    info.create_system, info.external_attr = 3, 0o120777 << 16
    extra = (info, '/etc/hosts') if bad_entry == 'link' else (
        ('references/big.txt', 'a' * 40_000) if bad_entry == 'large' else (bad_entry, 'unsafe'))
    archive = bundle(external.url + '/mcp', 'read only', extra)
    reply = await tool_env.client.post(CHECK, content=archive, headers={'Content-Type': 'application/zip'})
    assert reply.status_code == 422 and str(reply.json()['detail']) != '/package/check'
    assert not external.requests
