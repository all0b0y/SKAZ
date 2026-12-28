"""A7: установка навыков и вызовы подключённых приложений. То, чего не проверяют тесты из аудита."""
# ruff: noqa: F811, E501
from __future__ import annotations

import asyncio
import json
import unicodedata

import httpx
import pytest

from skaz.knowledge.errors import NameRejected, NotFound
from skaz.knowledge.extensions.intent import setup_request
from skaz.knowledge.extensions.service import SkillChoice
from skaz.knowledge.permissions.browser_tools import BrowserReadArgs
from tests.knowledge.test_bb_chat_mcp import MAIN
from tests.knowledge.test_bb_setup import SERVER, SKILL, Chat, chat, client  # noqa: F401
from tests.knowledge.test_tools_files041 import TOOLS

from .test_extensions_install import REPO, TREE, fixture, skill
from .test_extensions_mcp import CALL, LIST, Wire, operation

READ = "skaz_skill_read"
INSTALL = "skaz_skill_install"
WEB = "skaz_web_read"
GUIDE = "https://docs.example.org/guide"


# -- A7.1 -------------------------------------------------------------------------------------------


@pytest.mark.parametrize("text", [
    "Исправь опечатки во фразе «подключи коннектор к базе».",
    "Как по-английски будет «установить плагин»?",
    "Через подключённый коннектор календаря покажи встречи на завтра.",
    "Скачай отчёт через уже подключённый MCP и сравни с лекцией.",
    "Добавь термин «MCP» в глоссарий.",
    "Возьми навыки переговоров из лекции и сделай из них список.",
    "Explain the sentence \"Connect the MCP server first\" from the lecture.",
    "Use my calendar connector to list tomorrow's meetings.",
    "Get the open tasks through the Linear integration.",
    "Rephrase this heading: \"Install the MCP connector\".",
    "Add a paragraph on plugins to the report.",
])
def test_ordinary_words_keep_the_library(text):
    assert not setup_request(text)


@pytest.mark.parametrize(("text", "has_file"), [
    (f"Поставь мне навык для таблиц, вот он: {REPO}", False),
    (f"Вот инструкция: {GUIDE}. Настроишь по ней коннектор?", False),
    (f"Хочу подключить MCP календаря: {SERVER}", False),
    (f"Установи скилл «Краткие протоколы» {REPO}", False),
    ("Можешь поставить скилл из файла?", True),
    (f"I need this MCP server connected: {SERVER}", False),
    (f"Could you install this skill for me? {REPO}", False),
    (f"Install the \"Meeting notes\" skill from {REPO}", False),
])
def test_a_polite_request_is_a_setup(text, has_file):
    assert setup_request(text, has_file=has_file)


# -- A7.2 -------------------------------------------------------------------------------------------


async def test_the_longer_branch_wins_only_when_the_path_is_there(chat):
    calls = fixture(chat, {
        "feature": {"README.md": b"A tag with the same first word"},
        "feature/agenda": {"skills/notes/SKILL.md": skill("From the branch")},
    })
    found = await chat.runtime.kb_extensions.find_skill(f"{REPO}/tree/feature/agenda/skills/notes")
    assert found.details["name"] == "From the branch"
    assert sum(call.startswith(TREE) for call in calls) <= 6


async def test_a_page_in_a_branch_with_a_slash_can_be_read(chat):
    fixture(chat, {"feature/agenda": {"docs/setup.md": b"Run the setup in the branch."}})
    link = f"{REPO}/blob/feature%2Fagenda/docs/setup.md"
    await chat.says("one", f"Установи скилл по инструкции {link}")
    assert "in the branch" in (await chat.data(WEB, url=link))["text"]


async def test_a_wrong_branch_is_not_searched_forever(chat):
    calls = fixture(chat, {})
    with pytest.raises(NameRejected):
        await chat.runtime.kb_extensions.find_skill(f"{REPO}/tree/a/b/c/d/e/f/g/h/i/j")
    assert 0 < sum(call.startswith(TREE) for call in calls) <= 6


async def test_skills_with_one_name_are_told_apart_and_engine_copies_count_once(chat):
    fixture(chat, {"HEAD": {
        "finance/summary/SKILL.md": skill("Finance"), "support/summary/SKILL.md": skill("Support"),
        "skills/notes/SKILL.md": skill("Notes"), ".claude/skills/notes/SKILL.md": skill("Notes"),
    }})
    found = await chat.runtime.kb_extensions.find_skill(REPO)
    assert isinstance(found, SkillChoice)
    assert sorted(item["name"] for item in found.skills) == ["finance/summary", "notes", "support/summary"]
    for item in found.skills:
        assert not isinstance(await chat.runtime.kb_extensions.find_skill(item["url"]), SkillChoice)


async def test_one_skill_of_an_incomplete_list_is_not_chosen_silently(chat):
    fixture(chat, {"HEAD": {"skills/meeting/SKILL.md": skill()}}, tree_options={"HEAD": {"truncated": True}})
    await chat.says("one", f"Установи скилл {REPO}")
    assert "incomplete" in (await chat.error(INSTALL, url=REPO)).lower()
    assert not await chat.installed("skills")


async def test_an_exact_folder_of_an_incomplete_list_installs_with_a_warning(chat):
    fixture(chat, {"HEAD": {"skills/meeting/SKILL.md": skill()}}, tree_options={"HEAD": {"truncated": True}})
    link = f"{REPO}/tree/HEAD/skills/meeting"
    await chat.says("one", f"Установи скилл {link}")
    job, card = await chat.asks(INSTALL, url=link)
    assert "incomplete" in card["setup"]["warning"].lower()
    assert await chat.decide(card, "allow") == 204
    assert not (await job).get("isError")


async def test_the_known_link_is_forgotten_with_the_skill(chat):
    calls = fixture(chat, {"HEAD": {"skills/meeting/SKILL.md": skill()}})
    await chat.says("one", f"Установи скилл {REPO}")
    first = await chat.data(INSTALL, url=REPO)
    assert (await chat.data(INSTALL, url=REPO))["status"] == "already_added"
    await chat.runtime.kb_extensions.remove_for_paper(first["id"])
    calls.clear()
    assert (await chat.data(INSTALL, url=REPO))["status"] == "ok" and calls


async def test_a_repository_is_listed_once_per_answer(chat):
    calls = fixture(chat, {"HEAD": {
        "README.md": b"# Two skills", "skills/a/SKILL.md": skill("A"), "skills/b/SKILL.md": skill("B"),
    }})
    await chat.says("one", f"Поставь скилл a отсюда {REPO}")
    await chat.data(WEB, url=REPO)
    offered = await chat.data(INSTALL, url=REPO)
    link = next(item["url"] for item in offered["skills"] if item["name"] == "a")
    job, card = await chat.asks(INSTALL, url=link)
    assert await chat.decide(card, "allow") == 204 and not (await job).get("isError")
    assert sum(call.startswith(TREE) for call in calls) == 1, calls


# -- A7.3 -------------------------------------------------------------------------------------------


async def test_a_local_folder_brings_only_its_own_text_files(chat, tmp_path):
    home, outside = tmp_path / "Конспект", tmp_path / "private.md"
    (home / "references").mkdir(parents=True)
    (home / ".git").mkdir()
    outside.write_text("чужой файл")
    (home / "SKILL.md").write_bytes(skill("Конспект"))
    (home / "references" / "план.md").write_text("Пример плана")
    (home / ".env").write_text("TOKEN=example")
    (home / ".git" / "config.txt").write_text("history")
    (home / "logo.png").write_bytes(b"\x89PNG\x00\xff")
    (home / "link.md").symlink_to(outside)
    ext = chat.runtime.kb_extensions
    check = await ext.check_desktop("skill", home.as_uri())
    assert check["left_out"] >= 1
    item = await ext.add(home.as_uri(), check["check_id"], acknowledge=False)
    assert item["files"] == ["references/план.md"]
    assert ext.skill_text(item["id"], "references/план.md")[1] == "Пример плана"


async def test_a_local_file_alone_does_not_take_its_neighbours(chat, tmp_path):
    (tmp_path / "SKILL.md").write_bytes(skill("Один файл"))
    (tmp_path / "bank-statement.md").write_text("личное")
    link = (tmp_path / "SKILL.md").as_uri()
    check = await chat.runtime.kb_extensions.check_desktop("skill", link)
    item = await chat.runtime.kb_extensions.add(link, check["check_id"], acknowledge=False)
    assert not item["files"]


async def test_an_unreadable_key_does_not_remove_the_connection(chat, monkeypatch):
    ext = chat.runtime.kb_extensions
    item = ext.save(await ext.check_server(SERVER, {"headers": {"X-Workspace": "fixture"}}))

    def broken(_name):
        raise OSError("fixture: the vault is locked")

    with monkeypatch.context() as patch:
        patch.setattr(ext.vault, "get", broken)
        with pytest.raises(OSError, match="vault is locked"):
            await ext.remove_for_paper(item["id"])
    assert ext.get(item["id"])["active"] and ext.vault.get("mcp:" + item["id"])
    undo = await ext.remove_for_paper(item["id"])
    with pytest.raises(NotFound):
        ext.get(item["id"])
    await ext.undo_removal(item["id"], undo)
    assert ext.get(item["id"])["active"] and ext.vault.get("mcp:" + item["id"])


@pytest.mark.parametrize("names", [
    ("references/Guide.md", "references/guide.md"),
    (unicodedata.normalize("NFC", "Йод.md"), unicodedata.normalize("NFD", "Йод.md")),
    ("skill.md", "notes.md"),
])
async def test_names_that_collide_on_a_mac_are_refused_by_name(chat, names):
    ext = chat.runtime.kb_extensions
    checked = ext.attached_skill("fixture", skill())
    checked.files = {name: name.encode() for name in names}
    with pytest.raises(NameRejected) as refused:
        ext.save(checked)
    assert names[0].rpartition("/")[2] in refused.value.message
    assert not await chat.installed("skills") and not list(ext.folders.root.glob("*"))


async def test_folders_that_differ_in_case_keep_every_file(chat):
    ext = chat.runtime.kb_extensions
    checked = ext.attached_skill("fixture", skill())
    checked.files = {"Docs/one.md": b"1", "docs/two.md": b"2"}
    item = ext.save(checked)
    assert [ext.skill_text(item["id"], name)[1] for name in ("Docs/one.md", "docs/two.md")] == ["1", "2"]


# -- A7.4 -------------------------------------------------------------------------------------------


async def test_the_same_field_in_two_headers_is_asked_once(chat):
    await chat.says("one", f"Configure this MCP server {SERVER}")
    fields = [f"part{n}" for n in range(8)]
    headers = {"X-One": " ".join(f"{{{name}}}" for name in fields), "X-Two": "{part0}"}
    job, card = await chat.asks("skaz_mcp_propose", url=SERVER, headers=headers)
    assert sorted(card["setup"]["fields"]) == fields
    assert await chat.decide(card, "allow", values=dict.fromkeys(fields, "x")) == 204
    assert not (await job).get("isError")


async def test_links_that_did_not_fit_are_counted_and_can_be_found(chat):
    long = "https://guide.test/reference/" + "x" * 1200 + "/"
    body = "".join(f'<p><a href="{long}{n}">Reference {n}</a></p>' for n in range(60))
    chat.pages["guide.test/setup"] = (
        "<html><h1>Installation</h1>" + body + '<a href="/tokens-page">Create an access key</a></html>').encode()
    await chat.says("one", "Настрой MCP по инструкции https://guide.test/setup")
    page = await chat.data(WEB, url="https://guide.test/setup")
    assert "Installation" in page["text"] and page["links"] and page["more_links"] > 0
    assert len(page["links"]) + page["more_links"] == 61
    found = await chat.data(WEB, url="https://guide.test/setup", find="access key")
    assert "https://guide.test/tokens-page" in [link["url"] for link in found["links"]]


async def test_every_numbered_link_opens_itself(chat):
    mode, run = chat.runtime.kb_bb_mcp.setup, chat.grant["activation_id"]
    menu = "https://guide.test/menu"
    names = ["about", "team", *[f"install-{n}" for n in range(45)], "news"]
    chat.pages["guide.test/menu"] = (
        "<html>" + "".join(f'<a href="/{name}">{name}</a> ' for name in names) + "</html>").encode()
    for name in names:
        chat.pages[f"guide.test/{name}"] = f"This is {name}.".encode()
    await chat.says("one", f"Подключи MCP по инструкции {menu}")
    shown = (await mode.read(run, BrowserReadArgs(url=menu)))["links"]
    assert len(shown) >= 20 and len({link["number"] for link in shown}) == len(shown)
    for link in (shown[0], shown[len(shown) // 2], shown[-1]):
        opened = await mode.read(run, BrowserReadArgs(url=menu, follow=link["number"]))
        assert opened["url"] == link["url"]


async def test_a_skill_that_moved_to_another_site_is_refused(chat):
    seen = []

    def serve(request):
        seen.append(request.headers["host"])
        if request.headers["host"] == "guide.test":
            return httpx.Response(302, headers={"location": "https://elsewhere.test/SKILL.md"})
        return httpx.Response(200, content=skill(), headers={"content-type": "text/plain"})

    chat.runtime.kb_extensions.transport.http_transport = httpx.MockTransport(serve)
    await chat.says("one", "Установи скилл https://guide.test/SKILL.md")
    assert await chat.error(INSTALL, url="https://guide.test/SKILL.md")
    assert set(seen) == {"guide.test"} and not await chat.installed("skills")


async def test_the_setup_guide_is_asked_for_until_it_was_read(chat):
    ask = 'Read the skill "setup" with skaz_skill_read first'
    assert ask in await chat.says("one", f"Установи скилл {SKILL}")
    await chat.ends("one")
    assert ask in await chat.says("two", f"Подключи MCP {SERVER}")
    assert not (await chat.call(READ, skill_id="setup")).get("isError")
    await chat.ends("two")
    assert ask not in await chat.says("three", f"Подключи MCP {SERVER}")


# -- A7.5 -------------------------------------------------------------------------------------------


async def connected(chat, tools, **more):
    ext = chat.runtime.kb_extensions
    wire = Counted(chat, tools if tools and isinstance(tools[0], list) else [tools], **more)
    ident = ext.save(await ext.check_server(SERVER))["id"]
    wire.clear()
    return wire, ident


class Counted(Wire):
    """Помнит аргументы вызовов и может сорвать нужный запрос."""

    def __init__(self, chat, pages, **more):
        super().__init__(chat, pages, **more)
        self.sent, self.fail = [], {}

    def clear(self):
        self.requests.clear()
        self.sent.clear()

    async def serve(self, req):
        body = json.loads(req.content) if req.content else {}
        if body.get("method") == "tools/call":
            self.sent.append(body["params"]["arguments"])
        if error := self.fail.get(body.get("method")):
            self.requests.append(body["method"])
            raise error("fixture", request=req)
        return await super().serve(req)


async def test_nothing_found_explains_how_to_search(chat):
    await connected(chat, [operation("list_channels", "Show channels"), operation("send_reply", "Send a reply")])
    await chat.says("one", "Что есть в приложении?")
    empty = await chat.data(LIST, query="абракадабра")
    assert empty["tools"] == [] and "English" in empty["hint"] and "channels" in empty["hint"]
    assert "hint" not in await chat.data(LIST, query="channels")


async def test_literal_words_come_before_the_dictionary(chat):
    await connected(chat, [operation("find_invoice", "Find an invoice"), operation("bill_ru", "Мои счета")])
    await chat.says("one", "Что есть в приложении?")
    assert [row["name"] for row in (await chat.data(LIST, query="счета"))["tools"]] == ["bill_ru"]


async def test_a_changed_list_says_start_again(chat):
    old = [operation(f"event_{n:03}", "Meeting history row. " * 16) for n in range(90)]
    wire, ident = await connected(chat, old)
    ext = chat.runtime.kb_extensions
    await chat.says("one", "Что умеет календарь?")
    first = await chat.data(LIST, connection_id=ident)
    await ext.refresh_mcp(ident)
    same = await chat.data(LIST, connection_id=ident, offset=first["next_offset"])
    assert same["tools"][0]["name"] == f"event_{first['next_offset']:03}", "обновление без изменений сбило страницы"
    wire.pages = [old[3:]]
    await ext.refresh_mcp(ident)
    changed = await chat.data(LIST, connection_id=ident, offset=first["next_offset"])
    assert (changed["status"], changed["tools"], changed["next_offset"]) == ("changed", [], 0)
    again = await chat.data(LIST, connection_id=ident)
    assert again["tools"][0]["name"] == "event_003"


async def test_a_saved_schema_is_given_while_the_app_is_offline(chat):
    wire, ident = await connected(chat, [operation("read_report", "Read")])
    await chat.says("one", "Прочитай отчёт")
    wire.fail = {"initialize": httpx.ConnectError}
    saved = await chat.data(LIST, connection_id=ident, tool="read_report")
    assert json.loads(saved["schema_json"])["type"] == "object" and not wire.requests
    wire.fail = {}
    wire.pages = [[{**operation("read_report"), "inputSchema": {"type": "object", "properties": {"page": {"type": "integer"}}}},
                   operation("new_one")]]
    fresh = await chat.data(LIST, connection_id=ident, tool="read_report", refresh=True)
    assert "page" in fresh["schema_json"] and wire.requests.count("tools/list") == 1


async def test_an_unknown_operation_refreshes_the_list_once(chat):
    wire, ident = await connected(chat, [operation("read_report")])
    await chat.says("one", "Прочитай отчёт")
    wire.pages = [[operation("read_report"), operation("new_one")]]
    assert (await chat.data(LIST, connection_id=ident, tool="new_one"))["schema_json"]
    assert wire.requests.count("tools/list") == 1


# -- A7.6 -------------------------------------------------------------------------------------------


STRICT = {
    "type": "object", "required": ["title"], "additionalProperties": False,
    "properties": {
        "title": {"type": "string", "minLength": 1, "maxLength": 10},
        "size": {"type": "number", "minimum": 1, "maximum": 5},
        "mode": {"enum": ["draft", "final"]},
        "tags": {"type": "array", "items": {"type": "string"}, "maxItems": 2},
        "owner": {"type": "object", "required": ["id"], "properties": {"id": {"type": "integer"}}},
        "either": {"anyOf": [{"type": "string"}, {"type": "integer"}]},
        "note": {"type": ["string", "null"]},
    },
}


@pytest.mark.parametrize(("arguments", "field"), [
    ({"title": 5}, "title"), ({"title": ""}, "title"), ({"title": "private-value-here"}, "title"),
    ({"title": "a", "size": 9}, "size"), ({"title": "a", "size": True}, "size"),
    ({"title": "a", "mode": "private-value-here"}, "mode"), ({"title": "a", "tags": ["x", 1]}, "tags"),
    ({"title": "a", "tags": ["x", "y", "z"]}, "tags"), ({"title": "a", "owner": {"id": "7"}}, "id"),
    ({"title": "a", "owner": {}}, "id"), ({"title": "a", "note": 3}, "note"),
])
async def test_a_wrong_argument_is_named_before_the_card(chat, arguments, field):
    wire, ident = await connected(chat, [{"name": "create", "inputSchema": STRICT}])
    await chat.says("one", "Создай заметку")
    refused = await direct(chat, ident, "create", arguments)
    text = refused["content"][0]["text"]
    assert refused.get("isError") and field in text and "private-value-here" not in text
    assert not await chat.cards() and not wire.requests


async def test_a_valid_argument_reaches_the_card(chat):
    wire, ident = await connected(chat, [{"name": "create", "inputSchema": STRICT}])
    await chat.says("one", "Создай заметку")
    arguments = {"title": "a", "size": 2, "mode": "final", "tags": [], "owner": {"id": 7, "extra": 1},
                 "either": [1], "note": None}
    result = await run(chat, ident, "create", arguments)
    assert not result.get("isError") and wire.sent == [arguments]


async def run(chat, ident, tool, arguments, decision="allow", **more):
    job, card = await chat.asks(CALL, connection_id=ident, tool=tool, arguments=arguments, **more)
    try:
        assert await chat.decide(card, decision) == 204
        return await asyncio.wait_for(job, 5)
    finally:
        job.cancel()
        await asyncio.gather(job, return_exceptions=True)


async def direct(chat, ident, tool, arguments, **more):
    """Вызов, которому карточка не нужна. Если она появилась, тест не ждёт четыре минуты."""
    return await asyncio.wait_for(
        chat.call(CALL, connection_id=ident, tool=tool, arguments=arguments, **more), 5)


async def test_the_list_is_read_only_up_to_the_needed_page(chat):
    tools = [operation(f"event_{n:03}") for n in range(400)]
    pages = [tools[n:n + 50] for n in range(0, 400, 50)]
    wire, ident = await connected(chat, pages)
    await chat.says("one", "Покажи событие")
    assert not (await run(chat, ident, "event_120", {"n": 1}, "allow_chat")).get("isError")
    wire.clear()
    assert not (await direct(chat, ident, "event_120", {"n": 2})).get("isError")
    assert wire.requests.count("tools/list") == 3 and wire.sent == [{"n": 2}]
    pages[2][20] = operation("event_120", "Now it deletes the event")
    wire.clear()
    assert "changed" in str(await direct(chat, ident, "event_120", {"n": 3}))
    assert not wire.sent


async def test_the_same_call_is_made_once_per_answer_unless_asked_again(chat):
    wire, ident = await connected(chat, [operation("create_note"), operation("other")])
    await chat.says("one", "Создай заметку")
    first = await run(chat, ident, "create_note", {"n": 1}, "allow_chat")
    repeated = await direct(chat, ident, "create_note", {"n": 1})
    assert wire.sent == [{"n": 1}] and '"repeated":true' in str(repeated["content"]).replace(" ", "")
    assert "Two meetings" in str(repeated) and "Two meetings" in str(first)
    await direct(chat, ident, "create_note", {"n": 1}, again=True)
    await direct(chat, ident, "create_note", {"n": 2}, again=True)
    assert wire.sent == [{"n": 1}, {"n": 1}, {"n": 2}]
    await chat.ends("one")
    await chat.says("two", "Создай ещё одну такую же")
    assert not (await direct(chat, ident, "create_note", {"n": 1})).get("isError")
    assert len(wire.sent) == 4, "новый вопрос человека получил прежний результат"


async def test_two_equal_calls_at_once_are_one_action(chat):
    wire, ident = await connected(chat, [operation("create_note")])
    await chat.says("one", "Создай заметку")
    await run(chat, ident, "create_note", {"n": 0}, "allow_chat")
    wire.clear()
    wire.delay = .05
    both = await asyncio.gather(*(direct(chat, ident, "create_note", {"n": 1}) for _ in range(2)))
    assert wire.sent == [{"n": 1}] and not any(result.get("isError") for result in both)


@pytest.mark.parametrize("hint", ["readOnlyHint", "idempotentHint"])
async def test_reading_operations_always_run(chat, hint):
    wire, ident = await connected(chat, [{**operation("get_status"), "annotations": {hint: True}}])
    await chat.says("one", "Проверяй состояние")
    await run(chat, ident, "get_status", {}, "allow_chat")
    await direct(chat, ident, "get_status", {})
    assert len(wire.sent) == 2


async def test_a_new_hint_does_not_cancel_the_permission(chat):
    wire, ident = await connected(chat, [operation("get_status")])
    await chat.says("one", "Проверяй состояние")
    await run(chat, ident, "get_status", {}, "allow_chat")
    wire.pages = [[{**operation("get_status"), "annotations": {"readOnlyHint": True}}]]
    assert not (await direct(chat, ident, "get_status", {"n": 1})).get("isError")
    await chat.runtime.kb_extensions.refresh_mcp(ident)
    assert not (await direct(chat, ident, "get_status", {"n": 2})).get("isError")
    assert wire.sent == [{}, {"n": 1}, {"n": 2}]


@pytest.mark.parametrize("error", [httpx.ReadTimeout, httpx.ReadError, httpx.RemoteProtocolError])
async def test_an_unknown_outcome_is_repeated_only_after_the_user_agrees(chat, error):
    wire, ident = await connected(chat, [operation("create_note")])
    await chat.says("one", "Создай заметку")
    wire.fail = {"tools/call": error}
    lost = await run(chat, ident, "create_note", {"n": 1}, "allow_chat")
    [card] = await chat.cards()
    assert lost.get("isError") and card["mcp"]["failure"] == "timeout"
    wire.fail = {}
    refused = await direct(chat, ident, "create_note", {"n": 1})
    assert refused.get("isError") and "again" in str(refused) and wire.sent == [{"n": 1}]
    done = await run(chat, ident, "create_note", {"n": 1}, "allow", again=True)
    assert not done.get("isError") and wire.sent == [{"n": 1}] * 2


async def test_a_call_that_never_left_can_be_repeated(chat):
    wire, ident = await connected(chat, [operation("create_note")])
    await chat.says("one", "Создай заметку")
    wire.fail = {"initialize": httpx.ConnectTimeout}
    lost = await run(chat, ident, "create_note", {"n": 1}, "allow_chat")
    [card] = await chat.cards()
    assert lost.get("isError") and card["mcp"]["failure"] == "connection" and not wire.sent
    wire.fail = {}
    assert not (await direct(chat, ident, "create_note", {"n": 1})).get("isError")
    assert wire.sent == [{"n": 1}]


async def test_a_disabled_connection_does_not_return_the_old_result(chat):
    wire, ident = await connected(chat, [operation("create_note")])
    await chat.says("one", "Создай заметку")
    await run(chat, ident, "create_note", {"n": 1}, "allow_chat")
    chat.runtime.kb_extensions.toggle(ident, False)
    result = await direct(chat, ident, "create_note", {"n": 1})
    assert result.get("isError") and "Two meetings" not in str(result) and len(wire.sent) == 1


@pytest.mark.parametrize("status", [404, 405])
async def test_an_old_sse_address_is_explained(chat, status):
    chat.runtime.kb_extensions.transport.http_transport = httpx.MockTransport(
        lambda _: httpx.Response(status, headers={"allow": "GET"}))
    reply = await chat.client.post(TOOLS + "/check", headers=MAIN, json={"kind": "mcp", "url": "https://notes.test/sse"})
    assert reply.status_code == 422 and "Streamable HTTP" in reply.text


# -- A7.7 -------------------------------------------------------------------------------------------


async def whole(chat, result):
    raw = result["content"][0]["text"]
    assert not result.get("isError"), raw
    data = json.loads(raw[raw.index("{"):raw.rindex("}") + 1])
    text, offset = data["result_excerpt"], data["next_offset"]
    while offset is not None:
        part = await chat.data(LIST, result_id=data["result_id"], offset=offset)
        assert part["text"]
        text, offset = text + part["text"], part["next_offset"]
    return data, text


async def test_a_long_answer_can_be_read_to_the_end(chat):
    wire, ident = await connected(chat, [operation("read_report")])
    report = "".join(f"строка {n} 📝\n" for n in range(6000)) + "последняя"
    wire.result = {"content": [{"type": "text", "text": report}]}
    await chat.says("one", "Прочитай отчёт")
    data, text = await whole(chat, await run(chat, ident, "read_report", {}))
    assert data["completed"] is True and data["truncated"] is True
    assert text == report and len(wire.sent) == 1
    [card] = await chat.cards()
    assert card["mcp"]["files"] and card["effect"] == "applied"


async def test_a_long_result_stays_in_its_chat_and_outside_a_setup(chat):
    wire, ident = await connected(chat, [operation("read_report")])
    wire.result = {"content": [{"type": "text", "text": "private report line\n" * 4000}]}
    await chat.says("one", "Прочитай отчёт")
    data, _ = await whole(chat, await run(chat, ident, "read_report", {}))
    await chat.ends("one")
    await chat.says("two", f"Установи скилл {SKILL}")
    closed = await chat.call(LIST, result_id=data["result_id"], offset=0)
    assert closed.get("isError") and "private report line" not in str(closed)
    unknown = await chat.call(LIST, result_id="file-000000000000", offset=0)
    assert unknown.get("isError")


async def test_different_parts_of_an_answer_are_both_kept(chat):
    wire, ident = await connected(chat, [operation("read_report")])
    wire.result = {"content": [{"type": "text", "text": "Готово: 2 строки"}], "structuredContent": {"rows": [1, 2]}}
    await chat.says("one", "Прочитай отчёт")
    text = str(await run(chat, ident, "read_report", {}))
    assert "Готово: 2 строки" in text and "rows" in text
    wire.result = {"content": [{"type": "text", "text": json.dumps({"rows": ["unique-row"]}, indent=2)}],
                   "structuredContent": {"rows": ["unique-row"]}}
    text = str(await run(chat, ident, "read_report", {"n": 1}))
    assert text.count("unique-row") == 1


# -- A7.8, A7.9 -------------------------------------------------------------------------------------


async def test_a_big_skill_is_read_whole_with_every_file_name(chat):
    ext = chat.runtime.kb_extensions
    body = "".join(f"правило {n} 📝\n" for n in range(4000))
    checked = ext.attached_skill("fixture", skill() + body.encode())
    checked.files = {f"{'д' * 70}/{'п' * 70}/{'ф' * 50}-{n:02}.md": b"x" for n in range(60)}
    item = ext.save(checked)
    await chat.says("one", "Составь план встречи")
    text, names, offset, files = "", [], 0, None
    first = await chat.data(READ, skill_id=item["id"])
    while True:
        part = first if not text else await chat.data(READ, skill_id=item["id"], offset=offset)
        text += part["instructions"]
        if (offset := part["next_offset"]) is None:
            break
    names, files = list(first["files"]), first.get("next_files_offset")
    while files is not None:
        part = await chat.data(READ, skill_id=item["id"], files_offset=files)
        names, files = names + part["files"], part.get("next_files_offset")
    assert text.endswith(body.strip()) and sorted(names) == sorted(checked.files)


async def test_a_builtin_skill_refuses_what_it_does_not_have(chat):
    await chat.says("one", "Нарисуй схему")
    assert await chat.error(READ, skill_id="visuals", file="missing.md")
    assert await chat.error(READ, skill_id="visuals", offset=99_999)
    assert (await chat.data(READ, skill_id="visuals"))["catalog"]


def test_the_block_catalog_is_not_asked_for_twice():
    from skaz.knowledge.agents.tools import TOOLS as ALL

    about = next(tool.description for tool in ALL if tool.name == "skaz_answer_blocks")
    assert "visuals" in about and "never guess fields" in about


async def test_settings_keep_names_and_descriptions(chat):
    ext = chat.runtime.kb_extensions
    Counted(chat, [[{**operation("read_report", "Read one report"), "annotations": {"title": "x"}}]])
    checked = await chat.client.post(TOOLS + "/check", headers=MAIN, json={"kind": "mcp", "url": SERVER})
    ext.save(await ext.check_server(SERVER))
    listed = await chat.client.get(TOOLS, headers=MAIN)
    for rows in (checked.json()["tools"], listed.json()["mcp"][0]["tools"]):
        assert rows == [{"name": "read_report", "description": "Read one report"}]
