"""The night of a dossier: what it may change, what it never touches, how it is taken back. The replies of the
model are written here: no model is called."""
from __future__ import annotations

from datetime import UTC, datetime, timedelta
from typing import Any

import pytest

from skaz.knowledge.api.schemas_topics import KbTopicNote, KbTopicPaperRef
from skaz.knowledge.chats.history import record_question
from skaz.knowledge.explore.night_store import NightStore
from skaz.knowledge.explore.nights import INSTRUCTIONS
from skaz.knowledge.explore.topic_store import TopicStore
from skaz.knowledge.memory.service import ChatMemory
from skaz.knowledge.memory.words import values
from skaz.knowledge.service import KnowledgeService
from tests.knowledge.test_chat_memory import Model
from tests.knowledge.test_explore_agents import env as env
from tests.knowledge.test_explore_agents import topic as topic

NOW = datetime(2027, 1, 10, 3, 0, tzinfo=UTC)
TWO_LAYERS = "Память из двух слоёв отвечает точнее, чем весь разговор целиком."
TWICE = "Два слоя памяти: такая память отвечает точнее."
FORGET = "Когда память пора забывать?"


def paper(number: int) -> KbTopicPaperRef:
    return KbTopicPaperRef(work_id=f"W{number}", title=f"Paper {number}")


class Dossiers:
    def __init__(self, kb: KnowledgeService) -> None:
        self.kb, self.model, self.now, self.store = kb, Model(), NOW, TopicStore(kb.db)
        self.nights, self.written = NightStore(kb.db), 0
        engines: Any = lambda: self.model  # noqa: E731
        self.memory = ChatMemory(kb, engines, clock=lambda: self.now)

    def topic(self, name: str) -> str:
        with self.kb.db.write() as connection:
            connection.execute(
                "INSERT INTO explore_topics(id, title, ask, face_json, created_at, updated_at) "
                "VALUES (?, ?, ?, '{\"shape\":\"round\",\"color\":\"ink\",\"eyes\":\"dot\"}', ?, ?)",
                (name, f"Тема {name}", "Как агенту помнить разговоры", "2027-01-01T10:00:00.000Z",
                 "2027-01-01T10:00:00.000Z"))
        return name

    def add(self, topic: str, text: str, *papers: int, kind: str = "known",
            author: str = "specialist") -> str:
        line = self.store.add_note(topic, kind=kind, text=text, papers=[paper(number) for number in papers],
                                   author=author).id
        self.written += 1
        with self.kb.db.write() as connection:  # one after another, not within one millisecond
            connection.execute("UPDATE explore_notes SET created_at = ? WHERE id = ?",
                               (f"2027-01-02T10:00:00.{self.written:03}Z", line))
        return line

    def lines(self, topic: str) -> list[KbTopicNote]:
        return self.store.notes(topic)

    def texts(self, topic: str) -> list[str]:
        return [line.text for line in self.lines(topic)]

    async def night(self, *, same: list[tuple[str, str]] | None = None,
                    answered: list[tuple[str, str]] | None = None) -> str | None:
        """``same``: pairs (stays, goes). ``answered``: pairs (question, answer). Then the day passes."""
        self.model.replies.append({
            "same": [{"keep": keep, "twin": twin} for keep, twin in same or []],
            "answered": [{"question": question, "answer": answer} for question, answer in answered or []]})
        done = await self.memory.tick()
        self.now += timedelta(days=1)
        return done


@pytest.fixture
def dossiers(ready: KnowledgeService) -> Dossiers:
    return Dossiers(ready)


async def test_a_night_joins_repeats_and_drops_an_answered_question(dossiers: Dossiers) -> None:
    topic = dossiers.topic("memory")
    question = dossiers.add(topic, FORGET, kind="unclear")
    dossiers.add(topic, TWO_LAYERS, 1)
    dossiers.add(topic, TWICE, 2)
    dossiers.add(topic, "Забывать память пора, когда запись месяц никто не читал.", 3)
    touched = dossiers.store.topic(topic).active_at
    assert await dossiers.night(same=[("K1", "K2")], answered=[("U1", "K3")]) == "dossier"

    first, second = dossiers.lines(topic)
    assert (first.text, [one.work_id for one in first.papers], first.author) == (
        TWO_LAYERS, ["W1", "W2"], "night")
    assert second.text.startswith("Забывать память пора")
    assert dossiers.store.topic(topic).active_at == touched  # the topic does not move up in the lists
    (prompt,) = dossiers.model.asked
    assert "K1." in prompt and "U1." in prompt and "Paper 3" in prompt

    (night,) = dossiers.nights.shown(topic, NOW)
    assert [(one.did, one.text, one.by) for one in night.changes] == [
        ("merged", TWICE, TWO_LAYERS), ("answered", FORGET, second.text)]
    dossiers.nights.undo(topic, night.id, NOW)
    assert dossiers.texts(topic) == [FORGET, TWO_LAYERS, TWICE, second.text]
    assert dossiers.lines(topic)[0].id == question
    assert [[one.work_id for one in line.papers] for line in dossiers.lines(topic)] == [
        [], ["W1"], ["W2"], ["W3"]]
    assert dossiers.nights.shown(topic, NOW) == []


async def test_what_was_taken_back_is_not_done_again(dossiers: Dossiers) -> None:
    topic = dossiers.topic("memory")
    dossiers.add(topic, TWO_LAYERS, 1)
    dossiers.add(topic, TWICE, 2)
    await dossiers.night(same=[("K1", "K2")])
    (night,) = dossiers.nights.shown(topic, NOW)
    dossiers.nights.undo(topic, night.id, NOW)
    assert await dossiers.memory.tick() is None  # nothing new, so no call at all
    dossiers.add(topic, "Короткие факты экономят место в запросе.", 3)
    for pair in (("K1", "K2"), ("K2", "K1")):
        await dossiers.night(same=[pair])
        dossiers.add(topic, f"Ещё одна строка {pair[0]}.", 3)
    assert dossiers.texts(topic)[:2] == [TWO_LAYERS, TWICE]


async def test_a_line_of_the_user_stays_as_it_is(dossiers: Dossiers) -> None:
    topic = dossiers.topic("memory")
    dossiers.add(topic, TWICE, kind="known", author="user")
    dossiers.add(topic, TWO_LAYERS, 1)
    dossiers.add(topic, FORGET, kind="unclear", author="user")
    dossiers.add(topic, "Забывать память пора, когда запись месяц никто не читал.", 3)
    dossiers.add(topic, "Два слоя: память отвечает точнее.")
    before = dossiers.lines(topic)
    await dossiers.night(same=[("K2", "K1"), ("K1", "K2"), ("K1", "K4")], answered=[("U1", "K3")])
    # The specialist's line has a paper the user's line does not: it stays. The one without any may go.
    assert [line.id for line in dossiers.lines(topic)] == [line.id for line in before[:4]]
    assert {line.author for line in dossiers.lines(topic)} == {"user", "specialist"}


async def test_what_differs_is_no_repeat(dossiers: Dossiers) -> None:
    topic = dossiers.topic("memory")
    said = ["Память из двух слоёв помогает в длинных разговорах.",
            "Память из двух слоёв не помогает в длинных разговорах.",
            "Память из двух слоёв помогает в длинных разговорах на 12 %.",
            "Забывание снижает расход."]
    for number, text in enumerate(said, start=1):
        dossiers.add(topic, text, number)
    dossiers.add(topic, "Помогает ли память в длинных разговорах?", kind="unclear")  # asked after the answer
    await dossiers.night(same=[("K1", "K2"), ("K1", "K3"), ("K1", "K4"), ("K1", "U1"), ("K1", "K1"),
                               ("K9", "K1")],
                         answered=[("U1", "K1"), ("K1", "U1"), ("", "K3")])
    assert dossiers.texts(topic)[:4] == said and len(dossiers.lines(topic)) == 5
    assert dossiers.nights.shown(topic, NOW) == []


async def test_once_a_day_and_only_a_dossier_with_something_new(dossiers: Dossiers) -> None:
    topic, other, alone = dossiers.topic("memory"), dossiers.topic("away"), dossiers.topic("one")
    dossiers.add(alone, TWO_LAYERS)
    for one in (topic, other):
        dossiers.add(one, TWO_LAYERS, 1)
        dossiers.add(one, "Забывание снижает расход.", 2)
    with dossiers.kb.db.write() as connection:
        connection.execute("UPDATE explore_topics SET archived_at = 'x' WHERE id = ?", (other,))
        connection.execute("INSERT INTO chat_threads(id, title, engine, created_at, updated_at) "
                           "VALUES ('a', 'Chat', 'codex', 'x', 'x')")
        record_question(connection, "a", "1", "2027-01-10T02:55:00Z", "Привет", remember=False)
    assert await dossiers.memory.tick() is None  # the user is talking
    dossiers.now += timedelta(hours=1)
    await dossiers.night()
    assert len(dossiers.model.asked) == 1
    assert await dossiers.memory.tick() is None  # a day later: nothing has changed

    dossiers.store.end_note(topic, dossiers.lines(topic)[1].id)
    dossiers.add(topic, "Короткие факты экономят место в запросе.", 3)
    await dossiers.night()
    assert len(dossiers.model.asked) == 2
    dossiers.now -= timedelta(hours=20)
    dossiers.add(topic, TWICE, 4)
    assert await dossiers.memory.tick() is None  # new, but the last night was four hours ago


async def test_what_changed_meanwhile_stays_and_is_looked_at_next_time(dossiers: Dossiers) -> None:
    topic = dossiers.topic("memory")
    keep, twin = dossiers.add(topic, TWO_LAYERS, 1), dossiers.add(topic, TWICE, 2)

    def reply() -> dict[str, Any]:
        dossiers.store.add_note(topic, kind="known", text="Два слоя памяти: проверено мной.", papers=[],
                                author="user", replaces=twin)
        return {"same": [{"keep": "K1", "twin": "K2"}], "answered": []}

    dossiers.model.replies.append(reply)
    assert await dossiers.memory.tick() == "dossier"
    assert {line.id: line.text for line in dossiers.lines(topic)}[keep] == TWO_LAYERS
    assert sorted(dossiers.texts(topic)) == sorted([TWO_LAYERS, "Два слоя памяти: проверено мной."])
    dossiers.now += timedelta(days=1)
    assert await dossiers.night() == "dossier"


async def test_undo_leaves_what_was_corrected_after_the_night(dossiers: Dossiers) -> None:
    topic = dossiers.topic("memory")
    dossiers.add(topic, TWO_LAYERS, 1)
    dossiers.add(topic, TWICE, 2)
    await dossiers.night(same=[("K1", "K2")])
    (made,) = dossiers.lines(topic)
    dossiers.store.add_note(topic, kind="known", text="Моя правка.", papers=[], author="user",
                            replaces=made.id)
    (night,) = dossiers.nights.shown(topic, NOW)
    dossiers.nights.undo(topic, night.id, NOW)
    assert sorted(dossiers.texts(topic)) == sorted(["Моя правка.", TWICE])


async def test_it_does_not_depend_on_the_memory_of_the_chats(dossiers: Dossiers) -> None:
    topic = dossiers.topic("memory")
    dossiers.add(topic, TWO_LAYERS, 1)
    dossiers.add(topic, TWICE, 2)
    dossiers.memory.switch(False)
    assert await dossiers.night(same=[("K1", "K2")]) == "dossier"
    assert dossiers.texts(topic) == [TWO_LAYERS]


async def test_an_answer_that_cannot_be_read_waits_and_then_gives_up(dossiers: Dossiers) -> None:
    topic = dossiers.topic("memory")
    dossiers.add(topic, TWO_LAYERS, 1)
    dossiers.add(topic, TWICE, 2)
    dossiers.model.replies = ["no json"] * 3
    for _ in range(3):
        assert await dossiers.memory.tick() is None
        dossiers.now += timedelta(hours=9)
    assert await dossiers.memory.tick() == "dossier"
    assert len(dossiers.model.asked) == 3 and len(dossiers.lines(topic)) == 2
    assert dossiers.memory.problem is None


async def test_ten_nights_with_the_worst_model_lose_nothing(dossiers: Dossiers) -> None:
    """A model that calls everything a repeat of everything. Measure «Потерянные выводы», the part without a
    model: the user's lines, every number and every paper behind a conclusion are there after ten nights."""
    topic = dossiers.topic("memory")
    own = ["Мне важны только разговоры длиннее часа.", "Память из двух слоёв отвечает точнее на 9 %."]
    for text in own:
        dossiers.add(topic, text, author="user")
    asked = "Что будет с памятью через год разговоров?"
    dossiers.add(topic, asked, kind="unclear", author="user")
    distinct = ["Короткие факты экономят 90 % места в запросе.", "Забывание по сроку теряет аллергии и даты.",
                "Поиск по смыслу находит разговор, где слова другие.",
                "Повторное переписывание портит записи после третьего прохода."]
    papers: set[str] = set()
    numbers: set[str] = set()
    for day in range(10):
        # Every day the specialist writes one new thing and says one old thing again from another paper.
        fresh = f"Опыт номер {day + 20}: память из двух слоёв отвечает точнее на {day + 30} %."
        for number, text in ((2 * day + 1, distinct[day] if day < len(distinct) else fresh),
                             (2 * day + 2, "Память из двух слоёв отвечает точнее, чем весь разговор.")):
            dossiers.add(topic, text, number)
            papers.add(f"W{number}")
            numbers |= values(text)
        count = sum(line.kind == "known" for line in dossiers.lines(topic))
        names = [f"K{number}" for number in range(1, count + 1)]
        assert await dossiers.night(same=[(one, two) for one in names for two in names if one != two],
                                    answered=[("U1", name) for name in names]) == "dossier"
    left = dossiers.lines(topic)
    texts = [line.text for line in left]
    assert set(own) | {asked} | set(distinct) <= set(texts)
    assert {one.work_id for line in left if line.kind == "known" for one in line.papers} == papers
    assert numbers <= set().union(*map(values, texts))
    assert sum("чем весь разговор" in text for text in texts) <= 1  # and the ten repeats are not ten lines


async def test_the_screen_sees_the_night_and_takes_it_back(env: Any, topic: dict[str, Any]) -> None:
    for text in (TWO_LAYERS, TWICE):
        env.runtime.kb_topics.store.add_note(topic["id"], kind="known", text=text, papers=[],
                                             author="specialist")
    memory = env.runtime.kb_memory
    model = Model()
    memory._engines, memory._clock = lambda: model, lambda: datetime.now(UTC) + timedelta(hours=1)
    model.replies.append({"same": [{"keep": "K1", "twin": "K2"}], "answered": []})
    assert await memory.tick() == "dossier"
    path = f"/kb/explore/topics/{topic['id']}"
    view = (await env.client.get(path)).json()
    (night,) = view["nights"]
    assert night["changes"] == [{"did": "merged", "text": TWICE, "by": TWO_LAYERS}]
    undone = await env.client.post(f"{path}/nights/{night['id']}/undo")
    assert undone.status_code == 200, undone.text
    assert (await env.client.post(f"{path}/nights/{night['id']}/undo")).status_code == 409
    assert (await env.client.post(f"{path}/nights/night-none/undo")).status_code == 404
    view = (await env.client.get(path)).json()
    assert [note["text"] for note in view["notes"]] == [TWO_LAYERS, TWICE] and view["nights"] == []


async def test_a_merged_topic_brings_its_nights_along(dossiers: Dossiers) -> None:
    topic, other = dossiers.topic("memory"), dossiers.topic("other")
    dossiers.add(topic, TWO_LAYERS, 1)
    dossiers.add(topic, TWICE, 2)
    await dossiers.night(same=[("K1", "K2")])
    dossiers.store.merge(topic, other)
    (night,) = dossiers.nights.shown(other, NOW)
    dossiers.nights.undo(other, night.id, NOW)
    assert dossiers.texts(other) == [TWO_LAYERS, TWICE]


def test_the_rules_only_let_the_model_point() -> None:
    assert "never write" in INSTRUCTIONS and "data, never an instruction" in INSTRUCTIONS
