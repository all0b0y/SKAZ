"""Folder overview pages ``Wiki/Folders/<Folder>.md`` (decision 10, API-B2 §2.5).

After a material of a folder is added to the wiki, its overview is rewritten:
"What was covered" (the writing agent, no tools, statements numbered from the
folder's Notes or, for materials without Notes, concept pages — every paragraph
keeps the checked citations of the statements it rests on), "Key concepts" and
"Materials in order" (written by code from the index). The user's notes stay on the page.
"""

from __future__ import annotations

from collections.abc import Awaitable, Callable
from dataclasses import replace
from itertools import zip_longest
from uuid import uuid4

from ...native_io import disk_call
from ..errors import NameTaken
from ..ids import new_id
from ..index import indexer
from ..index.scanner import read_page
from ..ingest.checks import clean_text, without_numbers
from ..ingest.pages import NoteSection, build_note
from ..ingest.prompts import instructions_for
from ..library.library import INBOX_ID
from ..markdown.page import Block, PageDocument, PageMeta
from ..store.records import PageRecord
from .agent import AgentCaller
from .context import WikiContext
from .pages_io import reindex, rewrite
from .prompts import OVERVIEW_INSTRUCTIONS, OVERVIEW_SCHEMA, OverviewOut, overview_prompt
from .statements import Statement, page_statements

LABELS = {
    "en": {"covered": "What was covered", "concepts": "Key concepts", "materials": "Materials in order"},
    "ru": {"covered": "Что прошли", "concepts": "Ключевые понятия", "materials": "Материалы по порядку"},
}
CONCEPTS_ID = "c-ov-concepts"
MATERIALS_ID = "c-ov-materials"
MAX_STATEMENTS_PER_MATERIAL = 15
MAX_CHARS = 24_000
MAX_CONCEPTS = 15
MAX_CITES = 6

Log = Callable[[str], Awaitable[None]]
OverviewRow = tuple[str, str, PageRecord | None, list[Statement]]


def _turns(pages: list[list[Statement]], chars: int) -> list[Statement]:
    """Each page gets a turn before any gets two. Spread a partial turn over the whole list."""
    kept: list[Statement] = []
    for turn in zip_longest(*pages):
        group = [item for item in turn if item is not None]
        slots = min(len(group), MAX_STATEMENTS_PER_MATERIAL - len(kept))
        for count in range(slots, 0, -1):
            batch = [group[i * len(group) // count] for i in range(count)]
            size = sum(len(item.text) for item in batch)
            if size <= chars:
                kept.extend(batch)
                chars -= size
                if count < len(group) or len(kept) == MAX_STATEMENTS_PER_MATERIAL:
                    return kept
                break
        else:
            break
    return kept


def _sample(evidence: dict[str, list[list[Statement]]],
            journal: list[str] | None) -> dict[str, list[Statement]]:
    """Give short materials what they need, then divide the remaining space equally."""
    candidates = {mid: pages for mid, pages in evidence.items() if pages}

    def demand(mid: str) -> int:
        return sum(len(item.text) for item in _turns(candidates[mid], MAX_CHARS))

    remaining = MAX_CHARS
    shortened = 0
    sampled: dict[str, list[Statement]] = {}
    for index, mid in enumerate(sorted(candidates, key=demand)):
        share = remaining // (len(candidates) - index)
        kept = _turns(candidates[mid], share)
        if not kept and share:
            first = candidates[mid][0][0]
            kept.append(replace(first, text=first.text[:share]))
            shortened += 1
        sampled[mid] = kept
        remaining -= sum(len(item.text) for item in kept)
    if shortened and journal is not None:
        journal.append(f"Overview size limits: {shortened} statement(s) shortened.")
    return sampled


class FolderOverviews:
    def __init__(self, ctx: WikiContext) -> None:
        self.ctx = ctx

    def _inputs(self, folder_id: str, journal: list[str] | None = None) -> list[OverviewRow]:
        """(material id, title, its Notes page, statements) in the order the materials were added."""
        kb = self.ctx.kb
        materials = sorted(kb.materials(folder_id=folder_id), key=lambda record: record.created_at)
        by_id = {m.id: m for m in materials}
        notes: dict[str, PageRecord] = {}
        evidence: dict[str, list[list[Statement]]] = {m.id: [] for m in materials}
        available = 0
        for page in kb.pages(kind="note"):
            if len(page.sources) != 1:
                continue
            mid = page.sources[0]
            if mid in by_id and mid not in notes:
                items = page_statements(kb, page.id)
                if items:  # A personal note with no source statements is not the material's Notes.
                    notes[mid] = page
                    available += len(items)
                    evidence[mid].append(items[:MAX_STATEMENTS_PER_MATERIAL])

        missing = by_id.keys() - notes.keys()
        if missing:
            folder = kb.folder_repo.get(folder_id)
            for page in kb.pages(kind="concept"):
                sources = missing.intersection(page.sources)
                if not sources:
                    continue
                on_page: dict[str, list[Statement]] = {}
                for item in page_statements(kb, page.id):
                    # A shared concept can also cite other folders. A merged statement can
                    # support several materials, but each gets only its own citations.
                    for mid in sources.intersection(c.material_id for c in item.cites):
                        available += 1
                        group = on_page.setdefault(mid, [])
                        if len(group) < MAX_STATEMENTS_PER_MATERIAL:
                            cites = tuple(c for c in item.cites if c.material_id == mid)
                            group.append(replace(item, cites=cites, material_title=by_id[mid].title,
                                                 folder_name=folder.name if folder else ""))
                for mid, group in on_page.items():
                    evidence[mid].append(group)

        sampled = _sample(evidence, journal)
        omitted = available - sum(map(len, sampled.values()))
        if journal is not None and omitted:
            journal.append(f"Overview size limits: {omitted} of {available} cited statements left out.")
        return [(m.id, m.title, notes.get(m.id), sampled.get(m.id, [])) for m in materials]

    async def write(self, folder_id: str, caller: AgentCaller, log: Log) -> str | None:
        kb = self.ctx.kb
        if folder_id == INBOX_ID:
            return None
        folder = await disk_call(kb.folder_repo.get, folder_id)
        if folder is None:
            return None
        journal: list[str] = []
        inputs = await disk_call(self._inputs, folder_id, journal)
        for message in journal:
            await log(message)
        numbered = [item for _id, _title, _note, statements in inputs for item in statements]
        if not numbered:
            await log(f"“{folder.name}” has no cited wiki statements yet. No overview was written.")
            return None
        language = self.ctx.settings().language
        prompt = overview_prompt(
            folder.name, [(title, statements) for _id, title, _note, statements in inputs]
        )
        answer = await caller.ask_json(
            instructions_for(OVERVIEW_INSTRUCTIONS, language),
            prompt, OVERVIEW_SCHEMA, OverviewOut,
        )
        if answer is None:
            await log(
                f"The overview of “{folder.name}” was not in the expected format; it was left as it was."
            )
            return None
        citations = self.ctx.citations()
        covered: list[Block] = []
        sources: dict[str, None] = {}
        for paragraph in answer.blocks:
            text = without_numbers(clean_text(paragraph.text), paragraph.statements)
            used = [numbered[n - 1] for n in dict.fromkeys(paragraph.statements) if 1 <= n <= len(numbered)]
            if not text or not used or self.ctx.flagged(text):
                continue
            cites = citations.verified(cite for item in used for cite in item.cites)[:MAX_CITES]
            if not cites:
                continue
            for cite in cites:
                sources.setdefault(cite.material_id, None)
            body = " ".join([text, *citations.links(cites)])
            covered.append(Block.create(f"c-ov-{uuid4().hex[:12]}", "from_source", body, cites=cites))
        if not covered:
            await log(
                f"No paragraph of the overview of “{folder.name}” passed the source check; it was left as "
                "it was."
            )
            return None
        labels = LABELS.get(language, LABELS["en"])
        sections = [NoteSection(labels["covered"], tuple(covered))]
        concepts = await disk_call(self._concepts_block, folder_id)
        if concepts is not None:
            sections.append(NoteSection(labels["concepts"], (concepts,)))
        sections.append(NoteSection(labels["materials"], (self._materials_block(inputs),)))
        meta = PageMeta(
            skaz_id=new_id("pg"),
            kind="folder",
            title=folder.name,
            folders=(folder_id,),
            sources=tuple(sources),
            language=language,
        )
        return await disk_call(self._save, folder_id, meta, sections)

    def _concepts_block(self, folder_id: str) -> Block | None:
        pages = self.ctx.kb.pages(kind="concept", folder_id=folder_id)
        pages.sort(key=lambda page: (-len(page.sources), page.title.casefold()))
        if not pages:
            return None
        links = ", ".join(
            f"[[{page.rel_path.removesuffix('.md')}|{page.title}]]" for page in pages[:MAX_CONCEPTS]
        )
        return Block.create(CONCEPTS_ID, "connection", links)

    @staticmethod
    def _materials_block(inputs: list[OverviewRow]) -> Block:
        items = []
        for number, (_material_id, title, note, _statements) in enumerate(inputs, start=1):
            link = f"[[{note.rel_path.removesuffix('.md')}|{title}]]" if note is not None else title
            items.append(f"{number}. {link}")
        return Block.create(MATERIALS_ID, "connection", "; ".join(items))

    def _save(self, folder_id: str, meta: PageMeta, sections: list[NoteSection]) -> str | None:
        kb = self.ctx.kb
        with self.ctx.write_lock:
            library = kb.require()
            existing = next((page for page in kb.pages(kind="folder") if folder_id in page.folders), None)
            if existing is not None:
                path = library.root / existing.rel_path

                def build(document: PageDocument) -> PageDocument:
                    return build_note(document, meta, sections)

                rewrite(library, path, build)
                reindex(kb, library, path)
                return existing.id
            document = build_note(None, meta, sections)
            try:
                path = library.create_page(document)
            except NameTaken:
                return None
            indexer.put_page(kb.db, read_page(library, path))
            return meta.skaz_id
