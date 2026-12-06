"""Desktop ACP registration, selection, and a real sandboxed synthetic stdio peer."""
from __future__ import annotations

import os
import socket
import subprocess
from collections.abc import AsyncIterator
from pathlib import Path
from typing import Any
from uuid import uuid4

import httpx
import pytest
from fastapi import FastAPI

from skaz.app import create_app
from skaz.config import AppConfig
from skaz.knowledge.agents import hub
from skaz.knowledge.agents.acp_catalog import LocalAcpCatalog
from skaz.secrets import MemorySecretStore
from tests.knowledge.chat_support import finished, seed_library
from tests.knowledge.test_mcp import legacy_headers, rpc
from tests.knowledge.test_mcp_client_grants import mint
from tests.knowledge.test_tools_files041 import data
from tests.knowledge.test_tools_files_calls041 import loopback as loopback

ACP = '/kb/agents/acp'
NAMES = {'codex': 'Codex', 'claude_code': 'Claude Code', 'pi': 'Pi', 'cursor': 'Cursor',
         'opencode': 'OpenCode', 'omp': 'omp', 'grok': 'Grok Build', 'hermes': 'Hermes Agent'}
EXTRA = {'pi', 'cursor', 'omp', 'grok'}


@pytest.fixture
async def kb_app(kb_config: AppConfig, monkeypatch: pytest.MonkeyPatch) -> AsyncIterator[FastAPI]:
    monkeypatch.setattr(hub, 'locate', lambda _: None)
    monkeypatch.setattr(hub, 'locate_opencode', lambda _, **kw: None)
    application = create_app(kb_config, secret_store=MemorySecretStore(),
                             http_client=httpx.AsyncClient(transport=httpx.MockTransport(
                                 lambda request: httpx.Response(599))))
    # App-server status is a controlled missing install, not the user's Codex connection.
    async def absent() -> dict[str, Any]:
        return {'status': 'missing', 'models': []}

    rt = application.state.runtime
    monkeypatch.setattr(rt.codex_connection, 'check', absent)
    try:
        yield application
    finally:
        await rt.kb_chats.close()
        await rt.kb_agents.aclose()
        rt.close()


async def test_named_catalog_entries_select_and_create_without_launch_or_substitution(
    kb_client: httpx.AsyncClient, monkeypatch: pytest.MonkeyPatch,
) -> None:
    def no_start(*args: Any, **kwargs: Any) -> None:
        pytest.fail('A catalogue or unavailable agent request launched a subprocess')

    monkeypatch.setattr('asyncio.create_subprocess_exec', no_start)
    data(await kb_client.post('/kb/library', json={}))
    rows = {item['id']: item for item in data(await kb_client.get('/kb/agents'))['agents']}
    assert {key: rows[key]['name'] for key in NAMES} == NAMES
    for engine in NAMES:
        selected = data(await kb_client.put('/kb/agents/default', json={'engine': engine}))
        assert selected['default'] == engine
        chat = data(await kb_client.post('/kb/chats', json={}), 201)
        assert chat['engine'] == engine and chat['messages'] == []
        if engine in EXTRA:
            checked = data(await kb_client.post(f'/kb/agents/{engine}/check'))
            assert checked['state'] == 'unavailable' and 'approved ACP command' in checked['reason']
            messages = f'/kb/chats/{chat["id"]}/messages'
            denied = await kb_client.post(messages, json={'text': 'Do not dispatch.'})
            assert denied.status_code == 409 and 'approved ACP command' in denied.text
            assert data(await kb_client.get(f'/kb/chats/{chat["id"]}'))['messages'] == []
    unknown = 'acp-' + uuid4().hex[:12]
    for method, url, args in [('POST', '/kb/chats', {'engine': unknown}),
                              ('PUT', '/kb/agents/default', {'engine': unknown})]:
        denied = await kb_client.request(method, url, json=args)
        assert denied.status_code == 409 and 'Unknown agent' in denied.text
    assert data(await kb_client.get('/kb/agents'))['default'] == 'hermes'


def build_peer(tmp_path: Path) -> Path:
    source = Path(__file__).with_name('fixtures') / 'local_acp_peer.m'
    executable = tmp_path / 'fixture-acp'
    env = {'PATH': '/usr/bin:/bin', 'HOME': os.environ['HOME'], 'TMPDIR': os.environ['TMPDIR'],
           'CLANG_MODULE_CACHE_PATH': str(tmp_path / 'clang-cache')}
    compile_policy = '(version 1) (allow default) (deny network*)'
    subprocess.run([
        '/usr/bin/sandbox-exec', '-p', compile_policy,
        '/usr/bin/clang', '-fobjc-arc', '-framework', 'Foundation', '-Wall', '-Wextra',
        '-Werror', '-o', str(executable), str(source),
    ], env=env, check=True, timeout=30)
    return executable


async def test_owner_registered_command_opens_an_acp_session_and_reads_a_scoped_fragment(
    kb_app: FastAPI, kb_client: httpx.AsyncClient, loopback: None, tmp_path: Path,
) -> None:
    rt = kb_app.state.runtime
    data(await kb_client.post('/kb/library', json={}))
    lib = seed_library(rt.kb)
    executable = build_peer(tmp_path)
    outside = tmp_path / 'private-but-synthetic.txt'
    outside.write_text('outside-' + uuid4().hex)
    name = 'Unknown before setup ' + uuid4().hex
    with socket.socket() as other:
        other.bind(('127.0.0.1', 0))
        other.listen()
        literal_args = [lib.lecture, lib.textbook, str(outside), str(other.getsockname()[1]), '$HOME;*']
        body = {'name': name, 'executable': str(executable), 'arguments': literal_args}
        unconfirmed = await kb_client.post(ACP, json=body)
        assert unconfirmed.status_code == 422 and 'Confirm' in unconfirmed.text
        token = (await mint(kb_client, lib.lecture, control=True))['token']
        external = {'Authorization': f'Bearer {token}'}
        rejected = await kb_client.post(ACP, headers=external, json={**body, 'confirm_local_execution': True})
        assert rejected.status_code == 401
        missing = await kb_client.post(ACP, json={**body, 'executable': str(executable) + '.missing',
                                                  'confirm_local_execution': True})
        assert missing.status_code == 422 and 'executable' in missing.text.lower()
        wrapper = tmp_path / 'fixture-wrapper'
        wrapper.write_text('#!/bin/sh\nexit 1\n')
        wrapper.chmod(0o700)
        unsupported = await kb_client.post(ACP, json={**body, 'executable': str(wrapper),
                                                       'confirm_local_execution': True})
        assert unsupported.status_code == 422 and 'native macOS ACP' in unsupported.text
        created = data(await kb_client.post(ACP, json={**body, 'confirm_local_execution': True}), 201)
        ident = created['id']
        assert created['name'] == name and ident.startswith('acp-') and ident not in NAMES
        assert created['state'] == 'ready' and created['signed_in'] is False
        persisted = LocalAcpCatalog(rt.kb.settings).verified(ident)
        assert persisted.executable == executable.resolve() and persisted.arguments == tuple(literal_args)
        assert data(await kb_client.put('/kb/agents/default', json={'engine': ident}))['default'] == ident
        assert rt.kb_agents.registry.default() == 'codex'  # background settings keep the older core default
        chat = data(await kb_client.post('/kb/chats', json={
            'search_rules': {'sources_only': True, 'sources': [lib.lecture]},
        }), 201)
        assert chat['engine'] == ident
        own = f'/kb/chats/{chat["id"]}'
        attempted = await kb_client.post('/kb/mcp', headers=legacy_headers(token), json=rpc('tools/call', {
            'name': 'skaz_chat_open', 'arguments': {'chat_id': chat['id'], 'engine': ident},
        }))
        assert attempted.json()['result']['isError']
        response = await kb_client.post(own + '/messages', json={'text': 'Read the selected fragment.'})
        sent = data(response, 202)
        await finished(rt.kb_chats, timeout=15)
        answer_id = sent['assistant']['id']
        answer, = [m for m in data(await kb_client.get(own))['messages'] if m['id'] == answer_id]
        assert answer['state'] == 'done', answer.get('failure')
        text = ''.join(p['text'] for p in answer['parts'] if p['type'] == 'text')
        assert 'fresh ACP session; private file and other port blocked; literal argv' in text
        assert 'staged binary protected; restricted source denied' in text
        assert 'Энтропия — мера беспорядка системы' in text and 'Энтропия в химии' not in text
        assert outside.read_text() not in text

        needing_auth = data(await kb_client.post(ACP, json={**body, 'name': 'Offline signed-out fixture',
            'arguments': ['fixture-auth-needed', *literal_args[1:]], 'confirm_local_execution': True,
        }), 201)
        chat = data(await kb_client.post('/kb/chats', json={'engine': needing_auth['id']}), 201)
        new_chat = f'/kb/chats/{chat["id"]}'
        sent = data(await kb_client.post(new_chat + '/messages', json={'text': 'Do not substitute.'}), 202)
        await finished(rt.kb_chats, timeout=15)
        answer_id = sent['assistant']['id']
        denied, = [m for m in data(await kb_client.get(new_chat))['messages'] if m['id'] == answer_id]
        assert denied['engine'] == needing_auth['id'] and denied['state'] == 'interrupted'
        assert denied['failure']['kind'] == 'auth' and not denied['parts']
        assert 'did not try another provider' in denied['failure']['message']

        executable.chmod(0o500)
        changed = await kb_client.post(own + '/messages', json={'text': 'Do not run a changed executable.'})
        assert changed.status_code == 409 and 'executable changed' in changed.text
        assert (await kb_client.delete(ACP + '/' + ident)).status_code == 204
        refused = await kb_client.post(own + '/messages', json={'text': 'Do not start again.'})
        assert refused.status_code == 409 and 'approved ACP command' in refused.text
        assert data(await kb_client.get('/kb/agents'))['default'] == ident
        assert len(data(await kb_client.get(own))['messages']) == 2
