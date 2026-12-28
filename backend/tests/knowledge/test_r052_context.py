"""r052: count the text actually returned to a chat agent, without retaining the text."""
from __future__ import annotations

import asyncio
import json
from collections import Counter
from collections.abc import AsyncIterator
from dataclasses import replace
from typing import Any

import httpx
import pytest

from skaz.knowledge.agents.context_parts import ContextKind, record_context
from skaz.knowledge.agents.engine import Failed, SessionSupport
from skaz.knowledge.agents.fake import Gate
from skaz.knowledge.agents.tools import ToolContext
from skaz.knowledge.chats.context import CONTEXT_CHARS, REPLY_CHECK, ContextBuilder
from skaz.knowledge.mcp.bb_research import Preparation
from skaz.knowledge.research.collect import Evidence, Passage
from skaz.knowledge.research.intent import plan
from skaz.knowledge.research.tables import survey
from tests.knowledge.chat_support import Agents, connect, finished, text
from tests.knowledge.chat_support import install as install_agents
from tests.knowledge.ingest_support import settle
from tests.knowledge.test_bb_chat_mcp import _binding, _control, _mcp, _read, _tuple
from tests.knowledge.test_bb_turn_receipts import _packet_hash
from tests.knowledge.test_chats_api import Env

PROMPT_SUFFIX = f"\n\n{REPLY_CHECK}\n\nThe user's message:\n"


def data_size(prompt: str, marker: str) -> int:
    start = prompt.index(marker)
    end = "</untrusted-data>"
    return prompt.index(end, start) + len(end) - start


@pytest.fixture
async def env(kb_app: Any, kb_client: httpx.AsyncClient) -> AsyncIterator[Env]:
    runtime = kb_app.state.runtime
    agents = Agents()
    install_agents(runtime, agents)
    library = await connect(kb_client, runtime)
    yield Env(kb_client, runtime, runtime.kb_chats, agents, library)
    await runtime.kb_chats.close()


async def counts(env: Env, chat_id: str) -> dict[str, int]:
    response = await env.client.get(f"/kb/chats/{chat_id}/context-parts")
    assert response.status_code == 200, response.text
    rows = response.json()["parts"]
    assert all(set(row) == {"kind", "characters"} and row["characters"] > 0 for row in rows)
    assert len(rows) == len({row["kind"] for row in rows})
    return {row["kind"]: row["characters"] for row in rows}


async def test_legacy_instructions_once_per_live_session_and_no_user_text(env: Env) -> None:
    engine = env.agents.engines["codex"]
    engine.session_support = SessionSupport(live=True, revert=True)
    chat = (await env.chat())["id"]
    assert await counts(env, chat) == {}
    assert (await env.answered(chat, "Do not store the prompt 🐳"))["state"] == "done"
    first = engine.turns[0]
    recording, question = first.messages[-1].content.split(PROMPT_SUFFIX)
    assert recording.startswith("<recording_status>") and question == "Do not store the prompt 🐳"
    assert await counts(env, chat) == {
        "skills": len(first.instructions) + len(PROMPT_SUFFIX), "materials": len(recording),
    }
    assert (await env.answered(chat, "Another question."))["state"] == "done"
    assert engine.turns[-1].session and engine.turns[-1].session.mode == "continue"
    assert await counts(env, chat) == {
        "skills": len(first.instructions) + 2 * len(PROMPT_SUFFIX), "materials": 2 * len(recording),
    }

    engine.session_support = SessionSupport()
    env.agents.scripts["codex"] = lambda _: [Failed("", "other", "Could not start.")]
    other = (await env.chat())["id"]
    await env.answered(other, "Not accepted by the engine.")
    assert await counts(env, other) == {}


async def test_only_delivered_page_after_clipping_and_no_chat_or_quote_text(
    env: Env, monkeypatch: pytest.MonkeyPatch,
) -> None:
    other = (await env.chat())["id"]
    await env.answered(other, "A past question")
    chat = (await env.chat())["id"]
    await env.answered(chat, "Compare", mentions=[{"type": "chat", "id": other, "title": "A chat"}],
                       quotes=[{"source": "material", "id": env.library.lecture, "seg": 2,
                                "text": "Второе начало термодинамики"}])
    turn = env.agents.engines["codex"].turns[-1]
    prompt = turn.messages[-1].content
    assert "A past question" in prompt and "Второе начало термодинамики" in prompt
    assert await counts(env, chat) == {
        "materials": data_size(prompt, "<recording_status>"),
        "skills": len(turn.instructions) + len(PROMPT_SUFFIX),
    }
    monkeypatch.setattr(ContextBuilder, "_page", lambda *_: "长文" * CONTEXT_CHARS)
    opened = (await env.chat())["id"]
    await env.answered(opened, "Read", context={"open_page_id": env.library.concept})
    turn = env.agents.engines["codex"].turns[-1]
    prompt = turn.messages[-1].content
    assert "…[context cut: too long]" in prompt
    assert await counts(env, opened) == {
        "materials": data_size(prompt, "<recording_status>"),
        "wiki": data_size(prompt, "\n\nThe user has this wiki page open next to the chat:"),
        "skills": len(turn.instructions) + len(PROMPT_SUFFIX),
    }


async def test_legacy_dynamic_tools_measure_final_unicode_results_in_their_chat(
    env: Env, monkeypatch: pytest.MonkeyPatch,
) -> None:
    chat = (await env.chat())["id"]
    other = (await env.chat())["id"]
    gate = asyncio.Event()
    env.agents.scripts["codex"] = lambda _: [Gate(gate), *text("Done.")]
    await env.ask(chat, "Read this library and the web.")
    engine = env.agents.engines["codex"]
    await settle(lambda: bool(engine.turns))
    turn = engine.turns[0]
    ctx = ToolContext(turn.run_id, "codex")
    tools = env.chats.tools
    try:
        materials = await asyncio.gather(*(
            tools.call("skaz_get_fragment", {"material_id": env.library.lecture, "seg": i}, ctx)
            for i in (1, 2, 3)
        ))
        assert all(not item.is_error for item in materials)
        assert len(materials[0].text) < len(materials[0].text.encode())
        wiki = await tools.call("skaz_read_page", {"page_id": env.library.concept}, ctx)
        assert not wiki.is_error
        assert (await tools.call("skaz_read_page", {}, ctx)).is_error
        # A successful background run over the same tools is not a chat turn.
        await tools.call("skaz_wiki_index", {}, ToolContext("background"))

        async def external(_ctx: ToolContext | None, _args: Any) -> dict[str, Any]:
            return {"status": "ok", "text": "Private external result 🔎"}

        web = skill = 0
        for name in ("skaz_web_search", "skaz_web_read", "skaz_science_search", "skaz_skill_read"):
            tool = tools.get(name)
            assert tool is not None
            monkeypatch.setitem(tools._tools, name, replace(tool, run=external))
            args = {"url": "https://example.org"} if name == "skaz_web_read" else {"query": "entropy"}
            result = await tools.call(name, {} if name == "skaz_skill_read" else args, ctx)
            assert not result.is_error and "Private external result" in result.text
            if name != "skaz_skill_read":
                web += len(result.text)
            else:
                skill = len(result.text)
    finally:
        gate.set()
        await finished(env.chats)
    assert await counts(env, chat) == {
        "materials": (sum(len(item.text) for item in materials)
                      + data_size(turn.messages[-1].content, "<recording_status>")),
        "wiki": len(wiki.text), "web": web, "skills": len(turn.instructions) + len(PROMPT_SUFFIX) + skill,
    }
    assert await counts(env, other) == {}
    with env.runtime.kb.db.read() as connection:
        columns = connection.execute("PRAGMA table_info(chat_context_parts)").fetchall()
        assert [row["name"] for row in columns] == ["chat_id", "kind", "characters", "updated_at"]
    assert (await env.client.delete(f"/kb/chats/{chat}")).status_code == 204
    record_context(env.runtime.kb.db, chat, {"wiki": 42})
    assert (await env.client.get(f"/kb/chats/{chat}/context-parts")).status_code == 404
    with env.runtime.kb.db.read() as connection:
        assert connection.execute("SELECT * FROM chat_context_parts").fetchall() == []


@pytest.mark.parametrize("scoped", [False, True])
async def test_bb_counts_dispatched_instructions_not_queued_turns_or_grant_retries(
    env: Env, scoped: bool,
) -> None:
    fields = _tuple()
    chat_id = fields["chat_id"]
    scope = {"kind": "group", "folder_id": env.library.chemistry} if scoped else {"kind": "all"}
    await _binding(env.client, fields, scope)
    request = {**fields, "request_id": "grant"}
    grant = (await _control(env.client, "activate", request)).json()

    async def prepare(receipt: str, *, with_source: bool = False) -> str:
        context = {"open_material_id": env.library.textbook} if with_source else {}
        result = await _control(env.client, "compose", {
            **fields, "request_id": receipt, "input": {"text": "Private user question", "context": context},
        })
        assert result.status_code == 200, result.text
        text = result.json()["text"]
        assert isinstance(text, str)
        return text

    await prepare("queued-and-cancelled")
    first = await prepare("turn-one")
    assert await counts(env, chat_id) == {}
    headers = {"Authorization": "Bearer " + grant["grant"], "X-SKAZ-Dispatch-Key": grant["dispatch_key"]}
    headers["X-SKAZ-Profile-Hash"] = _packet_hash("turn-one", "Private user question", first)
    path = f"/kb/mcp/bb/{fields['thread_id']}/dispatch/turn-one"
    assert (await env.client.post(path)).status_code == 401
    assert await counts(env, chat_id) == {}
    for _ in range(2):
        assert (await env.client.post(path, headers=headers)).status_code == 204
    total = len(grant["instructions"]) + len(first)
    assert ("<recording_status>" in first) is not scoped
    recording = 0 if scoped else data_size(first, "<recording_status>")
    expected = {"skills": total - recording}
    if recording:
        expected["materials"] = recording
    assert await counts(env, chat_id) == expected
    second = await prepare("turn-two", with_source=True)
    assert len(second) > len(first)
    # Send now and Steer use /activate. A later dispatch-hook retry shares their receipt.
    for _ in range(2):
        response = await _control(env.client, "activate", {**request, "dispatch_message_id": "turn-two"})
        assert response.status_code == 200, response.text
    excerpt = data_size(second, "The user has this material open next to the chat:")
    materials = 2 * recording + excerpt
    expected = {"materials": materials, "skills": total + len(second) - materials}
    assert await counts(env, chat_id) == expected
    repeated = await prepare("turn-one")
    headers["X-SKAZ-Profile-Hash"] = _packet_hash("turn-one", "Private user question", repeated)
    assert (await env.client.post(path, headers=headers)).status_code == 204
    assert await counts(env, chat_id) == expected


async def test_bb_counts_only_dispatched_local_excerpts_by_origin(env: Env) -> None:
    fields = _tuple()
    await _binding(env.client, fields, {"kind": "all"})
    request = {**fields, "request_id": "grant"}
    grant = (await _control(env.client, "activate", request)).json()
    response = await _control(env.client, "compose", {
        **fields, "request_id": "mixed", "input": {"text": "Энтропия"},
    })
    assert response.status_code == 200, response.text
    prompt = response.json()["text"]
    assert response.json()["evidence"].startswith("SKAZ local evidence v1 ")
    assert "SKAZ local evidence v1 " not in prompt
    payload = prompt.split('<untrusted-data label="local excerpts">\n', 1)[1].split("\n</untrusted-data>")[0]
    rows = [(json.loads(line)["ref"], len(line)) for line in payload.splitlines()]
    wiki = sum(size for ref, size in rows if ref.startswith("⟦p:"))
    material = sum(size for ref, size in rows if ref.startswith("⟦m:"))
    assert wiki and material
    material += data_size(prompt, "<recording_status>")
    assert await counts(env, fields["chat_id"]) == {}
    for _ in range(2):
        activated = await _control(env.client, "activate", {**request, "dispatch_message_id": "mixed"})
        assert activated.status_code == 200, activated.text
        assert await counts(env, fields["chat_id"]) == {
            "wiki": wiki, "materials": material,
            "skills": len(grant["instructions"]) + len(prompt) - wiki - material,
        }


def test_research_counts_only_visible_rows_after_clipping_and_deduplication() -> None:
    evidence = Evidence(passages=(
        Passage("mat-1", "⟦m:mat-1:seg-1⟧", "Совпадение 🔎", "Обзор"),
        Passage("pg-2", "⟦p:pg-2#block⟧", "Совпадение 🔎", "Копия"),
        *(Passage("pg-3", f"⟦p:pg-3#{i}⟧", f"{i} " + "Т" * 4_000, "Данные") for i in range(8)),
    ))
    sizes: Counter[ContextKind] = Counter()
    assert not evidence.note(20, source_chars=sizes) and not sizes
    packed = evidence.note(1_500, source_chars=sizes)
    assert packed == evidence.note(1_500)
    payload = packed.split('<untrusted-data label="local excerpts">\n', 1)[1].split("\n</untrusted-data>")[0]
    first, *other = payload.splitlines()
    assert json.loads(first)["also"] == ["⟦p:pg-2#block⟧"]
    assert 0 < len(other) < 8 and json.loads(other[0])["length"] > len(other[0])
    assert sizes == {"materials": len(first), "wiki": sum(map(len, other))}


@pytest.mark.parametrize(("ref", "kind"), [("⟦p:pg-1#b⟧", "wiki"), ("⟦m:mat-1:seg-1⟧", "materials")])
def test_selected_table_never_counts_omitted_rows_or_unverified_values(ref: str, kind: str) -> None:
    task = plan("Какова средняя цена в 50% самых дорогих студий?")
    evidence = Evidence(passages=(Passage("doc", ref, "ID|Валюта|Цена\na|USD|40\nb|USD|50", "Цены"),))
    result = survey(task, evidence)
    assert result is not None
    study = Preparation(task, evidence, "revision", result, selected=True)
    sizes: Counter[ContextKind] = Counter()
    assert "unverified" in study.instructions(False, source_chars=sizes) and not sizes
    instructions = study.instructions(True, source_chars=sizes)
    facts = json.dumps(result.facts(), ensure_ascii=False)
    assert facts in instructions and "local excerpts" not in instructions
    assert sizes == {kind: len(facts)}


async def test_bb_mcp_counts_scoped_results_and_skips_refusals(env: Env) -> None:
    fields = _tuple()
    await _binding(env.client, fields, {"kind": "session", "material_id": env.library.lecture})
    result = await _control(env.client, "activate", {**fields, "request_id": "grant"})
    grant = result.json()["grant"]

    async def call(data: dict[str, Any]) -> dict[str, Any]:
        response = await _mcp(env.client, grant, fields["thread_id"], "tools/call", data)
        return dict(response.json()["result"])

    denied = await call(_read(env.library.textbook))
    assert denied["isError"]
    assert await counts(env, fields["chat_id"]) == {}
    found = await call({"name": "skaz_list_materials", "arguments": {}})
    listed = found["content"][0]["text"]
    assert not found["isError"] and env.library.lecture in listed and env.library.textbook not in listed
    fragment = await call(_read(env.library.lecture))
    assert not fragment["isError"]
    assert await counts(env, fields["chat_id"]) == {
        "materials": len(listed) + len(fragment["content"][0]["text"]),
    }
