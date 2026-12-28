# ruff: noqa: E501
"""Карточки чата: только изменившееся после номера ленты и правила поиска на карточке (A5.11)."""
from __future__ import annotations

import asyncio
import json
import uuid
from datetime import UTC, datetime, timedelta
from typing import Any

import httpx
import pytest

from skaz.knowledge.agents.web import WebLink
from skaz.knowledge.permissions.search_rules import ActiveRules
from skaz.knowledge.permissions.web_search import WebSearchRecord
from tests.knowledge.test_bb_chat_mcp import CONTROL, MAIN, _binding, _control, _mcp, _tuple, client
from tests.knowledge.test_bb_product_controls import _pending
from tests.knowledge.test_bb_questions import _ask

__all__ = ["client"]


class Chat:
    def __init__(self, http: httpx.AsyncClient, runtime: Any, label: str) -> None:
        self.http, self.runtime, self.label = http, runtime, label
        self.fields = _tuple(f"chat-{label}", f"thread-{label}")
        self.path = f"{CONTROL}/product/{self.fields['chat_id']}"
        self.token = self.active = ""
        self.start, self.made = datetime.now(UTC), 0

    async def turn(self, name: str) -> None:
        """Настоящая подготовка вопроса и допуск к нему: карточки получают номер своего вопроса."""
        await self.end()
        composed = await _control(self.http, "compose", {**self.fields, "request_id": name, "input": {"text": f"Вопрос {name}"}})
        assert composed.status_code == 200, composed.text
        active = await _control(self.http, "activate", {**self.fields, "request_id": name, "dispatch_message_id": name})
        assert active.status_code == 200, active.text
        self.token, self.active = active.json()["grant"], active.json()["activation_id"]

    async def end(self) -> None:
        if self.active:
            assert (await _control(self.http, "revoke", {**self.fields, "activation_id": self.active})).is_success
            self.active = ""

    def search(self, query: str, *, hidden: dict[str, int] | None = None, links: int = 1, **more: Any) -> str:
        access = self.runtime.kb_bb_mcp.product_access(self.fields["chat_id"])
        self.made += 1  # время с точностью до секунды, поэтому порядок задан явно
        at = (self.start + timedelta(seconds=self.made)).isoformat(timespec="seconds").replace("+00:00", "Z")
        record = WebSearchRecord(**{
            "id": uuid.uuid4().hex, "chat_id": self.fields["chat_id"], "message_id": access.message_id, "run_id": access.run_id,
            "engine": "codex", "query": query, "allowed_domains": (), "blocked_domains": (), "status": "allowed", "auto": True,
            "reason": None, "links": (), "created_at": at, "decided_at": at, "execution": "done", **more})
        store = self.runtime.kb_web.store
        store.add(record)
        store.update(record.id, links=[WebLink(f"{query} {i}", f"https://example.org/{i}") for i in range(links)],
                     **({"hidden": tuple(hidden.items())} if hidden else {}))
        return record.id

    async def read(self, **params: int) -> dict[str, Any]:
        reply = await self.http.get(self.path, params=params, headers=MAIN)
        assert reply.status_code == 200, reply.text
        return dict(reply.json())

    async def page(self, title: str) -> str:
        """Страница вики, которую агент создал с разрешения человека."""
        task = asyncio.create_task(_mcp(self.http, self.token, self.fields["thread_id"], "tools/call", {
            "name": "skaz_wiki_create_page", "arguments": {"title": title, "kind": "concept", "blocks": [{"text": "Пример."}]}}))
        try:
            card = await _pending(self.http, self.path, "wiki_edit")
            assert (await self.http.post(f"{self.path}/{card['id']}/decide", headers=MAIN, json={"decision": "allow"})).status_code == 204
            answer = (await asyncio.wait_for(task, 4)).json()["result"]["content"][0]["text"]
            assert json.loads(answer)["status"] == "applied"
        finally:
            task.cancel()
            await asyncio.gather(task, return_exceptions=True)
        return str(card["id"])


@pytest.fixture
def chat(client: httpx.AsyncClient, kb_app: Any) -> Any:
    async def make(label: str = "cards") -> Chat:
        one = Chat(client, kb_app.state.runtime, label)
        await _binding(client, one.fields, {"kind": "all"})
        return one
    return make


def ids(reply: dict[str, Any]) -> list[str]:
    return [row["id"] for row in reply["interactions"]]


async def test_only_the_cards_that_can_differ_come_back(chat: Any) -> None:
    one = await chat()
    made: list[list[str]] = []
    for turn in range(5):
        await one.turn(f"turn-{turn}")
        made.append([one.search(f"запрос {turn}.{i}") for i in range(4)])
    whole = await one.read()
    assert isinstance(whole["cursor"], int) and "partial" not in whole and len(ids(whole)) == 20
    later = await one.read(since=whole["cursor"])
    assert later["partial"] is True and later["cursor"] == whole["cursor"] and "nextOffset" not in later
    assert not set(ids(later)) & {row for turn in made[:3] for row in turn}, "прежние ходы не перечитываются"
    assert set(made[4]) <= set(ids(later)), "карточки текущего ответа меняются без записи в ленту"
    assert ids(later) == [row for row in ids(whole) if row in set(ids(later))], "порядок прежний"
    rows = {row["id"]: row for row in whole["interactions"]}
    assert all(row == rows[row["id"]] for row in later["interactions"]), "сама карточка та же, что в полном списке"


async def test_an_old_change_that_was_undone_comes_back_alone(chat: Any) -> None:
    one = await chat()
    await one.turn("first")
    beside = one.search("рядом с правкой")
    page = await one.page("Энтропия и тепло")
    for turn in range(3):
        await one.turn(f"later-{turn}")
        one.search(f"запрос {turn}")
    whole = await one.read()
    assert next(row for row in whole["interactions"] if row["id"] == page)["undoable"]
    assert page not in ids(await one.read(since=whole["cursor"]))
    assert (await one.http.post(f"{one.path}/{page}/undo", headers=MAIN)).status_code == 204
    later = await one.read(since=whole["cursor"])
    assert later["partial"] is True and later["cursor"] > whole["cursor"]
    [card] = [row for row in later["interactions"] if row["id"] == page]
    assert card["status"] == "undone" and not card["undoable"]
    assert beside not in ids(later)


async def test_a_question_and_its_answer_come_back(chat: Any) -> None:
    one = await chat()
    await one.turn("ask")
    start = (await one.read())["cursor"]
    task = asyncio.create_task(_ask(one.http, one.token, one.fields["thread_id"]))
    try:
        card = await _pending(one.http, one.path, "question")
        asked = await one.read(since=start)
        assert asked["partial"] is True
        assert [(row["id"], row["status"]) for row in asked["interactions"]] == [(card["id"], "pending")]
        assert (await one.http.post(f"{one.path}/{card['id']}/answer", headers=MAIN, json={"option_index": 0})).json() == {"kind": "ok"}
        await asyncio.wait_for(task, 4)
        done = await one.read(since=asked["cursor"])
        assert [(row["id"], row["status"]) for row in done["interactions"]] == [(card["id"], "answered")]
    finally:
        task.cancel()
        await asyncio.gather(task, return_exceptions=True)


async def test_the_end_of_an_answer_is_seen(chat: Any) -> None:
    """Допуск закончился: ожидавшая карточка отменена, хотя записи в ленте об этом может не быть."""
    one = await chat()
    await one.turn("ask")
    waiting = one.search("ещё ждёт", links=0, status="pending", auto=False, decided_at=None, execution=None)
    whole = await one.read()
    assert whole["interactions"][0]["decisions"]
    await one.end()
    later = await one.read(since=whole["cursor"])
    [card] = [row for row in later["interactions"] if row["id"] == waiting]
    assert card["status"] == "cancelled" and not card["decisions"]


@pytest.mark.parametrize("since", ["future", "forgotten"])
async def test_an_unknown_number_gives_the_whole_first_page(chat: Any, since: str) -> None:
    one = await chat()
    await one.turn("first")
    old = one.search("старый")
    for turn in range(3):
        await one.turn(f"later-{turn}")
    whole = await one.read()
    reply = await one.read(since=whole["cursor"] + 1000 if since == "future" else 1)
    assert "partial" not in reply and reply["cursor"] == whole["cursor"]
    assert ids(reply) == ids(whole) and old in ids(reply)


async def test_more_than_a_page_of_changes_gives_the_whole_first_page(chat: Any) -> None:
    one = await chat()
    await one.turn("big")
    cursor = (await one.read())["cursor"]
    for i in range(130):
        one.search(f"запрос {i}")
    reply = await one.read(since=cursor)
    assert "partial" not in reply and reply["nextOffset"] == 100 and len(ids(reply)) == 100
    assert isinstance(reply["cursor"], int)
    rest = await one.read(offset=100)
    assert len(ids(rest)) == 30 and not set(ids(rest)) & set(ids(reply))


async def test_the_number_and_the_page_are_not_mixed(chat: Any) -> None:
    one = await chat()
    await one.turn("first")
    for params in ({"since": 5, "offset": 100}, {"since": -1}):
        assert (await one.http.get(one.path, params=params, headers=MAIN)).status_code == 422
    assert (await one.http.get(one.path, params={"since": 5})).status_code == 401


@pytest.mark.parametrize("partial", [False, True])
async def test_a_change_during_the_reading_is_not_lost(chat: Any, monkeypatch: pytest.MonkeyPatch, partial: bool) -> None:
    """Правку отменили, пока список читался: номер в ответе не новее прочитанных строк."""
    one = await chat()
    await one.turn("first")
    page = await one.page("Работа и тепло")
    for turn in range(3):
        await one.turn(f"later-{turn}")
        one.search(f"запрос {turn}")
    start = (await one.read())["cursor"]
    loop, store, once = asyncio.get_running_loop(), one.runtime.kb_web.store, []
    read = store.get_many

    def slow(wanted: Any) -> Any:
        rows = read(wanted)
        if not once:
            once.append(True)
            undo = asyncio.run_coroutine_threadsafe(one.http.post(f"{one.path}/{page}/undo", headers=MAIN), loop)
            assert undo.result(5).status_code == 204
        return rows

    monkeypatch.setattr(store, "get_many", slow)
    during = await one.read(**({"since": start} if partial else {}))
    assert once, "проверка должна вмешаться в чтение"
    later = await one.read(since=during["cursor"])
    seen = {row["id"]: row["status"] for reply in (during, later) for row in reply["interactions"]}
    assert seen[page] == "undone"


async def test_another_chat_is_not_mixed_in(chat: Any) -> None:
    one, other = await chat("one"), await chat("other")
    await one.turn("first")
    await other.turn("first-other")
    cursor = (await one.read())["cursor"]
    foreign = other.search("чужой запрос")
    assert foreign not in ids(await one.read(since=cursor)) + ids(await one.read())


async def test_an_archived_chat_answers_as_before(chat: Any) -> None:
    one = await chat()
    await one.turn("first")
    done = one.search("готово")
    one.search("ещё ждёт", links=0, status="pending", auto=False, decided_at=None, execution=None)
    assert (await _control(one.http, "archive", one.fields)).is_success
    reply = await one.read()
    assert done in ids(reply)
    assert all(not row["decisions"] and not row["undoable"] and row["status"] != "pending" for row in reply["interactions"])


RULES = ActiveRules(never=("pinterest.com",), only=("arxiv.org", "nature.com"), prefer=("who.int",), origin="chat")


async def test_the_rules_of_a_search_are_on_its_card(chat: Any) -> None:
    one = await chat()
    await one.turn("first")
    plain = one.search("без правил")
    ruled = one.search("с правилами", rules=RULES, hidden={"pinterest.com": 3, "medium.com": 1})
    refused = one.search("пустой список", links=0, rules=ActiveRules(only_empty=True), status="denied", execution=None)
    cards = {row["id"]: row["webSearch"] for row in (await one.read())["interactions"]}
    assert "rules" not in cards[plain] and "hidden" not in cards[plain]
    assert cards[ruled]["rules"] == {"never": ["pinterest.com"], "only": ["arxiv.org", "nature.com"], "prefer": ["who.int"],
                                     "origin": "chat", "everywhere_once": False, "only_empty": False}
    assert cards[ruled]["hidden"] == [{"site": "pinterest.com", "count": 3}, {"site": "medium.com", "count": 1}]
    assert cards[refused]["rules"]["only_empty"] is True and "hidden" not in cards[refused]


async def test_the_rules_are_known_before_the_decision(chat: Any) -> None:
    one = await chat()
    await one.turn("first")
    one.search("ждёт решения", links=0, rules=RULES, status="pending", auto=False, decided_at=None, execution=None)
    [card] = (await one.read())["interactions"]
    assert card["decisions"] and card["webSearch"]["rules"]["only"] == ["arxiv.org", "nature.com"]
