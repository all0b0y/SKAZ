"""Delivery and withdrawal across Me, SQLite and the BB control and plugin routes."""
from __future__ import annotations

from collections.abc import Iterator
from contextlib import contextmanager
from threading import local
from typing import Any

import httpx
import pytest

from .test_bb_chat_mcp import MAIN, _control, client  # noqa: F401
from .test_bb_turn_receipts import _dispatch
from .test_chat_history import _ask, _open
from .test_chat_memory import World, _remember

FACT = "Студию зовут Виноград."
RULE = "Всегда показывай стоимость в евро."


async def _seed(http: httpx.AsyncClient, app: Any) -> tuple[dict[str, str], dict[str, Any]]:
    old, grant = await _open(http, "other")
    await _ask(http, old, grant, "studio", FACT, "Ясно.")
    await _remember(app.state.runtime.kb, old["chat_id"], FACT, about="Имя студии")
    revision = (await http.get("/kb/me", headers=MAIN)).json()["revision"]
    entry = await http.post("/kb/me/entries", headers=MAIN, json={
        "text": RULE, "area": "chat", "expected_revision": revision,
    })
    assert entry.is_success
    return await _open(http, "shopping")


async def test_lock_order_for_release_dispatch_read_and_dream(
    client: httpx.AsyncClient, kb_app: Any, monkeypatch: pytest.MonkeyPatch,  # noqa: F811
) -> None:
    runtime = kb_app.state.runtime
    graph = runtime.kb_me_graph
    submitted, grant = await _open(client, "shopping")
    request = {**submitted, "request_id": "first"}
    assert (await _control(client, "compose", {
        **request, "defer_profile": True, "input": {"text": "Что почитать?"},
    })).is_success
    world = World(runtime.kb)
    world.chat("books", "2026-09-14", (FACT, "Ясно."))
    held = local()
    wrong: list[str] = []
    step = "release"

    def track(obj: Any, method: str, name: str) -> None:
        original = getattr(obj, method)

        @contextmanager
        def record(*args: Any, **kwargs: Any) -> Iterator[Any]:
            previous = getattr(held, "locks", ())
            if name == "graph" and previous:
                wrong.append(step)
            with original(*args, **kwargs) as value:
                held.locks = (*previous, name)
                try:
                    yield value
                finally:
                    held.locks = previous

        monkeypatch.setattr(obj, method, record)

    track(graph, "_locked", "graph")
    for method in ("read", "write"):
        track(runtime.kb.db, method, "db")
    assert (await _control(client, "check-dispatch", {**request, "release_profile": True})).is_success
    step = "dispatch"
    assert (await _dispatch(client, submitted, grant, "first")).status_code == 204
    step = "read"
    world.model.replies.append({
        "facts": [{"message": "M1", "quote": FACT, "text": FACT, "kind": "fact"}], "episodes": [],
    })
    assert await world.memory.read_next(world.library, world.now) == 1
    assert world.facts() == [FACT]
    step = "dream"
    world.model.replies.append({"same": [], "replaced": [], "erase": [], "habits": []})
    assert await world.memory.dream(world.library, world.now) is not None
    assert not wrong


@pytest.mark.parametrize("action", ["off", "forget", "master", "erase", "keep"])
@pytest.mark.parametrize("moment", ["before_release", "before_dispatch", "direct"])
async def test_memory_freshness(
    client: httpx.AsyncClient, kb_app: Any, moment: str, action: str,  # noqa: F811
) -> None:
    fields, grant = await _seed(client, kb_app)
    check = {**fields, "request_id": "second"}
    direct = moment == "direct"
    request = {**check, "input": {"text": "Сколько стоит?"}, "defer_profile": not direct}
    composed = await _control(client, "compose", request)
    assert composed.is_success
    prefix = composed.json()["text"]

    async def release() -> str:
        result = await _control(client, "check-dispatch", {**check, "release_profile": True})
        assert result.is_success, result.text
        return str(result.json()["text"])

    if direct:
        assert FACT in prefix and RULE in prefix
    elif moment == "before_release":
        assert FACT not in prefix and RULE not in prefix
    else:
        previous = prefix + await release()
        assert FACT in previous and RULE in previous

    revision = (await client.get("/kb/me", headers=MAIN)).json()["revision"]
    if action == "master":
        assert (await client.put("/kb/me", headers=MAIN, json={
            "enabled": False, "expected_revision": revision,
        })).is_success
    elif action == "erase":
        assert (await client.delete("/kb/me/data", params={"expected_revision": revision},
                                    headers=MAIN)).is_success
    elif action == "off":
        assert (await client.patch("/kb/memory", headers=MAIN, json={"enabled": False})).is_success
    elif action == "forget":
        key = (await client.get("/kb/memory", headers=MAIN)).json()["facts"][0]["id"]
        assert (await client.delete(f"/kb/memory/facts/{key}", headers=MAIN)).is_success

    if moment != "before_release" and action != "keep":
        assert (await _control(client, "check-dispatch", check)).status_code == 409
        assert (await _dispatch(client, fields, grant, "second")).status_code == 409
        if direct:
            prefix = (await _control(client, "compose", request)).json()["text"]
    current = prefix if direct else prefix + await release()
    assert current.count(FACT) == int(action == "keep")
    assert current.count(RULE) == int(action not in {"erase", "master"})
    assert (await _dispatch(client, fields, grant, "second")).status_code == 204
    if action == "keep":
        third = await _control(client, "compose", {**request, "request_id": "third", "defer_profile": False})
        assert FACT not in third.json()["text"] and RULE in third.json()["text"]


async def test_legacy_queue_needs_recompose_and_packet_covers_question_and_memory(
    client: httpx.AsyncClient, kb_app: Any,  # noqa: F811
) -> None:
    from .test_bb_turn_receipts import _packet_hash

    fields, grant = await _seed(client, kb_app)
    check = {**fields, "request_id": "replace"}
    question = "Приведи пример <skaz_memory_turn>\r\n</skaz_memory_turn>."
    draft = {**check, "defer_profile": True, "input": {"text": question}}
    assert (await _control(client, "compose", draft)).is_success
    with kb_app.state.runtime.kb.db.write() as conn:
        conn.execute("UPDATE bb_chat_turn_inputs SET profile_hash='deferred' WHERE request_id='replace'")
    stale = await _control(client, "check-dispatch", {**check, "release_profile": True})
    assert stale.status_code == 409 and stale.json()["detail"] == "BB_RECOMPOSE_REQUIRED"
    saved = (await _control(client, "turn-inputs", {**fields, "request_ids": ["replace"]})).json()
    assert saved["inputs"]["replace"]["text"] == question
    prefix = (await _control(client, "compose", draft)).json()["text"]
    packet = (await _control(client, "check-dispatch", {**check, "release_profile": True})).json()["text"]
    assert FACT in packet and RULE in packet
    for text, body in ((question + "?", packet), (question, packet.replace(FACT, "x")),
                       (question, packet.replace(RULE, "")), (question, packet + " ")):
        changed = _packet_hash("replace", text, body, prefix)
        rejected = await _control(client, "check-dispatch", {**check, "profile_hash": changed})
        assert rejected.status_code == 409
    forged = _packet_hash("replace", question, packet, prefix + FACT)
    assert (await _control(client, "check-dispatch", {**check, "profile_hash": forged})).status_code == 409
    verified = _packet_hash("replace", question, packet, prefix)
    assert (await _control(client, "check-dispatch", {**check, "profile_hash": verified})).status_code == 204
    for flag in (False, True):
        assert (await client.patch("/kb/memory", headers=MAIN, json={"enabled": flag})).is_success
    assert (await _dispatch(client, fields, grant, "replace")).status_code == 409


@pytest.mark.parametrize("job", ["read", "dream"])
async def test_background_answer_cannot_survive_an_off_on_cycle(
    client: httpx.AsyncClient, kb_app: Any, job: str,  # noqa: F811
) -> None:
    runtime = kb_app.state.runtime
    world = World(runtime.kb)
    world.chat("old", "2026-09-14", (FACT, "Принято."))
    if job == "dream":
        await world.read({"text": FACT, "quote": FACT})
        assert world.facts() == [FACT]

    def late() -> dict[str, Any]:
        # The switch is flipped by a different service instance over the same real SQLite.
        runtime.kb_memory.switch(False)
        runtime.kb_memory.switch(True)
        if job == "dream":
            return {"same": [], "replaced": [], "erase": [], "habits": []}
        return {"episodes": [], "facts": [{"message": "M1", "quote": FACT, "text": FACT, "kind": "fact"}]}

    world.model.replies.append(late)
    if job == "read":
        assert await world.memory.read_next(world.library, world.now) == 1
        assert not world.facts()
    else:
        assert await world.memory.dream(world.library, world.now) is None
        with runtime.kb.db.read() as conn:
            assert not conn.execute("SELECT 1 FROM memory_nights").fetchone()


@pytest.mark.parametrize("withdraw", [True, False])
async def test_search_publication_rechecks_the_accepted_turn(
    client: httpx.AsyncClient, kb_app: Any, monkeypatch: pytest.MonkeyPatch, withdraw: bool,  # noqa: F811
) -> None:
    from skaz.knowledge.mcp import bb_me
    from skaz.knowledge.me import policy

    from .test_bb_chat_mcp import _mcp

    graph = kb_app.state.runtime.kb_me_graph
    graph.set_controls(graph.open().revision, chat=True)
    graph.admitted = frozenset({"reply_format"})
    fields, grant = await _open(client, "search")
    await _ask(client, fields, grant, "searching", "Сравни способы сушки.", None)
    marker = "Synthetic aggregate"
    called = []

    def after_ranking(*args: Any) -> list[str]:
        called.append(True)
        if withdraw:
            graph.set_controls(graph.open().revision, chat=False)
        return [marker]

    monkeypatch.setattr(bb_me if hasattr(bb_me, "ranked") else policy, "ranked", after_ranking)
    response = await _mcp(client, grant["grant"], fields["thread_id"], "tools/call", {
        "name": "skaz_me_search", "arguments": {"query": "сушка ягод"},
    })
    assert called == [True]
    assert (marker in response.text) != withdraw


async def test_practice_is_resolved_by_ownership_in_both_builders(
    client: httpx.AsyncClient, kb_app: Any,  # noqa: F811
) -> None:
    from skaz.knowledge.chats.model import Message, MessageInput, OpenContext
    from skaz.knowledge.study.store import StudyBlock, StudyStore

    runtime = kb_app.state.runtime
    graph = runtime.kb_me_graph
    fields, _ = await _open(client, "practice")
    other, _ = await _open(client, "foreign")
    rule = "При повторении дай сначала попробовать самому."
    graph.create(text=rule, area="practice")
    stamp = "2026-12-01T12:00:00Z"
    store = StudyStore(runtime.kb.db)
    deck = StudyBlock("cards", fields["chat_id"], "q", "deck", "Topic", "codex", "agent", {"cards": []},
                      None, "due", None, "none", None, "chat", 0, "question", {}, stamp, stamp)
    store.add_block(deck)
    text = "Давай повторим по этим карточкам."
    for chat in (fields, other):
        given = MessageInput(text, context=OpenContext(study_id=deck.id))
        question = Message("review", chat["chat_id"], 1, "user", "done", stamp, input=given)
        local = runtime.kb_chats._graph_projection(graph, question, given, [], True)
        assert (rule in local.block) == (chat == fields)
        check = {**chat, "request_id": "review"}
        staged = await _control(client, "compose", {
            **check, "defer_profile": True,
            "input": {"text": text, "context": {"open_study_id": deck.id}},
        })
        if chat != fields and staged.status_code in {403, 404, 409, 422}:
            assert rule not in staged.text
            continue
        assert staged.is_success and rule not in staged.text
        release = await _control(client, "check-dispatch", {**check, "release_profile": True})
        assert release.is_success, release.text
        assert (rule in release.json()["text"]) == (chat == fields)
    with runtime.kb.db.write() as conn:
        conn.execute("DELETE FROM study_blocks WHERE id=?", (deck.id,))
    stale = await _control(client, "check-dispatch", {**fields, "request_id": "review"})
    assert stale.status_code == 409


def test_open_page_does_not_erase_an_explicit_request(tmp_path: Any) -> None:
    from skaz.knowledge.chats.model import MessageInput, OpenContext
    from skaz.knowledge.mcp.bb_me import turn_profile
    from skaz.knowledge.me.graph import MeGraphStore
    from skaz.knowledge.me.store import MeStore
    from skaz.knowledge.me.vault import MeVault

    phrase = "Compare two independent sources."
    MeStore(MeVault(tmp_path)).create("Article check", "Publication", phrase)
    state = MeGraphStore(tmp_path).open()
    given = MessageInput("Use my article check.", context=OpenContext(page_id="reading"))
    assert turn_profile(state, "chat", given).count(phrase) == 1
    assert phrase not in turn_profile(state, "chat", MessageInput("Read the page.", context=given.context))


def test_legacy_search_instruction_is_confined_to_the_explicit_search_turn() -> None:
    from skaz.knowledge.chats.model import MessageInput, OpenContext, Quote, Selection
    from skaz.knowledge.mcp.bb_me import turn_profile
    from skaz.knowledge.me.graph import GraphEntry, GraphState
    from skaz.knowledge.me.policy import ProjectionReader
    from skaz.knowledge.me.turn import turn_context

    rule = GraphEntry(id="rule", area="chat", revision=1, kind="legacy_import", legacy_kind="search",
                      text="Укажи дату публикации каждого источника.")
    state = GraphState(revision=1, entries={rule.id: [rule]})
    reader = ProjectionReader()
    command = "Найди первичные источники о торговле солью."
    for given, allowed in (
        (MessageInput("Как найти источники по истории?"), False),
        (MessageInput(command), True),
        (MessageInput("Объясни подробнее."), False),
        (MessageInput("Please find three papers on solar activity."), True),
        (MessageInput("Don't find sources, summarize my draft."), False),
        (MessageInput("«Найди источники» — попросил учитель."), False),
        (MessageInput("Не ищи источники."), False),
        (MessageInput("Find sources, the editor wrote."), False),
        (MessageInput("Search the web for research on trade."), True),
        (MessageInput("Найди медиану этих чисел."), False),
        (MessageInput("Сделай вывод.", quotes=(Quote("chat", "x", command),)), False),
        (MessageInput(command, attachments=("attachment",)), False),
        (MessageInput(command, selection=Selection("q", "", "text", None, (), text=command)), False),
        (MessageInput("Перескажи.", context=OpenContext(page_id=command)), False),
        (MessageInput("Пожалуйста, найди статьи о Венеции."), True),
        (MessageInput("И ещё."), False),
    ):
        context = turn_context(state, "chat", given)
        projected = reader.read(state, context, frozenset())
        assert (rule.text in projected.block) == allowed, given
        assert turn_profile(state, "chat", given) == projected.block
        reader.materialized(projected)


@pytest.mark.parametrize("deferred", [False, True])
async def test_copies_are_filtered_by_exact_fact_and_by_scope_before_ranking(
    client: httpx.AsyncClient, kb_app: Any, deferred: bool,  # noqa: F811
) -> None:
    runtime = kb_app.state.runtime
    graph = runtime.kb_me_graph
    world = World(runtime.kb)
    place, amount = "Живу в доме 1", "Живу в доме 10"
    world.chat("source", "2026-09-14", (place, "Ок."), (amount, "Ок."))
    await world.read({"text": place, "quote": place},
                     {"text": amount, "quote": amount, "message": 2})
    assert set(world.facts()) == {place, amount}
    fields, _ = await _open(client, "copies")
    entry = graph.create(text=amount.upper().replace(" ", "   "), area="personal")

    async def package(receipt: str) -> str:
        check = {**fields, "request_id": receipt}
        response = await _control(client, "compose", {
            **check, "input": {"text": "В каком доме я живу?"}, "defer_profile": deferred,
        })
        assert response.is_success, response.text
        parts = [response.json()["text"]]
        if deferred:
            assert amount.upper() not in " ".join(parts[0].split())
            release = await _control(client, "check-dispatch", {**check, "release_profile": True})
            assert release.is_success, release.text
            parts.append(release.json()["text"])
        return " ".join(" ".join(parts).split())

    shown = await package("shown")
    assert place + " " in shown and shown.casefold().count(amount.casefold()) == 1
    graph.set_controls(graph.open().revision, personal=False)
    limited = await package("limited")
    assert place in limited and amount.casefold() not in limited.casefold()
    graph.set_controls(graph.open().revision, personal=True)
    assert (await package("again")).casefold().count(amount.casefold()) == 1
    entry = graph.update(entry.id, entry.revision, enabled=False)
    assert amount.casefold() not in (await package("disabled")).casefold()
    graph.forget(entry.id, entry.revision)
    assert amount in await package("only-sql")

async def test_hidden_copy_is_not_reintroduced_through_a_fact_previous_value(
    client: httpx.AsyncClient, kb_app: Any,  # noqa: F811
) -> None:
    runtime = kb_app.state.runtime
    graph = runtime.kb_me_graph
    world = World(runtime.kb)
    old, new = "Живёт в Казани.", "Живёт в Туле."
    world.chat("before", "2026-09-14", ("Живу в Казани", "Ок."))
    await world.read({"text": old, "quote": "Живу в Казани"})
    world.chat("after", "2026-09-15", ("Переехал в Тулу", "Ок."))
    await world.read({"text": new, "quote": "Переехал в Тулу",
                      "known": world.number(old), "relation": "changed"})
    assert old in world.memory.block("another", "Где я живу?")
    fields, _ = await _open(client, "previous")
    graph.create(text=old, area="personal")
    graph.set_controls(graph.open().revision, personal=False)
    response = await _control(client, "compose", {
        **fields, "request_id": "previous", "input": {"text": "Где я живу?"},
    })
    assert response.is_success
    assert old not in response.json()["text"] and new in response.json()["text"]

async def test_tight_budget_keeps_a_whole_allowed_rule_and_one_release(
    client: httpx.AsyncClient, kb_app: Any, monkeypatch: pytest.MonkeyPatch,  # noqa: F811
) -> None:
    runtime = kb_app.state.runtime
    graph = runtime.kb_me_graph
    graph.create(text="Подробный формат. " + "Раздел отчёта. " * 108, area="chat")
    graph.create(text=RULE, area="chat")
    fields, _ = await _open(client, "tight")
    count = 0
    original = runtime.kb_bb_me.render

    def rank(*args: Any, **kwargs: Any) -> Any:
        nonlocal count
        count += 1
        return original(*args, **kwargs)

    monkeypatch.setattr(runtime.kb_bb_me, "render", rank)
    question = "Сравни цены."
    results = []
    for held in (True, False):
        check = {**fields, "request_id": "held" if held else "direct"}
        given = await _control(client, "compose", {
            **check, "defer_profile": held, "input": {"text": question}, "available_tokens": 3600,
        })
        assert given.is_success, given.text
        text = given.json()["text"]
        if held:
            assert count == 0
            result = await _control(client, "check-dispatch", {**check, "release_profile": True})
            assert result.is_success, result.text
            text += "\n\n" + result.json()["text"]
        assert text.count(RULE) == 1 and "Подробный формат" not in text
        assert len((question + "\n\n" + text).encode()) <= 1800
        results.append(text)
    assert count == 2 and results[0] == results[1]

async def test_earlier_admission_cannot_authorize_a_later_dispatch(
    client: httpx.AsyncClient, kb_app: Any,  # noqa: F811
) -> None:
    runtime = kb_app.state.runtime
    graph = runtime.kb_me_graph
    graph.set_controls(graph.open().revision, chat=True)
    graph.admitted = frozenset({"reply_format"})
    fields, grant = await _open(client, "admission")
    check = {**fields, "request_id": "changed"}
    assert (await _control(client, "compose", {**check, "input": {"text": "Сравни металлы."}})).is_success
    graph.admitted = frozenset()
    assert (await _dispatch(client, fields, grant, "changed")).status_code == 409


async def test_recovering_history_while_off_does_not_queue_unconsented_learning(
    client: httpx.AsyncClient, kb_app: Any,  # noqa: F811
) -> None:
    runtime = kb_app.state.runtime
    fields, _ = await _open(client, "missing")
    answer = {"request_id": "missing", "asked_at": "2026-09-16T10:00:00Z",
              "question": FACT, "text": "Хорошо."}
    for enabled in (False, True):
        runtime.kb_memory.switch(enabled)
        result = await _control(client, "history", {**fields, "answers": [answer], "whole": True})
        assert result.status_code == 204, result.text
    with runtime.kb.db.read() as conn:
        rows = conn.execute(
            "SELECT x.question, x.answer, r.exchange_id FROM chat_exchanges x "
            "LEFT JOIN memory_read r ON r.exchange_id = x.id WHERE x.chat_id = ?", (fields["chat_id"],),
        ).fetchall()
        assert len(rows) == 1 and rows[0][0] == FACT and rows[0][1] == answer["text"]
        assert rows[0][2] is not None


async def test_closed_page_in_prepared_prefix_blocks_release(
    client: httpx.AsyncClient, kb_app: Any,  # noqa: F811
) -> None:
    from .chat_support import seed_library

    kb = kb_app.state.runtime.kb
    library = seed_library(kb)
    fields, grant = await _open(client, "closed")
    check = {**fields, "request_id": "page"}
    response = await _control(client, "compose", {
        **check, "defer_profile": True,
        "input": {"text": "Что здесь написано?", "context": {"open_page_id": library.concept}},
    })
    assert response.is_success and "Энтропия" in response.json()["text"]
    with kb.db.write() as conn:
        conn.execute("DELETE FROM pages WHERE id=?", (library.concept,))
    stale = await _control(client, "check-dispatch", {**check, "release_profile": True})
    assert stale.status_code == 409 and stale.json()["detail"] == "BB_SOURCES_CHANGED"
    assert (await _dispatch(client, fields, grant, "page")).status_code == 409


def test_suppression_precedes_search_candidate_cap(kb_app: Any) -> None:
    from skaz.knowledge.memory.recall import NEAR, memory_block
    from skaz.knowledge.memory.store import Source, add_fact

    world = World(kb_app.state.runtime.kb)
    world.chat("history", "2026-09-14", ("Я изучаю геологию.", "Ок."))
    visible = "На геологию я трачу час в неделю."
    hidden = [f"На геологию я трачу {value} минут." for value in range(NEAR)]
    with world.kb.db.write() as conn:
        row = conn.execute("SELECT * FROM chat_exchanges WHERE chat_id='history'").fetchone()
        for phrase in (visible, *hidden):
            add_fact(conn, "fact", phrase, [Source(row["id"], row["chat_id"], row["asked_at"])])
        text = memory_block(conn, world.library, "2026-09-15", "геологию", whole=False, excluded=hidden)
    assert visible in text and all(phrase not in text for phrase in hidden)


async def test_graph_revocation_evicts_bb_reader_and_resends_only_authorized_memory(
    client: httpx.AsyncClient, kb_app: Any,  # noqa: F811
) -> None:
    fields, grant = await _seed(client, kb_app)
    runtime = kb_app.state.runtime
    reader = runtime.kb_bb_me.reader
    request = {**fields, "input": {"text": "Приведи пример."}}
    response = await _control(client, "compose", {**request, "request_id": "first"})
    assert FACT in response.json()["text"] and RULE in response.json()["text"]
    assert (await _dispatch(client, fields, grant, "first")).status_code == 204
    assert reader._prepared is not None
    for enabled in (False, True):
        revision = runtime.kb_me_graph.open().revision
        change = await client.put("/kb/me", headers=MAIN, json={
            "enabled": enabled, "expected_revision": revision,
        })
        assert change.is_success and reader._prepared is None
        result = await _control(client, "compose", {**request, "request_id": "after-" + str(int(enabled))})
        assert result.is_success
        assert (FACT in result.json()["text"]) == enabled
        assert (RULE in result.json()["text"]) == enabled


async def test_dispatch_requires_the_actual_queue_digest_even_with_valid_grant(
    client: httpx.AsyncClient,  # noqa: F811
) -> None:
    from .test_bb_turn_receipts import _packet_hash

    fields, grant = await _open(client, "require-hash")
    check = {**fields, "request_id": "verify"}
    question = "Сравни расходы."
    prepared = await _control(client, "compose", {
        **check, "defer_profile": True, "input": {"text": question},
    })
    release = await _control(client, "check-dispatch", {**check, "release_profile": True})
    assert prepared.is_success and release.is_success
    path = f"/kb/mcp/bb/{fields['thread_id']}/dispatch/verify"
    headers = {"Authorization": "Bearer " + grant["grant"], "X-SKAZ-Dispatch-Key": grant["dispatch_key"]}
    assert (await client.post(path, headers=headers)).status_code == 409
    digest = _packet_hash("verify", question, release.json()["text"], prepared.json()["text"])
    assert (await client.post(path, headers={**headers, "X-SKAZ-Profile-Hash": digest})).status_code == 204


async def test_empty_preparation_keeps_distinct_slot_after_history_and_rules(
    client: httpx.AsyncClient,  # noqa: F811
) -> None:
    fields, grant = await _open(client, "empty")
    check = {**fields, "request_id": "question"}
    given = await _control(client, "compose", {
        **check, "available_tokens": 64, "input": {"text": "Hi"}, "defer_profile": True,
    })
    assert given.is_success, given.text
    prepared = given.json()["text"]
    assert prepared.strip() and "skaz_me_turn" not in prepared and "skaz_memory_turn" not in prepared
    result = await _control(client, "check-dispatch", {**check, "release_profile": True})
    assert result.is_success, result.text
    assert len("\n\n".join(("Hi", prepared, result.json()["text"])).encode()) <= 32
    assert (await _dispatch(client, fields, grant, "question")).status_code == 204


async def test_direct_empty_turn_has_no_deferred_slot(
    client: httpx.AsyncClient,  # noqa: F811
) -> None:
    fields, grant = await _open(client, "empty-direct")
    check = {**fields, "request_id": "direct"}
    result = await _control(client, "compose", {
        **check, "input": {"text": "Hello"}, "defer_profile": False,
    })
    assert result.is_success, result.text
    text = result.json()["text"]
    assert "<context/>" not in text and text.endswith("</reply_check>")
    assert (await _dispatch(client, fields, grant, "direct")).status_code == 204
