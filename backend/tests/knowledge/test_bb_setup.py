"""The agent of a current chat installs a skill or connects an app. The user decides on a card."""
from __future__ import annotations

import asyncio
import json
from typing import Any

import httpx
import pytest

from skaz.knowledge.chats.context import bb_instructions
from skaz.knowledge.errors import KnowledgeError
from skaz.knowledge.extensions.chat_install import ChatInstall

from .test_bb_chat_mcp import MAIN, _control, _mcp, client  # noqa: F401
from .test_bb_turn_receipts import _compose, _dispatch, _start
from .test_tools_files041 import TOOLS
from .tools_files_fixture import SKILL_BYTES, External

SKILL = "https://community.test/brief/SKILL.md"
SERVER = "https://notes.test/mcp"


class Chat:
    """One bound chat, its agent's MCP grant and an Internet that lives inside the test."""

    def __init__(self, client: httpx.AsyncClient, runtime: Any) -> None:  # noqa: F811
        self.client, self.runtime = client, runtime
        self.contacted: list[str] = []
        self.app = External()
        self.status = 200
        #: Other pages of this Internet, by host and path.
        self.pages: dict[str, bytes] = {}
        self.sent_headers: list[dict[str, str]] = []

    async def start(self) -> Chat:
        self.fields, self.grant, _ = await _start(self.client)
        transport = self.runtime.kb_extensions.transport

        async def resolve(_: str) -> list[str]:
            return ["93.184.216.34"]

        transport.resolve = resolve
        transport.http_transport = httpx.MockTransport(self._remote)
        return self

    def _remote(self, request: httpx.Request) -> httpx.Response:
        address = request.headers["host"] + request.url.path
        self.contacted.append(address)
        self.sent_headers.append(dict(request.headers))
        if self.status != 200:
            return httpx.Response(self.status)
        if (page := self.pages.get(address)) is not None:
            kind = "text/html" if page.lstrip().startswith(b"<") else "text/plain"
            return httpx.Response(200, content=page, headers={"Content-Type": kind})
        if request.method == "GET" and not address.endswith("SKILL.md"):
            return httpx.Response(404)
        if request.url.path.endswith("SKILL.md"):
            return httpx.Response(200, content=SKILL_BYTES)
        message = json.loads(request.content)
        if "id" not in message:
            return httpx.Response(202)
        return httpx.Response(200, json={
            "jsonrpc": "2.0", "id": message["id"], "result": self.app.result(message)})

    async def says(self, request_id: str, text: str, **more: Any) -> str:
        """Sends a message. Returns what SKAZ gave the agent together with it."""
        composed = await _compose(self.client, self.fields, request_id, text, **more)
        assert composed.is_success, composed.text
        assert (await _dispatch(self.client, self.fields, self.grant, request_id)).is_success
        return str(composed.json()["text"])

    async def ends(self, request_id: str) -> None:
        event = {**self.fields, "request_id": request_id, "answer_id": "a-" + request_id, "text": "Готово"}
        assert (await _control(self.client, "complete-turn", event)).is_success

    async def cards(self) -> list[dict[str, Any]]:
        path = f"/kb/internal/bb/product/{self.fields['chat_id']}"
        return list((await self.client.get(path, headers=MAIN)).json()["interactions"])

    async def decide(self, card: dict[str, Any], decision: str, **more: Any) -> int:
        path = f"/kb/internal/bb/product/{self.fields['chat_id']}/{card['id']}/decide"
        return (await self.client.post(path, headers=MAIN, json={"decision": decision, **more})).status_code

    async def data(self, name: str, **arguments: Any) -> dict[str, Any]:
        """The result of a call that has to work, as the agent reads it."""
        result = await self.call(name, **arguments)
        text = result["content"][0]["text"]
        assert not result.get("isError"), text
        return dict(json.loads(text[text.index("{"):text.rindex("}") + 1]))

    async def error(self, name: str, **arguments: Any) -> str:
        result = await self.call(name, **arguments)
        assert result.get("isError"), result
        return str(result["content"][0]["text"])

    async def call(self, name: str, **arguments: Any) -> dict[str, Any]:
        answer = await _mcp(self.client, self.grant["grant"], self.fields["thread_id"], "tools/call",
                            {"name": name, "arguments": arguments})
        return dict(answer.json()["result"])

    async def asks(self, name: str, **arguments: Any) -> tuple[asyncio.Task[dict[str, Any]], dict[str, Any]]:
        """The agent's call waits while its card is on screen."""
        job = asyncio.create_task(self.call(name, **arguments))
        for _ in range(200):
            pending = [card for card in await self.cards() if card["status"] == "pending"]
            if pending:
                return job, pending[0]
            assert not job.done(), job.result()
            await asyncio.sleep(.01)
        raise AssertionError("No card appeared.")

    async def installed(self, kind: str) -> list[dict[str, Any]]:
        rows = (await self.client.get(TOOLS, headers=MAIN)).json()[kind]
        return [row for row in rows if not row.get("built_in")]


@pytest.fixture
async def chat(client: httpx.AsyncClient, kb_app: Any) -> Chat:  # noqa: F811
    return await Chat(client, kb_app.state.runtime).start()


async def test_agent_installs_a_skill_from_the_users_link(chat: Chat) -> None:
    await chat.says("one", f"Поставь, пожалуйста, вот этот скилл: {SKILL}")
    job, card = await chat.asks("skaz_skill_install", url=SKILL)
    assert card["kind"] == "skill_install" and card["detail"] == SKILL
    # The skill was read before the card, so the card says what it is. Nothing is saved yet.
    assert card["setup"]["name"] == "Lecture brief" and "lecture brief" in card["setup"]["description"]
    assert card["decisions"] == ["allow", "deny"] and not await chat.installed("skills")
    assert await chat.decide(card, "allow_chat") == 409
    assert await chat.decide(card, "allow") == 204
    result = await job
    assert not result.get("isError") and "Lecture brief" in str(result)
    assert [row["url"] for row in await chat.installed("skills")] == [SKILL]
    [done] = await chat.cards()
    assert done["status"] == "allowed" and done["effect"] == "applied" and not done["decisions"]
    # The same agent can use it in the same answer.
    assert "Lecture brief" in str(await chat.call("skaz_skill_read"))
    # Another request for the same skill needs no card.
    assert "already_added" in str(await chat.call("skaz_skill_install", url=SKILL))
    assert len(await chat.cards()) == 1


async def test_link_from_an_earlier_message_counts_but_the_agents_own_does_not(chat: Chat) -> None:
    await chat.says("one", f"Что делает {SKILL} ?")
    await chat.ends("one")
    await chat.says("two", "Хорошо, поставь его")
    refused = await chat.call("skaz_skill_install", url="https://other.test/SKILL.md")
    assert refused["isError"] and "link the user sent" in str(refused)
    assert "other.test" not in str(chat.contacted)
    assert not chat.contacted and not await chat.cards()
    job, card = await chat.asks("skaz_skill_install", url=SKILL)
    assert await chat.decide(card, "deny") == 204
    assert "denied" in str(await job)
    assert not await chat.installed("skills")


async def test_agent_connects_an_app_after_the_card(chat: Chat) -> None:
    await chat.says("one", "Подключи мои заметки, адрес " + SERVER)
    job, card = await chat.asks("skaz_mcp_propose", url=SERVER)
    assert card["kind"] == "mcp_connect" and card["detail"] == SERVER
    assert not card["setup"]["local"] and not card["setup"]["verified"] and not chat.contacted
    assert await chat.decide(card, "allow") == 204
    assert not (await job).get("isError")
    [connection] = await chat.installed("mcp")
    assert connection["url"] == SERVER
    operations = str(await chat.call("skaz_mcp_list", connection_id=connection["id"]))
    assert "save_note" in operations and not chat.app.calls


async def test_local_server_chosen_by_the_agent_is_not_contacted_first(chat: Chat) -> None:
    await chat.says("one", "Подключи мои заметки")
    job, card = await chat.asks("skaz_mcp_propose", url="http://127.0.0.1:4999/mcp")
    assert card["setup"]["local"] and not chat.contacted
    assert await chat.decide(card, "deny") == 204
    assert "denied" in str(await job)
    assert not chat.contacted and not await chat.installed("mcp")


async def test_failure_after_the_decision_is_not_shown_as_success(chat: Chat) -> None:
    chat.status = 401
    await chat.says("one", "Подключи " + SERVER)
    job, card = await chat.asks("skaz_mcp_propose", url=SERVER)
    assert await chat.decide(card, "allow") == 204
    result = await job
    assert result["isError"] and "sign-in" in str(result)
    [done] = await chat.cards()
    assert done["status"] == "allowed" and done["effect"] == "failed"
    assert "sign-in" in done["setup"]["failure"]
    assert not await chat.installed("mcp")


async def test_undecided_card_releases_the_agent(chat: Chat) -> None:
    runtime, mcp = chat.runtime, chat.runtime.kb_bb_mcp
    installer = ChatInstall(runtime.kb_extensions, mcp.setup_turn, runtime.kb_permissions, runtime.kb_sources,
                            answer_within_s=.05)
    await chat.says("one", "Подключи " + SERVER)
    with pytest.raises(KnowledgeError, match="not decided"):
        await installer.connect(mcp.product_ref(chat.grant["activation_id"]), SERVER)
    [card] = await chat.cards()
    assert card["status"] == "cancelled" and not card["decisions"] and not chat.contacted


async def test_tools_and_rules_reach_current_chats(chat: Chat) -> None:
    listing = await _mcp(chat.client, chat.grant["grant"], chat.fields["thread_id"], "tools/list")
    tools = {tool["name"]: tool for tool in listing.json()["result"]["tools"]}
    for name in ("skaz_skill_install", "skaz_mcp_propose"):
        assert name in bb_instructions(None) and not tools[name]["annotations"]["readOnlyHint"]
