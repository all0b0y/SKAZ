"""What the agents of Explore do with topics, and how each of it is taken back.

The tools check that the user asked for it; the screen calls the same methods after a click. Every step is a
row of ``explore_calls``, so the screen shows it, the agent remembers it and Undo knows what to undo.
"""
from __future__ import annotations

import sqlite3
from collections.abc import Awaitable, Callable, Sequence
from contextlib import suppress

from ...native_io import disk_call
from ..api.contract_routes import ContractFailure
from ..api.schemas_calls import KbCallKind, KbTopicHandoffs
from ..api.schemas_explore import KbFunnelStart, KbSearchCorrection
from ..api.schemas_topics import NOTE_CHARS, NOTE_PAPERS, KbTopic, KbTopicUpdate
from ..errors import KnowledgeError, NotFound
from ..permissions.store import RunRef
from .calls import Call, CallStore
from .sorting import Sorter
from .specialist_copy import SpecialistCopy
from .topic_store import TopicConflict, paper_ref
from .topics import TopicDesk
from .watch_store import Every

#: The state of a topic each action leads to, and the one Undo returns to.
_TOPIC_STATE: dict[KbCallKind, tuple[str, bool]] = {
    "pin": ("pinned", True), "unpin": ("pinned", False),
    "archive": ("archived", True), "restore": ("archived", False),
}


class AgentActions:
    def __init__(self, desk: TopicDesk, calls: CallStore, copies: SpecialistCopy,
                 remove_material: Callable[[str], Awaitable[None]]) -> None:
        self.desk = desk
        self.calls = calls
        self.copies = copies
        self._remove_material = remove_material
        self.sorter = Sorter(desk, calls, remove_material)

    async def aclose(self) -> None:
        await self.sorter.aclose()

    # -- a one-time question ---------------------------------------------------------------------------

    async def ask(self, ref: RunRef, topic_id: str, question: str, work_ids: Sequence[str]) -> Call:
        topic = await disk_call(self.desk.store.topic, topic_id)
        call = await disk_call(self.calls.add, chat_id=ref.chat_id, request_id=ref.message_id, kind="ask",
                               topic_id=topic.id, state="running", text=question, title=topic.title)
        try:
            answer = await self.copies.answer(ref.chat_id, topic.id, question, work_ids)
        except BaseException:  # also when the user stops the answer
            await disk_call(self.calls.change, call.id, "failed")
            raise
        count = await disk_call(self.calls.in_a_row, ref.chat_id, topic.id)
        return await disk_call(self.calls.change, call.id, "done", answer=answer.model_dump(mode="json"),
                               in_a_row=count + 1)

    async def save(self, call_id: str) -> Call:
        """The user keeps this answer: it becomes a line of the topic's dossier."""
        call = await disk_call(self.calls.get, call_id)
        answer = call.answer
        if call.kind != "ask" or answer is None or call.topic_id is None:
            raise TopicConflict("There is no answer to keep.")
        if call.details.get("saved"):
            return call
        parts = [statement.text for statement in answer.from_papers] + [answer.conclusion]
        text = " ".join(part for part in parts if part)[:NOTE_CHARS]
        if not text:
            raise TopicConflict("There is no answer to keep.")
        papers = list({one.paper.work_id: one.paper for one in answer.from_papers}.values())
        note = await disk_call(self.desk.store.add_note, call.topic_id, kind="saved", text=text,
                               papers=papers[:NOTE_PAPERS], author="user")
        return await disk_call(self.calls.change, call.id, saved=note.id)

    # -- the way into a topic --------------------------------------------------------------------------

    async def open(self, ref: RunRef, topic_id: str, note: str, *, go: bool, others: Sequence[str]) -> Call:
        """``go``: the user asked for it. Otherwise it is an offer and the screen stays where it is."""
        topic = await disk_call(self.desk.store.topic, topic_id)
        known = {item.id for item in await disk_call(self.desk.store.topics, archived=False)}
        near = [other for other in dict.fromkeys(others) if other in known and other != topic.id][:2]
        return await disk_call(self.calls.add, chat_id=ref.chat_id, request_id=ref.message_id, kind="open",
                               topic_id=topic.id, text=note, title=topic.title, go=go, others=near)

    async def handoff(self, chat_id: str, topic_id: str, note: str) -> Call:
        """The user pressed the way into a topic: its specialist gets a note."""
        topic = await disk_call(self.desk.store.topic, topic_id)
        return await disk_call(self.calls.add, chat_id=chat_id, request_id="screen", kind="open",
                               topic_id=topic.id, text=note.strip(), title=topic.title, go=True)

    async def handoffs(self, topic_id: str) -> KbTopicHandoffs:
        live = await disk_call(self.desk.store.resolve, topic_id)
        return KbTopicHandoffs(items=await disk_call(self.calls.handoffs, live))

    async def take(self, call_id: str) -> str:
        note = await disk_call(self.calls.take, call_id)
        if note is None:
            raise TopicConflict("The specialist already has this note.")
        return note

    async def correct(self, call_id: str, text: str) -> Call:
        call = await disk_call(self.calls.get, call_id)
        if call.kind != "open" or not call.details.get("go"):
            raise NotFound("This note wasn't found.")
        if text.strip() == call.text:
            return call
        earlier = [*call.details.get("earlier", []), call.text]
        return await disk_call(self.calls.change, call.id, text=text.strip(), earlier=earlier)

    # -- a specialist looks into the conversation with the main agent ------------------------------------

    def look_back(self, count: int) -> list[sqlite3.Row]:
        """The end of the newest conversation with the main agent, oldest first."""
        with self.desk.kb.db.read() as connection:
            rows = connection.execute(
                "SELECT asked_at, question, answer FROM chat_exchanges WHERE chat_id = ("
                " SELECT e.chat_id FROM chat_exchanges e JOIN bb_chat_bindings b ON b.chat_id = e.chat_id"
                " WHERE json_extract(b.scope, '$.kind') = 'explore' AND b.archived_at_ms IS NULL"
                " ORDER BY datetime(e.asked_at) DESC, e.id DESC LIMIT 1) ORDER BY id DESC LIMIT ?",
                (count,)).fetchall()
        return rows[::-1]

    def looked(self, ref: RunRef, topic_id: str) -> Call:
        """The user sees that it happened."""
        return self.calls.add(chat_id=ref.chat_id, request_id=ref.message_id, kind="peek", topic_id=topic_id,
                              title=self.desk.store.topic(topic_id).title)

    # -- what the user asked to be done ----------------------------------------------------------------

    async def change_topic(self, ref: RunRef, kind: KbCallKind, topic_id: str) -> Call | None:
        """``None``: the topic is already like that."""
        topic = await disk_call(self.desk.store.topic, topic_id)
        field, wanted = _TOPIC_STATE[kind]
        if getattr(topic, field) == wanted:
            return None
        await disk_call(self.desk.store.update, topic.id, KbTopicUpdate.model_validate({field: wanted}))
        return await disk_call(self.calls.add, chat_id=ref.chat_id, request_id=ref.message_id, kind=kind,
                               topic_id=topic.id, title=topic.title)

    async def watch(self, ref: RunRef, topic_id: str, every: Every | None) -> Call | None:
        """``every``: how often to look for new papers, ``None``: no more. ``None`` back: it is like that."""
        topic = await disk_call(self.desk.store.topic, topic_id)
        now = topic.watch.every if topic.watch is not None and not topic.watch.asleep else None
        if now == every and (every is not None or topic.watch is None):
            return None
        await disk_call(self.desk.store.update, topic.id, KbTopicUpdate(watch=every or "off"))
        return await disk_call(self.calls.add, chat_id=ref.chat_id, request_id=ref.message_id,
                               kind="watch" if every else "unwatch", topic_id=topic.id, title=topic.title,
                               every=every, was=now)

    async def search(self, ref: RunRef, query: str, topic_id: str | None) -> Call:
        topic: KbTopic | None = None
        if topic_id is not None:
            topic = await disk_call(self.desk.store.topic, topic_id)
            if topic.state == "searching":
                raise TopicConflict("A search already runs in this topic.")
        call = await disk_call(self.calls.add, chat_id=ref.chat_id, request_id=ref.message_id, kind="search",
                               topic_id=topic.id if topic else None, state="running", text=query,
                               title=topic.title if topic else query)
        return await self._run(call)

    async def next_papers(self, ref: RunRef, topic_id: str) -> Call:
        topic = await disk_call(self.desk.store.topic, topic_id)
        if topic.state == "searching":
            raise TopicConflict("A search already runs in this topic.")
        call = await disk_call(self.calls.add, chat_id=ref.chat_id, request_id=ref.message_id, kind="search",
                               topic_id=topic.id, state="running", title=topic.title, act="next")
        return await self._run(call)

    async def correct_search(self, ref: RunRef, text: str, topic_id: str | None) -> Call:
        """The search that runs, in the given topic or in the only one that has it."""
        topics = await disk_call(self.desk.store.topics)
        working = [topic for topic in topics if topic.state == "searching"]
        if topic_id is not None:
            live = await disk_call(self.desk.store.resolve, topic_id)
            working = [topic for topic in working if topic.id == live]
        if len(working) != 1:
            raise TopicConflict("Several searches run now. Give the topic_id of the one the user means."
                                if working else "No search runs now. Start one with the corrected words.")
        topic = working[0]
        run_id = await self.desk.at_work(topic.id)
        if run_id is None:
            raise TopicConflict("The search has just ended.")
        run = await self.desk.funnel.correct(run_id, KbSearchCorrection(text=text))
        return await disk_call(self.calls.add, chat_id=ref.chat_id, request_id=ref.message_id, kind="search",
                               topic_id=topic.id, title=topic.title, act="correct", text=text, run_id=run_id,
                               note_id=run.notes[-1].id)

    async def add_paper(self, ref: RunRef, work_id: str) -> Call | None:
        """``None``: it is in Materials already."""
        found = await disk_call(self.desk.store.paper, work_id)
        if found is None:
            raise NotFound("No topic has a paper with this work_id. Copy it from skaz_topics.")
        row, topic_id = found
        paper = (await disk_call(self.desk.funnel.finding_views, [row]))[0]
        if paper.material_id is not None:
            return None
        ref_of = paper_ref(paper.work.model_dump(mode="json"), paper.read_url)
        call = await disk_call(self.calls.add, chat_id=ref.chat_id, request_id=ref.message_id, kind="add",
                               topic_id=topic_id, state="running", finding_id=row.id,
                               paper=ref_of.model_dump())
        return await self._run(call)

    async def allowed(self, call_id: str) -> Call:
        """The user has just allowed the catalogues: do what was waiting for it."""
        call = await disk_call(self.calls.get, call_id)
        if call.state != "waiting":
            raise TopicConflict("Nothing waits here.")
        return await self._run(await disk_call(self.calls.change, call.id, "running"))

    async def _run(self, call: Call) -> Call:
        funnel = self.desk.funnel
        try:
            if not await funnel.science_enabled():
                return await disk_call(self.calls.change, call.id, "waiting")
            if call.kind == "search" and call.details.get("act") == "next":
                assert call.topic_id is not None
                topic = await disk_call(self.desk.store.topic, call.topic_id)
                went = await self.desk.next(call.topic_id)
                archived = topic.id if topic.archived and went.did == "search" else None
                # A search the user has started meanwhile is theirs: this step can't take it back.
                return await disk_call(self.calls.change, call.id, "done", run_id=went.run_id, did=went.did,
                                       archived_topic=archived,
                                       portion=went.portion, lasting=went.did == "running")
            if call.kind == "search":
                # Even without an explicit topic the same request can reopen an archived one.
                before = {item.id: item.archived for item in await disk_call(self.desk.store.topics)}
                run = await funnel.start(KbFunnelStart(query=call.text, channels=["search"],
                                                       topic_id=call.topic_id))
                archived = run.topic_id if run.topic_id and before.get(run.topic_id) else None
                return await disk_call(self.calls.change, call.id, "done", topic_id=run.topic_id,
                                       archived_topic=archived,
                                       run_id=run.id, new_topic=run.topic_id not in before)
            material_id, fresh = await self.desk.add_paper(call.details["finding_id"])
            # Undo must not take away a copy that was there before.
            return await disk_call(self.calls.change, call.id, "done", material_id=material_id,
                                   lasting=not fresh)
        except ContractFailure as error:
            state = "waiting" if error.code == "consent_required" else "failed"
            return await disk_call(self.calls.change, call.id, state)  # type: ignore[arg-type]
        except BaseException:
            await disk_call(self.calls.change, call.id, "failed")
            raise

    # -- the way back ----------------------------------------------------------------------------------

    async def undo(self, call_id: str) -> Call:
        call = await disk_call(self.calls.get, call_id)
        if call.kind == "ask" and (note_id := call.details.get("saved")):
            if call.topic_id is not None:
                await disk_call(self.desk.store.end_note, call.topic_id, note_id)
            return await disk_call(self.calls.change, call.id, saved=None)
        if not call.can_undo:
            raise TopicConflict("This can't be undone any more.")
        if call.kind == "search":
            await self._undo_search(call)
        elif call.kind == "add":
            if material_id := call.details.get("material_id"):
                await self._remove_material(material_id)
        elif call.kind == "sort":
            await self.sorter.take_back(call)
        elif call.kind in ("watch", "unwatch") and call.topic_id is not None:
            was = KbTopicUpdate.model_validate({"watch": call.details.get("was") or "off"})
            await disk_call(self.desk.store.update, call.topic_id, was)
        elif call.topic_id is not None:
            field, wanted = _TOPIC_STATE[call.kind]
            await disk_call(self.desk.store.update, call.topic_id,
                            KbTopicUpdate.model_validate({field: not wanted}))
        return await disk_call(self.calls.change, call.id, "undone")

    async def _undo_search(self, call: Call) -> None:
        funnel, run_id = self.desk.funnel, str(call.details["run_id"])
        if call.details.get("act") == "correct":
            with suppress(NotFound):  # the user may have taken it back on the card of the search
                await funnel.drop_note(run_id, call.details["note_id"])
            return
        if call.details.get("did") == "papers":
            await disk_call(funnel.portions.withdraw, run_id, int(call.details["portion"]))
            return
        if call.details.get("did") == "wider":
            with suppress(KnowledgeError):  # it may have ended by itself
                await funnel.pause(run_id)
            return
        with suppress(NotFound):  # the user may have deleted it on the screen
            await self.desk.funnel.delete_search(call.details["run_id"])
            # Calls follow merges. Never put a different, surviving topic into the archive.
            if call.topic_id is not None and call.details.get("archived_topic") == call.topic_id:
                await disk_call(self.desk.store.update, call.topic_id, KbTopicUpdate(archived=True))
        if not call.details.get("new_topic") or call.topic_id is None:
            return
        with suppress(KnowledgeError):  # it may have gone with its only search
            page = await disk_call(self.desk.page, call.topic_id)
            # What the user has since put into the topic stays.
            if not page.searches and not page.notes and not page.chat_ids:
                await disk_call(self.desk.store.delete, call.topic_id)
