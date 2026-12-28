"""Turn-level controls for saved words, declared conflicts and byte boundaries."""
from __future__ import annotations

from html import escape

import pytest

from skaz.knowledge.api.me import _graph_entry
from skaz.knowledge.me.graph import GraphEntry, GraphState
from skaz.knowledge.me.policy import (
    NotOwnWords,
    ProjectionReader,
    TurnContext,
    own_span,
    resolve,
)


@pytest.mark.parametrize(("message", "selected"), [
    ("Отвечай кратко, но только сейчас.", "Отвечай кратко"),
    ("Ответь в рифму — на этот раз.", "Ответь в рифму"),
    ("Write in French, but only for this reply.", "Write in French"),
    ("Use short answers, just for now.", "Use short answers"),
    ("Don't use short answers.", "use short answers"),
    ("Не отвечай кратко.", "отвечай кратко"),
    ("Не запоминай, что я изучаю химию.", "я изучаю химию"),
    ("Не запоминай: я изучаю химию.", "я изучаю химию"),
    ("Объясняй коротко, — написал преподаватель.", "Объясняй коротко"),
    ("Always use prose, says the editor.", "Always use prose"),
    ("Отвечай кратко, когда я спрашиваю о биологии.", "Отвечай кратко"),
    ("Use examples only during revision.", "Use examples"),
    ("Use examples for this answer. Use examples forever.", "Use examples"),
    ("Только сейчас отвечай кратко", "отвечай кратко"),
    ("Запомни, что я не изучаю историю.", "изучаю историю"),
    ("Скажи XYZ", "XY"),
    ("Z" * 601, "Z" * 601),
    ("a\n" * 6 + "b", "a\n" * 6 + "b"),
])
def test_selection_cannot_remove_qualifiers(message: str, selected: str) -> None:
    with pytest.raises(NotOwnWords):
        own_span(message, selected)


@pytest.mark.parametrize(("message", "selected"), [
    ("Запомни, что всегда отвечай кратко. Сейчас покажи пример.", "всегда отвечай кратко"),
    ("This time explain it. Remember that I study chemistry.", "I study chemistry"),
    ("«Пиши кратко», — сказал лектор. Запомни: Пиши кратко.", "Пиши кратко"),
    ("Впредь не рисуй схемы.", "не рисуй схемы"),
    ("a" * 600, "a" * 600),
    ("a\n" * 5 + "b", "a\n" * 5 + "b"),
])
def test_independent_sentence_and_limits(message: str, selected: str) -> None:
    start, end = own_span(message, selected)
    assert start == message.rindex(selected) and message[start:end] == selected


def _rule(index: int, text: str, scope: str | None = None) -> GraphEntry:
    return GraphEntry(id=str(index), revision=index, area="chat", kind="instruction", text=text, scope=scope)


def _state(*rules: GraphEntry) -> GraphState:
    return GraphState(revision=len(rules), entries={item.id: [item] for item in rules})


GIVE = "При введении термина приводи один пример."
SKIP = "При введении термина обходись без примеров."


@pytest.mark.parametrize("request_suffix", ["", " с примером", " без примеров"])
def test_conflict_cannot_return_via_profile(request_suffix: str) -> None:
    global_rule, give, skip = _rule(1, GIVE), _rule(2, GIVE, "X"), _rule(3, SKIP, "X")
    state = _state(global_rule, give, skip)
    assert [_graph_entry(state, item).status for item in (give, skip)] == ["conflict", "conflict"]
    ctx = TurnContext("X", "Объясни термин спин" + request_suffix, "introduce_term", False)
    projection = resolve(state, ctx)
    assert SKIP not in projection.block
    if not request_suffix:
        assert GIVE not in projection.block
    assert projection == ProjectionReader().read(state, ctx, frozenset())
    other = resolve(state, TurnContext("Y", "Объясни термин спин", "introduce_term", False))
    assert other.block.count(GIVE) == 1 and SKIP not in other.block


def test_current_request_and_specificity_work_without_changing_stored_rules() -> None:
    general = _rule(1, "Всегда отвечай кратко.")
    facts = [_rule(i, f"Моя специализация {i}.").model_copy(
        update={"kind": "fact", "area": "personal"}) for i in (2, 3)]
    state = _state(general, *facts)
    now = resolve(state, TurnContext("x", "Расскажи подробно", "unknown", False))
    assert general.text not in now.block and all(item.text in now.block for item in facts)
    assert general.text in resolve(state, TurnContext("x", "Продолжай", "unknown", False)).block
    equivalent = _rule(4, "Always use short answers.", "x")
    block = resolve(_state(general, equivalent), TurnContext("x", "Continue", "unknown", False)).block
    assert general.text not in block and block.count(equivalent.text) == 1


@pytest.mark.parametrize("size", [3599, 3600, 3601])
def test_profile_availability_counts_unicode_scalars(size: int) -> None:
    item = _rule(1, "👩" + "ф" * (size - 1))
    state = _state(item)
    projected = resolve(state, TurnContext("c", "Question", "unknown", False))
    assert (item.text in projected.block) == (size <= 3600)
    assert _graph_entry(state, item).status == ("ready" if size <= 3600 else "too_large")


@pytest.mark.parametrize("size", [2399, 2400, 2401])
def test_procedure_limits_include_escaping_and_prefix(size: int) -> None:
    prefix = "Щ🌱<&\n"
    body = prefix + "x" * (size - len(("- " + escape(prefix)).encode()))
    item = _rule(1, body).model_copy(update={"kind": "procedure", "title": "Outline"})
    state = _state(item)
    projected = resolve(state, TurnContext("c", "Use my Outline", "unknown", False))
    assert (("- " + escape(body)) in projected.block) == (size <= 2400)
    assert _graph_entry(state, item).status == ("ready" if size <= 2400 else "too_large")


def test_assembled_limit_counts_envelope_and_escaped_text() -> None:
    large = _rule(1, "<" * 3409)
    small = _rule(2, "Сохрани только целое правило.")
    state = _state(large, small)
    ctx = TurnContext("x", "Explain", "unknown", False, available_bytes=650)
    projection = resolve(state, ctx)
    assert len(projection.block.encode()) <= 650
    assert small.text in projection.block and "&lt;" not in projection.block
    assert projection.included == ((small.id, small.revision),)
    assert projection.omitted_budget == (large.id,)
    assert not resolve(state, TurnContext("x", "Explain", "unknown", False, available_bytes=8)).block


def test_unresolved_legacy_chat_scope_cannot_enter_the_profile() -> None:
    ambiguous = _rule(1, "Look in a source first").model_copy(update={"kind": "legacy_import"})
    search = _rule(2, "Check local documents").model_copy(
        update={"kind": "legacy_import", "legacy_kind": "search"})
    profile = _rule(3, "Long-term preference").model_copy(
        update={"kind": "legacy_import", "legacy_kind": "how_to_work"})
    state = _state(ambiguous, search, profile)
    result = resolve(state, TurnContext("chat", "Outline", "unknown", False))
    assert profile.text in result.block
    assert search.text not in result.block and ambiguous.text not in result.block
    assert _graph_entry(state, search).status == _graph_entry(state, ambiguous).status == "needs_context"


@pytest.mark.parametrize(("message", "words"), [
    ("Only in this response, compare dates.", "compare dates"),
    ("Ответь подробнее, но лишь в этот раз.", "Ответь подробнее"),
    ("В этом сообщении напиши по-французски.", "напиши по-французски"),
    ("Explain carefully, just   this   once.", "Explain carefully"),
    ("I collect maps, but please don't  save that.", "I collect maps"),
    ("Не  нужно сохранять, что я пеку хлеб.", "я пеку хлеб"),
    ("Обсуди, как отвечать кратко, если попрошу.", "отвечать кратко"),
    ("‘Always show units.’", "Always show units."),
    ("<note>Use decimal units.</note>", "Use decimal units."),
    ("Покажи пример, — попросил коллега.", "Покажи пример"),
    ("x\r" * 6 + "y", "x\r" * 6 + "y"),
])
def test_limited_or_quoted_instruction_is_not_durable(message: str, words: str) -> None:
    with pytest.raises(NotOwnWords):
        own_span(message, words)


def test_conditional_statement_can_be_saved_whole() -> None:
    words = "Если вопрос о длине, всегда указывай размерность"
    message = "Запомни: " + words + ". Только сегодня пиши подробнее."
    assert own_span(message, words) == (message.index(words), message.index(words) + len(words))


def test_byte_rejection_releases_raw_character_budget_for_shorter_rules() -> None:
    short = _rule(1, "Расшифровывай аббревиатуры.")
    too_big = _rule(2, "<" * 3600)
    state = _state(short, too_big)
    ctx = TurnContext("x", "Explain", "unknown", False, available_bytes=550)
    limited = resolve(state, ctx)
    assert limited.included == ((short.id, short.revision),)
    assert limited.omitted_budget == (too_big.id,)
    assert short.text in limited.block and len(limited.block.encode()) <= 550
    assert resolve(state, TurnContext("x", "Explain", "unknown", False)).included == (
        (too_big.id, too_big.revision),
    )


@pytest.mark.parametrize(("rule", "wording"), [
    ("Всегда отвечай кратко.", "Сегодня дай детальный ответ."),
    ("Use short answers.", "Explain this in depth."),
    ("When introducing a term, give one example.", "Define hysteresis. Don't give examples."),
    ("При введении термина приводи один пример.", "Объясни термин, не надо примеров."),
])
def test_clear_current_instruction_beats_saved_rule(rule: str, wording: str) -> None:
    entry = _rule(1, rule)
    state = _state(entry)
    ctx = TurnContext("c", wording, "introduce_term", False)
    assert not resolve(state, ctx).included
    quoted = TurnContext("c", "Explain «" + wording + "»", "introduce_term", False)
    assert resolve(state, quoted).included == ((entry.id, entry.revision),)


@pytest.mark.parametrize("text", ["Объясни, почему не стоит отвечать подробно.", "Don't explain in detail."])
def test_negated_request_for_detail_does_not_cancel_brevity(text: str) -> None:
    rule = _rule(1, "Always answer briefly.")
    assert rule.text in resolve(_state(rule), TurnContext("c", text, "unknown", False)).block


def test_unsupported_practice_task_is_not_advertised_as_available() -> None:
    entry = _rule(1, GIVE).model_copy(update={"area": "practice"})
    state = _state(entry)
    assert _graph_entry(state, entry).status == "needs_context"
    assert not resolve(state, TurnContext("c", "Повтори", "revision", True, "deck")).block


def test_incomplete_origin_cannot_change_conflicts_or_escape_via_search() -> None:
    from skaz.knowledge.me.policy import conflicting_instructions, entry_status

    valid = _rule(1, GIVE)
    uncertain = _rule(2, SKIP).model_copy(update={"provenance_unknown": True})
    search = _rule(3, "Dusty search text").model_copy(
        update={"kind": "legacy_import", "legacy_kind": "search", "provenance_unknown": True})
    state = _state(valid, uncertain, search)
    assert not conflicting_instructions(state)
    assert entry_status(uncertain) == entry_status(search) == "needs_context"
    for active in (False, True):
        ctx = TurnContext("c", "Define nucleus", "introduce_term", False, search_scope=active)
        assert resolve(state, ctx).included == ((valid.id, valid.revision),)
