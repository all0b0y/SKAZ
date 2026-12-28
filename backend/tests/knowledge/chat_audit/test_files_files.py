# ruff: noqa: B007, B905, C416, C420, E402, E501, F811, F841, RUF059, RUF100, UP012
"""Audit probes, block `files`. Each test states the expected behaviour; a failure is a finding."""
from __future__ import annotations

import io
import json
import sqlite3
import zipfile
from collections.abc import Awaitable, Callable
from pathlib import Path
from typing import Any
from unittest.mock import Mock

import httpx
import pytest
from fastapi import FastAPI

from skaz.knowledge.chats.files import ChatFiles
from skaz.knowledge.mcp import bb_files
from skaz.knowledge.store.schema import apply_schemas, bb_chat_bindings
from tests.knowledge.pdf_fixtures import make_pdf
from tests.knowledge.test_bb_chat_files import _add, _xlsx
from tests.knowledge.test_bb_chat_mcp import CONTROL, MAIN, _binding, _control, _mcp, _tuple, client  # noqa: F401
from tests.knowledge.test_source_visual import make_png

TEXT_PDF = b"BT /F1 12 Tf 72 680 Td (Page one says the contract is short.) Tj ET"
ReadFile = Callable[[dict[str, Any]], Awaitable[tuple[bool, str]]]


def test_v9_approvals_preserve_text_without_implicitly_granting_files(tmp_path: Path) -> None:
    db = sqlite3.connect(tmp_path / "previous.sqlite")
    try:
        db.executescript("""
            CREATE TABLE schema_versions(name TEXT PRIMARY KEY, version INTEGER);
            INSERT INTO schema_versions VALUES ('bb_chat_bindings', 9);
            CREATE TABLE bb_chat_continuations(chat_id TEXT, parent_chat_id TEXT, include_history INTEGER);
            INSERT INTO bb_chat_continuations VALUES ('child','parent',1);
        """)
        apply_schemas(db, (bb_chat_bindings,))
        assert db.execute("SELECT * FROM bb_chat_continuations").fetchall() == [('child', 'parent', 1, '[]')]
    finally:
        db.close()


async def _chat(client: httpx.AsyncClient, attachments: list[str], fields: dict[str, str] | None = None,
                request_id: str = "first", bind: bool = True,
                text: str = "Read") -> tuple[dict[str, str], dict[str, Any], ReadFile]:
    fields = fields or _tuple()
    if bind:
        await _binding(client, fields, {"kind": "all"})
    sent = await _control(client, "compose", {**fields, "request_id": request_id,
                                              "input": {"text": text, "attachments": attachments}})
    assert sent.is_success, sent.text
    grant = (await _control(client, "activate", {**fields, "request_id": request_id,
                                                 "dispatch_message_id": request_id})).json()

    async def read(arguments: dict[str, Any]) -> tuple[bool, str]:
        reply = await _mcp(client, grant["grant"], fields["thread_id"], "tools/call",
                           {"name": "skaz_read_file", "arguments": arguments})
        result = reply.json()["result"]
        return result["isError"], result["content"][0]["text"]

    return fields, sent.json(), read


async def test_file_is_readable_after_agent_switch(client: httpx.AsyncClient, kb_app: FastAPI, tmp_path: Path) -> None:
    file = await _add(client, tmp_path / "data.txt", ("line of data\n" * 8000).encode())
    fields, _, _ = await _chat(client, [file["id"]])
    parent = (await client.get(f"{CONTROL}/bindings/{fields['chat_id']}", headers=MAIN)).json()
    child = {**_tuple("chat-child", "thread-child"), "provider_id": "codex"}
    bound = await _control(client, "bind", {
        **child, "scope": {"kind": "all"}, "continuation": True, "include_history": True,
        "shared_files": [file["id"]],
        "parent_chat_id": fields["chat_id"], "expected_parent_scope_revision": parent["scope_revision"]})
    assert bound.status_code == 200, bound.text
    _, sent, read = await _chat(client, [], child, "second", bind=False, text="Continue with that file")
    failed, out = await read({"file_id": file["id"], "offset": 60_000})
    assert not failed, out


async def test_history_requires_per_file_consent_at_every_transition(client: httpx.AsyncClient, tmp_path: Path) -> None:
    first = await _add(client, tmp_path / "one.txt", b"First file")
    other = await _add(client, tmp_path / "two.txt", b"Second file")
    fields, _, _ = await _chat(client, [first["id"], other["id"]])

    async def extend(parent: dict[str, str], child: dict[str, str], **consent: object) -> httpx.Response:
        response = await client.get(f"{CONTROL}/bindings/{parent['chat_id']}", headers=MAIN)
        return await _control(client, "bind", {
            **child, "scope": {"kind": "all"}, "continuation": True,
            "parent_chat_id": parent["chat_id"], "expected_parent_scope_revision": response.json()["scope_revision"],
            **consent,
        })

    second = {**_tuple("second", "thread-second"), "provider_id": "codex"}
    files = [first["id"]]
    assert not (await extend(fields, second, include_history=False, shared_files=files)).is_success
    assert not (await extend(fields, second, include_history=True, shared_files=["file-" + "0" * 32])).is_success
    assert (await extend(fields, second, include_history=True, shared_files=files)).is_success
    saved = (await client.get(f"{CONTROL}/bindings/second", headers=MAIN)).json()
    assert saved["shared_files"] == files
    assert not (await extend(fields, second, include_history=True, shared_files=[other["id"]])).is_success
    _, _, read = await _chat(client, [], second, "followup", bind=False)
    assert not (await read({"file_id": first["id"]}))[0]
    assert (await read({"file_id": other["id"]}))[0]
    third = _tuple("third", "thread-third")
    assert not (await extend(second, third, include_history=True, shared_files=[other["id"]])).is_success
    assert (await extend(second, third, include_history=True)).is_success
    _, _, read = await _chat(client, [], third, "last", bind=False)
    assert (await read({"file_id": first["id"]}))[0]


def _image_page_pdf() -> bytes:
    from PIL import Image
    from pypdf import PdfReader, PdfWriter

    scan = io.BytesIO()
    Image.new("RGB", (600, 800), "gray").save(scan, "PDF")
    writer = PdfWriter()
    writer.append(PdfReader(io.BytesIO(make_pdf([TEXT_PDF]))))
    writer.append(PdfReader(io.BytesIO(scan.getvalue())))
    out = io.BytesIO()
    writer.write(out)
    return out.getvalue()


async def test_mixed_scan_pdf_names_unread_pages(client: httpx.AsyncClient, kb_app: FastAPI, tmp_path: Path) -> None:
    file = await _add(client, tmp_path / "contract.pdf", _image_page_pdf())
    _, sent, read = await _chat(client, [file["id"]])
    assert sent.get("pictures") or "scan" in sent["text"].lower() or "[Page 2]" in sent["text"]


async def test_long_scan_says_pages_are_missing(client: httpx.AsyncClient, kb_app: FastAPI, tmp_path: Path,
                                             monkeypatch: pytest.MonkeyPatch) -> None:
    from PIL import Image

    from skaz.knowledge.sources import document_card

    monkeypatch.setattr(document_card, "recognize_image", Mock(return_value="word " * 20))
    pages = [Image.new("RGB", (600, 800), "white") for _ in range(30)]
    out = io.BytesIO()
    pages[0].save(out, "PDF", save_all=True, append_images=pages[1:])
    file = await _add(client, tmp_path / "scan30.pdf", out.getvalue())
    _, sent, read = await _chat(client, [file["id"]])
    failed, text = await read({"file_id": file["id"]})
    payload = json.loads(text.splitlines()[2])
    await read({"file_id": file["id"], "find": "word"})
    await read({"file_id": file["id"], "offset": 100})
    assert "first 10" in text or "30" in payload.get("note", ""), payload.get("note")


async def test_ocr_is_not_repeated(client: httpx.AsyncClient, kb_app: FastAPI, tmp_path: Path,
                                 monkeypatch: pytest.MonkeyPatch) -> None:
    from skaz.knowledge.sources import document_card

    recognize = Mock(return_value="word " * 20)
    monkeypatch.setattr(document_card, "recognize_image", recognize)
    file = await _add(client, tmp_path / "p.png", make_png(40, 30))
    _, _, read = await _chat(client, [file["id"]])
    await read({"file_id": file["id"]})
    await read({"file_id": file["id"], "find": "word"})
    recognize.assert_called_once()


async def test_picture_list_matches_pictures_sent(client: httpx.AsyncClient, kb_app: FastAPI, tmp_path: Path) -> None:
    from PIL import Image

    ids = []
    for n, color in enumerate(("white", "black")):
        pages = [Image.new("RGB", (60, 80), color) for _ in range(10)]
        out = io.BytesIO()
        pages[0].save(out, "PDF", save_all=True, append_images=pages[1:])
        ids.append((await _add(client, tmp_path / f"s{n}.pdf", out.getvalue()))["id"])
    saved = await client.post("/kb/materials/clipboard-image",
                              params={"folder_id": "inbox", "file_name": "chart.png"},
                              content=make_png(40, 30), headers={**MAIN, "Content-Type": "image/png"})
    if saved.status_code >= 300:
        from skaz.knowledge.library.library import INBOX_ID
        saved = await client.post("/kb/materials/clipboard-image",
                                  params={"folder_id": INBOX_ID, "file_name": "chart.png"},
                                  content=make_png(40, 30), headers={**MAIN, "Content-Type": "image/png"})
    mid = saved.json()["material"]["id"]
    _, sent, _ = await _chat(client, [*ids, mid])
    listed = sent["text"].split("Pictures attached to this message, in order:")[1].split("</untrusted-data>")[0]
    named = [line for line in listed.splitlines() if line[:1].isdigit()]
    assert len(named) == len(sent["pictures"])


async def test_formula_without_cached_value_is_not_silently_blank(client: httpx.AsyncClient, kb_app: FastAPI,
                                                                 tmp_path: Path) -> None:
    source = io.BytesIO(_xlsx())
    out = io.BytesIO()
    with zipfile.ZipFile(source) as old, zipfile.ZipFile(out, "w") as new:
        for item in old.namelist():
            data = old.read(item)
            if item.endswith("sheet1.xml"):
                data = data.replace(b"<v>41.5</v>", "<f>SUM(D1:D3)</f>".encode())
            new.writestr(item, data)
    store = ChatFiles(tmp_path / "d")
    file = store.add_bytes(out.getvalue(), "f.xlsx")
    assert "SUM" in store.text(file) or "formula" in store.text(file).lower()


async def test_find_overlap(tmp_path: Path) -> None:
    store = ChatFiles(tmp_path)
    rows = "\n".join(f"{i};Иванов Иван;Казань;{i * 7}" for i in range(5000))
    file = store.add_bytes(rows.encode(), "t.csv")
    result = bb_files.read_part(store, file, bb_files.ReadFileArgs(file_id=file.id, find="Казань"))
    got = sum(len(m["text"]) for m in result["matches"])
    covered = result["next_offset"]
    calls, offset = 1, result["next_offset"]
    while offset is not None:
        offset = bb_files.read_part(store, file, bb_files.ReadFileArgs(
            file_id=file.id, find="Казань", offset=offset))["next_offset"]
        calls += 1
    assert got < 2 * covered
