"""Short-lived reader jobs. Only an explicit save creates a wiki file."""
from __future__ import annotations

import asyncio
import json
import logging
import re
from collections import Counter
from collections.abc import Mapping, Sequence
from dataclasses import dataclass, field, replace
from typing import Literal

from pydantic import BaseModel, ConfigDict, Field

from ...native_io import disk_call
from ..agents.update_gate import holding
from ..chats.resolve import MaterialReader
from ..errors import KnowledgeError, NameRejected, NameTaken, NotFound
from ..ids import new_id
from ..ingest.budget import BudgetReached
from ..ingest.checks import clean_text, connection_complete
from ..ingest.drafts import DraftSection
from ..ingest.execution import ExecutionScope, ProcessingProfile, execution_scope
from ..ingest.jobs import EngineLimited
from ..ingest.pages import spaced
from ..ingest.runner import IngestCancelled, IngestFailed, NotesRun
from ..ingest.service import NO_DETECTOR, NO_ENGINE, IngestService
from ..ingest.settings import WikiSettings
from ..ingest.sources import IngestSource, split_parts
from ..ingest.writer import ConceptResolver
from ..library.names import numbered_name, validate_name
from ..logsafe import error_note
from ..markdown.page import Block, PageDocument, PageMeta
from ..service import KnowledgeService
from ..sources.reader import ReaderInvalid
from ..sources.reader import annotations as read_annotations
from .edit import new_note_id, note_paragraphs

logger = logging.getLogger(__name__)
MAX_BODY = 100_000


class KbNoteDraft(BaseModel):
    title: str
    body: str


class KbSaveNote(BaseModel):
    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True)
    title: str = Field(min_length=1, max_length=250)
    body: str = Field(min_length=1, max_length=MAX_BODY)
    sources: list[str] = Field(min_length=1, max_length=1)


class KbDraftJob(BaseModel):
    id: str
    state: Literal["running", "done", "failed"]
    draft: KbNoteDraft | None
    error: str | None


class KbDiscarded(BaseModel):
    discarded: bool


@dataclass(frozen=True)
class _DraftExecution(ExecutionScope):
    """Apply the same profile checks and budget as a wiki job without a persistent execution row."""

    totals: Counter[str] = field(default_factory=Counter, compare=False, repr=False)

    def _add(self, stage: str, changes: Mapping[str, int]) -> None:
        self.totals.update(changes)

    def spent(self) -> tuple[int, int]:
        characters = sum(self.totals[key] for key in (
            "instruction_characters", "message_characters", "output_characters"))
        return characters, self.totals["completed_calls"]


@dataclass(frozen=True)
class _Input:
    root: str
    source: IngestSource
    marks: dict[int, list[str]]
    settings: WikiSettings


def _read(ingest: IngestService, mid: str) -> _Input:
    kb = ingest.kb
    with kb.writing():  # take the text, corrections, exclusions and marks from one library
        if kb.material_repo.get(mid) is None:
            raise NotFound("Material not found.")
        source = MaterialReader(kb, ingest.text_layer).source(mid)
        if source is None:
            raise ReaderInvalid("This material cannot be read safely. Check the source and try again.")
        allowed = {f.block_id: f for f in source.fragments if f.text.strip()}
        if not allowed:
            raise ReaderInvalid("This material has no readable text.")
        marks: dict[int, list[str]] = {}
        for mark in read_annotations(kb, mid, persist=False).annotations:
            fragment = allowed.get(mark.anchor.fragment_id)
            if fragment is None:
                continue
            # A correction can replace the selected words. Never pass the old wording to the agent.
            quote = mark.anchor.quote if mark.anchor.quote in fragment.text else fragment.text
            marks.setdefault(fragment.seg, []).append(json.dumps(
                {"quote": quote, "comment": mark.comment}, ensure_ascii=False))
        return _Input(str(kb.require().root), source, marks, ingest.settings())


def _draft(kb: KnowledgeService, data: _Input, sections: Sequence[DraftSection]) -> KbNoteDraft:
    """Only editable text crosses the boundary. Page markers and block ids belong to the writer."""
    with kb.writing():
        if data.root != str(kb.require().root):
            raise NotFound("Draft not found.")
        resolve = ConceptResolver(kb.pages(kind="concept"))
    paragraphs = []
    for section in sections:
        statements = [block.text for block in section.blocks
                      if connection_complete(block, resolve.links(block))]
        if statements:
            paragraphs.extend([clean_text(section.title), *statements])
    body = "\n\n".join(re.sub(r"%{2,}", "%", p) for p in paragraphs)
    if len(body) > MAX_BODY:
        raise IngestFailed("The note is too long to save. Split the material and retry.")
    note_paragraphs(body)  # a draft must be safe to save unchanged
    return KbNoteDraft(title=data.source.title, body=body)


@dataclass(frozen=True)
class _Job:
    material_id: str
    root: str
    task: asyncio.Task[KbDraftJob]
    expires: asyncio.TimerHandle


class DraftJobs:
    """A draft lives in this session, scoped to the library and source. No draft text on disk."""
    def __init__(self, ingest: IngestService) -> None:
        self.ingest = ingest
        self.jobs: dict[str, _Job] = {}

    async def _generate(self, key: str, data: _Input) -> KbNoteDraft:
        ingest = self.ingest
        settings = data.settings
        detector = ingest.detector
        if detector is None:
            raise IngestFailed(NO_DETECTOR)
        engine = ingest.engines(settings.engine) if ingest.engines is not None else None
        if engine is None:
            raise IngestFailed(NO_ENGINE)
        pause = (await disk_call(ingest.jobs.engine_pauses)).get(engine.id)
        if pause is not None:
            raise EngineLimited(pause.engine, pause.retry_at)
        scope = _DraftExecution(ingest.kb.db, key, key, ProcessingProfile.selected(settings, engine),
                                budget=settings.budget, material_id=data.source.material_id)
        run = NotesRun(job_id=key, engine=engine, detector=detector, language=settings.language,
                       limits=ingest.limits, model=settings.model, effort=settings.effort)
        parts = split_parts(data.source.fragments, run.limits.part_budget)
        with execution_scope(scope):
            async with holding(engine):
                sections = await run.notes(data.source, parts, marks=data.marks)
        return await disk_call(_draft, ingest.kb, data, sections)

    async def _run(self, key: str, data: _Input) -> KbDraftJob:
        try:
            draft = await self._generate(key, data)
            return KbDraftJob(id=key, state="done", draft=draft, error=None)
        except (IngestFailed, KnowledgeError, EngineLimited) as error:
            message = error.message
        except BudgetReached:
            message = "The wiki budget ran out. Increase it or split the material and retry."
        except IngestCancelled:
            message = "The agent stopped. Nothing was saved."
        except Exception as error:
            logger.error("Reader note draft failed: %s", error_note(error))
            message = "Could not draft this note. Retry."
        return KbDraftJob(id=key, state="failed", draft=None, error=message)

    async def start(self, material_id: str) -> KbDraftJob:
        data = await disk_call(_read, self.ingest, material_id)
        if len(self.jobs) >= 32:
            raise ReaderInvalid("Close an open draft before starting another.")
        key = new_id("draft")
        task = asyncio.create_task(self._run(key, data))
        expires = asyncio.get_running_loop().call_later(3600, self._forget, key)
        self.jobs[key] = _Job(material_id, data.root, task, expires)
        return self.read(material_id, key)

    def _forget(self, key: str) -> None:
        if job := self.jobs.pop(key, None):
            job.expires.cancel()
            job.task.cancel()

    def _job(self, material_id: str, key: str) -> _Job:
        job = self.jobs.get(key)
        if not job or job.material_id != material_id or job.root != str(self.ingest.kb.require().root):
            raise NotFound("Draft not found.")
        return job

    def read(self, material_id: str, key: str) -> KbDraftJob:
        task = self._job(material_id, key).task
        if not task.done():
            return KbDraftJob(id=key, state="running", draft=None, error=None)
        if task.cancelled():
            return KbDraftJob(id=key, state="failed", draft=None, error="Stopped. Nothing was saved.")
        return task.result()

    async def discard(self, material_id: str, key: str) -> KbDiscarded:
        job = self._job(material_id, key)
        self._forget(key)
        await asyncio.gather(job.task, return_exceptions=True)
        return KbDiscarded(discarded=True)

    async def close(self) -> None:
        jobs = list(self.jobs.values())
        for key in list(self.jobs):
            self._forget(key)
        await asyncio.gather(*(job.task for job in jobs), return_exceptions=True)


def publish(kb: KnowledgeService, note: KbSaveNote) -> str:
    with kb.writing():
        material = kb.material_repo.get(note.sources[0])
        if not material:
            raise NotFound("Material not found.")
        page_id = new_id("pg")
        blocks = [Block.create(new_note_id(), "user_note", p, owner="user")
                  for p in note_paragraphs(note.body)]
        meta = PageMeta(skaz_id=page_id, kind="note", title=note.title, sources=tuple(note.sources),
                        folders=(material.folder_id,), language=next(iter(material.languages), "en"))
        try:
            stem = validate_name(note.title)
        except NameRejected:
            stem = f"Note {page_id}"
        for ordinal in range(1, 1001):
            name = numbered_name(stem, ordinal)
            try:
                page = replace(meta, title=name, extra={"skaz_reader_title": note.title})
                kb.create_page(PageDocument(page, spaced(blocks)))
                return page_id
            except NameTaken:
                continue
        raise NameTaken()
