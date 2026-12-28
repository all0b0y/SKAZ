"""Hermes ACP stop reasons through the real adapter and persisted Chat API."""
from __future__ import annotations

import json
from pathlib import Path
from typing import Any

import pytest

from tests.knowledge.agent_fakes import FakeCli, RecordingMcp
from tests.knowledge.chat_support import all_text, chips, finished
from tests.knowledge.test_agent_hermes import engine_for, received, scenario
from tests.knowledge.test_chats_api import Env
from tests.knowledge.test_chats_api import env as env  # pytest discovers the shared API fixture
from tests.knowledge.test_mcp import full_token, legacy_headers, rpc

QUESTION = "What does segment one of the library lecture say?"
TOOL = "skaz_get_fragment"
PARTIAL_CHUNKS = ("  Фрагмент найден.\n\n", "Следующий абзац не закончен — ")


def chunk(text: str) -> dict[str, Any]:
    return {"sessionUpdate": "agent_message_chunk", "content": {"type": "text", "text": text}}


def configure(env: Env, tmp_path: Path, plan: dict[str, Any]) -> FakeCli:
    engine, fake = engine_for(tmp_path, plan, mcp=RecordingMcp())
    env.chats.registry.engines["hermes"] = engine
    return fake


def model_prompts(fake: FakeCli) -> list[str]:
    texts = [str(event["params"]["prompt"][0]["text"]) for event in received(fake, "session/prompt")]
    return [text for text in texts if text != "/tools"]  # the adapter's local allowlist check


async def test_max_tokens_persists_partial_and_retries_only_on_resume(env: Env, tmp_path: Path) -> None:
    fake = configure(env, tmp_path, scenario(
        updates=[chunk(piece) for piece in PARTIAL_CHUNKS], prompt_result={"stopReason": "max_tokens"},
    ))
    chat_id = (await env.chat(engine="hermes"))["id"]
    sent = await env.ask(chat_id, QUESTION)
    message_id = sent["assistant"]["id"]
    await finished(env.chats)

    restored = await env.message(chat_id, message_id)  # GET after the run is no longer active
    assert all_text(restored) == "".join(PARTIAL_CHUNKS)
    assert not chips(restored, "tool")
    before = model_prompts(fake)
    assert len(before) == 1 and before[0].endswith(QUESTION)
    assert restored["state"] == "failed"
    assert restored["failure"] == {
        "kind": "other", "message": "The answer reached the model's output limit before it ended.",
        "retry_at": None, "code": None,
    }

    complete = "The first segment defines entropy."
    fake.scenario_path.write_text(json.dumps(scenario(updates=[chunk(complete)])), encoding="utf-8")
    resumed = await env.client.post(f"/kb/chats/{chat_id}/messages/{message_id}/resume")
    assert resumed.status_code == 202
    accepted = resumed.json()
    assert accepted["user"]["id"] == sent["user"]["id"]
    assert accepted["user"]["input"]["text"] == QUESTION
    assert accepted["assistant"]["id"] != message_id
    await finished(env.chats)

    result = await env.message(chat_id, accepted["assistant"]["id"])
    assert result["state"] == "done" and all_text(result) == complete
    after = model_prompts(fake)
    assert len(after) == 2 and after[1].endswith(QUESTION)
    assert PARTIAL_CHUNKS[0].strip() not in after[1]
    readback = (await env.client.get(f"/kb/chats/{chat_id}")).json()
    assert [row["id"] for row in readback["messages"]] == [sent["user"]["id"], result["id"]]


@pytest.mark.parametrize(("stop", "reply", "state", "reason"), [
    ("end_turn", "The first segment defines entropy.", "done", None),
    ("end_turn", "I will look up the fragment.", "done", None),
    ("end_turn", "<tool_call>skaz_get_fragment</tool_call>", "done", None),
    ("refusal", "I can't answer this question.", "failed", "Hermes declined to answer this request."),
], ids=["end-turn", "plan-as-text", "markup-as-text", "refusal"])
async def test_text_only_terminal_controls(env: Env, tmp_path: Path, stop: str, reply: str,
                                           state: str, reason: str | None) -> None:
    fake = configure(env, tmp_path, scenario(updates=[chunk(reply)], prompt_result={"stopReason": stop}))
    chat_id = (await env.chat(engine="hermes"))["id"]
    message = await env.answered(chat_id, QUESTION)
    assert all_text(message) == reply and not chips(message, "tool")
    assert message["state"] == state
    assert message["failure"] == (
        {"kind": "other", "message": reason, "retry_at": None, "code": None} if reason else None
    )
    assert len(model_prompts(fake)) == 1


@pytest.mark.parametrize("tool_error", [False, True], ids=["structured-tool", "tool-error-then-explanation"])
async def test_structured_tool_then_answer_is_unchanged(env: Env, tmp_path: Path, tool_error: bool) -> None:
    # Exercise the real library tool over ASGI, then feed its outcome through the ACP tool frames.
    arguments = {"material_id": env.library.lecture, "seg": 99999 if tool_error else 1}
    mcp = env.runtime.kb_mcp
    run_id = "hermes-stop-control"
    token = full_token(mcp, run_id, tools=(TOOL,))
    try:
        response = await env.client.post("/kb/mcp", headers=legacy_headers(token),
                                         json=rpc("tools/call", {"name": TOOL, "arguments": arguments}))
        assert response.status_code == 200
        result = response.json()["result"]
        assert result.get("isError", False) is tool_error
    finally:
        mcp.revoke_run(run_id)
    reply = "The fragment could not be found." if tool_error else "The first segment defines entropy."
    fake = configure(env, tmp_path, scenario(updates=[
        {"sessionUpdate": "tool_call", "toolCallId": "lookup", "title": TOOL, "rawInput": arguments},
        {"sessionUpdate": "tool_call_update", "toolCallId": "lookup", "status": "failed" if tool_error
         else "completed"},
        chunk(reply),
    ]))
    chat_id = (await env.chat(engine="hermes"))["id"]
    answer = await env.answered(chat_id, QUESTION)
    assert answer["state"] == "done" and answer["failure"] is None
    assert all_text(answer) == reply
    (tool,) = chips(answer, "tool")
    assert tool["status"] == ("error" if tool_error else "done")
    assert len(model_prompts(fake)) == 1
