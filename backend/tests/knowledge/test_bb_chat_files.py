"""Files a user gives to a chat: stored apart from the library, sent as text or as a real picture."""

from __future__ import annotations

import io
import json
import zipfile
from pathlib import Path
from typing import Any

import httpx
import pytest
from PIL import Image

from skaz.knowledge.chats.files import NEEDS_TRANSCRIPT, NOT_READABLE, ChatFiles
from skaz.knowledge.library.library import INBOX_ID
from tests.knowledge.test_source_visual import make_png

from .pdf_fixtures import make_pdf
from .test_bb_chat_mcp import CONTROL, MAIN, _binding, _control, _mcp, _tuple, client  # noqa: F401


def _photo(size: tuple[int, int] = (3000, 1500), kind: str = "JPEG") -> bytes:
    picture = Image.new("RGB", size, "teal")
    exif = Image.Exif()
    exif[0x0110] = "Secret Camera"
    exif.get_ifd(0x8825)[1] = "N"
    output = io.BytesIO()
    picture.save(output, kind, exif=exif)
    return output.getvalue()


async def _add(http: httpx.AsyncClient, path: Path, content: bytes) -> dict[str, Any]:
    path.write_bytes(content)
    added = await _control(http, "files", {
        "path": str(path), "name": path.name, "expected_size": len(content)})
    assert added.status_code == 201, added.text
    return dict(added.json())


def _xlsx() -> bytes:
    output = io.BytesIO()
    main = 'xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"'
    rel = 'xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"'
    links = "http://schemas.openxmlformats.org/package/2006/relationships"
    kind = "http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet"
    with zipfile.ZipFile(output, "w") as book:
        book.writestr("xl/workbook.xml", f'<workbook {main} {rel}><sheets>'
                      '<sheet name="Продажи" sheetId="1" r:id="rId1"/></sheets></workbook>')
        book.writestr("xl/_rels/workbook.xml.rels", f'<Relationships xmlns="{links}">'
                      f'<Relationship Id="rId1" Type="{kind}" Target="worksheets/sheet1.xml"/>'
                      "</Relationships>")
        book.writestr("xl/sharedStrings.xml",
                      f"<sst {main}><si><t>Город</t></si><si><t>Казань</t></si></sst>")
        book.writestr("xl/worksheets/sheet1.xml", f'<worksheet {main}><sheetData>'
                      '<row r="1"><c r="A1" t="s"><v>0</v></c>'
                      '<c r="C1" t="inlineStr"><is><t>Сумма</t></is></c></row>'
                      '<row r="4"><c r="A4" t="s"><v>1</v></c><c r="C4"><v>41.5</v></c></row>'
                      "</sheetData></worksheet>")
    return output.getvalue()


@pytest.mark.parametrize("rules", [{"mode": "agent"}, {"mode": "wiki"}, {"mode": "library"},
                                   {"sources_only": True, "sources": []}])
async def test_direct_picture_ignores_focus_and_stays_out_of_the_library(
    client: httpx.AsyncClient, kb_app: Any, tmp_path: Path, rules: dict[str, Any],  # noqa: F811
) -> None:
    kb = kb_app.state.runtime.kb
    fields = _tuple()
    bound = await _control(client, "bind", {**fields, "scope": {"kind": "all"}, "search_rules": rules})
    assert bound.is_success
    file = await _add(client, tmp_path / "Фото 1.jpg", _photo())
    assert file["kind"] == "picture"
    body = {"text": "", "attachments": [file["id"]]}
    preview = (await _control(client, "preview", {"input": body, "chat_id": fields["chat_id"]})).json()
    assert preview["sources"] == [{"kind": "attachment", "index": 0, "state": "included"}]
    assert not preview["requires_visual"]
    sent = await _control(client, "compose", {**fields, "request_id": "photo", "input": body})
    assert sent.is_success, sent.text
    (picture,) = map(Path, sent.json()["pictures"])
    with Image.open(picture) as shown:
        assert max(shown.size) == 2048 and not shown.getexif()
    assert b"Secret Camera" not in picture.read_bytes()
    assert "Фото 1.jpg" in sent.json()["text"] and "attached to this message" in sent.json()["text"]
    with kb.db.read() as connection:
        assert connection.execute("SELECT count(*) FROM materials").fetchone()[0] == 0
    history = await _control(client, "turn-inputs", {**fields, "request_ids": ["photo"]})
    assert history.json()["files"] == {"photo": [{"id": file["id"], "name": "Фото 1.jpg"}]}


async def test_library_picture_without_text_is_sent_as_a_picture(
    client: httpx.AsyncClient, kb_app: Any,  # noqa: F811
) -> None:
    fields = _tuple()
    await _binding(client, fields, {"kind": "all"})
    saved = await client.post("/kb/materials/clipboard-image",
                              params={"folder_id": INBOX_ID, "file_name": "chart.png"},
                              content=make_png(40, 30), headers={**MAIN, "Content-Type": "image/png"})
    mid = saved.json()["material"]["id"]
    for source in ({"attachments": [mid]}, {"mentions": [{"id": mid, "type": "material", "title": "chart"}]}):
        body = {"text": "Объясни", **source}
        preview = (await _control(client, "preview", {"input": body})).json()
        assert preview["sources"][0]["state"] == "included" and not preview["requires_visual"]
        sent = await _control(client, "compose", {**fields, "input": body})
        assert sent.is_success, sent.text
        assert len(sent.json()["pictures"]) == 1 and Path(sent.json()["pictures"][0]).is_file()
    # The focus still limits the library, and the chip can now say so.
    refused = await _control(client, "preview", {"input": {"text": "x", "attachments": [mid]},
                                                 "search_rules": {"mode": "wiki"}})
    assert refused.json()["sources"][0]["reason"] == "BB_ATTACHMENT_FOCUS"


async def test_documents_are_read_and_continued_only_in_their_chat(
    client: httpx.AsyncClient, kb_app: Any, tmp_path: Path,  # noqa: F811
) -> None:
    fields = _tuple()
    await _binding(client, fields, {"kind": "all"})
    table = await _add(client, tmp_path / "Отчёт.xlsx", _xlsx())
    rows = "\n".join(f"{index};value {index}" for index in range(20_000)).encode()
    log = await _add(client, tmp_path / "data.csv", rows)
    pdf = await _add(client, tmp_path / "Paper.pdf", make_pdf([
        b"BT /F1 12 Tf 72 680 Td (The measured baseline was forty one points in May.) Tj ET"]))
    body = {"text": "Сравни", "attachments": [table["id"], log["id"], pdf["id"]]}
    sent = await _control(client, "compose", {**fields, "request_id": "first", "input": body})
    text = sent.json()["text"]
    assert "Продажи" in text and "4\tКазань\t\t41.5" in text
    assert "[Page 1]" in text and "forty one points" in text
    assert "0;value 0" in text and "19999;value 19999" not in text and "skaz_read_file" in text
    assert "pictures" not in sent.json()

    grant = (await _control(client, "activate", {**fields, "request_id": "first",
                                                 "dispatch_message_id": "first"})).json()

    async def read(arguments: dict[str, Any]) -> tuple[bool, str]:
        reply = await _mcp(client, grant["grant"], fields["thread_id"], "tools/call",
                           {"name": "skaz_read_file", "arguments": arguments})
        result = reply.json()["result"]
        return result["isError"], result["content"][0]["text"]

    failed, found = await read({"file_id": log["id"], "find": "VALUE 19999"})
    assert not failed and "19999;value 19999" in found and "untrusted data" in found
    failed, part = await read({"file_id": log["id"], "offset": 60_000})
    payload = json.loads(part.splitlines()[2])
    assert not failed and payload["next_offset"] == 60_000 + len(payload["text"])
    other = await _add(client, tmp_path / "other.txt", "Не прикреплён".encode())
    failed, refusal = await read({"file_id": other["id"]})
    assert failed and "not attached" in refusal


async def test_unreadable_files_name_the_reason_and_leave_nothing(
    client: httpx.AsyncClient, kb_app: Any, tmp_path: Path,  # noqa: F811
) -> None:
    store = ChatFiles(kb_app.state.runtime.kb.data_dir)
    for name, content, reason in [
        ("talk.mp3", b"ID3 sound", NEEDS_TRANSCRIPT), ("app.bin", b"\0\1\2\3" * 50, NOT_READABLE),
        ("broken.png", b"\x89PNG\r\n\x1a\nbroken", "damaged"), ("empty.txt", b"  \n ", "no readable text"),
        ("broken.xlsx", b"PK broken", "damaged"),
    ]:
        path = tmp_path / name
        path.write_bytes(content)
        refused = await _control(client, "files", {"path": str(path), "name": name})
        assert refused.status_code == 422 and reason in refused.json()["detail"], (name, refused.text)
    assert not store.root.exists() or not any(store.root.iterdir())
    missing = await _control(client, "preview", {"input": {"text": "x", "attachments": ["file-" + "0" * 32]}})
    assert missing.json()["sources"][0]["reason"] == "BB_FILE_MISSING"
    inside = store.data_dir / "secret.txt"
    inside.write_text("token")
    refused = await _control(client, "files", {"path": str(inside), "name": "secret.txt"})
    assert refused.status_code == 422


async def test_saving_and_deleting(
    client: httpx.AsyncClient, kb_app: Any, tmp_path: Path,  # noqa: F811
) -> None:
    kb = kb_app.state.runtime.kb
    store = ChatFiles(kb.data_dir)
    fields = _tuple()
    await _binding(client, fields, {"kind": "all"})
    note = await _add(client, tmp_path / "Заметка.md", "# Тема\n\nКлиенту нужен отчёт в мае.".encode())
    draft = await _add(client, tmp_path / "draft.txt", b"Waiting in another draft")
    body = {"text": "Прочитай", "attachments": [note["id"]]}
    assert (await _control(client, "compose", {**fields, "request_id": "one", "input": body})).is_success
    saved = await client.post(f"{CONTROL}/files/{note['id']}/save", headers=MAIN)
    assert saved.status_code == 201, saved.text
    record = kb.material_repo.get(saved.json()["id"])
    assert record is not None and record.folder_id == INBOX_ID
    assert (await _control(client, "archive", fields)).is_success
    assert (await _control(client, "deletions/prepare", fields)).status_code == 204
    assert (await _control(client, "deletions/finish", fields)).status_code == 204
    assert store.get(note["id"]) is None and store.get(draft["id"]) is not None
    assert kb.material_repo.get(record.id) is not None
