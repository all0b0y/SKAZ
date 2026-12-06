"""The owner queue survives real close/open. Only the agent and a crash window are fixtures."""
from __future__ import annotations

import asyncio
import threading
from collections.abc import AsyncIterator, Mapping, Sequence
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


async def test_manual_send_of_second_item_waits_for_stop_and_leaves_first_held(
    env: Env, monkeypatch: pytest.MonkeyPatch,
) -> None:
    client = env.client
    engine = env.agents.engines['codex']
    started = asyncio.Event()

    def wait_for_stop() -> list[Gate]:
        started.set()
        return [Gate(asyncio.Event())]

    env.agents.scripts['codex'] = lambda _: wait_for_stop()
    chat = (await env.chat())['id']
    answer = (await env.ask(chat, 'First'))['assistant']['id']
    await asyncio.wait_for(started.wait(), 4)
    url = f'/kb/chats/{chat}'
    queue = url + '/followups'
    send_b = f'{queue}/b/send'
    for ident, draft in [('a', 'A'), ('b', 'B')]:
        added = await client.post(queue, json={
            'id': ident, 'answer_id': answer, 'kind': 'next', 'text': draft,
        })
        assert added.status_code == 200 and added.json()['state'] == 'queued'

    async def user_turns() -> list[str]:
        messages = (await client.get(url)).json()['messages']
        return [message['input']['text'] for message in messages if message['role'] == 'user']

    queued = (await client.get(queue)).json()
    assert [(row['id'], row['state']) for row in queued] == [('a', 'queued'), ('b', 'queued')]

    async def assert_send_is_noop() -> None:
        reply = await client.post(send_b)
        assert reply.status_code == 200 and reply.json() == queued[1]
        assert (await client.get(queue)).json() == queued
        assert await user_turns() == ['First']
        assert len(engine.turns) == 1

    assert (await client.get(url)).json()['state'] == 'answering'
    await assert_send_is_noop()

    interrupt = engine.interrupt
    entered, release = asyncio.Event(), asyncio.Event()

    async def pause_interrupt(run_id: str) -> None:
        entered.set()  # Stop has started, but the original answer has not been interrupted yet.
        await release.wait()
        await interrupt(run_id)

    monkeypatch.setattr(engine, 'interrupt', pause_interrupt)
    stop = asyncio.create_task(client.post(f'{url}/messages/{answer}/stop'))
    try:
        await asyncio.wait_for(entered.wait(), 4)
        assert not stop.done()
        assert (await client.get(url)).json()['state'] == 'answering'
        await assert_send_is_noop()
    finally:
        release.set()
        stopped = await asyncio.wait_for(stop, 5)
    assert stopped.status_code == 200 and stopped.json()['state'] == 'cancelled'
    assert list((await states(client, queue)).items()) == [('a', 'held'), ('b', 'held')]
    assert await user_turns() == ['First']

    env.agents.scripts['codex'] = lambda _: text('Answer to B.')
    sent = await client.post(send_b)
    assert sent.status_code == 200 and sent.json()['state'] == 'sent'
    await finished(env.chats)
    assert (await client.post(send_b)).json() == sent.json()
    assert await states(client, queue) == {'a': 'held', 'b': 'sent'}
    assert await user_turns() == ['First', 'B']
    assert len(engine.turns) == 2


@pytest.mark.parametrize('handoff', ['normal', 'stop-before-commit', 'stop-after-commit'])
async def test_normal_handoff_owns_the_chat_until_next_turn_is_admitted(
    env: Env, monkeypatch: pytest.MonkeyPatch, handoff: str,
) -> None:
    finish_first = asyncio.Event()
    env.agents.scripts['codex'] = lambda _: [Gate(finish_first), *text('Answer.')]
    chat, other = [(await env.chat())['id'] for _ in range(2)]
    answer = (await env.ask(chat, 'First'))['assistant']['id']
    url = f'/kb/chats/{chat}'
    path = url + '/followups'
    for ident in ('second', 'third'):
        response = await env.client.post(path, json={
            'id': ident, 'answer_id': answer, 'kind': 'next', 'text': ident,
        })
        assert response.json()['state'] == 'queued'

    original = env.chats.followups.state
    add_messages = env.chats.repo.add_messages
    entered, release = threading.Event(), threading.Event()
    stopping = asyncio.Event()
    engine = env.agents.engines['codex']
    interrupt = engine.interrupt

    def wait_on_barrier() -> None:
        entered.set()
        assert release.wait(5)

    def pause(chat_id: str, ident: str, state: str) -> dict[str, Any]:
        row = original(chat_id, ident, state)
        if handoff != 'stop-after-commit' and (chat_id, ident, state) == (chat, 'second', 'sending'):
            wait_on_barrier()
        return row

    def pause_after_commit(messages: Sequence[Message], patch: Mapping[str, Any],
                           *, sent_followup: str | None = None) -> list[Message]:
        saved = add_messages(messages, patch, sent_followup=sent_followup)
        if handoff == 'stop-after-commit' and sent_followup == 'second' and messages[0].chat_id == chat:
            wait_on_barrier()
        return saved

    async def signal(run_id: str) -> None:
        stopping.set()
        await interrupt(run_id)

    monkeypatch.setattr(env.chats.followups, 'state', pause)
    monkeypatch.setattr(env.chats.repo, 'add_messages', pause_after_commit)
    monkeypatch.setattr(engine, 'interrupt', signal)
    finish_first.set()
    stop: asyncio.Task[httpx.Response] | None = None
    try:
        assert await asyncio.to_thread(entered.wait, 4)
        snapshot = (await env.client.get(url)).json()
        assert snapshot['state'] == 'answering'
        assert [m['id'] for m in snapshot['messages'] if m['state'] == 'streaming'] == [answer]
        assert (await env.client.post(url + '/messages', json={'text': 'Cannot overtake'})).status_code == 409
        assert (await env.client.get(f'/kb/chats/{other}')).json()['state'] == 'idle'
        await env.ask(other, 'Independent')
        if handoff != 'normal':
            stop = asyncio.create_task(env.client.post(f'{url}/messages/{answer}/stop'))
            await asyncio.wait_for(stopping.wait(), 4)
    finally:
        release.set()
        if stop is not None:
            assert (await asyncio.wait_for(stop, 5)).is_success
    await finished(env.chats)
    assert await states(env.client, path) == {
        'second': 'held' if handoff == 'stop-before-commit' else 'sent',
        'third': 'sent' if handoff == 'normal' else 'held',
    }
    messages = (await env.client.get(url)).json()['messages']
    expected = ['First']
    if handoff != 'stop-before-commit':
        expected.append('second')
    if handoff == 'normal':
        expected.append('third')
    assert [m['input']['text'] for m in messages if m['role'] == 'user'] == expected
    if handoff == 'stop-after-commit':
        assert messages[-1]['state'] == 'cancelled'
    assert len(engine.turns) == (4 if handoff == 'normal' else 2)  # includes the independent chat
    assert await states(env.client, f'/kb/chats/{other}/followups') == {}


async def held_followup(client: httpx.AsyncClient, agents: Agents) -> tuple[str, str]:
    agents.scripts['codex'] = lambda _: [Gate(asyncio.Event())]
    chat = (await client.post('/kb/chats', json={'engine': 'codex'})).json()['id']
    url = f'/kb/chats/{chat}'
    answer = (await client.post(url + '/messages', json={'text': 'First'})).json()['assistant']['id']
    path = url + '/followups'
    assert (await client.post(path, json={
        'id': 'next', 'answer_id': answer, 'kind': 'next', 'text': 'Next',
    })).json()['state'] == 'queued'
    assert (await client.post(f'{url}/messages/{answer}/stop')).is_success
    assert await states(client, path) == {'next': 'held'}
    agents.scripts['codex'] = lambda _: text('Done.')
    return url, path


async def test_closing_never_replays_the_queue_after_reopening(kb_config: AppConfig) -> None:
    async with session(kb_config) as (client, _, agents):
        agents.scripts['codex'] = lambda _: [Gate(asyncio.Event())]
        chat = (await client.post('/kb/chats', json={'engine': 'codex'})).json()['id']
        url = f'/kb/chats/{chat}'
        submitted = await client.post(url + '/messages', json={'text': 'Before close'})
        answer = submitted.json()['assistant']['id']
        assert (await client.post(url + '/followups', json={
            'id': 'draft', 'answer_id': answer, 'kind': 'next', 'text': 'Keep held',
        })).json()['state'] == 'queued'

    async with session(kb_config) as (client, rt, agents):
        snapshot = (await client.get(url)).json()
        assert snapshot['state'] == 'idle' and snapshot['messages'][-1]['state'] == 'interrupted'
        assert await states(client, url + '/followups') == {'draft': 'held'}
        assert not agents.engines['codex'].turns
        assert (await client.post(url + '/messages', json={'text': 'A different question'})).is_success
        await finished(rt.kb_chats)
        assert await states(client, url + '/followups') == {'draft': 'held'}
        assert len(agents.engines['codex'].turns) == 1


async def test_lost_send_response_does_not_duplicate_a_committed_turn(
    kb_config: AppConfig, monkeypatch: pytest.MonkeyPatch,
) -> None:
    async with session(kb_config) as (client, rt, agents):
        url, path = await held_followup(client, agents)
        original = rt.kb_chats.repo.add_messages
        committed, release = threading.Event(), threading.Event()

        def lose_reply(messages: Sequence[Message], patch: Mapping[str, Any], **kwargs: Any) -> list[Message]:
            saved: list[Message] = original(messages, patch, **kwargs)
            if len(messages) == 2 and messages[0].input == MessageInput(text='Next'):
                committed.set()
                assert release.wait(5)
            return saved

        monkeypatch.setattr(rt.kb_chats.repo, 'add_messages', lose_reply)
        pending = asyncio.create_task(client.post(path + '/next/send'))
        try:
            assert await asyncio.to_thread(committed.wait, 4)
            assert await states(client, path) == {'next': 'sent'}
        finally:
            pending.cancel()
            release.set()
            with pytest.raises(asyncio.CancelledError):
                await pending
        assert (await client.post(path + '/next/send')).json()['state'] == 'sent'
        await finished(rt.kb_chats)
        assert sum(turn.messages[-1].content == 'Next' for turn in agents.engines['codex'].turns) == 1

    async with session(kb_config) as (client, _, agents):
        assert (await client.post(path + '/next/send')).json()['state'] == 'sent'
        messages = (await client.get(url)).json()['messages']
        assert [m['input']['text'] for m in messages if m['role'] == 'user'] == ['First', 'Next']
        assert messages[-1]['state'] == 'done' and agents.engines['codex'].turns == []


async def test_failing_the_send_receipt_rolls_back_both_messages(kb_config: AppConfig) -> None:
    async with session(kb_config) as (client, rt, agents):
        url, path = await held_followup(client, agents)
        before = (await client.get(url)).json()['messages']
        started = len(agents.engines['codex'].turns)
        with rt.kb.db.write() as db:
            db.execute("CREATE TRIGGER fail_receipt BEFORE UPDATE OF state ON chat_followups "
                       "WHEN NEW.state='sent' BEGIN SELECT RAISE(ABORT, 'fixture receipt failure'); END")
        assert (await client.post(path + '/next/send')).json()['state'] == 'held'
        assert (await client.get(url)).json()['messages'] == before
        assert len(agents.engines['codex'].turns) == started
        with rt.kb.db.write() as db:
            db.execute('DROP TRIGGER fail_receipt')
        assert (await client.post(path + '/next/send')).json()['state'] == 'sent'
        await finished(rt.kb_chats)
        assert len(agents.engines['codex'].turns) == started + 1
