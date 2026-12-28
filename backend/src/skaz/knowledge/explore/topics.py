"""Topics for the screen and the agents: what the user does with them, their dossier and conversations."""
from __future__ import annotations

import re
from collections.abc import Awaitable, Callable, Mapping, Sequence
from datetime import UTC, datetime
from typing import Any

from pydantic import ValidationError

from ...native_io import disk_call
from ..agents.engine import EngineId
from ..answer_blocks.canvas import KbCanvasBlock
from ..api.contract_routes import ContractFailure
from ..api.schemas_explore import KbFinding, KbFunnelStart
from ..api.schemas_explore_common import KbAcknowledged, KbContinue
from ..api.schemas_science import SCIENCE_TOPIC_CHARS
from ..api.schemas_topics import (
    KbExploreOverview,
    KbTopic,
    KbTopicChat,
    KbTopicMerge,
    KbTopicNext,
    KbTopicNote,
    KbTopicNoteChange,
    KbTopicNoteCreate,
    KbTopicPage,
    KbTopicPaperRef,
    KbTopicPapers,
    KbTopicPapersShow,
    KbTopics,
    KbTopicUpdate,
)
from ..ids import utc_now_ms
from ..memory.words import folded, stems
from .night_store import NightStore
from .service import ExploreFunnel, _offset
from .topic_store import TopicConflict, TopicStore, paper_ref

MAIN_CHAT_TITLE = "Explore"
#: A drawing in a dossier. An answer has never come near it.
CANVAS_CHARS = 120_000
_SHOW: dict[KbTopicPapersShow, frozenset[str]] = {
    "all": frozenset({"new", "seen", "importing", "materials", "dismissed"}),
    "open": frozenset({"new", "seen", "importing"}),
    "added": frozenset({"materials"}),
    "dismissed": frozenset({"dismissed"}),
}


def _canvas(raw: dict[str, Any] | None) -> KbCanvasBlock | None:
    if raw is None:
        return None
    try:
        block = KbCanvasBlock.model_validate(raw)
    except ValidationError as error:
        raise ContractFailure(422, "invalid_request") from error
    if len(block.model_dump_json()) > CANVAS_CHARS:
        raise ContractFailure(422, "invalid_request")
    return block


def matches(words: str, work: Mapping[str, Any]) -> tuple[int, int]:
    """How many of the words the title of a paper has, and how many its abstract."""
    wanted = stems(words)
    title, abstract = (re.findall(r"\w+", folded(str(work.get(part) or "")).casefold())
                       for part in ("title", "abstract"))

    def hits(tokens: list[str]) -> int:
        return sum(stem in tokens if len(stem) == 2 else any(word.startswith(stem) for word in tokens)
                   for stem in wanted)

    return hits(title), hits(abstract)


class TopicDesk:
    def __init__(self, funnel: ExploreFunnel, *, engine: Callable[[], Awaitable[EngineId]]) -> None:
        self.funnel = funnel
        self.kb = funnel.kb
        self.store = TopicStore(funnel.kb.db)
        self.nights = NightStore(funnel.kb.db)
        #: The agent a new conversation starts with. The user can change it in the chat.
        self._engine = engine

    # -- reading ---------------------------------------------------------------------------------------

    async def topics(self, archived: bool = False) -> KbTopics:
        self.funnel.ensure_ready()
        return KbTopics(items=await disk_call(self.store.topics, archived=archived))

    async def overview(self) -> KbExploreOverview:
        self.funnel.ensure_ready()
        return await disk_call(self.store.overview)

    async def topic(self, topic_id: str) -> KbTopicPage:
        self.funnel.ensure_ready()
        return await disk_call(self.page, topic_id)

    def page(self, topic_id: str) -> KbTopicPage:
        topic = self.store.topic(topic_id)
        run_ids = self.store.run_ids(topic.id)
        runs = self.funnel.store.runs(run_ids)
        return KbTopicPage(
            topic=topic, notes=self._notes(topic.id),
            searches=self.funnel.search_views([runs[run_id] for run_id in run_ids if run_id in runs]),
            chat_ids=self.store.chat_ids(topic.id), aside=self.store.aside(topic.id),
            nights=self.nights.shown(topic.id, datetime.now(UTC)),
        )

    def _notes(self, topic_id: str) -> list[KbTopicNote]:
        """The dossier. A line also names the papers with the same idea as those it rests on."""
        twins: dict[str, list[KbTopicPaperRef]] = {}
        for row in self.store.papers(topic_id):
            if same_as := row.details.get("same_as"):
                paper = paper_ref(row.details["work"], row.details.get("read_url"))
                twins.setdefault(same_as, []).append(paper)
        notes = []
        for note in self.store.notes(topic_id):
            own = {paper.work_id for paper in note.papers}
            also = [paper for top in note.papers for paper in twins.get(top.work_id, [])
                    if paper.work_id not in own]
            notes.append(note.model_copy(update={"also": also}))
        return notes

    async def papers(self, topic_id: str, show: KbTopicPapersShow = "all", cursor: str | None = None,
                     limit: int = 30) -> KbTopicPapers:
        self.funnel.ensure_ready()
        offset = _offset(cursor)
        found = await disk_call(self.paper_views, topic_id, show)
        more = offset + limit < len(found)
        return KbTopicPapers(items=found[offset : offset + limit],
                             next_cursor=str(offset + limit) if more else None)

    async def at_work(self, topic_id: str) -> str | None:
        """The search of the topic that runs now."""
        for run_id in await disk_call(self.store.run_ids, topic_id):
            job = await disk_call(self.funnel.job_store.get, run_id)
            if job is not None and job.state in ("running", "queued"):
                return run_id
        return None

    async def next(self, topic_id: str) -> KbTopicNext:
        """Show waiting papers, then resume the newest paused search before starting another."""
        self.funnel.ensure_ready()
        live = await disk_call(self.store.resolve, topic_id)
        run_ids = await disk_call(self.store.run_ids, live)
        if at_work := await self.at_work(live):
            return KbTopicNext(did="running", run_id=at_work)
        runs = await disk_call(self.funnel.store.runs, run_ids)
        for run_id in run_ids:
            if run_id in runs and (portion := await disk_call(self.funnel.portions.bring, runs[run_id])):
                return KbTopicNext(did="papers", run_id=run_id, portion=portion)
        run_ids = [run_id for run_id in run_ids if run_id in runs and not runs[run_id].request.get("watch")]
        for run_id in run_ids:
            job = await disk_call(self.funnel.job_store.get, run_id)
            if job is None or job.state != "paused" or job.checkpoint is None:
                continue
            if job.retry_at is not None and job.retry_at > datetime.now(UTC):
                spent = job.stop_reason == "openalex_daily_limit"
                raise TopicConflict(
                    ("OpenAlex's free limit for today is used up." if spent else "The catalogue is busy.")
                    + f" This search can go on after {job.retry_at.astimezone():%Y-%m-%d %H:%M}.")
            await self.funnel.resume(job.id, KbContinue(
                checkpoint_id=job.checkpoint.id, revision=job.checkpoint.revision))
            return KbTopicNext(did="wider", run_id=job.id)
        topic = await disk_call(self.store.topic, live)
        queries = (str(runs[run_id].request.get("query") or "") for run_id in run_ids)
        query = next(filter(None, queries), topic.ask or topic.title)[:SCIENCE_TOPIC_CHARS]
        run = await self.funnel.start(KbFunnelStart(query=query, channels=["search"], topic_id=live))
        return KbTopicNext(did="search", run_id=run.id)

    def paper_views(self, topic_id: str, show: KbTopicPapersShow = "all") -> list[KbFinding]:
        rows = self.store.papers(self.store.resolve(topic_id))
        return [paper for paper in self.funnel.finding_views(rows) if paper.state in _SHOW[show]]

    def find_papers(self, words: str, limit: int) -> list[tuple[KbFinding, str]]:
        """Papers of all topics with these words, each with its topic. What a title says goes first."""
        found = [(marks, row, topic_id) for row, topic_id in self.store.everywhere()
                 if any(marks := matches(words, row.details["work"]))]
        found.sort(key=lambda one: one[0], reverse=True)
        papers = self.funnel.finding_views([row for _, row, _ in found[:limit]])
        return list(zip(papers, [topic_id for *_, topic_id in found[:limit]], strict=True))

    async def add_paper(self, finding_id: str) -> tuple[str | None, bool]:
        """The copy in Materials, and whether it is a new one: the library may have had the paper already."""
        started = utc_now_ms()
        saved = await self.funnel.add_to_materials(finding_id)
        material = await disk_call(self.kb.material_repo.get, saved.material_id or "")
        return saved.material_id, material is not None and material.created_at[:19] >= started[:19]

    # -- the user's hand -------------------------------------------------------------------------------

    async def update(self, topic_id: str, body: KbTopicUpdate) -> KbTopic:
        self.funnel.ensure_ready()
        await disk_call(self.store.update, topic_id, body)
        return await disk_call(self.store.topic, topic_id)

    async def merge(self, topic_id: str, body: KbTopicMerge) -> KbTopic:
        self.funnel.ensure_ready()
        return await disk_call(self.store.topic, await disk_call(self.store.merge, topic_id, body.into))

    async def delete(self, topic_id: str) -> KbAcknowledged:
        """The app deletes the conversations first (``KbTopicPage.chat_ids``), else this is refused."""
        self.funnel.ensure_ready()
        live = await disk_call(self.store.resolve, topic_id)
        if await disk_call(self.store.chat_ids, live):
            raise ContractFailure(409, "conflict")
        await self.funnel.halt(await disk_call(lambda: self.store.run_ids(live, quiet=True)))
        await disk_call(self.store.delete, live)
        return KbAcknowledged()

    # -- the dossier -----------------------------------------------------------------------------------

    async def add_note(self, topic_id: str, body: KbTopicNoteCreate) -> KbTopicNote:
        self.funnel.ensure_ready()
        return await disk_call(self.write_note, topic_id, body, "user")

    def write_note(self, topic_id: str, body: KbTopicNoteCreate, author: str) -> KbTopicNote:
        live = self.store.resolve(topic_id)
        return self.store.add_note(live, kind=body.kind, text=body.text, author=author,
                                   papers=self._refs(live, body.work_ids), canvas=_canvas(body.canvas))

    async def change_note(self, topic_id: str, note_id: str, body: KbTopicNoteChange) -> KbTopicNote:
        self.funnel.ensure_ready()
        return await disk_call(self.rewrite_note, topic_id, note_id, body, "user")

    def rewrite_note(self, topic_id: str, note_id: str, body: KbTopicNoteChange, author: str) -> KbTopicNote:
        live = self.store.resolve(topic_id)
        before = self.store.note(live, note_id).note
        papers = before.papers if body.work_ids is None else self._refs(live, body.work_ids, before.papers)
        return self.store.add_note(live, kind=body.kind or before.kind, text=body.text or before.text,
                                   papers=papers, author=author, replaces=note_id, canvas=before.canvas)

    async def remove_note(self, topic_id: str, note_id: str) -> KbAcknowledged:
        self.funnel.ensure_ready()
        await disk_call(self.store.end_note, topic_id, note_id)
        return KbAcknowledged()

    async def restore_note(self, topic_id: str, note_id: str) -> KbTopicNote:
        """Undo of a change or a removal."""
        self.funnel.ensure_ready()
        return await disk_call(self.store.restore_note, topic_id, note_id)

    async def undo_night(self, topic_id: str, night_id: str) -> KbAcknowledged:
        self.funnel.ensure_ready()
        await disk_call(self.nights.undo, topic_id, night_id, datetime.now(UTC))
        return KbAcknowledged()

    async def return_paper(self, topic_id: str, work_id: str) -> KbAcknowledged:
        """A paper that was set aside may be offered again, also after its search was deleted."""
        self.funnel.ensure_ready()
        live = await disk_call(self.store.resolve, topic_id)
        if work_id not in {paper.work_id for paper in await disk_call(self.store.aside, live)}:
            raise ContractFailure(404, "not_found")
        await disk_call(self.funnel.store.set_dismissed, work_id, False)
        return KbAcknowledged()

    def _refs(self, topic_id: str, work_ids: Sequence[str],
              kept: Sequence[KbTopicPaperRef] = ()) -> list[KbTopicPaperRef]:
        """Only papers of this topic, or those the line already rests on."""
        known = {paper.work_id: paper for paper in kept}
        known |= {row.work_id: paper_ref(row.details["work"], row.details.get("read_url"))
                  for row in self.store.papers(topic_id)}
        if any(work_id not in known for work_id in work_ids):
            raise ContractFailure(422, "invalid_request")
        return [known[work_id] for work_id in dict.fromkeys(work_ids)]

    # -- conversations ---------------------------------------------------------------------------------

    async def open_chat(self, topic_id: str) -> KbTopicChat:
        """The one conversation of the topic, created on the first call."""
        self.funnel.ensure_ready()
        engine = await self._engine()
        return KbTopicChat(chat_id=await disk_call(self._topic_chat, topic_id, engine))

    async def open_main_chat(self) -> KbTopicChat:
        """An empty conversation with the main agent. One that was opened and not used is reused."""
        self.funnel.ensure_ready()
        engine = await self._engine()
        return KbTopicChat(chat_id=await disk_call(self._main_chat, engine))

    def _topic_chat(self, topic_id: str, engine: EngineId) -> str:
        from ..mcp.bb_adoptions import active_library_id, insert_shell, pending_adoption
        from ..mcp.bb_models import TopicSources

        library_id = active_library_id(self.kb)
        with self.kb.db.write() as connection:
            topic = self.store.topic(topic_id)
            if topic.chat_id is not None:
                bound = connection.execute(
                    "SELECT 1 FROM bb_chat_bindings WHERE chat_id = ? AND library_id = ?"
                    " AND archived_at_ms IS NULL", (topic.chat_id, library_id)).fetchone()
                if bound is not None or pending_adoption(connection, topic.chat_id, library_id) is not None:
                    return topic.chat_id
            shell = insert_shell(connection, library_id, TopicSources(kind="topic", topic_id=topic.id),
                                 title=topic.title, engine=engine, folder_id=None)
            self.store.set_chat(connection, topic.id, shell.id)
            return shell.id

    def _main_chat(self, engine: EngineId) -> str:
        from ..mcp.bb_adoptions import active_library_id, insert_shell, pending_adoption
        from ..mcp.bb_models import ExploreSources

        library_id = active_library_id(self.kb)
        with self.kb.db.write() as connection:
            for row in connection.execute(
                "SELECT chat_id FROM bb_chat_adoptions WHERE library_id = ?"
                " AND json_extract(scope, '$.kind') = 'explore'", (library_id,)
            ).fetchall():
                if pending_adoption(connection, row[0], library_id) is not None:
                    return str(row[0])
            return insert_shell(connection, library_id, ExploreSources(kind="explore"),
                                title=MAIN_CHAT_TITLE, engine=engine, folder_id=None).id
