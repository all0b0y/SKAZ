"""Файлы в чате: полное чтение, поиск, список файлов и форматы. Аудит files-2…21."""
from __future__ import annotations

import io
import json
import re
import zipfile
from pathlib import Path
from typing import Any

import pytest
from PIL import Image
from pypdf import PdfReader, PdfWriter

from skaz.knowledge.chats.files import ChatFiles
from skaz.knowledge.sources import document_card, presentation
from skaz.knowledge.sources.intake import SourceRejected, decode_text_file
from tests.knowledge.pdf_fixtures import make_pdf
from tests.knowledge.test_bb_chat_files import _add, _xlsx
from tests.knowledge.test_bb_chat_mcp import CONTROL, MAIN, _binding, _control, _mcp, _tuple, client  # noqa: F401
from tests.knowledge.test_source_visual import make_png


async def opened(http: Any, attachments: list[str], fields: dict[str, Any] | None = None,
                 request_id: str = "first", bind: bool = True) -> tuple[dict[str, Any], dict[str, Any], Any]:
    fields = fields or _tuple()
    if bind:
        await _binding(http, fields, {"kind": "all"})
    sent = await _control(http, "compose", {**fields, "request_id": request_id,
                                            "input": {"text": "Прочитай", "attachments": attachments}})
    assert sent.is_success, sent.text
    grant = (await _control(http, "activate", {**fields, "request_id": request_id,
                                               "dispatch_message_id": request_id})).json()

    async def read(**arguments: Any) -> tuple[bool, str]:
        reply = await _mcp(http, grant["grant"], fields["thread_id"], "tools/call",
                           {"name": "skaz_read_file", "arguments": arguments})
        result = reply.json()["result"]
        return result["isError"], result["content"][0]["text"]

    return fields, sent.json(), read


def data(answer: tuple[bool, str]) -> dict[str, Any]:
    failed, text = answer
    assert not failed, text
    return dict(json.loads(text.splitlines()[2]))


def pdf(*pages: str | None) -> bytes:
    """Страница со словами или страница-картинка (None)."""
    writer = PdfWriter()
    for words in pages:
        if words is None:
            scan = io.BytesIO()
            Image.new("RGB", (300, 400), "gray").save(scan, "PDF")
            writer.append(PdfReader(io.BytesIO(scan.getvalue())))
        else:
            content = f"BT /F1 12 Tf 72 680 Td ({words}) Tj ET".encode()
            writer.append(PdfReader(io.BytesIO(make_pdf([content]))))
    out = io.BytesIO()
    writer.write(out)
    return out.getvalue()


@pytest.fixture
def recognized(monkeypatch: pytest.MonkeyPatch) -> list[int]:
    calls: list[int] = []

    def recognize(_data: bytes) -> str:
        calls.append(1)
        return f"recognized {len(calls)}"

    monkeypatch.setattr(document_card, "recognize_image", recognize)
    return calls


# -- всё, что приложено, можно дочитать ---------------------------------------------------------
@pytest.mark.parametrize("name,line", [
    ("会" * 60 + ".txt", "会议记录：讨论了设备交付的期限。\n"),
    ("Таблица " + "б" * 100 + ".csv", '"Иванов";"Алексей\t";"Казань"\n'),
    ("plain.txt", "Protocol of the meeting, no line breaks. "),
])
async def test_the_parts_of_a_long_file_make_the_whole_file(client: Any, tmp_path: Path, name: str,  # noqa: F811
                                                            line: str) -> None:
    text = line * (70_000 // len(line))
    file = await _add(client, tmp_path / name, text.encode())
    _, _, read = await opened(client, [file["id"]])
    parts, offset, calls = [], 0, 0
    while offset is not None:
        part = data(await read(file_id=file["id"], offset=offset))
        assert part["offset"] == offset
        parts.append(part["text"])
        offset, calls = part["next_offset"], calls + 1
        assert calls < 40
    assert "".join(parts) == text


async def test_the_other_pages_of_a_long_scan_can_be_read(client: Any, tmp_path: Path,  # noqa: F811
                                                          recognized: list[int]) -> None:
    file = await _add(client, tmp_path / "scan.pdf", pdf(*[None] * 13))
    _, sent, read = await opened(client, [file["id"]])
    assert len(sent["pictures"]) == 10
    assert "13 pages" in sent["text"] and "page 11" in sent["text"], "агенту не сказано, где продолжение"
    first = data(await read(file_id=file["id"]))
    assert first["next_page"] == 11 and "13" in first["note"]
    rest = data(await read(file_id=file["id"], page=11))
    assert rest["next_page"] is None
    assert (
        all(f"[Page {number}]" in rest["text"] for number in (11, 12, 13)) and "[Page 10]" not in rest["text"]
    )
    done = len(recognized)
    assert data(await read(file_id=file["id"], page=11))["text"] == rest["text"]
    assert len(recognized) == done == 13, "страницы распознаны заново"
    failed, message = await read(file_id=file["id"], page=14)
    assert failed and "13" in message


async def test_a_page_with_a_text_layer_is_not_recognized(client: Any, tmp_path: Path,  # noqa: F811
                                                          recognized: list[int]) -> None:
    file = await _add(
        client, tmp_path / "mixed.pdf", pdf("The contract starts here.", None, "The third page is typed.")
    )
    _, sent, read = await opened(client, [file["id"]])
    assert len(sent["pictures"]) == 1, "страница-скан приложена картинкой"
    assert re.search(r"(?i)\bpages? 2\b", sent["text"].split("The contract starts here")[0]), (
        "не названа страница без текста"
    )
    rest = data(await read(file_id=file["id"], page=2))
    assert "recognized 1" in rest["text"] and "The third page is typed." in rest["text"]
    assert len(recognized) == 1


async def test_scans_over_the_limit_are_named(client: Any, tmp_path: Path) -> None:  # noqa: F811
    file = await _add(client, tmp_path / "act.pdf", pdf("Only this page is typed.", *[None] * 12))
    _, sent, _ = await opened(client, [file["id"]])
    assert len(sent["pictures"]) == 10
    assert "page 12" in sent["text"], "не сказано, что страницы 12 и 13 не приложены и как их прочитать"


async def test_a_file_without_pages_says_so(client: Any, tmp_path: Path) -> None:  # noqa: F811
    file = await _add(client, tmp_path / "note.txt", b"One line")
    _, _, read = await opened(client, [file["id"]])
    failed, message = await read(file_id=file["id"], page=2)
    assert failed and "page" in message.lower() and "not attached" not in message


# -- какие файлы есть у чата --------------------------------------------------------------------
async def test_the_agent_can_ask_which_files_the_chat_has(client: Any, tmp_path: Path) -> None:  # noqa: F811
    first = await _add(client, tmp_path / "Смета.txt", "Итого 100".encode())
    second = await _add(client, tmp_path / "plan.txt", b"Plan")
    stranger = await _add(client, tmp_path / "secret-other.txt", b"Not in this chat")
    _, _, read = await opened(client, [first["id"], second["id"]])
    listed = data(await read())
    assert [(item["file_id"], item["name"]) for item in listed["files"]] == [
        (first["id"], "Смета.txt"), (second["id"], "plan.txt")]
    failed, message = await read(file_id=stranger["id"])
    assert failed and "not attached" in message
    assert first["id"] in message and "Смета.txt" in message and "secret-other" not in message


async def test_files_do_not_cross_a_continuation_without_history(client: Any, tmp_path: Path) -> None:  # noqa: F811
    file = await _add(client, tmp_path / "data.txt", b"line of data")
    fields, _, _ = await opened(client, [file["id"]])
    parent = (await client.get(f"{CONTROL}/bindings/{fields['chat_id']}", headers=MAIN)).json()
    child = {**_tuple("chat-child", "thread-child"), "provider_id": "codex"}
    bound = await _control(client, "bind", {
        **child, "scope": {"kind": "all"}, "continuation": True, "include_history": False,
        "parent_chat_id": fields["chat_id"], "expected_parent_scope_revision": parent["scope_revision"]})
    assert bound.status_code == 200, bound.text
    _, _, read = await opened(client, [], child, "second", bind=False)
    assert (await read(file_id=file["id"]))[0]
    assert data(await read())["files"] == []


# -- поиск внутри файла -------------------------------------------------------------------------
async def test_find_gives_whole_lines_with_their_place(client: Any, tmp_path: Path) -> None:  # noqa: F811
    table = await _add(client, tmp_path / "Отчёт.xlsx", _xlsx())
    pages = await _add(
        client, tmp_path / "paper.pdf", pdf("Nothing here.", "The baseline was forty one points.")
    )
    _, _, read = await opened(client, [table["id"], pages["id"]])
    [found] = data(await read(file_id=table["id"], find="казань"))["matches"]
    assert found["text"] == "4\tКазань\t\t41.5"
    assert "Продажи" in found["place"] and "Город" in found["header"]
    out = data(await read(file_id=pages["id"], find="baseline"))
    assert out["total"] == 1 and out["matches"][0]["place"] == "Page 2"
    assert out["next_offset"] is None


async def test_find_covers_every_line_once(client: Any, tmp_path: Path) -> None:  # noqa: F811
    rows = [f"{number};Иванов;Казань;{number * 7}" for number in range(3000)]
    file = await _add(client, tmp_path / "t.csv", "\n".join(rows).encode())
    _, _, read = await opened(client, [file["id"]])
    seen: list[str] = []
    offset, calls = 0, 0
    while offset is not None:
        out = data(await read(file_id=file["id"], find="Казань", offset=offset))
        assert out["total"] == 3000
        seen += [line for match in out["matches"] for line in match["text"].split("\n")]
        offset, calls = out["next_offset"], calls + 1
        assert calls <= 12, "поиск дороже сплошного чтения"
    assert seen == rows


@pytest.mark.parametrize("text,find", [
    ("Оплатить счёт до мая", "счет"), ("Оплатить счет до мая", "СЧЁТ"),
    ("срок действия\n   договора истёк", "действия договора"), ("срок\u00a0действия", "срок действия"),
])
async def test_find_is_not_stopped_by_yo_or_a_line_break(client: Any, tmp_path: Path, text: str,  # noqa: F811
                                                         find: str) -> None:
    before = "Первая строка.\nВторая ёмкая строка.\n"
    file = await _add(client, tmp_path / "n.txt", (before + text + "\nПоследняя.").encode())
    _, _, read = await opened(client, [file["id"]])
    [match] = data(await read(file_id=file["id"], find=find))["matches"]
    assert text in match["text"]
    again = data(await read(file_id=file["id"], offset=match["offset"]))
    assert again["text"].startswith(match["text"]), "смещение не относится к исходному тексту"


async def test_find_in_one_very_long_line_stays_small(client: Any, tmp_path: Path) -> None:  # noqa: F811
    file = await _add(client, tmp_path / "one.json", ("x" * 40_000 + " needle " + "y" * 40_000).encode())
    _, _, read = await opened(client, [file["id"]])
    [match] = data(await read(file_id=file["id"], find="needle"))["matches"]
    assert "needle" in match["text"] and len(match["text"]) < 3000


# -- картинки сверх предела ---------------------------------------------------------------------
async def test_pictures_over_the_limit_are_named(client: Any, tmp_path: Path) -> None:  # noqa: F811
    ids = [(await _add(client, tmp_path / f"shot-{n}.png", make_png(40, 30 + n)))["id"] for n in range(22)]
    body = {"text": "Сравни", "attachments": ids}
    fields = _tuple()
    await _binding(client, fields, {"kind": "all"})
    shown = await _control(client, "preview", {"input": body, "chat_id": fields["chat_id"]})
    assert shown.json()["pictures_over_limit"] == 2
    sent = (await _control(client, "compose", {**fields, "request_id": "many", "input": body})).json()
    assert len(sent["pictures"]) == 20
    listed, _, missing = sent["text"].partition("not attached")
    assert missing and "shot-20.png" in missing and "shot-21.png" in missing
    assert "21. " not in listed


# -- форматы ------------------------------------------------------------------------------------
@pytest.mark.parametrize("text,encoding", [
    ("René;Orléans;déjà vu", "cp1252"), ("Größe 5 µm, Straße", "cp1252"), ("El niño vivió aquí", "cp1252"),
    ("Договор №5 — «Ромашка»", "cp1251"), ("Report for Казань, 2026", "cp1251"), ("Привет", "cp1251"),
    ("Їжак і ґава", "cp1251"), ("naïve café", "utf-8"),
])
def test_the_old_encodings_are_told_apart(text: str, encoding: str) -> None:
    assert decode_text_file(text.encode(encoding)) == text


def keynote() -> bytes:
    out = io.BytesIO()
    with zipfile.ZipFile(out, "w") as deck:
        deck.writestr("Index/Document.iwa", b"iwa")
    return out.getvalue()


def test_a_keynote_file_is_read_like_in_materials(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    def export(command: list[str], **_: Any) -> Any:
        Path(command[-2]).write_bytes(pdf("Slide about entropy."))
        return type("Done", (), {"stdout": b"", "returncode": 0})()

    monkeypatch.setattr(presentation.sys, "platform", "darwin")
    monkeypatch.setattr(presentation.Path, "is_dir", lambda self: True)
    monkeypatch.setattr(presentation.subprocess, "run", export)
    store = ChatFiles(tmp_path / "d")
    assert "Slide about entropy." in store.text(store.add_bytes(keynote(), "Deck.key"))


def test_a_picture_without_an_extension_is_a_picture(tmp_path: Path) -> None:
    store = ChatFiles(tmp_path / "d")
    file = store.add_bytes(make_png(40, 30), "Снимок")
    assert file.kind == "picture" and len(file.pictures) == 1
    assert store.add_bytes(b"Just words", "README").kind == "document"


def test_markup_files_give_their_visible_text(tmp_path: Path) -> None:
    store = ChatFiles(tmp_path / "d")
    page = ("<html><head><style>p{color:red}</style><script>track()</script></head><body><h1>Отчёт</h1>"
            "<p>Видимый&nbsp;абзац.</p><p style='display:none'>Спрятано</p></body></html>")
    shown = store.text(store.add_bytes(page.encode(), "page.html"))
    assert "Отчёт" in shown and "абзац." in shown
    assert not any(word in shown for word in ("<p", "color", "track", "Спрятано"))
    rtf = (rb"{\rtf1\ansi\ansicpg1251{\fonttbl{\f0 Arial;}}{\*\generator Word;}\f0 \'cf\'f0\'e8\'e2\'e5\'f2, "
           rb"\b world\b0 .\par Second \u1055?\u1088?.}")
    shown = store.text(store.add_bytes(rtf, "letter.rtf"))
    assert "Привет, world" in shown and "Second Пр" in shown and "\n" in shown
    assert not any(word in shown for word in ("rtf1", "Arial", "generator", "\\"))
    book = ('<?xml version="1.0" encoding="windows-1251"?><FictionBook xmlns="http://www.gribuser.ru/xml/fictionbook/2.0">'
            "<description><title-info><book-title>Книга</book-title></title-info></description>"
            "<body><section><p>Первая фраза.</p><p>Вторая фраза.</p></section></body>"
            "<binary id='c'>QUJDREVGR0g=</binary></FictionBook>").encode("cp1251")
    shown = store.text(store.add_bytes(book, "book.fb2"))
    assert "Первая фраза." in shown and "Вторая фраза." in shown and "<p" not in shown and "QUJD" not in shown


def changed(source: bytes, part: str, old: bytes, new: bytes) -> bytes:
    out = io.BytesIO()
    with zipfile.ZipFile(io.BytesIO(source)) as before, zipfile.ZipFile(out, "w") as after:
        for name in before.namelist():
            body = before.read(name)
            if name == part:
                assert old in body
                body = body.replace(old, new)
            after.writestr(name, body)
    return out.getvalue()


def test_a_sheet_warns_about_dates_and_hidden_sheets(tmp_path: Path) -> None:
    store = ChatFiles(tmp_path / "d")
    shown = store.text(store.add_bytes(_xlsx(), "a.xlsx"))
    label = shown.split("\n", 1)[0].lower()
    assert "date" in label and "serial" in label and "hidden" not in label
    for state in (b"hidden", b"veryHidden"):
        book = changed(_xlsx(), "xl/workbook.xml", b'sheetId="1"', b'sheetId="1" state="' + state + b'"')
        assert (
            "hidden" in store.text(store.add_bytes(book, state.decode() + ".xlsx")).split("\n", 1)[0].lower()
        )


def test_a_hidden_slide_is_marked(tmp_path: Path) -> None:
    links = "http://schemas.openxmlformats.org/package/2006/relationships"
    office = "http://schemas.openxmlformats.org/officeDocument/2006/relationships"
    main = 'xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"'
    out = io.BytesIO()
    with zipfile.ZipFile(out, "w") as deck:
        deck.writestr(
            "ppt/presentation.xml",
            f'<p:presentation {main} xmlns:r="{office}"><p:sldIdLst>'
            '<p:sldId id="256" r:id="rId1"/><p:sldId id="257" r:id="rId2"/></p:sldIdLst></p:presentation>',
        )
        deck.writestr("ppt/_rels/presentation.xml.rels", f'<Relationships xmlns="{links}">' + "".join(
            f'<Relationship Id="rId{n}" Type="{office}/slide" Target="slides/slide{n}.xml"/>' for n in (1, 2))
            + "</Relationships>")
        for number, show in ((1, ""), (2, ' show="0"')):
            deck.writestr(f"ppt/slides/slide{number}.xml", f"<p:sld {main}{show}><p:cSld><p:spTree><a:p><a:r>"
                          f"<a:t>Slide text {number}</a:t></a:r></a:p></p:spTree></p:cSld></p:sld>")
    store = ChatFiles(tmp_path / "d")
    shown = store.text(store.add_bytes(out.getvalue(), "deck.pptx"))
    first, second = shown.split("Slide text 1")
    assert "hidden" not in first.lower() and "hidden" in second.lower() and "Slide text 2" in second


@pytest.mark.parametrize("name", ["a.xlsx", "a.pptx", "a.docx"])
def test_a_password_is_not_called_damage(tmp_path: Path, name: str) -> None:
    with pytest.raises(SourceRejected, match=r"(?i)password"):
        ChatFiles(tmp_path / "d").add_bytes(b"\xd0\xcf\x11\xe0\xa1\xb1\x1a\xe1" + b"\0" * 2048, name)
