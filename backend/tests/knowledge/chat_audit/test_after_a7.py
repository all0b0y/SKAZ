"""Приёмка A8, поправки к A7: длинные сообщения, предлоги в названиях, сломанные записи, отказ приложения."""

# ruff: noqa: F811
from __future__ import annotations

import json
import shutil

import httpx
import pytest

from skaz.knowledge.errors import NotFound
from skaz.knowledge.extensions.intent import setup_request
from skaz.knowledge.markdown.source import FragmentInput
from tests.knowledge.test_bb_chat_mcp import _control
from tests.knowledge.test_bb_setup import SERVER, chat, client  # noqa: F401
from tests.knowledge.test_chat_history import _open

from .test_context_more import text_of
from .test_extensions_install import skill
from .test_extensions_mcp import CALL, Wire, invoke, operation
from .test_memory_more import filled, recalled


# -- A8.1 -------------------------------------------------------------------------------------------
@pytest.mark.parametrize(("free", "signs"), [(None, 75_000), (90_000, 58_000), (12_000, 9_000)])
async def test_the_words_of_the_user_are_never_too_long_for_skaz(client, kb_app, free, signs):
    """SKAZ считает байты, а русская буква занимает два: такое сообщение модель примет."""
    kb = kb_app.state.runtime.kb
    item = kb.create_material(kb.create_folder("Мосты").id, "Отчёт", "text", [
        FragmentInput(f"Строка отчёта {n} про мост.") for n in range(1_500)]).manifest.id
    fields, _ = await _open(client, "long")
    question = ("Мостнадрекойстоит " * (signs // 18 + 1))[:signs]
    window = {} if free is None else {"available_tokens": free}
    text = await text_of(
        client, fields, "long", question, given={"context": {"open_material_id": item}}, **window
    )
    assert item in text, "агент не узнал, какой материал открыт"
    assert len(text.encode()) < 6_000, "материал добавлен, хотя места на него нет"


async def test_a_long_message_leaves_the_release_short(client, kb_app):
    fields, _ = await _open(client, "held")
    await text_of(
        client, fields, "held", "Мостнадрекойстоит " * 3_000, available_tokens=80_000, defer_profile=True
    )
    out = await _control(client, "check-dispatch", {**fields, "request_id": "held", "release_profile": True})
    assert out.status_code == 200, out.text


# -- A8.2 -------------------------------------------------------------------------------------------
RECORDS = (
    ("letters", "Ответить на ряд писем до пятницы"),
    ("shape", "Stay in form over the winter"),
    ("dress", "Парадный наряд к празднику"),
    ("hotel", "Вай-фая нет в отеле"),
    ("walk", "AllTrails показывает не тот маршрут"),
    ("gifts", "Подарки коллегам на Новый год"),
)


@pytest.mark.parametrize(
    ("question", "stranger"),
    [
        ("Как шьют наряд на свадьбу?", "letters"),
        ("Please inform the neighbours", "shape"),
        ("Ответь на ряд вопросов", "dress"),
    ],
)
def test_a_preposition_is_not_a_part_of_a_name(ready, question, stranger):
    filled(ready, RECORDS)
    assert stranger not in recalled(ready, question)


@pytest.mark.parametrize(
    ("question", "expected"),
    [
        ("Вайфай пропал", "hotel"),
        ("all trails не открывается", "walk"),
        ("Что мы решили про Новый год?", "gifts"),
    ],
)
def test_a_name_is_found_in_another_form(ready, question, expected):
    filled(ready, RECORDS)
    assert expected in recalled(ready, question)


# -- A8.3 -------------------------------------------------------------------------------------------
async def test_a_skill_whose_folder_is_gone_can_be_removed_and_returned(chat):
    ext = chat.runtime.kb_extensions
    item = ext.save(ext.attached_skill("fixture", skill()))
    shutil.rmtree(ext.folders.root / item["folder"])
    undo = await ext.remove_for_paper(item["id"])
    with pytest.raises(NotFound):
        ext.get(item["id"])
    await ext.undo_removal(item["id"], undo)
    assert ext.get(item["id"])["active"] and ext.skill_text(item["id"])[1].strip()


async def test_a_connection_whose_key_is_gone_can_be_removed(chat):
    ext = chat.runtime.kb_extensions
    Wire(chat, [[operation("read_report")]])
    item = ext.save(await ext.check_server(SERVER, {"headers": {"X-Workspace": "fixture"}}))
    ext.vault.delete("mcp:" + item["id"])
    await ext.remove_for_paper(item["id"])
    with pytest.raises(NotFound):
        ext.get(item["id"])


# -- A8.4 -------------------------------------------------------------------------------------------
@pytest.mark.parametrize("status", [403, 429])
async def test_a_refused_request_did_not_run(chat, status):
    ext = chat.runtime.kb_extensions
    wire = Wire(chat, [[operation("post_note")]])
    ident = ext.save(await ext.check_server(SERVER))["id"]
    usual, refused = wire.serve, []

    async def serve(request):
        if not refused and request.method == "POST" and json.loads(request.content)["method"] == "tools/call":
            refused.append(status)
            return httpx.Response(status, text="secret detail")
        return await usual(request)

    ext.transport.http_transport = httpx.MockTransport(serve)
    await chat.says("one", "Отправь заметку")
    result, card = await invoke(chat, ident, "post_note")
    row = next(item for item in await chat.cards() if item["id"] == card["id"])
    assert result.get("isError") and row["mcp"]["failure"] not in (None, "timeout")
    assert "secret detail" not in str(result) and "unknown" not in str(result)
    job, card = await chat.asks(CALL, connection_id=ident, tool="post_note", arguments={})
    assert await chat.decide(card, "allow") == 204
    assert not (await job).get("isError"), "после отказа сервера такой же вызов не ушёл"


# -- A8.5 -------------------------------------------------------------------------------------------
@pytest.mark.parametrize("text", [
    "Connect the chapter on plugins with the essay", "Подключи к реферату главу про плагины",
    "Connect what we said about MCP to the last lecture",
])
def test_a_topic_named_after_the_verb_is_not_a_setup(text):
    assert not setup_request(text)
