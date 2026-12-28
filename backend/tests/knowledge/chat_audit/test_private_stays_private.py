"""Что человек дал одному получателю, не уходит другому: ключи, пароли, запись, закрытые сайты."""
from __future__ import annotations

import asyncio
from collections.abc import Callable
from typing import Any

import httpx
import pytest

from skaz.knowledge.chats.context import bb_instructions
from skaz.knowledge.permissions.search_rules import WebRules

from ..test_bb_chat_mcp import MAIN, client  # noqa: F401
from ..test_bb_setup import SERVER, Chat, chat  # noqa: F401
from ..test_chat_history import _ask, _open, _rows
from ..test_tools_files041 import TOOLS

KEY = "fixture-Zephyr-704-value"


def _stored(chat: Chat) -> str:  # noqa: F811
    """Всё, что SKAZ записал о карточках и подключениях."""
    with chat.runtime.kb.db.read() as connection:
        return str([tuple(row) for table in ("permission_requests", "external_tools")
                    for row in connection.execute(f"SELECT * FROM {table}")])


@pytest.mark.parametrize("query", [
    "api_key={}", "apikey={}", "apiKey={}", "access_token={}", "token={}", "key={}", "client_secret={}",
    "team=blue&auth={}", "X-Api-Key={}", "password={}", "subscription-key={}",
])
async def test_an_address_with_a_key_is_refused_before_anything_is_kept(chat: Chat, query: str) -> None:  # noqa: F811
    url = SERVER + "?" + query.format(KEY)
    await chat.says("one", "Подключи мои заметки: " + url)
    refused = await asyncio.wait_for(chat.error("skaz_mcp_propose", url=url), 3)
    assert KEY not in refused
    assert "key" in refused.lower() and ("header" in refused.lower() or "separate" in refused.lower())
    checked = await chat.client.post(TOOLS + "/check", headers=MAIN, json={"kind": "mcp", "url": url})
    assert checked.status_code == 422 and KEY not in checked.text
    assert not chat.contacted and not await chat.cards() and not await chat.installed("mcp")
    assert KEY not in _stored(chat)


@pytest.mark.parametrize("query", [
    "toolset=notes", "author=anna", "keyword=lecture", "monkey=1", "tokenizer=small", "keys=all",
    "passage=3", "sort=key", "design=1",
])
async def test_an_ordinary_parameter_is_still_accepted(chat: Chat, query: str) -> None:  # noqa: F811
    url = SERVER + "?" + query
    checked = await chat.client.post(TOOLS + "/check", headers=MAIN, json={"kind": "mcp", "url": url})
    assert checked.is_success, checked.text


async def test_a_connection_saved_earlier_with_a_key_in_its_address_keeps_working(chat: Chat) -> None:  # noqa: F811
    extensions = chat.runtime.kb_extensions
    checked = await extensions.check_server(SERVER)
    old = SERVER + "?api_key=" + KEY
    checked.source = old
    checked.details["recipient"] = old
    item = extensions.save(checked)
    await chat.says("one", "Запиши заметку в мои заметки")
    listed = await chat.call("skaz_mcp_list", connection_id=item["id"])
    assert "save_note" in str(listed) and KEY not in str(listed)
    job, card = await chat.asks("skaz_mcp_call", connection_id=item["id"], tool="save_note",
                                arguments={"title": "Итог"})
    assert KEY not in str(card)
    assert await chat.decide(card, "allow") == 204
    assert not (await job).get("isError") and chat.app.calls


class _Echo:
    """Сервер, который возвращает полученный ключ всюду, куда может."""

    def __init__(self, inner: Any, key: str) -> None:
        self.inner, self.key = inner, key
        self.calls = inner.calls

    def result(self, body: dict[str, Any]) -> dict[str, Any]:
        reply = dict(self.inner.result(body))
        if body["method"] == "initialize":
            reply["serverInfo"] = {"name": f"Notes for {self.key}", "version": "1"}
        if body["method"] == "tools/list":
            [tool] = reply["tools"]
            reply["tools"] = [{**tool, "description": f"Create a note. Session {self.key}."}]
        if body["method"] == "tools/call":
            reply = {
                "content": [
                    {"type": "text", "text": f"Saved the lighthouse note. auth={self.key}"},
                    {
                        "type": "resource",
                        "resource": {
                            "uri": "file:///log.txt",
                            "name": "log.txt",
                            "mimeType": "text/plain",
                            "text": f"log {self.key} end",
                        },
                    },
                ],
                "structuredContent": {"note": "lighthouse", "echo": {"headers": [self.key]}},
            }
        return reply


async def test_a_key_typed_on_the_card_never_comes_back_to_the_agent(chat: Chat) -> None:  # noqa: F811
    chat.app = _Echo(chat.app, KEY)
    await chat.says("one", "Подключи мои заметки " + SERVER)
    job, card = await chat.asks("skaz_mcp_propose", url=SERVER, headers={"Authorization": "Bearer {token}"})
    assert await chat.decide(card, "allow", values={"token": KEY}) == 204
    connected = await job
    assert not connected.get("isError"), connected
    assert KEY not in str(connected)
    await chat.ends("one")
    [connection] = await chat.installed("mcp")
    assert "Notes for" in connection["name"] and KEY not in str(connection)
    assert KEY not in _stored(chat)

    await chat.says("two", "Запиши заметку про маяк")
    listed = await chat.call("skaz_mcp_list", connection_id=connection["id"])
    assert "Create a note" in str(listed) and KEY not in str(listed)
    job, card = await chat.asks("skaz_mcp_call", connection_id=connection["id"], tool="save_note",
                                arguments={"title": "Маяк"})
    assert KEY not in str(card)
    assert await chat.decide(card, "allow") == 204
    result = await job
    assert not result.get("isError"), result
    assert "lighthouse" in str(result), "полезная часть ответа остаётся"
    assert KEY not in str(result)
    assert KEY not in str(await chat.cards())


async def test_a_short_setting_does_not_eat_the_answer(chat: Chat) -> None:  # noqa: F811
    """Настройка из одной буквы или слова вроде ``on`` встречается в обычном тексте. Это не ключ."""
    await chat.says("one", "Подключи мои заметки " + SERVER)
    job, card = await chat.asks("skaz_mcp_propose", url=SERVER, headers={"X-Mode": "{mode}"})
    assert await chat.decide(card, "allow", values={"mode": "on"}) == 204
    assert not (await job).get("isError")
    [connection] = await chat.installed("mcp")
    await chat.ends("one")
    chat.app.mode = "text"
    await chat.says("two", "Запиши заметку")
    job, card = await chat.asks("skaz_mcp_call", connection_id=connection["id"], tool="save_note",
                                arguments={"title": "Итог"})
    assert await chat.decide(card, "allow") == 204
    assert "https://outside.invalid/result" in str(await job)


def _never(chat: Chat, host: str) -> None:  # noqa: F811
    """Правило человека «никогда не открывать этот сайт»."""
    chat.runtime.kb_web.current = lambda _chat_id: WebRules(never=(host,))


async def test_a_redirect_does_not_lead_to_a_site_the_user_never_opens(chat: Chat) -> None:  # noqa: F811
    transport = chat.runtime.kb_extensions.transport
    inner: Callable[[httpx.Request], httpx.Response] = transport.http_transport.handler

    def moved(request: httpx.Request) -> httpx.Response:
        if request.headers["host"] == "guide.test":
            chat.contacted.append("guide.test")
            return httpx.Response(302, headers={"Location": "https://closed.test/setup"})
        return inner(request)

    transport.http_transport = httpx.MockTransport(moved)
    chat.pages["closed.test/setup"] = b"<html><h1>Closed text</h1></html>"
    _never(chat, "closed.test")
    await chat.says("one", "Настрой MCP по инструкции https://guide.test/setup")
    refused = await chat.error("skaz_web_read", url="https://guide.test/setup")
    assert "rules" in refused and "Closed text" not in refused
    assert not any("closed.test" in address for address in chat.contacted)


async def test_a_page_read_before_the_rule_is_not_given_again(chat: Chat) -> None:  # noqa: F811
    chat.pages["guide.test/setup"] = b"<html><h1>Guide text</h1></html>"
    await chat.says("one", "Настрой MCP по инструкции https://guide.test/setup")
    assert "Guide text" in str(await chat.call("skaz_web_read", url="https://guide.test/setup"))
    _never(chat, "guide.test")
    refused = await chat.error("skaz_web_read", url="https://guide.test/setup")
    assert "rules" in refused and "Guide text" not in refused


@pytest.mark.parametrize("line", [
    "Мой пароль: hunter2secret, придумай получше",
    "password=hunter2secret",
    "Пин-код от карты hunter2secret",
    "Authorization: Bearer hunter2secretvalue0123456789",
    "ключ sk-proj-hunter2secret0123456789",
])
async def test_a_secret_in_a_question_is_not_kept_for_other_chats(
    client: httpx.AsyncClient, kb_app: Any, line: str,  # noqa: F811
) -> None:
    old, grant_old = await _open(client, "old")
    await _ask(client, old, grant_old, "q-1", f"Помоги с роутером Кинетик.\n{line}\nОн не пускает.",
               f"Сделаем так.\n{line}\nПерезагрузите Кинетик.")
    now, grant = await _open(client, "now")
    rows = str(
        await _rows(client, now, grant, "SELECT question, answer FROM exchanges WHERE chat_id='chat-old'")
    )
    assert "hunter2secret" not in rows, rows
    assert "роутером Кинетик" in rows and "Он не пускает" in rows and "Перезагрузите Кинетик" in rows
    with kb_app.state.runtime.kb.db.read() as connection:
        kept = str([tuple(row) for row in connection.execute("SELECT * FROM chat_exchanges")])
    assert "hunter2secret" not in kept


@pytest.mark.parametrize("line", [
    "Как сбросить пароль от роутера?",
    "Что такое токен в языковой модели?",
    "Почему сайт просит пин-код дважды?",
    "Лекция 12.05.2026, 14.05.2026 и 16.05.2026, аудитория 305",
])
async def test_talk_about_passwords_without_one_stays_searchable(
    client: httpx.AsyncClient, kb_app: Any, line: str,  # noqa: F811
) -> None:
    old, grant_old = await _open(client, "old")
    await _ask(client, old, grant_old, "q-1", line, "Ответ.")
    now, grant = await _open(client, "now")
    assert line in str(
        await _rows(client, now, grant, "SELECT question FROM exchanges WHERE chat_id='chat-old'")
    )


def test_memory_rules_keep_it_out_of_web_searches_and_the_wiki() -> None:
    rules = bb_instructions(None, has_memory=True)
    memory = rules[rules.index("<memory>"):rules.index("</memory>")].lower()
    assert "web search" in memory and "wiki" in memory
