"""The study judge's agent run (S4, Q6; P3-a): the Study model or the chat's, no tools, a JSON object.

It is a separate run, not a message of the chat: the block shows what it says as the agent's opinion,
not a fact. What it is asked and how its answer is checked live in ``study.review``; this module only
runs the agent. Source text enters only as untrusted data (layer 6); chat-only writing skills and «Я»
stay out.
"""

from __future__ import annotations

import json
import re
import uuid
from collections.abc import Callable, Mapping
from typing import Any

from ...native_io import disk_call
from ..agents.background_registry import BackgroundLookup
from ..agents.engine import AgentTurn, Failed, TurnMessage, background_effort, collect
from ..agents.runtime_mode import bb_desktop_mode
from ..chats.store import ChatRepository
from ..errors import KnowledgeError
from ..service import KnowledgeService
from .agent import chosen
from .review import Judge, JudgeCall

_FENCE = re.compile(r"^```(?:json)?\s*|\s*```$")


def parse_object(text: str) -> dict[str, Any]:
    raw = _FENCE.sub("", text.strip())
    start, end = raw.find("{"), raw.rfind("}")
    if start < 0 or end <= start:
        raise ValueError("no JSON object in the answer")
    value = json.loads(raw[start : end + 1])
    if not isinstance(value, dict):
        raise ValueError("not a JSON object")
    return value


def make_judge(kb: KnowledgeService, registry: Callable[[], BackgroundLookup]) -> Judge:
    repo = ChatRepository(kb.db)

    async def judge(call: JudgeCall) -> Mapping[str, Any]:
        block = call.block
        # A Study model chosen in Settings checks every test. Otherwise a test opened from the wiki
        # carries the agent fixed when it was opened (bug 1); one made in a chat is checked by that
        # chat's agent, model and effort.
        own = await disk_call(chosen, kb.settings)
        fixed = block.payload.get("agent")
        if own is not None:
            engine_id, model, effort = own.engine, own.model, own.effort
        elif isinstance(fixed, Mapping) and fixed.get("engine"):
            engine_id, model, effort = fixed["engine"], fixed.get("model"), fixed.get("effort")
        else:
            chat = await disk_call(repo.get, block.chat_id)
            if chat is None:
                raise KnowledgeError("The chat of this test is gone.")
            engine_id, model, effort = chat.engine, chat.model, chat.effort
        engine = await registry().require_known(engine_id)
        model, effort = offered(registry(), engine_id, model, background_effort(engine_id, effort))
        turn = AgentTurn(
            run_id=f"judge-{uuid.uuid4().hex[:12]}",
            messages=(TurnMessage("user", call.data),),
            instructions=call.instructions,
            tools=None,
            model=model,
            effort=effort,
            response_schema=dict(call.schema),
        )
        result = await collect(engine.run(turn))
        if isinstance(result.terminal, Failed):
            raise KnowledgeError(result.terminal.message)
        answer = parse_object(result.text)
        # Who checked it (bug 1, R5): the review says it — «Codex · gpt-…» — as the agent's opinion.
        answer["checked_by"] = await _who(registry(), engine_id, model)
        return answer

    return judge


def offered(registry: BackgroundLookup, engine: str, model: str | None,
            effort: str | None) -> tuple[str | None, str | None]:
    """On desktop the default model can use a different account. Require a new choice if missing.

    Only the last listing already at hand is read: an agent that lists nothing (SKAZ's own OpenCode
    in BB mode, where BB's picker offered the choice) keeps it.
    """
    view = registry.last_view(engine)  # type: ignore[arg-type]
    if view is None or not view.models or model is None:
        return model, effort
    option = next((option for option in view.models if option.id == model), None)
    if option is None:
        if bb_desktop_mode():
            raise KnowledgeError("The selected model is no longer available. Choose another model.")
        return None, None
    return model, effort if effort is None or effort in option.efforts else None


async def _who(registry: BackgroundLookup, engine: str, model: str | None) -> str:
    from ..agents.registry import ENGINE_NAMES

    name = ENGINE_NAMES.get(engine, engine)  # type: ignore[call-overload]
    view = registry.last_view(engine)  # type: ignore[arg-type]
    chosen = model or (view.current_model if view is not None else None)
    if view is not None and chosen is None and view.models:
        chosen = view.models[0].id
    label = next((option.label for option in (view.models if view else ()) if option.id == chosen), chosen)
    return f"{name} · {label}" if label else name
