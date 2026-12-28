"""Приёмка A6: что уже отправлено, свежесть открытой страницы, повторная работа на ход и на список."""
from __future__ import annotations

import re
from collections import Counter
from typing import Any

import pytest

from skaz.knowledge.agents.tools import SearchArgs
from skaz.knowledge.library.layout import SERVICE_DIR
from skaz.knowledge.markdown.source import FragmentInput
from skaz.knowledge.markdown.text import block_hash
from skaz.knowledge.mcp import bb_setup_mode
from skaz.knowledge.mcp.bb_bindings import BbChatBindings
from skaz.knowledge.mcp.bb_models import AllSources, BbBind
from skaz.knowledge.mcp.bb_runtime import BbChatMcp
from skaz.knowledge.permissions.search_rules import ChatRules
from skaz.knowledge.sources.guard.exclusions import (
    EXCLUDED_FILE,
    ExcludedFragment,
    ExclusionFile,
    FragmentLocation,
)
from tests.knowledge.chat_support import seed_library
from tests.knowledge.test_bb_chat_mcp import CONTROL, MAIN, _binding, _control, _tuple, client  # noqa: F401
from tests.knowledge.test_chat_history import _ask, _open
from tests.knowledge.test_chat_memory import _remember

from .test_library_guard import activate, thread
from .test_tools_extensions import seed

FACT = "Кошку зовут Плюшка."
SKILLS = "installed skills"


async def text_of(http: Any, chat: dict[str, str], key: str, question: str, **more: Any) -> str:
    body = {**chat, "request_id": key, "input": {"text": question, **more.pop("given", {})}, **more}
    answer = await _control(http, "compose", body)
    assert answer.status_code == 200, answer.text
    return str(answer.json()["text"])


async def asked(http: Any, chat: dict[str, str], grant: dict[str, Any], key: str, question: str) -> str:
    """The text the agent got: composed, sent and answered."""
    text = await text_of(http, chat, key, question)
    await _ask(http, chat, grant, key, question, "Да.")
    return text


@pytest.fixture
async def talk(client: Any, kb_app: Any) -> tuple[dict[str, str], dict[str, Any]]:  # noqa: F811
    old, grant = await _open(client, "old")
    await _ask(client, old, grant, "q-1", "Мою кошку зовут Плюшка", "Запомню.")
    await _remember(
        kb_app.state.runtime.kb, "chat-old", FACT, about="Как кормить кошку", outcome="Помог сухой корм"
    )
    seed(kb_app.state.runtime.kb, "ext-000000000001", "skill",
         {"name": "Конспекты", "description": "Как писать конспект лекции."}, "https://example.invalid/s/1")
    return await _open(client, "now")


# -- уже отправленное ---------------------------------------------------------------------------
async def test_catalogs_and_memory_go_once_and_come_back_after_a_reset(client, talk):  # noqa: F811
    chat, grant = talk
    texts = [await asked(client, chat, grant, f"n-{n}", "Ещё вопрос про кошку") for n in range(3)]
    assert [SKILLS in text for text in texts] == [True, False, False], "каталог навыков повторяется"
    assert [FACT in text for text in texts] == [True, False, False], "строка памяти повторяется"
    again = await text_of(client, chat, "n-lost", "Ещё вопрос про кошку", context_reset=True)
    assert SKILLS in again and FACT in again, "после сжатия истории агент остался без памяти и навыков"


async def test_a_message_that_never_left_does_not_count(client, talk):  # noqa: F811
    chat, _ = talk
    await text_of(client, chat, "n-1", "Вопрос про кошку")
    assert (await _control(client, "cancel-turn", {**chat, "request_id": "n-1"})).status_code == 204
    text = await text_of(client, chat, "n-2", "Вопрос про кошку")
    assert SKILLS in text and FACT in text


async def test_everything_is_told_again_after_twenty_questions(client, talk):  # noqa: F811
    chat, grant = talk
    texts = [await asked(client, chat, grant, f"n-{n}", "Ещё вопрос про кошку") for n in range(21)]
    assert [n for n, text in enumerate(texts) if SKILLS in text] == [0, 20]
    assert [n for n, text in enumerate(texts) if FACT in text] == [0, 20]


async def test_a_changed_catalog_is_told_at_once(client, kb_app, talk):  # noqa: F811
    chat, grant = talk
    kb = kb_app.state.runtime.kb
    await asked(client, chat, grant, "n-1", "Привет, как дела у кошки?")
    seed(kb, "ext-000000000002", "skill", {"name": "Редактор", "description": "Правит текст."},
         "https://example.invalid/s/2")
    second = await asked(client, chat, grant, "n-2", "А что ещё умеешь?")
    assert "Редактор" in second and "Конспекты" in second
    with kb.db.write() as connection:
        connection.execute("UPDATE external_tools SET active=0")
    third = await asked(client, chat, grant, "n-3", "А теперь?")
    assert "No skills are installed now." in third and "Редактор" not in third, (
        "агент считает навыки установленными"
    )
    fourth = await asked(client, chat, grant, "n-4", "Хорошо")
    assert SKILLS not in fourth and "No skills are installed now." not in fourth


async def test_what_was_learned_meanwhile_is_told_once(client, kb_app, talk):  # noqa: F811
    chat, grant = talk
    await asked(client, chat, grant, "n-1", "Привет")
    other, other_grant = await _open(client, "bike")
    await _ask(client, other, other_grant, "b-1", "У меня складной велосипед Стрида", "Ясно.")
    await _remember(kb_app.state.runtime.kb, "chat-bike", "Есть складной велосипед Стрида.",
                    about="Скрипит велосипед Стрида", outcome="Смазали цепь")
    texts = [
        await asked(client, chat, grant, f"n-bike-{n}", "Велосипед Стрида опять скрипит") for n in range(2)
    ]
    assert ["Есть складной велосипед Стрида." in text for text in texts] == [True, False]


# -- инструменты и правила ----------------------------------------------------------------------
async def test_history_can_be_switched_off_in_a_running_chat(client, kb_app, talk):  # noqa: F811
    chat, grant = talk
    assert "skaz_chat_history" in grant["instructions"]
    kb_app.state.runtime.kb.settings.set("chat_history_search", False)
    now = (await _control(client, "activate", {**chat, "request_id": "grant-now"})).json()
    assert now["grant"] == grant["grant"] and "skaz_chat_history" not in now["instructions"]
    listed = await client.post(
        f"/kb/mcp/bb/{chat['thread_id']}",
        headers={"Authorization": "Bearer " + now["grant"]},
        json={"jsonrpc": "2.0", "id": 1, "method": "tools/list", "params": {}},
    )
    assert "skaz_chat_history" not in {tool["name"] for tool in listed.json()["result"]["tools"]}


# -- открытая страница --------------------------------------------------------------------------
async def released(http: Any, chat: dict[str, str], key: str) -> str:
    answer = await _control(http, "check-dispatch", {**chat, "request_id": key, "release_profile": True})
    assert answer.status_code == 200, answer.text
    return str(answer.json()["text"])


async def test_an_open_page_follows_its_edit(client, kb_app):  # noqa: F811
    kb = kb_app.state.runtime.kb
    page = seed_library(kb).concept
    chat = _tuple()
    await _binding(client, chat, {"kind": "all"})
    given = {"context": {"open_page_id": page}}
    for key in ("same", "edited", "gone"):
        await text_of(client, chat, key, "Что здесь сказано?", given=given)
    title = kb.page_repo.get(page).title
    assert title not in await released(client, chat, "same"), "без изменений страница отправлена второй раз"
    with kb.db.write() as connection:
        block = connection.execute(
            "SELECT block_id FROM blocks WHERE page_id=? ORDER BY ordinal", (page,)
        ).fetchone()[0]
        connection.execute("UPDATE blocks SET text='Совсем новые слова страницы.', hash='changed' "
                           "WHERE page_id=? AND block_id=?", (page, block))
    assert "Совсем новые слова страницы." in await released(client, chat, "edited")
    with kb.db.write() as connection:
        connection.execute("DELETE FROM pages WHERE id=?", (page,))
    # An excerpt of a removed page is withdrawn, not sent: the reply names the page only.
    gone = await _control(client, "check-dispatch", {**chat, "request_id": "gone", "release_profile": True})
    assert gone.status_code == 409 and gone.json()["detail"] == "BB_SOURCES_CHANGED"
    notice = gone.json()["text"]
    assert "Совсем новые слова" not in notice and page in notice, "не сказано, что страницы больше нет"


async def test_an_open_material_and_its_mention_are_one_block(client, kb_app):  # noqa: F811
    kb = kb_app.state.runtime.kb
    folder = kb.create_folder("Папка")
    words = "Мост открыли в пятницу после испытаний."
    item = kb.create_material(folder.id, "Мост", "text", [FragmentInput(words)]).manifest.id
    chat = _tuple()
    await _binding(client, chat, {"kind": "all"})
    text = await text_of(
        client,
        chat,
        "one",
        "Объясни",
        given={
            "context": {"open_material_id": item},
            "mentions": [{"type": "material", "id": item, "title": "Мост"}],
        },
    )
    assert text.count(words) == 1


async def test_a_full_window_keeps_the_question_and_names_what_is_left_out(client, kb_app, talk):  # noqa: F811
    kb = kb_app.state.runtime.kb
    chat, _ = talk
    folder = kb.create_folder("Длинное")
    item = kb.create_material(folder.id, "Длинный отчёт", "text",
                              [FragmentInput(f"Строка отчёта номер {n}.") for n in range(900)]).manifest.id
    text = await text_of(client, chat, "tight", "Что в этом отчёте про кошку?", available_tokens=900,
                         given={"context": {"open_material_id": item}})
    assert len(text.encode()) <= 900, len(text.encode())
    assert item in text, "агент не знает, что открыто и где дочитать"


# -- лишние чтения ------------------------------------------------------------------------------
async def test_a_silent_edit_of_the_index_changes_the_version(client, kb_app):  # noqa: F811
    kb = kb_app.state.runtime.kb
    folder = kb.create_folder("Папка")
    item = kb.create_material(folder.id, "Отчёт", "text", [FragmentInput("Цена 100 рублей.")]).manifest.id
    chat = _tuple()
    await _binding(client, chat, {"kind": "all"})
    draft = {"chat_id": chat["chat_id"], "input": {"text": "Сколько?", "attachments": [item]}}
    seen = [(await _control(client, "preview", draft)).json()["revision"]]
    for change in ("UPDATE fragments SET text='Цена 200 рублей.' WHERE material_id=?",
                   "UPDATE fragments SET speaker='Анна' WHERE material_id=?",
                   "UPDATE materials SET title='Доклад' WHERE id=?"):
        with kb.db.write() as connection:
            connection.execute(change, (item,))
        seen.append((await _control(client, "preview", draft)).json()["revision"])
    assert len(set(seen)) == 4, seen
    assert (await _control(client, "preview", draft)).json()["revision"] == seen[-1]


async def test_the_kept_text_of_a_material_does_not_outlive_its_exclusion(client, kb_app):  # noqa: F811
    kb = kb_app.state.runtime.kb
    folder = kb.create_folder("Папка")
    item = kb.create_material(
        folder.id,
        "Запись",
        "text",
        [FragmentInput("Открытые слова."), FragmentInput("Личные слова владельца.")],
    ).manifest.id
    chat = _tuple()
    await _binding(client, chat, {"kind": "all"})
    given = {"attachments": [item]}
    assert "Личные слова владельца." in await text_of(client, chat, "a", "Перескажи", given=given)
    record = kb.material_repo.get(item)
    note = ExclusionFile(excluded=[ExcludedFragment(
        seg=2, text_hash=block_hash("Личные слова владельца."), reason="test", rules=["test"], score=1.0,
        found="Личные", location=FragmentLocation(index=2), detected_at="2026-12-27T10:00:00Z")])
    service = kb.require().root / record.rel_dir / SERVICE_DIR
    service.mkdir(exist_ok=True)
    (service / EXCLUDED_FILE).write_text(note.model_dump_json(), encoding="utf-8")
    assert "Личные слова владельца." not in await text_of(client, chat, "b", "Перескажи", given=given)


def statements(kb: Any, action: Any) -> list[str]:
    found: list[str] = []
    with kb.db.read() as connection:
        connection.set_trace_callback(found.append)
        try:
            action()
        finally:
            connection.set_trace_callback(None)
    return [line for line in found if re.match(r"\s*(SELECT|WITH)", line, re.I)]


@pytest.mark.parametrize("mode", ["wiki", "materials", "library"])
def test_the_list_of_chats_costs_the_same_for_any_number(ready, mode):
    bindings = BbChatBindings(ready)
    ready.create_material("fld-inbox", "Отчёт", "text", [FragmentInput(text="Слова.")])

    def add(start: int, stop: int) -> None:
        for n in range(start, stop):
            request = BbBind(
                chat_id=f"c{n}",
                thread_id=f"t{n}",
                project_id="p",
                host_id="h",
                provider_id="codex",
                scope=AllSources(kind="all"),
            )
            bindings.bind(request)
            bindings.rules.set_chat(request.chat_id, ChatRules(mode=mode, excluded=(f"x{n}",)))

    add(0, 5)
    few = len(statements(ready, lambda: bindings.list(include_archived=False)))
    add(5, 60)
    many = len(statements(ready, lambda: bindings.list(include_archived=False)))
    assert many <= few + 5, f"для 5 чатов {few} запросов, для 60 — {many}"
    single = {row.chat_id: row.scope_revision for row in bindings.list(include_archived=False)}
    assert all(bindings.read(chat).scope_revision == revision for chat, revision in single.items())


def test_a_setup_check_reads_the_question_once(ready, monkeypatch):
    bb = BbChatMcp(ready, port=8765)
    chat = thread(suffix="setup-once")
    bb.bindings.bind(BbBind(**chat.model_dump(), scope=AllSources(kind="all")))
    context = activate(bb, chat, "turn-1", "Где стоит маяк? " * 200)
    seen: Counter[str] = Counter()
    usual = bb_setup_mode.is_setup

    def counted(given: Any) -> bool:
        seen["classified"] += 1
        return usual(given)

    monkeypatch.setattr(bb_setup_mode, "is_setup", counted)
    reads = [
        len(
            statements(
                ready, lambda: bb.setup.refusal(context.run_id, "skaz_search", SearchArgs(query="маяк"))
            )
        )
        for _ in range(10)
    ]
    assert seen["classified"] <= 1, f"вопрос разобран {seen['classified']} раз"
    assert max(reads[1:]) <= 3, reads
    # A new message of the same grant is a new decision.
    activate(bb, chat, "turn-2", "Установи навык с https://example.invalid/skill")
    assert bb.setup.on(context.run_id), "решение прошлого вопроса пережило новый"


async def test_a_search_does_not_repeat_its_own_queries(ready):
    bb = BbChatMcp(ready, port=8765)
    folder = ready.folders()[0].id
    ready.create_material(folder, "Мост", "text", [FragmentInput(text="Маяк стоит у моста.")])
    chat = thread(suffix="repeat")
    bb.bindings.bind(BbBind(**chat.model_dump(), scope=AllSources(kind="all")))
    for n in range(40):
        activate(bb, chat, f"turn-{n}", f"Вопрос номер {n} про маяк")
    context = activate(bb, chat, "turn-last", "Где стоит маяк?")
    found: list[str] = []
    with ready.db.read() as connection:
        connection.set_trace_callback(found.append)
    result = await bb.server.registry.call("skaz_search", {"query": "маяк"}, context)
    with ready.db.read() as connection:
        connection.set_trace_callback(None)
    assert not result.is_error, result.text
    reads = Counter(line for line in found if re.match(r"\s*(SELECT|WITH)", line, re.I))
    repeated = sum(reads.values()) - len(reads)
    assert repeated <= 12, f"{repeated} повторов из {sum(reads.values())}"


# -- связи и язык -------------------------------------------------------------------------------
def test_the_public_revision_follows_the_settings_not_the_library(ready):
    bindings = BbChatBindings(ready)
    request = BbBind(chat_id="c", thread_id="t", project_id="p", host_id="h", provider_id="codex",
                     scope=AllSources(kind="all"))
    bindings.bind(request)
    seen = [bindings.read("c").scope_revision]
    for rules in (ChatRules(mode="materials"), ChatRules(mode="materials", excluded=("x",)),
                  ChatRules(mode="wiki"), ChatRules(sources_only=True, sources=("mat-1",))):
        bindings.rules.set_chat("c", rules)
        before = bindings.read("c").scope_revision
        ready.create_material("fld-inbox", f"Новый отчёт {len(seen)}", "text", [FragmentInput(text="Слова.")])
        assert bindings.read("c").scope_revision == before
        seen.append(before)
    assert len(set(seen)) == 5, "смена Focus больше не видна"


def test_a_link_of_the_former_version_still_opens(ready):
    bindings = BbChatBindings(ready)
    fields = {"project_id": "p", "host_id": "h", "scope": AllSources(kind="all")}
    bindings.bind(BbBind(chat_id="root", thread_id="t1", provider_id="codex", **fields))
    bindings.rules.set_chat("root", ChatRules(mode="materials"))
    parent = bindings.read("root")
    bindings.bind(BbBind(chat_id="child", thread_id="t2", provider_id="acp-opencode", parent_chat_id="root",
                         expected_parent_scope_revision=parent.scope_revision, continuation=True,
                         continuation_version="v1", include_history=True, **fields))
    with ready.db.write() as connection:
        connection.execute(
            "UPDATE bb_chat_continuations SET expected_parent_scope_revision=? WHERE chat_id='child'",
            ("a1" * 32,),
        )
    assert bindings.read("child").expected_parent_scope_revision == bindings.read("root").scope_revision


async def test_the_catalog_of_blocks_is_counted_as_instructions(client, talk):  # noqa: F811
    chat, grant = talk
    url = f"/kb/chats/{chat['chat_id']}/context-parts"

    async def skills() -> int:
        parts = (await client.get(url, headers=MAIN)).json()["parts"]
        return sum(part["characters"] for part in parts if part["kind"] == "skills")

    before = await skills()
    reply = await client.post(
        f"/kb/mcp/bb/{chat['thread_id']}",
        headers={"Authorization": "Bearer " + grant["grant"]},
        json={
            "jsonrpc": "2.0",
            "id": 1,
            "method": "tools/call",
            "params": {"name": "skaz_answer_blocks", "arguments": {"names": ["canvas"]}},
        },
    )
    size = sum(len(part["text"]) for part in reply.json()["result"]["content"])
    assert await skills() - before >= size * 0.9


_ = CONTROL
