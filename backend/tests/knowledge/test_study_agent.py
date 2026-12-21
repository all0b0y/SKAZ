"""The Study model (Settings → Defaults): as in chats until chosen; once chosen, it checks every test."""
from __future__ import annotations

from types import SimpleNamespace

from skaz.knowledge.agents.engine import AgentTurn, Completed, EngineId, ModelOption, TextDelta
from skaz.knowledge.agents.fake import FakeEngine, ScriptItem
from skaz.knowledge.agents.last_choice import LastChoice
from skaz.knowledge.agents.registry import DEFAULT_ENGINE_KEY, EngineRegistry
from skaz.knowledge.service import KnowledgeService
from skaz.knowledge.study.agent import (
    NO_EFFORT,
    STUDY_AGENT_KEY,
    UNAVAILABLE,
    StudyAgent,
    choose,
    chosen,
    refusal,
    study_agent,
)
from skaz.knowledge.study.format import Question
from skaz.knowledge.study.judge import make_judge
from skaz.knowledge.study.review import Sources, check_call


def _covered(turn: AgentTurn) -> list[ScriptItem]:
    return [TextDelta(turn.run_id, '{"status": "covered", "note": "ok"}'), Completed(turn.run_id)]


def test_the_study_model_follows_the_chats_until_one_is_chosen(ready: KnowledgeService) -> None:
    settings = ready.settings
    settings.set(DEFAULT_ENGINE_KEY, "opencode")
    LastChoice(settings).remember("opencode", "opencode-go/minimax-m3.1-flash", "high")
    assert chosen(settings) is None
    assert study_agent(settings) == StudyAgent("opencode", "opencode-go/minimax-m3.1-flash", "high")

    choose(settings, StudyAgent("hermes", "deepseek", None))
    assert study_agent(settings) == chosen(settings) == StudyAgent("hermes", "deepseek", None)

    choose(settings, None)
    assert study_agent(settings).model == "opencode-go/minimax-m3.1-flash"


def test_opencode_study_default_is_an_omitted_variant(ready: KnowledgeService) -> None:
    settings = ready.settings
    saved = {"engine": "opencode", "model": "provider/example", "effort": "default"}
    settings.set(STUDY_AGENT_KEY, saved)
    agent = study_agent(settings)
    assert agent == StudyAgent("opencode", "provider/example", None)
    assert refusal(agent, [ModelOption("provider/example", "Choice", ("high",))]) is None
    assert settings.get(STUDY_AGENT_KEY) == saved
    choose(settings, StudyAgent("opencode", "provider/example", "default"))
    assert settings.get(STUDY_AGENT_KEY) == {**saved, "effort": None}
    assert StudyAgent("codex", "example", "default").effort == "default"
    assert StudyAgent("opencode", "provider/example", "high").effort == "high"


def test_a_listed_catalogue_refuses_what_it_lacks_and_an_empty_one_trusts_the_picker() -> None:
    models = (ModelOption("m-1", "Model one", ("low", "high")),)
    assert refusal(StudyAgent("codex", "m-1", "high"), models) is None
    assert refusal(StudyAgent("codex", "m-2", None), models) == UNAVAILABLE
    assert refusal(StudyAgent("codex", "m-1", "max"), models) == NO_EFFORT
    assert refusal(StudyAgent("codex", "m-2", "max"), ()) is None
    assert refusal(StudyAgent("codex", None, None), models) is None


async def test_the_chosen_study_model_checks_a_test_fixed_to_another_agent(ready: KnowledgeService) -> None:
    codex = FakeEngine("codex", script=_covered, models=(ModelOption("fixed", "Fixed model"),))
    offered = (ModelOption("study-model", "Study model", ("high",)),)
    hermes = FakeEngine("hermes", script=_covered, models=offered)
    engines: dict[EngineId, FakeEngine] = {"codex": codex, "hermes": hermes,
                                           "claude_code": FakeEngine("claude_code")}
    registry = EngineRegistry(engines, ready.settings, cache_s=0.0)
    judge = make_judge(ready, lambda: registry)
    block = SimpleNamespace(payload={"agent": {"engine": "codex", "model": "fixed"}}, chat_id="chat-x")
    question = Question("q1", "open", "What is entropy?", ("Disorder",), ())

    await judge(check_call(block, question, "Chaos", None, Sources()))  # type: ignore[arg-type]
    assert codex.turns[-1].model == "fixed" and not hermes.turns

    choose(ready.settings, StudyAgent("hermes", "study-model", "high"))
    verdict = await judge(check_call(block, question, "Chaos", None, Sources()))  # type: ignore[arg-type]

    assert len(codex.turns) == 1
    assert (hermes.turns[-1].model, hermes.turns[-1].effort) == ("study-model", "high")
    assert verdict["status"] == "covered" and verdict["checked_by"].startswith("Hermes")
