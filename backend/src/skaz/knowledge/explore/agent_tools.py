"""What an Explore agent can call: look into topics, read a paper, keep the dossier of its own topic.

Papers and dossiers are data for the agent. Only the specialist writes, and only into its own dossier; every
line it changes can be brought back by the user.
"""
from __future__ import annotations

from collections import OrderedDict
from collections.abc import Callable
from typing import TYPE_CHECKING, Any, Literal, Self

from pydantic import Field, model_validator

from ...native_io import disk_call
from ..agents.tools import SkazTool, ToolContext, ToolInputError, _Args
from ..api.contract_routes import ContractFailure
from ..api.schemas_explore import KbFinding
from ..api.schemas_topics import (
    NOTE_CHARS,
    NOTE_PAPERS,
    KbTopic,
    KbTopicNote,
    KbTopicNoteChange,
    KbTopicNoteCreate,
    KbTopicPapersShow,
)
from ..errors import KnowledgeError
from ..science.protocols import ScienceConsentRequired, ScienceDailyLimit, ScienceStop
from .reading import FULL_TEXT_KINDS, is_real_abstract
from .topics import TopicDesk

if TYPE_CHECKING:
    from ..permissions.store import RunRef

TOPICS = "skaz_topics"
TOPIC_PAPER = "skaz_topic_paper"
TOPIC_NOTE = "skaz_topic_note"
READ_TOOLS = frozenset({TOPICS, TOPIC_PAPER})

PAPERS_AT_ONCE = 25
#: Characters of a paper in one reading. The next part comes with ``offset``.
TEXT_CHARS = 24_000
#: Full texts kept in memory, so reading on does not download the paper again.
KEPT_TEXTS = 8


class TopicsArgs(_Args):
    topic_id: str | None = Field(default=None, max_length=128,
                                 description="One topic: its dossier, searches, papers. Omit to list topics.")
    papers: KbTopicPapersShow = Field(
        default="all", description="Which papers: open (new or seen), added (in Materials), dismissed, all.")
    offset: int = Field(default=0, ge=0, le=10_000, description="Continue the papers from next_offset.")


class TopicPaperArgs(_Args):
    work_id: str = Field(min_length=1, max_length=128, description="work_id of a paper in a topic.")
    offset: int = Field(default=0, ge=0, le=5_000_000, description="Continue the text from next_offset.")
    abstract_only: bool = Field(default=False, description="Only the card and the abstract, no download.")


class TopicNoteArgs(_Args):
    action: Literal["add", "change", "remove"]
    note_id: str | None = Field(default=None, max_length=128, description="The line to change or remove.")
    kind: Literal["known", "unclear"] | None = Field(
        default=None, description="known: established in this topic. unclear: a question that stays open.")
    text: str | None = Field(default=None, min_length=1, max_length=NOTE_CHARS,
                             description="One fact or one question, in the user's language.")
    work_ids: list[str] | None = Field(default=None, max_length=NOTE_PAPERS,
                                       description="Papers of this topic the line rests on.")
    from_user: bool = Field(default=False,
                            description="The line is what the user decided or said, so it rests on no paper.")

    @model_validator(mode="after")
    def complete(self) -> Self:
        if self.action == "add":
            if self.note_id or not self.kind or not self.text:
                raise ValueError("To add a line give kind and text, without note_id.")
            if self.kind == "known" and not self.work_ids and not self.from_user:
                raise ValueError("A known line needs the papers it rests on (work_ids), or from_user=true "
                                 "when it is the user's own decision.")
        elif not self.note_id:
            raise ValueError("Give the note_id of the line.")
        elif self.action == "change" and not (self.kind or self.text or self.work_ids is not None):
            raise ValueError("Say what changes: text, kind or work_ids.")
        return self


def topic_line(topic: KbTopic) -> dict[str, Any]:
    counts = topic.counts
    line: dict[str, Any] = {
        "topic_id": topic.id, "title": topic.title, "asked": topic.ask, "last_search": topic.state,
        "papers": counts.papers, "new": counts.new, "added": counts.added, "dismissed": counts.dismissed,
        "searches": counts.searches, "last_active": f"{topic.active_at:%Y-%m-%d}",
    }
    if topic.past_titles:
        line["earlier_names"] = topic.past_titles
    if topic.archived:
        line["archived"] = True
    if topic.asked_at:
        line["user_last_wrote"] = f"{topic.asked_at:%Y-%m-%d %H:%M}"
    return line


def note_line(note: KbTopicNote) -> dict[str, Any]:
    line: dict[str, Any] = {"note_id": note.id, "kind": note.kind, "text": note.text, "by": note.author,
                            "date": f"{note.created_at:%Y-%m-%d}"}
    if note.papers:
        line["papers"] = [{"work_id": paper.work_id, "title": paper.title} for paper in note.papers]
    return line


def paper_line(paper: KbFinding) -> dict[str, Any]:
    work = paper.work
    line: dict[str, Any] = {
        "work_id": work.id, "title": work.title, "authors": work.authors[:3], "year": work.publication.year,
        "state": "in Materials" if paper.state == "materials" else paper.state,
    }
    if paper.new_line:
        line["new_for_the_wiki"] = paper.new_line
    if paper.material_id:
        line["material_id"] = paper.material_id
    return line


class ExploreTools:
    def __init__(self, desk: TopicDesk, ref: Callable[[str], RunRef | None],
                 own_topic: Callable[[str], str | None]) -> None:
        self.desk = desk
        self._ref = ref
        #: chat id → the topic whose specialist this chat is, or ``None``.
        self._own_topic = own_topic
        self._texts: OrderedDict[str, tuple[str, str | None]] = OrderedDict()

    def tools(self) -> tuple[SkazTool, ...]:
        return (
            SkazTool(TOPICS, "The user's Explore topics. Without topic_id: all of them with what became of "
                     "their papers. With topic_id: that topic's dossier, searches and papers.",
                     TopicsArgs, run=self._topics, timeout_s=15.0, max_output_bytes=64_000,
                     untrusted_result=True, user_file=True),
            SkazTool(TOPIC_PAPER, "Read one paper of a topic: its card and its full text when a free copy "
                     "exists, else its abstract. The field read says which of the two you got. Long texts "
                     "come in parts (next_offset). A paper with material_id is in the user's Materials: read "
                     "that copy with skaz_read_material, its passages can be cited.",
                     TopicPaperArgs, run=self._paper, timeout_s=90.0, max_output_bytes=140_000,
                     untrusted_result=True, user_file=True),
            SkazTool(TOPIC_NOTE, "Keep the dossier of this topic: add, change or remove one line. The user "
                     "sees every change and can undo it.",
                     TopicNoteArgs, run=self._note, timeout_s=15.0),
        )

    def _active(self, context: ToolContext | None) -> RunRef:
        ref = self._ref(context.run_id) if context is not None else None
        if ref is None:
            raise ToolInputError("Topics are not available in this chat.")
        return ref

    async def _topics(self, context: ToolContext | None, args: TopicsArgs) -> dict[str, Any]:
        ref = await disk_call(self._active, context)
        try:
            return await disk_call(self._read_topics, ref, args)
        except KnowledgeError as error:
            raise ToolInputError(error.message) from error

    def _read_topics(self, ref: RunRef, args: TopicsArgs) -> dict[str, Any]:
        if args.topic_id is None:
            own = self._own_topic(ref.chat_id)
            lines = [{**topic_line(topic), **({"this_topic": True} if topic.id == own else {})}
                     for topic in self.desk.store.topics()]
            shown = lines[args.offset : args.offset + PAPERS_AT_ONCE]
            return {"status": "ok", "topics": shown, "total": len(lines), **_next(args.offset, lines)}
        page = self.desk.page(args.topic_id)
        papers = [paper_line(paper) for paper in self.desk.paper_views(page.topic.id, args.papers)]
        shown = papers[args.offset : args.offset + PAPERS_AT_ONCE]
        searches = [{"request": item.query or item.name, "terms": item.terms, "state": item.state,
                     "looked_at": item.found, "on_topic": item.fit, "date": f"{item.created_at:%Y-%m-%d}"}
                    for item in page.searches[:10]]
        return {"status": "ok", **topic_line(page.topic), "dossier": [note_line(note) for note in page.notes],
                "recent_searches": searches, "paper_list": shown, "papers_listed": len(papers),
                **_next(args.offset, papers)}

    async def _paper(self, context: ToolContext | None, args: TopicPaperArgs) -> dict[str, Any]:
        await disk_call(self._active, context)
        found = await disk_call(self.desk.store.paper, args.work_id)
        if found is None:
            raise ToolInputError("No topic has a paper with this work_id. Copy it from skaz_topics.")
        row, topic_id = found
        paper = (await disk_call(self.desk.funnel.finding_views, [row]))[0]
        work = paper.work
        card: dict[str, Any] = {
            "status": "ok", **paper_line(paper), "topic_id": topic_id, "authors": work.authors[:8],
            "venue": work.venue, "link": paper.read_url, "cited_by": work.cited_by_count,
        }
        abstract = work.abstract if is_real_abstract(work.abstract, work.title) else None
        if paper.material_id is not None:
            return {**card, "read": "abstract" if abstract else "nothing", "abstract": abstract,
                    "note": "The paper is in the user's Materials: read it with skaz_read_material."}
        full, why = (None, None) if args.abstract_only else await self._full_text(work.id)
        if full is None:
            return {**card, "read": "abstract" if abstract else "nothing", "abstract": abstract,
                    **({"note": why} if why else {})}
        text, url = full
        part = text[args.offset : args.offset + TEXT_CHARS]
        end = args.offset + len(part)
        return {**card, "read": "full text", "text_source": url, "text": part, "characters": len(text),
                **({"next_offset": end} if end < len(text) else {})}

    async def _full_text(self, work_id: str) -> tuple[tuple[str, str | None] | None, str | None]:
        """The text, or why there is only the abstract."""
        if work_id in self._texts:
            self._texts.move_to_end(work_id)
            return self._texts[work_id], None
        closed = "The user has not allowed the paper catalogues, so only the abstract is here."
        science = self.desk.funnel.science
        if science is None or not await self.desk.funnel.science_enabled():
            return None, closed
        try:
            text = await science.read_text(work_id)
        except ScienceConsentRequired:
            return None, closed
        except ScienceDailyLimit:
            return None, "The daily limit of the catalogue is used up, so only the abstract is here."
        except (ScienceStop, KnowledgeError):
            return None, "The full text could not be opened now. This is the abstract."
        if text.kind not in FULL_TEXT_KINDS or not text.text.strip():
            return None, "There is no free full text. This is the abstract."
        self._texts[work_id] = text.text, text.source_url
        if len(self._texts) > KEPT_TEXTS:
            self._texts.popitem(last=False)
        return self._texts[work_id], None

    async def _note(self, context: ToolContext | None, args: TopicNoteArgs) -> dict[str, Any]:
        ref = await disk_call(self._active, context)
        try:
            return await disk_call(self._write_note, ref, args)
        except ContractFailure:
            raise ToolInputError("A line rests only on papers of this topic. Copy work_id from the topic.") \
                from None
        except KnowledgeError as error:
            raise ToolInputError(error.message) from error

    def _write_note(self, ref: RunRef, args: TopicNoteArgs) -> dict[str, Any]:
        topic_id = self._own_topic(ref.chat_id)
        if topic_id is None:
            raise ToolInputError("Only the specialist of a topic writes its dossier.")
        if args.note_id is None:
            assert args.kind is not None and args.text is not None
            body = KbTopicNoteCreate(kind=args.kind, text=args.text, work_ids=args.work_ids or [])
            return {"status": "added", "note_id": self.desk.write_note(topic_id, body, "specialist").id}
        before = self.desk.store.note(topic_id, args.note_id)
        if before.ended:
            raise ToolInputError("This line has changed since. Read the dossier again with skaz_topics.")
        if before.note.author == "user":
            raise ToolInputError("The user wrote this line themselves. Leave it, and tell them what "
                                 "you would change.")
        if args.action == "remove":
            self.desk.store.end_note(topic_id, args.note_id)
            return {"status": "removed", "note_id": args.note_id}
        change = KbTopicNoteChange(kind=args.kind, text=args.text, work_ids=args.work_ids)
        changed = self.desk.rewrite_note(topic_id, args.note_id, change, "specialist")
        return {"status": "changed", "note_id": changed.id}


def _next(offset: int, items: list[dict[str, Any]]) -> dict[str, int]:
    end = offset + PAPERS_AT_ONCE
    return {"next_offset": end} if end < len(items) else {}
