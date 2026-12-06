"""The owner queue survives real close/open. Only the agent and a crash window are fixtures."""
from __future__ import annotations

import asyncio
import threading
from collections.abc import AsyncIterator
from contextlib import asynccontextmanager
from typing import Any

import httpx
import pytest

from skaz.app import create_app
from skaz.config import AppConfig
from skaz.knowledge.agents.fake import Gate
from skaz.knowledge.chats.followups import Kind
from skaz.knowledge.chats.model import Message, MessageInput, TextPart
from skaz.knowledge.ids import utc_now
from skaz.secrets import MemorySecretStore
from tests.conftest import TOKEN
from tests.knowledge.chat_support import Agents, finished, install, text
from tests.knowledge.test_chats_api import Env
from tests.knowledge.test_chats_api import env as env_fixture

env = env_fixture


@asynccontextmanager
async def session(config: AppConfig) -> AsyncIterator[tuple[httpx.AsyncClient, Any, Agents]]:
    async with httpx.AsyncClient(transport=httpx.MockTransport(lambda _: httpx.Response(599))) as offline:
        app = create_app(config, secret_store=MemorySecretStore(), http_client=offline)
        rt = app.state.runtime
        agents = Agents()
        install(rt, agents)
        try:
            async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url='http://127.0.0.1:8765',
                                         headers={'Authorization': f'Bearer {TOKEN}'}) as client:
                assert (await client.post('/kb/library', json={})).is_success
                yield client, rt, agents
        finally:
            await rt.kb_chats.close()
            rt.close()


async def states(client: httpx.AsyncClient, path: str) -> dict[str, str]:
    reply = await client.get(path)
    reply.raise_for_status()
    return {row['id']: row['state'] for row in reply.json()}


async def test_stop_remove_and_explicit_send_survive_two_restarts(kb_config: AppConfig) -> None:
    async with session(kb_config) as (client, _, agents):
        agents.scripts['codex'] = lambda _: [Gate(asyncio.Event()), *text('Never drain this answer.')]
        one, two = [(await client.post('/kb/chats', json={'engine': 'codex'})).json()['id'] for _ in range(2)]
        url, other = f'/kb/chats/{one}', f'/kb/chats/{two}'
        path = url + '/followups'
        sent = await client.post(url + '/messages', json={'text': 'First question'})
        answer = sent.json()['assistant']['id']
        rows = [{'id': key, 'answer_id': answer, 'text': key, 'kind': kind}
                for key, kind in [('keep', 'next'), ('drop', 'next'), ('clarification', 'clarify')]]
        for row in rows:
            assert (await client.post(path, json=row)).is_success
        assert (await client.post(f'{url}/messages/{answer}/stop')).is_success
        held = {'keep': 'held', 'drop': 'held', 'clarification': 'undelivered'}
        assert await states(client, path) == held

    async with session(kb_config) as (client, rt, agents):
        assert await states(client, path) == held
        assert await states(client, other + '/followups') == {}
        assert agents.engines['codex'].turns == []
        for op in ('send', 'remove'):
            assert (await client.post(f'{other}/followups/keep/{op}')).status_code == 404
        assert (await client.post(path, json={**rows[0], 'text': 'Changed'})).status_code == 409
        assert (await client.post(f'{path}/drop/remove')).json()['state'] == 'removed'
        assert (await client.post(f'{path}/clarification/send')).json()['state'] == 'undelivered'
        assert agents.engines['codex'].turns == []
        receipts = await asyncio.gather(client.post(f'{path}/keep/send'), client.post(f'{path}/keep/send'))
        assert [response.json()['state'] for response in receipts] == ['sent', 'sent']
        await finished(rt.kb_chats)
        assert len(agents.engines['codex'].turns) == 1

    async with session(kb_config) as (client, _, agents):
        assert await states(client, path) == {'keep': 'sent', 'clarification': 'undelivered'}
        assert (await client.post(path, json=rows[0])).json()['state'] == 'sent'
        assert (await client.post(path, json=rows[1])).json()['state'] == 'removed'
        assert (await client.post(f'{path}/keep/send')).json()['state'] == 'sent'
        assert (await client.post(f'{path}/drop/send')).json()['state'] == 'removed'
        messages = (await client.get(url)).json()['messages']
        assert [m['input']['text'] for m in messages if m['role'] == 'user'] == ['First question', 'keep']
        assert (await client.get(other)).json()['messages'] == []
        assert agents.engines['codex'].turns == []


async def test_crash_recovery_uses_the_durable_user_message(kb_config: AppConfig) -> None:
    # Persist the exact before/after-message journal states of an interrupted write, then close the DB.
    async with session(kb_config) as (client, rt, _):
        chats = rt.kb_chats
        chat = (await client.post('/kb/chats', json={'engine': 'codex'})).json()['id']
        url = f'/kb/chats/{chat}'
        answer = (await client.post(url + '/messages', json={'text': 'Question'})).json()['assistant']['id']
        await finished(chats)
        kinds: tuple[Kind, Kind] = ('next', 'clarify')
        for kind in kinds:
            for wrote in (False, True):
                ident = f'{kind}-{wrote}'
                row = chats.followups.add(chat, ident, answer, kind, ident)
                chats.followups.state(chat, ident, 'sending' if kind == 'next' else 'delivering')
                if wrote:
                    msg = Message(id=row['message_id'], chat_id=chat, seq=0, role='user', state='done',
                                  created_at=utc_now(), parts=(TextPart(ident),),
                                  input=MessageInput(text=ident))
                    chats.repo.add_messages([msg], {})
        chats.followups.add(chat, 'pending', answer, 'next', 'pending')
        chats.followups.add(chat, 'unsent', answer, 'clarify', 'unsent')
    async with session(kb_config) as (client, _, agents):
        path = url + '/followups'
        assert await states(client, path) == {
            'next-False': 'held', 'next-True': 'sent', 'clarify-False': 'unknown',
            'clarify-True': 'delivered', 'pending': 'held', 'unsent': 'undelivered',
        }
        assert (await client.post(f'{path}/next-True/send')).json()['state'] == 'sent'
        assert (await client.post(f'{path}/clarify-False/send')).json()['state'] == 'unknown'
        assert agents.engines['codex'].turns == []


async def test_stop_settles_queue_before_idle(env: Env, monkeypatch: pytest.MonkeyPatch) -> None:
    env.agents.scripts['codex'] = lambda _: [Gate(asyncio.Event())]
    chat = (await env.chat())['id']
    answer = (await env.ask(chat, 'Pause here'))['assistant']['id']
    path = f'/kb/chats/{chat}'
    body = {'id': 'next', 'answer_id': answer, 'kind': 'next', 'text': 'Only on Send'}
    assert (await env.client.post(path + '/followups', json=body)).is_success
    original = env.chats.followups.finish
    entered, release = threading.Event(), threading.Event()

    def pause(chat_id: str, message_id: str, normal: bool) -> str | None:
        entered.set()
        assert release.wait(5)
        return original(chat_id, message_id, normal)

    monkeypatch.setattr(env.chats.followups, 'finish', pause)
    stop = asyncio.create_task(env.client.post(f'{path}/messages/{answer}/stop'))
    try:
        assert await asyncio.to_thread(entered.wait, 4)
        assert (await env.client.get(path)).json()['state'] == 'answering'
        assert await states(env.client, path + '/followups') == {'next': 'queued'}
    finally:
        release.set()
        assert (await asyncio.wait_for(stop, 5)).is_success
    assert (await env.client.get(path)).json()['state'] == 'idle'
    assert await states(env.client, path + '/followups') == {'next': 'held'}
