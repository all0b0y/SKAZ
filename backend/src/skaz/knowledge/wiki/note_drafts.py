"""Short-lived reader jobs. Only an explicit save creates a wiki file."""
from __future__ import annotations

import asyncio
import re
from collections import Counter
from dataclasses import replace
from typing import Literal

from pydantic import BaseModel, ConfigDict, Field

from ..chats.resolve import MaterialReader
from ..errors import NameRejected, NameTaken, NotFound
from ..ids import new_id
from ..ingest.checks import clean_text
from ..ingest.pages import spaced
from ..ingest.protocols import TextLayer
from ..library.names import numbered_name, validate_name
from ..markdown.page import Block, PageDocument, PageMeta
from ..service import KnowledgeService
from ..sources.reader import ReaderInvalid, annotations
from .edit import new_note_id, note_paragraphs


class KbNoteDraft(BaseModel):
    title: str
    body: str


class KbSaveNote(BaseModel):
    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True)
    title: str = Field(min_length=1, max_length=250)
    body: str = Field(min_length=1, max_length=100000)
    sources: list[str] = Field(min_length=1, max_length=1)


class KbDraftJob(BaseModel):
    id: str
    state: Literal["running", "done", "failed"]
    draft: KbNoteDraft | None
    error: str | None


class KbDiscarded(BaseModel):
    discarded: bool


def _sentences(kb: KnowledgeService, mid: str, layer: TextLayer) -> tuple[str, list[str], list[str], str]:
    material = kb.material_repo.get(mid)
    if not material:
        raise NotFound("Material not found.")
    # Use the same exclusions and corrections as the wiki, including for highlighted passages.
    source = MaterialReader(kb, layer).source(mid)
    if source is None:
        raise ReaderInvalid("This material cannot be read safely. Check the source and try again.")
    allowed = {f.block_id: f.text for f in source.fragments if f.text.strip()}
    texts = list(allowed.values())
    if not texts:
        raise ReaderInvalid("This material has no readable text.")
    kept = []
    for mark in annotations(kb, mid).annotations:
        text = allowed.get(mark.anchor.fragment_id)
        if text:
            # A correction can replace the selected words. Keep its current context and comment.
            quote = mark.anchor.quote if mark.anchor.quote in text else text
            kept.append(quote + (f" — {mark.comment}" if mark.comment else ""))
    return material.title, texts, kept, str(kb.require().root)


def _summarize(title: str, texts: list[str], kept: list[str]) -> KbNoteDraft:
    """Rank sentences across the whole source, then take one from each span in reading order."""
    sentences = list(dict.fromkeys(piece.strip() for part in texts
                                   for piece in re.split(r"(?<=[.?!。])\s+|\n+", part) if piece.strip()))
    def words(line: str) -> set[str]:
        return set(re.findall(r"\w{4,}", line.casefold()))

    freq = Counter(w for line in sentences for w in words(line))
    salient = words(title + " " + " ".join(kept))

    def score(line: str) -> float:
        tokens = words(line)
        return sum(freq[w] * (3 if w in salient else 1) for w in tokens) / (1 + len(tokens)) ** .7

    spans = min(len(sentences), 8)
    selected = [max(sentences[i*len(sentences)//spans:(i+1)*len(sentences)//spans], key=score)
                for i in range(spans)]
    paragraphs = [s[:1200] for s in selected]
    if kept:
        paragraphs.extend(["Highlights", *kept])
    # Source Markdown can include headings and block marks. Make the generated text safe
    # to save verbatim without rewriting the user's later edits or relaxing note validation.
    safe: list[str] = []
    remaining = 100000
    for paragraph in paragraphs:
        if remaining <= 0:
            break
        line = clean_text(paragraph[:remaining])
        # Escaping a heading may add a character, and a cut can expose a trailing block id.
        if len(line) > remaining:
            line = clean_text(line[:remaining])
        if line:
            safe.append(re.sub(r"%{2,}", "%", line))
            remaining -= len(line) + 2
    return KbNoteDraft(title=title, body="\n\n".join(safe))


class DraftJobs:
    """A draft lives in this session, scoped to the library and source. No draft text on disk."""
    def __init__(self, kb: KnowledgeService, layer: TextLayer) -> None:
        self.kb = kb
        self.layer = layer
        self.jobs: dict[str, tuple[str, str, asyncio.Task[KbNoteDraft]]] = {}

    async def start(self, material_id: str) -> KbDraftJob:
        title, parts, kept, root = await asyncio.to_thread(_sentences, self.kb, material_id, self.layer)
        if len(self.jobs) >= 32:
            raise ReaderInvalid("Close an open draft before starting another.")
        key = new_id("draft")
        task = asyncio.create_task(asyncio.to_thread(_summarize, title, parts, kept))
        self.jobs[key] = (material_id, root, task)
        asyncio.get_running_loop().call_later(3600, self._forget, key)
        return self.read(material_id, key)

    def _forget(self, key: str) -> None:
        if found := self.jobs.pop(key, None):
            if found[2].done() and not found[2].cancelled():
                found[2].exception()
            else:
                found[2].cancel()

    def read(self, material_id: str, key: str) -> KbDraftJob:
        found = self.jobs.get(key)
        if not found or found[:2] != (material_id, str(self.kb.require().root)):
            raise NotFound("Draft not found.")
        task = found[2]
        if not task.done():
            return KbDraftJob(id=key, state="running", draft=None, error=None)
        if task.cancelled() or task.exception():
            return KbDraftJob(id=key, state="failed", draft=None, error="Couldn’t draft this note.")
        return KbDraftJob(id=key, state="done", draft=task.result(), error=None)

    def discard(self, material_id: str, key: str) -> KbDiscarded:
        self.read(material_id, key)
        self._forget(key)
        return KbDiscarded(discarded=True)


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
