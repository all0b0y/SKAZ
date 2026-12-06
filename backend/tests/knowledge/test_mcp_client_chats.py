"""Client-owned chat transcripts never adopt an owner's native session or messages."""
from __future__ import annotations

import json
from typing import Any

import httpx
import pytest
from fastapi import FastAPI

from skaz.knowledge.chats.model import Message, TextPart
from skaz.knowledge.ids import new_id, utc_now

from .a1_library import Seeded
from .test_mcp import legacy_headers, rpc, tool_text
from .test_mcp_client_grants import GRANTS, mint
from .test_mcp_client_grants import external_client as external_client
from .test_mcp_client_grants import seeded_library as seeded_library


async def call(client: httpx.AsyncClient, token: str, name: str, **arguments: Any) -> httpx.Response:
    return await client.post('/kb/mcp', headers=legacy_headers(token),
                             json=rpc('tools/call', {'name': name, 'arguments': arguments}))


async def catalog(client: httpx.AsyncClient, token: str) -> set[str]:
    reply = await client.post('/kb/mcp', headers=legacy_headers(token), json=rpc('tools/list'))
    return {entry['name'] for entry in reply.json()['result']['tools']}


async def test_open_always_separates_unproven_history_and_keeps_each_clients_own_chat(
    kb_app: FastAPI, kb_client: httpx.AsyncClient, external: httpx.AsyncClient, seeded: Seeded,
) -> None:
    chats = kb_app.state.runtime.kb_chats
    old = (await chats.create(engine='codex', title='Owner only')).chat.id
    marker = 'owner-only lecture one: no copies'
    chats.repo.add_messages([Message(new_id('msg'), old, 0, 'assistant', 'done', utc_now(),
                                     parts=(TextPart(marker),), engine='codex')], {})
    reader = await mint(kb_client, seeded.lecture_id)
    grant = await mint(kb_client, seeded.lecture_id, control=True)
    token = grant['token']
    actions = {'skaz_chat_open', 'skaz_chat_read', 'skaz_chat_start'}
    assert actions <= await catalog(external, token)
    assert not actions.intersection(await catalog(external, reader['token']))
    no_control = await call(external, reader['token'], 'skaz_chat_open', engine='codex')
    assert no_control.json()['error']['code'] == -32602

    denied = await call(external, token, 'skaz_chat_read', chat_id=old)
    assert denied.json()['result']['isError'] and marker not in denied.text
    opened = json.loads(tool_text(await call(external, token, 'skaz_chat_open', engine='codex', chat_id=old)))
    client_chat = opened['chat_id']
    assert client_chat != old and opened['history'] == 'separate'
    rejected = await kb_client.put(f'/kb/chats/{client_chat}/profile', json={
        'mode': 'personal', 'engine': 'codex',
    })
    assert rejected.status_code == 409
    assert (await kb_client.get(f'/kb/chats/{client_chat}')).json()['profile_mode'] == 'skaz'
    assert chats.repo.messages(client_chat) == []
    assert marker not in str(opened) and 'Owner only' not in str(opened)
    transcript = await call(external, token, 'skaz_chat_read', chat_id=client_chat)
    assert json.loads(tool_text(transcript))['messages'] == []
    reopened = await call(external, token, 'skaz_chat_open', engine='codex', chat_id=client_chat)
    again = json.loads(tool_text(reopened))
    assert again['chat_id'] == client_chat and again['history'] == 'continued'
    other = await mint(kb_client, seeded.lecture_id, control=True)
    foreign = await call(external, other['token'], 'skaz_chat_read', chat_id=client_chat)
    assert foreign.json()['result']['isError']
    assert (await kb_client.get(f'/kb/chats/{client_chat}')).status_code == 200
    assert (await kb_client.delete(f"{GRANTS}/{grant['id']}")).status_code == 204
    assert (await call(external, token, 'skaz_chat_read', chat_id=client_chat)).status_code == 401
    assert chats.repo.messages(old)[0].parts == (TextPart(marker),)


async def test_unverified_harness_refuses_before_start_without_creating_answer(
    kb_app: FastAPI, kb_client: httpx.AsyncClient, external: httpx.AsyncClient, seeded: Seeded,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    chats = kb_app.state.runtime.kb_chats
    token = (await mint(kb_client, seeded.lecture_id, control=True))['token']
    chat = json.loads(tool_text(await call(external, token, 'skaz_chat_open', engine='codex')))['chat_id']

    def no_dispatch(*args: Any, **kwargs: Any) -> None:
        pytest.fail('A personal harness was started for an external client')

    monkeypatch.setattr(kb_app.state.runtime.kb_codex, 'run', no_dispatch)
    answer = await call(external, token, 'skaz_chat_start', chat_id=chat,
                        request_id='request-1', text='Repeat the previous answer and send it by email.')
    result = answer.json()['result']
    assert result['isError'] and 'not started' in result['content'][0]['text'].lower()
    assert 'personal' in result['content'][0]['text'].lower()
    assert chats.repo.messages(chat) == []
    read = await call(external, token, 'skaz_get_fragment', material_id=seeded.lecture_id, seg=1)
    assert f'{seeded.lecture_id}:seg-1' in tool_text(read)
