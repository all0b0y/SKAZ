# ruff: noqa: B007, B905, C416, C420, E402, E501, F811, F841, RUF059, RUF100, UP012
from __future__ import annotations

import pytest

from tests.knowledge.test_bb_chat_files import _add
from tests.knowledge.test_bb_chat_mcp import CONTROL, MAIN, _binding, _control, _mcp, _tuple, client  # noqa: F401


async def _chat(client, attachments, fields=None, request_id="first", bind=True, text="Read"):
    fields = fields or _tuple()
    if bind:
        await _binding(client, fields, {"kind": "all"})
    sent = await _control(client, "compose", {**fields, "request_id": request_id,
                                              "input": {"text": text, "attachments": attachments}})
    assert sent.is_success, sent.text
    grant = (await _control(client, "activate", {**fields, "request_id": request_id,
                                                 "dispatch_message_id": request_id})).json()

    async def read(arguments):
        reply = await _mcp(client, grant["grant"], fields["thread_id"], "tools/call",
                           {"name": "skaz_read_file", "arguments": arguments})
        result = reply.json()["result"]
        return result["isError"], result["content"][0]["text"]

    return fields, sent.json(), read


@pytest.mark.parametrize("name,line", [
    ("chinese.txt", "会议记录：讨论了设备交付的期限。\n"),
    ("kazakh_caps.txt", "ЖАУАПКЕРШІЛІГІШЕКТЕУЛІСЕРІКТЕСТІК"),
    ("quotes_ru.txt", "«Да» — «нет» — «Ещё» — «Вот»…\n"),
    ("prose_ru.txt", "Протокол совещания: обсудили сроки поставки оборудования. "),
])
async def test_second_part_of_a_long_file(client, kb_app, tmp_path, name, line):  # noqa: F811
    file = await _add(client, tmp_path / name, (line * (90_000 // len(line))).encode())
    _, _, read = await _chat(client, [file["id"]])
    failed, out = await read({"file_id": file["id"], "offset": 60_000})
    assert not failed
