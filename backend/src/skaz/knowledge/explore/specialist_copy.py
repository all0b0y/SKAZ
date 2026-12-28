"""A one-time question to a topic: a temporary copy of its specialist answers and is gone.

One run without tools, in no conversation: SKAZ hands it the dossier, the papers and the question, so the
topic, its dossier and the memory keep nothing of it. Every statement about a paper comes with a passage, and
SKAZ looks that passage up in the text it handed over.
"""
from __future__ import annotations

import asyncio
import json
import uuid
from collections.abc import Callable, Sequence
from dataclasses import dataclass, replace
from typing import Any

from pydantic import BaseModel, ConfigDict, Field, ValidationError

from ...native_io import disk_call
from ..agents.background_registry import BackgroundLookup
from ..agents.engine import AgentTurn, Failed, TurnMessage, background_effort, collect
from ..agents.prompting import untrusted_block
from ..api.schemas_calls import KbCallAnswer, KbCallRead, KbCallStatement
from ..api.schemas_explore import KbFinding
from ..api.schemas_topics import KbTopicPage, KbTopicPaperRef
from ..chats.explore_prompt import COPY_RULES
from ..chats.resolve import quote_status
from ..chats.store import ChatRepository
from ..errors import KnowledgeError
from ..study.judge import offered, parse_object
from .paper_texts import PaperTexts
from .reading import is_real_abstract
from .topic_rules import topic_key
from .topic_store import paper_ref
from .topics import TopicDesk

#: A question includes the dossier, paper headers, abstracts and possibly a second turn for quotes.
FULL_TEXTS = 2
REQUEST_CHARS = 300_000
TEXT_CHARS = 240_000
REPEAT_CHARS = 20_000
#: Abstracts of the other papers.
ABSTRACTS = 20
ABSTRACT_CHARS = 2_000
#: A slow publisher must not hold the answer: after this the abstract is used.
READ_TIMEOUT_S = 25.0
STATEMENTS = 5

SCHEMA: dict[str, Any] = {
    "type": "object",
    "properties": {
        "from_papers": {"type": "array", "maxItems": STATEMENTS, "items": {
            "type": "object",
            "properties": {"text": {"type": "string"}, "work_id": {"type": "string"},
                           "quote": {"type": "string"}},
            "required": ["text", "work_id", "quote"], "additionalProperties": False}},
        "conclusion": {"type": "string"},
        "missing": {"type": "string"},
    },
    "required": ["from_papers", "conclusion", "missing"],
    "additionalProperties": False,
}


class CopyFailed(KnowledgeError):
    """The copy gave no answer. The message is for the main agent, which tells the user."""

    status_code = 503


class _Statement(BaseModel):
    model_config = ConfigDict(extra="ignore")

    text: str = Field(min_length=1, max_length=1_500)
    work_id: str
    quote: str = Field(default="", max_length=2_000)


class _Said(BaseModel):
    model_config = ConfigDict(extra="ignore")

    from_papers: list[_Statement] = Field(default_factory=list)
    conclusion: str = Field(default="", max_length=3_000)
    missing: str = Field(default="", max_length=1_500)


@dataclass(frozen=True)
class _Source:
    """One paper as the copy sees it."""

    ref: KbTopicPaperRef
    text: str
    full: bool
    retracted: bool = False
    ending: str = ""
    omitted: int = 0

    def fit(self, room: int) -> _Source:
        if len(self.text) <= room:
            return self
        start = room // 2
        end = room - start
        return replace(self, text=self.text[:start], ending=self.text[-end:],
                       omitted=len(self.text) - room, full=False)

    def block(self) -> str:
        what = "full text" if self.full else "abstract only" if self.text else "only the title is known"
        body = self.text
        if self.omitted:
            what = "part of the full text"
            body += f"\n\n[Middle omitted: {self.omitted} characters]\n\n{self.ending}"
        status = "Retracted.\n" if self.retracted else ""
        return untrusted_block(
            "paper", f"work_id: {self.ref.work_id}\n{status}title: {self.ref.title[:1_000]}\n"
                     f"read: {what}\n\n{body}",
        )


def _named(question: str, papers: Sequence[KbFinding], work_ids: Sequence[str]) -> list[KbFinding]:
    """The papers the question is about: the given ones, else those it names by a distinctive word."""
    chosen = [paper for paper in papers if paper.work.id in work_ids]
    if not chosen:
        words = {word for word in topic_key(question).split() if len(word) > 3}
        score = {paper.work.id: len(words & set(topic_key(paper.work.title).split())) for paper in papers}
        chosen = sorted((paper for paper in papers if score[paper.work.id]),
                        key=lambda paper: -score[paper.work.id])
        if len(chosen) > FULL_TEXTS and score[chosen[0].work.id] == score[chosen[FULL_TEXTS].work.id]:
            return []
    return chosen or (list(papers) if len(papers) <= FULL_TEXTS else [])


class SpecialistCopy:
    def __init__(self, desk: TopicDesk, texts: PaperTexts, registry: Callable[[], BackgroundLookup]) -> None:
        self.desk = desk
        self.texts = texts
        self._registry = registry

    def needs_work_ids(self, topic_id: str, question: str) -> bool:
        """A hint for the main agent only, outside the saved answer shown to the user."""
        papers = [p for p in self.desk.paper_views(topic_id) if p.state != "dismissed"]
        return len(papers) > FULL_TEXTS and not _named(question, papers, ())

    async def answer(self, chat_id: str, topic_id: str, question: str,
                     work_ids: Sequence[str] = ()) -> KbCallAnswer:
        page = await disk_call(self.desk.page, topic_id)
        papers = [paper for paper in await disk_call(self.desk.paper_views, page.topic.id)
                  if paper.state != "dismissed" or paper.work.id in work_ids]
        sources = await self._sources(papers, _named(question, papers, work_ids))
        prompt, kept = _prompt(page, sources, question)
        said = await self._ask(chat_id, prompt)
        answer = _checked(said, sources, kept)
        if said.from_papers and not any(statement.checked for statement in answer.from_papers):
            again = await self._ask(chat_id, prompt, said)
            answer = _checked(again, sources, kept)
        return answer

    async def _sources(self, papers: Sequence[KbFinding], named: Sequence[KbFinding]) -> list[_Source]:
        chosen = list(named[:FULL_TEXTS])
        texts = dict(zip((paper.work.id for paper in chosen),
                         await asyncio.gather(*(self._full(paper) for paper in chosen)), strict=True))
        rest = [paper for paper in papers if paper.work.id not in texts]
        sources: list[_Source] = []
        for paper in [*chosen, *rest][:ABSTRACTS]:
            work, full = paper.work, texts.get(paper.work.id)
            abstract = work.abstract if is_real_abstract(work.abstract, work.title) else ""
            sources.append(_Source(
                paper_ref(work.model_dump(mode="json"), paper.read_url),
                full or (abstract or "")[:ABSTRACT_CHARS], bool(full), retracted=bool(work.is_retracted)))
        # Split the space evenly. A short paper leaves the unused part of its share to the other one.
        room = TEXT_CHARS - sum(len(s.text) for s in sources if not s.full)
        indices = sorted((i for i, s in enumerate(sources) if s.full), key=lambda i: len(sources[i].text))
        for n, index in enumerate(indices):
            share = room // (len(indices) - n)
            room -= min(share, len(sources[index].text))
            sources[index] = sources[index].fit(share)
        return sources

    async def _full(self, paper: KbFinding) -> str:
        try:
            async with asyncio.timeout(READ_TIMEOUT_S):
                if (
                    paper.material_id is not None
                    and paper.imported_content not in ("abstract_only", "link_only")
                    and (own := await self.texts.own(paper.material_id))
                ):
                    return own
        except TimeoutError:
            return ""
        found, _ = await self.texts.full(paper.work, page_timeout=READ_TIMEOUT_S)
        return found[0] if found else ""

    async def _ask(self, chat_id: str, prompt: str, before: _Said | None = None) -> _Said:
        """The agent and model of the conversation the question came from."""
        chat = await disk_call(ChatRepository(self.desk.kb.db).get, chat_id)
        if chat is None:
            raise CopyFailed("This conversation is gone.")
        registry = self._registry()
        engine = await registry.require_known(chat.engine)
        model, effort = offered(registry, chat.engine, chat.model,
                                background_effort(chat.engine, chat.effort))
        messages = [TurnMessage("user", prompt)]
        if before is not None:
            previous = untrusted_block("previous answer", before.model_dump_json()[:REPEAT_CHARS])
            messages.append(TurnMessage("user", _REPEAT + "\n\n" + previous))
        turn = AgentTurn(run_id="", messages=tuple(messages), instructions=COPY_RULES, tools=None,
                         model=model, effort=effort, response_schema=SCHEMA)
        for _ in range(2):
            result = await collect(engine.run(replace(turn, run_id=f"explore-copy-{uuid.uuid4().hex[:12]}")))
            if isinstance(result.terminal, Failed):
                raise CopyFailed(result.terminal.message)
            try:
                return _Said.model_validate(parse_object(result.text))
            except (ValueError, ValidationError):
                continue
        raise CopyFailed("The specialist gave no readable answer.")


_REPEAT = ("None of the passages in the answer below stands in the papers as it was quoted. Answer again and "
           "copy every quote word for word from the text above, in its own language.")


def _prompt(
    page: KbTopicPage, sources: Sequence[_Source], question: str,
) -> tuple[str, dict[str, set[str]]]:
    papers = [source.block() for source in sources] or ["This topic has no papers yet."]
    rest = "\n\n" + "\n\n".join([*papers, "The question:\n" + question])
    # Keep whole dossier entries and check quotes only against entries that actually went to the copy.
    dossier: list[dict[str, object]] = []
    topic = {"title": page.topic.title, "asked": page.topic.ask, "dossier": dossier}
    retry = len(_REPEAT + "\n\n" + untrusted_block("previous answer", "")) + REPEAT_CHARS
    room = REQUEST_CHARS - len(COPY_RULES) - len(json.dumps(SCHEMA)) - retry - len(rest)
    room -= len(untrusted_block("topic", json.dumps(topic, ensure_ascii=False)))
    kept: dict[str, set[str]] = {}
    for note in page.notes:
        ids = [paper.work_id for paper in note.papers]
        line: dict[str, object] = {"kind": note.kind, "text": note.text, "work_ids": ids}
        size = len(json.dumps(line, ensure_ascii=False)) + 2
        if size > room:
            break
        dossier.append(line)
        kept.setdefault(note.text, set()).update(ids)
        room -= size
    return untrusted_block("topic", json.dumps(topic, ensure_ascii=False)) + rest, kept


def _checked(said: _Said, sources: Sequence[_Source], notes: dict[str, set[str]]) -> KbCallAnswer:
    """Statements whose passage SKAZ found. Those without one stay only when there is nothing better."""
    known = {source.ref.work_id: source for source in sources}
    statements = []
    for item in said.from_papers[:STATEMENTS]:
        source = known.get(item.work_id)
        if source is None:
            continue
        kept = [text for text, work_ids in notes.items() if item.work_id in work_ids]
        passages = (source.text, source.ending, *kept)
        found = any(quote_status(item.quote, text, strict=True) == "matched" for text in passages if text)
        statements.append(KbCallStatement(text=item.text.strip(), paper=source.ref, quote=item.quote.strip(),
                                          checked=found))
    used = {statement.paper.work_id for statement in statements}
    return KbCallAnswer(
        from_papers=[one for one in statements if one.checked] or statements,
        conclusion=said.conclusion.strip(), missing=said.missing.strip(),
        read=[KbCallRead(paper=source.ref, full_text=source.full, part=bool(source.omitted))
              for source in sources if source.full or source.omitted or source.ref.work_id in used],
    )
