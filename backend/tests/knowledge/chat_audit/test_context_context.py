# ruff: noqa: B007, B905, C416, C420, E402, E501, F811, F841, RUF059, RUF100, UP012
"""Local checks of the SKAZ packets. No bb process or model is started."""
import json
import re
from collections import Counter
from time import perf_counter
from typing import Any, NotRequired, TypedDict

import pytest
from fastapi import FastAPI
from httpx import AsyncClient

from skaz.knowledge.chats.answer_language import KEY as LANGUAGE_KEY
from skaz.knowledge.chats.history import SETTING as HISTORY_KEY
from skaz.knowledge.markdown.source import FragmentInput
from skaz.knowledge.service import KnowledgeService
from skaz.knowledge.store.records import MaterialRecord
from tests.knowledge.chat_support import seed_library
from tests.knowledge.test_bb_chat_mcp import MAIN, _binding, _control, _mcp, _tuple, client  # noqa: F401
from tests.knowledge.test_bb_turn_receipts import _packet_hash


class Grant(TypedDict):
    grant: str
    dispatch_key: str
    instructions: str


class Packet(TypedDict):
    text: str
    question: NotRequired[str]
    evidence: NotRequired[object]


def packed(value: object) -> str:
    return json.dumps(value, ensure_ascii=False, separators=(",", ":"))


def prefix(a: str | bytes, b: str | bytes) -> int:
    return next((index for index, (x, y) in enumerate(zip(a, b)) if x != y), min(len(a), len(b)))


def byte_stats(before: str, after: str) -> tuple[int, int, int, int]:
    return (prefix(before, after), prefix(before.encode(), after.encode()),
            len(after) - prefix(before, after), len(after.encode()) - prefix(before.encode(), after.encode()))


async def activate(client: AsyncClient, fields: dict[str, str], key: str = "grant") -> Grant:
    response = await _control(client, "activate", {**fields, "request_id": key})
    assert response.is_success, response.json()
    grant: Grant = response.json()
    return grant


async def packet(client: AsyncClient, fields: dict[str, str], key: str, question: str,
                 **context: object) -> Packet:
    response = await _control(client, "compose", {
        **fields, "request_id": key, "input": {"text": question, **context}, "defer_profile": True,
    })
    assert response.is_success, response.json()
    prepared: Packet = response.json()
    return prepared


async def profile(client: AsyncClient, fields: dict[str, str], key: str) -> str:
    response = await _control(client, "check-dispatch", {**fields, "request_id": key, "release_profile": True})
    assert response.is_success, response.json()
    text: str = response.json()["text"]
    return text


async def complete(client: AsyncClient, fields: dict[str, str], grant: Grant, key: str, check: str,
                   reply: str, *, question: str, prepared: Packet) -> None:
    sent = await client.post(f"/kb/mcp/bb/{fields['thread_id']}/dispatch/{key}", headers={
        "Authorization": "Bearer " + grant["grant"], "X-SKAZ-Dispatch-Key": grant["dispatch_key"],
        "X-SKAZ-Profile-Hash": _packet_hash(key, prepared.get("question", question), check, prepared["text"]),
    })
    assert sent.status_code == 204, sent.json()
    done = await _control(client, "complete-turn", {
        **fields, "request_id": key, "answer_id": f"answer-{key}", "text": reply,
    })
    assert done.status_code == 204, done.json()


async def tools(client: AsyncClient, fields: dict[str, str], grant: Grant) -> list[dict[str, Any]]:
    response = await _mcp(client, grant["grant"], fields["thread_id"], "tools/list")
    assert response.is_success, response.status_code
    catalog: list[dict[str, Any]] = response.json()["result"]["tools"]
    return catalog


def blocks(text: str) -> dict[str, str]:
    return dict(re.findall(r'<untrusted-data label="([^"]+)">\n([\s\S]*?)\n</untrusted-data>', text))


async def test_scope_and_language_without_an_answer_language_collision(client: AsyncClient, kb_app: FastAPI) -> None:
    kb = kb_app.state.runtime.kb
    lib = seed_library(kb)
    fields = _tuple()
    await _binding(client, fields, {"kind": "all"})
    kb.settings.set(LANGUAGE_KEY, "en")
    case = await packet(client, fields, "same-page", "Объясни абзац", context={"open_page_id": lib.concept},
                        mentions=[{"id": lib.concept, "type": "page", "title": "Энтропия"}])
    assert "chosen English" in case["text"]
    counts = Counter(part for part in case["text"].splitlines() if "[c-e1" in part)
    assert sum(counts.values()) == 1, "One open page explicitly mentioned by @ needs a single packet."


async def test_setup_does_not_include_implicit_recording(client: AsyncClient, kb_app: FastAPI) -> None:
    lib = seed_library(kb_app.state.runtime.kb)
    fields = _tuple()
    await _binding(client, fields, {"kind": "session", "material_id": lib.lecture})
    case = await packet(client, fields, "setup", "Установи скилл с https://example.invalid/skill")
    assert "SETUP MODE is on" in case["text"]
    markers = {label: len(text) for label, text in blocks(case["text"]).items()}
    assert "Энтропия — мера беспорядка системы" not in case["text"]


async def test_history_setting_and_tool_catalog_agree_on_live_grant(client: AsyncClient, kb_app: FastAPI) -> None:
    kb = kb_app.state.runtime.kb
    fields = _tuple()
    kb.settings.set(HISTORY_KEY, False)
    await _binding(client, fields, {"kind": "all"})
    grant = await activate(client, fields)
    assert "skaz_chat_history" not in grant["instructions"]
    assert "skaz_chat_history" not in {item["name"] for item in await tools(client, fields, grant)}
    kb.settings.set(HISTORY_KEY, True)
    active = await activate(client, fields)
    names = {item["name"] for item in await tools(client, fields, active)}
    assert "skaz_chat_history" in active["instructions"] and "skaz_chat_history" in names


async def test_large_idle_library_does_not_load_every_recording(
    client: AsyncClient, kb_app: FastAPI, monkeypatch: pytest.MonkeyPatch,
) -> None:
    kb: KnowledgeService = kb_app.state.runtime.kb
    fields = _tuple()
    await _binding(client, fields, {"kind": "all"})
    folder = kb.create_folder("Synthetic past recordings")
    # All recordings present in the user's catalogue, only one writing now.
    for i in range(240):
        kb.create_material(folder.id, f"Past {i}", "recording", [FragmentInput("A closed test recording.")], status="ready")
    kb.create_material(folder.id, "Currently live", "recording", [FragmentInput("A live test recording.")], status="recording")
    original = kb.material_repo.list_all
    scans: list[tuple[int, float]] = []

    def observed(**filters: str | None) -> list[MaterialRecord]:
        start = perf_counter()
        rows = original(**filters)
        if filters.get("kind") == "recording":
            scans.append((len(rows), round((perf_counter() - start) * 1000, 2)))
        return rows

    monkeypatch.setattr(kb.material_repo, "list_all", observed)
    data = {"text": "Hi"}
    for i in range(3):
        pre = await _control(client, "preview", {"chat_id": fields["chat_id"], "input": data})
        assert pre.is_success
        sent = await packet(client, fields, f"scan-{i}", data["text"])
        assert "Currently live" in sent["text"] and "Past 239" not in sent["text"]
    assert sum(rows for rows, _ in scans) <= 6
