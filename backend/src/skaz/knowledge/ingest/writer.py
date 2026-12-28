"""Writing one ingest result into the library (runs in a worker thread, under the write lock).

Order: concept pages, clean-up of concept pages this material no longer
contributes to, the Notes page (which links its concepts), then the index of
every touched page, ``Wiki/index.md`` and ``Wiki/log.md``.

Every page write re-reads the file (external edits are detected and marked
first) and replaces it only if it is still the bytes that were read
(``Library.rewrite_page``); a concurrent edit makes SKAZ read again rather
than overwrite.
"""
from __future__ import annotations

import contextlib
import re
import threading
from collections import Counter
from collections.abc import Callable, Sequence
from dataclasses import dataclass, field, replace
from pathlib import Path

from ..errors import KnowledgeError, NameRejected, NameTaken
from ..ids import new_id, utc_now
from ..index import indexer
from ..index.scanner import read_page
from ..library.fsio import write_atomic
from ..library.library import Library
from ..library.names import numbered_name
from ..markdown.page import Block, PageDocument, PageFormatError, PageMeta, parse_page, render_page
from ..markdown.text import name_key
from ..service import KnowledgeService
from ..store.records import PageRecord
from ..store.wiki_choices import suppressed
from .checks import CheckedBlock, connection_complete
from .drafts import ConceptDraft, DraftSection, page_name
from .jobs import IngestScope
from .matching import ConceptNames
from .pages import (
    ConceptUpdate,
    NoteSection,
    PageRef,
    SourceRef,
    build_note,
    cites_material,
    description,
    is_empty_orphan,
    match_key,
    merge_concept,
    new_concept,
    render_statement,
    set_note_concepts,
)
from .protocols import IdentityTextLayer, TextLayer
from .reconcile import Contribution, Passages
from .sources import IngestSource, load_source

MAX_WRITE_ATTEMPTS = 3
INDEX_TITLES: dict[str, dict[str, str]] = {
    "en": {"concept": "Concepts", "note": "Notes", "folder": "Folder overviews", "analysis": "Analyses"},
    "ru": {"concept": "Понятия", "note": "Конспекты", "folder": "Обзоры папок", "analysis": "Разборы"},
}
LOG_TEXT: dict[str, dict[str, str]] = {
    "en": {"notes_new": "Notes written", "notes_updated": "Notes rewritten", "added": "concepts added",
           "updated": "concepts updated", "removed": "concepts left without a source removed",
           "from": "from"},
    "ru": {"notes_new": "конспект написан", "notes_updated": "конспект переписан", "added": "новые понятия",
           "updated": "дополнены понятия", "removed": "удалены понятия без источников", "from": "из"},
}


class PageConflict(KnowledgeError):
    status_code = 409


@dataclass(frozen=True)
class ConceptTarget:
    draft: ConceptDraft
    #: Existing page chosen by matching; ``None`` = a new page.
    page_id: str | None
    #: A decision to make a new page already considered these possible homonyms.
    candidate_ids: frozenset[str]
    match_note: str | None


@dataclass(frozen=True)
class Rematch:
    """New candidates appeared before saving. Nothing in the plan has been applied yet."""

    names: ConceptNames
    indices: tuple[int, ...]


@dataclass
class WritePlan:
    material_id: str
    rel_dir: str | None
    language: str
    sections: list[DraftSection]
    concepts: list[ConceptTarget]
    write_notes: bool = True
    scope: IngestScope = "full"
    refresh: bool = False
    text_layer: TextLayer = field(default_factory=IdentityTextLayer)
    original: IngestSource | None = None
    named: frozenset[str] = frozenset()


@dataclass
class WriteResult:
    note_page_id: str = ""
    note_created: bool = False
    created: list[str] = field(default_factory=list)
    updated: list[str] = field(default_factory=list)
    #: Existing concept pages that received new blocks: page id → new block ids (for W2).
    new_blocks: dict[str, list[str]] = field(default_factory=dict)
    #: Concept pages removed because nothing supports them any more (QA C7).
    removed: list[str] = field(default_factory=list)
    dropped: Counter[str] = field(default_factory=Counter)
    blocks_written: int = 0
    journal: list[str] = field(default_factory=list)
    # None means the answer said nothing. An empty set means every page was named.
    omitted: frozenset[str] | None = None


class ConceptResolver:
    """Page titles → wiki links: this run's concepts first, then existing concept pages by title/alias.

    Only concept pages: a link resolved here can be the second side of a
    connection, and an analysis is never a source (decision 8) — nor are a
    Notes page or a folder overview, which only restate their materials.
    """

    def __init__(self, concepts: Sequence[PageRecord]) -> None:
        self.refs: dict[str, PageRef | None] = {}
        self.current: dict[str, PageRef | None] = {}
        for record in concepts:
            ref = PageRef(record.rel_path.removesuffix(".md"), record.title, record.id)
            for name in (record.title, record.original or "", *record.aliases):
                if name.strip():
                    self._remember(self.refs, match_key(name), ref)

    @staticmethod
    def _remember(refs: dict[str, PageRef | None], key: str, ref: PageRef) -> None:
        if refs.setdefault(key, ref) != ref:
            refs[key] = None  # an ambiguous alias cannot safely supply a link

    def add(self, keys: set[str], ref: PageRef) -> None:
        for key in keys:
            self._remember(self.current, key, ref)

    def __call__(self, title: str) -> PageRef | None:
        key = match_key(title)
        return self.current.get(key, self.refs.get(key))

    def links(self, block: CheckedBlock, exclude: str | None = None) -> list[PageRef]:
        refs = [ref for ref in (self(title) for title in block.links)
                if ref is not None and ref.target != exclude]
        return list({ref.target: ref for ref in refs}.values())


def _previous_concept(prior: Sequence[PageRecord], draft: ConceptDraft, name: str) -> PageRecord | None:
    """Reuse this material's own page on retry, including a previously numbered homonym."""
    for record in prior:
        suffix = re.search(r" \(([0-9]{1,4})\)$", record.title)
        if name_key(record.title) != name_key(name) and (
            not suffix or name_key(record.title) != name_key(numbered_name(name, int(suffix[1])))
        ):
            continue
        if match_key(record.title) == match_key(draft.display_title):
            return record
        # Sanitising two different titles can produce the same file name.
        if match_key(draft.title) in {match_key(alias) for alias in record.aliases}:
            return record
    return None


def _reserve_name(name: str, taken: set[str]) -> str:
    """Reserve before rendering links so other drafts and files keep distinct targets."""
    for number in range(1, 10_000):
        candidate = numbered_name(name, number)
        key = name_key(f"{candidate}.md")
        if key not in taken:
            taken.add(key)
            return candidate
    raise NameTaken()


def _source_ref(source: IngestSource) -> SourceRef:
    files = source.files
    return SourceRef(
        material_id=source.material_id, folder_name=files.directory.parent.name, title=files.title,
        file_stem=files.source_path.stem,
        start_ms={fragment.seg: fragment.start_ms for fragment in files.fragments},
        page={fragment.seg: fragment.page for fragment in files.fragments},
    )


def _rewrite(library: Library, path: Path, build: Callable[[PageDocument], PageDocument | None]) -> bool:
    """Apply ``build`` to the current file; ``False`` if it had nothing to change."""
    for _attempt in range(MAX_WRITE_ATTEMPTS):
        read_page(library, path)  # marks externally edited blocks as the user's first
        data = path.read_bytes()
        document = parse_page(data.decode("utf-8"))
        updated = build(document)
        if updated is None:
            return False
        text = render_page(updated)
        if text.encode("utf-8") == data:
            return False
        if library.rewrite_page(path, data, text):
            return True
    raise PageConflict(f"“{path.stem}” kept changing while SKAZ was writing it. Retry when it is saved.")


class WikiWriter:
    def __init__(self, kb: KnowledgeService, lock: threading.Lock) -> None:
        self.kb = kb
        self.lock = lock

    def write(self, plan: WritePlan) -> WriteResult | Rematch:
        with self.lock:
            # Check every new target before _write can combine drafts or touch files.
            # The same lock covers the check, the writes and indexing the new pages.
            if plan.scope != "notes" and any(t.page_id is None for t in plan.concepts):
                names = ConceptNames(self.kb)
                changed = tuple(
                    i for i, target in enumerate(plan.concepts)
                    if target.page_id is None
                    and not target.candidate_ids.issuperset(names.candidates(target.draft))
                )
                if changed:
                    return Rematch(names, changed)
            return self._write(plan)

    # -- helpers ------------------------------------------------------------

    def _folders_of(self, sources: Sequence[str]) -> tuple[str, ...]:
        folders: dict[str, None] = {}
        for material_id in sources:
            record = self.kb.material_repo.get(material_id)
            if record is not None:
                folders.setdefault(record.folder_id, None)
        return tuple(folders)

    def _folders_body(self, meta: PageMeta) -> str | None:
        by_folder: dict[str, list[str]] = {}
        for material_id in meta.sources:
            record = self.kb.material_repo.get(material_id)
            if record is None:
                continue
            by_folder.setdefault(record.folder_id, []).append(
                f"[[{record.source_file.removesuffix('.md')}|{record.title}]]")
        lines = []
        for folder_id, links in by_folder.items():
            folder = self.kb.folder_repo.get(folder_id)
            name = folder.name if folder else folder_id
            lines.append(f"{name}: {', '.join(links)}")
        return "; ".join(lines) if lines else None

    def _statements(self, blocks: Sequence[CheckedBlock], source: SourceRef, resolve: ConceptResolver,
                    result: WriteResult, *, exclude: str | None = None) -> list[Block]:
        rendered = []
        for block in blocks:
            links = resolve.links(block, exclude)
            if not connection_complete(block, links):
                result.dropped["connection_one_side"] += 1
                continue
            rendered.append(render_statement(block, source, links))
        return rendered

    def _index_page(self, library: Library, path: Path) -> None:
        scanned = read_page(library, path)
        indexer.put_page(self.kb.db, scanned)
        if scanned.meta.kind == "concept":
            self.kb.notification_repo.dismiss_missing_sides(scanned.meta.skaz_id)

    # -- the write ----------------------------------------------------------

    def _write(self, plan: WritePlan) -> WriteResult:
        library = self.kb.require()
        result = WriteResult()
        current = load_source(library, plan.material_id, plan.rel_dir, plan.text_layer)
        if plan.original is not None and plan.original.fragments != current.fragments:
            # The correction can predate the first page, so its immediate retraction may
            # have found nothing. Publish only work on unchanged fragments under this lock.
            was = plan.original.by_seg()
            unchanged = {f.seg for f in current.fragments if was.get(f.seg) == f}
            drafts: list[DraftSection | ConceptDraft] = [*plan.sections, *(t.draft for t in plan.concepts)]
            for pending in drafts:
                pending.blocks = [b for b in pending.blocks if b.segs and unchanged.issuperset(b.segs)]
            plan.refresh = True
            result.journal.append("The source changed during processing. Stale statements were left out.")
        source = _source_ref(current)
        contribution = Contribution(plan.material_id, {f.seg: f.text for f in current.fragments})
        concepts = self.kb.pages(kind="concept")
        by_id = {page.id: page for page in concepts}
        prior = [page for page in concepts if plan.material_id in page.sources]
        if plan.named and (plan.original is None or plan.original.fragments == current.fragments):
            matched_ids = {target.page_id for target in plan.concepts}
            result.omitted = frozenset(
                page.id for page in prior if page.id not in matched_ids and not any(
                    name and match_key(name) in plan.named
                    for name in (page.title, page.original, *page.aliases)))
        resolve = ConceptResolver(concepts)
        concept_dir = library.page_directory("concept")
        taken: set[str] = set()
        if plan.scope != "notes":
            concept_dir.mkdir(parents=True, exist_ok=True)
            taken = {name_key(entry.name) for entry in concept_dir.iterdir()}
            for page in prior:
                # Include unsynchronised edits made in a Markdown editor, also on other pages.
                path = library.root / page.rel_path
                with contextlib.suppress(OSError, PageFormatError, UnicodeDecodeError):
                    previous = parse_page(path.read_bytes().decode("utf-8"))
                    contribution.protected.protect(previous, plan.material_id)

        # Final page for every concept: an existing page, or a new file name.
        targets: list[tuple[ConceptTarget, PageRef, Path]] = []
        matched: dict[str, ConceptDraft] = {}
        # A user can delete an already matched page while the model is still answering.
        excluded = suppressed(self.kb.db, plan.material_id) if plan.concepts else set()
        for target in plan.concepts if plan.scope != "notes" else []:
            left_out = (f"Left out because you deleted the page: “{target.draft.display_title}”."
                        if target.draft.primary_keys() & excluded else None)
            target.draft.blocks = [b for b in target.draft.blocks if contribution.allowed(b)]
            if not any(b.kind == "from_source" for b in target.draft.blocks):
                continue
            if target.page_id:
                record = by_id.get(target.page_id)
                if record is None and left_out:
                    result.journal.append(left_out)
                    continue
                if record is None:
                    raise PageConflict("A matched concept changed during import. Retry the material.")
            else:
                try:
                    name = page_name(target.draft)
                except NameRejected:
                    result.journal.append(f"A concept was skipped: its name can't be a file name "
                                          f"(“{target.draft.display_title[:60]}”).")
                    result.dropped["concept_bad_name"] += 1
                    continue
                record = _previous_concept(prior, target.draft, name)
                if record is None and left_out:
                    result.journal.append(left_out)
                    continue
            if record is not None:
                path = library.root / record.rel_path
                ref = PageRef(record.rel_path.removesuffix(".md"), record.title, record.id)
                if record.id in matched:
                    # A second rewrite would remove the first draft's contribution.
                    matched[record.id].absorb(target.draft)
                    resolve.add(target.draft.keys(), ref)
                    continue
                matched[record.id] = target.draft
            else:
                name = _reserve_name(name, taken)
                path = concept_dir / f"{name}.md"
                ref = PageRef(library.relative(path).removesuffix(".md"), name)
            resolve.add(target.draft.keys(), ref)
            targets.append((target, ref, path))

        touched: list[Path] = []
        written_refs: list[PageRef] = []
        note_path: Path | None = None
        completed = False
        try:
            for target, ref, path in targets:
                draft = target.draft
                blocks = self._statements(draft.blocks, source, resolve, result, exclude=ref.target)
                if not any(block.kind == "from_source" for block in blocks):
                    result.dropped["concept_without_source"] += 1
                    continue
                related = [found for found in (resolve(title) for title in draft.related)
                           if found is not None and found.target != ref.target]
                update = ConceptUpdate(plan.material_id, blocks, draft.all_aliases(), related)
                page_id = self._write_concept(library, path, draft, update, plan.language, result,
                                              plan.rel_dir, expected_id=ref.page_id,
                                              contribution=contribution, refresh=plan.refresh)
                if page_id is None:
                    continue
                touched.append(path)
                result.blocks_written += len(blocks)
                written_refs.append(replace(ref, page_id=page_id))
                if ref.page_id is not None:
                    result.updated.append(ref.title)
                else:
                    result.created.append(ref.title)

            # Only now can a published destination supersede a passage on another page.
            written_ids = {ref.page_id for ref in written_refs}
            for record in prior if plan.scope != "notes" else []:
                path = library.root / record.rel_path
                written = record.id in written_ids
                if written and record.id not in contribution.pending_moves:
                    continue
                retained = False

                def cleanup(document: PageDocument, written: bool = written) -> PageDocument:
                    nonlocal retained
                    keep = {b.id for b in document.blocks()
                            if contribution.keep(b, contribution.written, document.meta.title)}
                    # Edited statements survive strip_material independently of the agent's keep set.
                    if not written and any(
                        b.kind == "from_source" and not b.retired
                        and (b.id in keep or b.owner == "user_edited" or not b.hash_matches())
                        and any(c.material_id == plan.material_id for c in b.cites)
                        for b in document.blocks()
                    ):
                        keep.update(b.id for b in document.blocks() if b.kind == "explanation")
                    updated = merge_concept(document, None, material_id=plan.material_id,
                                            folders_of=self._folders_of, folders_body=self._folders_body,
                                            rel_dir=plan.rel_dir, keep=keep)
                    retained = cites_material(updated, plan.material_id)
                    return updated

                try:
                    if _rewrite(library, path, cleanup):
                        touched.append(path)
                    if retained and not written:
                        written_refs.append(PageRef(record.rel_path.removesuffix(".md"), record.title,
                                                    record.id))
                except (OSError, PageFormatError, UnicodeDecodeError):
                    result.journal.append(f"“{record.title}” could not be updated; it was left as it was.")

            # The Notes page.
            sections = []
            for section in plan.sections:
                blocks = self._statements(section.blocks, source, resolve, result)
                if blocks:
                    sections.append(NoteSection(section.title, tuple(blocks)))
                    result.blocks_written += len(blocks)
            if plan.write_notes:
                note_refs = written_refs
                if plan.scope == "notes":
                    note_refs = [PageRef(page.rel_path.removesuffix(".md"), page.title, page.id)
                                 for page in prior]
                note_path, created = self._write_note(
                    library, plan, source, sections, note_refs, contribution.text)
                result.note_created = created
                touched.append(note_path)
            completed = True
        finally:
            if touched:
                for path in dict.fromkeys(touched):
                    try:
                        self._index_page(library, path)
                    except (OSError, PageFormatError, UnicodeDecodeError):
                        if completed:
                            raise
                if not completed:
                    with contextlib.suppress(OSError, PageFormatError, UnicodeDecodeError):
                        self._write_index(library, plan.language)
        # Concept pages left with nothing — no source, no statement, no words of the user (QA C7):
        # they go, as on Delete, instead of staying as empty pages in the list and the graph.
        for record in self.kb.pages(kind="concept") if plan.scope != "notes" else []:
            if record.id in written_ids or record.sources:
                continue
            path = library.root / record.rel_path
            try:
                read_page(library, path)  # an outside edit makes a block the user's first
                data = path.read_bytes()
                if not is_empty_orphan(parse_page(data.decode("utf-8"))):
                    continue
                if path.read_bytes() != data:
                    continue  # changed meanwhile: the next pass decides
                path.unlink()
            except (OSError, PageFormatError, UnicodeDecodeError):
                continue
            with self.kb.db.write() as connection:
                connection.execute("DELETE FROM pages WHERE id = ?", (record.id,))
                connection.execute("DELETE FROM wiki_checked WHERE page_id = ?", (record.id,))
            result.removed.append(record.title)

        if result.new_blocks:
            # A refresh can keep an id and request a fresh comparison. Stop before the check
            # must leave it visible to a later Find connections, even with that old id.
            with self.kb.db.write() as connection:
                connection.executemany(
                    "DELETE FROM wiki_checked WHERE page_id=? AND block_id=?",
                    [(page, block) for page, ids in result.new_blocks.items() for block in ids])
        note_record = (next((page for page in self.kb.pages(kind="note")
                            if page.rel_path == library.relative(note_path)), None)
                       if note_path is not None else None)
        result.note_page_id = note_record.id if note_record else ""
        self._write_index(library, plan.language)
        self._append_log(library, plan.language, source, result)
        return result

    def _write_concept(self, library: Library, path: Path, draft: ConceptDraft, update: ConceptUpdate,
                       language: str, result: WriteResult, rel_dir: str | None, *,
                       expected_id: str | None, contribution: Contribution, refresh: bool) -> str | None:
        saved = update
        new_ids: list[str] = []

        def build(document: PageDocument) -> PageDocument:
            nonlocal saved, new_ids
            if expected_id and (document.meta.skaz_id != expected_id or document.meta.kind != "concept"):
                raise PageConflict(f"“{path.stem}” changed during import. Retry the material.")
            disputed = any(b.id.startswith("c-disc-") for b in document.blocks())
            # Re-adding a source on a shared page still rebuilds its N2 repeats.
            stable = refresh or disputed or len(document.meta.sources) <= 1
            saved, keep = contribution.reconcile(document, update, stable=stable)
            # Unmarked pages still compare sources for N2 repeats. A known disagreement,
            # including the user's decision, needs a comparison only for genuinely new blocks.
            new_ids = [b.id for b in saved.blocks if not disputed or b.id not in keep]
            return merge_concept(document, saved, material_id=update.material_id,
                                 folders_of=self._folders_of, folders_body=self._folders_body,
                                 rel_dir=rel_dir, keep=keep)

        if expected_id is not None:
            try:
                _rewrite(library, path, build)
                contribution.saved(saved.blocks)
                if new_ids:
                    result.new_blocks[expected_id] = new_ids
                return expected_id
            except (PageFormatError, UnicodeDecodeError):
                result.journal.append(
                    f"“{path.stem}” exists but is not a SKAZ page; the concept was skipped.")
                result.dropped["concept_name_taken"] += 1
                return None
        meta = PageMeta(skaz_id=new_id("pg"), kind="concept", title=path.stem,
                        original=draft.original if draft.display_title != draft.title else None,
                        language=language)
        try:
            library.create_page(build(new_concept(meta)))
            contribution.saved(saved.blocks)
        except NameTaken as error:
            raise PageConflict(f"“{path.stem}” appeared during import. Retry the material.") from error
        return meta.skaz_id

    def _note_path(self, library: Library, plan: WritePlan, source: SourceRef) -> Path | None:
        from ..sources.material_info import material_note_ids

        note_ids = material_note_ids(self.kb.db, plan.material_id)
        for record in self.kb.pages(kind="note"):
            if record.id in note_ids and plan.material_id in record.sources:
                path = library.root / record.rel_path
                if path.is_file():
                    try:
                        if parse_page(path.read_text(encoding="utf-8")).meta.extra.get("skaz_reader_title"):
                            continue
                    except (OSError, PageFormatError, UnicodeDecodeError):
                        pass
                    return path
        return None

    def _write_note(self, library: Library, plan: WritePlan, source: SourceRef,
                    sections: Sequence[NoteSection], concepts: Sequence[PageRef],
                    text: dict[int, str]) -> tuple[Path, bool]:
        meta = PageMeta(skaz_id=new_id("pg"), kind="note", title=source.title, language=plan.language,
                        folders=self._folders_of([plan.material_id]), sources=(plan.material_id,))
        refs = [PageRef(ref.target, ref.title) for ref in concepts]

        def build(document: PageDocument | None) -> PageDocument:
            fresh = sections
            if document is not None:
                protected = Passages(text)
                protected.protect(document, plan.material_id)
                fresh = [replace(section, blocks=tuple(
                    b for b in section.blocks if not protected.overlaps(b, plan.material_id)
                )) for section in sections]
            note = build_note(document, meta, fresh)
            return set_note_concepts(note, refs)

        path = self._note_path(library, plan, source)
        if path is not None:
            _rewrite(library, path, build)
            return path, False
        note_dir = library.page_directory("note")
        note_dir.mkdir(parents=True, exist_ok=True)
        document = build(None)
        foldered = f"{source.title} ({source.folder_name})"
        candidates = (source.title, foldered, *(numbered_name(foldered, n) for n in range(2, 101)))
        for title in candidates:
            try:
                created = library.create_page(replace(document, meta=replace(document.meta, title=title)))
            except NameTaken:
                continue
            return created, True
        raise NameTaken("A Notes page with this material's name already exists. "
                        "Rename the material and retry.")

    def refresh_index(self, language: str) -> None:
        """Rewrite ``Wiki/index.md`` from the page index (W2: after pages are edited or removed)."""
        self._write_index(self.kb.require(), language)

    def _write_index(self, library: Library, language: str) -> None:
        labels = INDEX_TITLES.get(language, INDEX_TITLES["en"])
        lines = ["# Index", ""]
        for kind in ("concept", "note", "folder", "analysis"):  # decks and tests: not the wiki (N4-7)
            pages = self.kb.page_repo.index_entries(kind)
            if not pages:
                continue
            lines.append(f"## {labels[kind]}")
            lines.append("")
            for title, rel_path, first in pages:
                summary = description(first)
                link = f"[[{rel_path.removesuffix('.md')}|{title}]]"
                lines.append(f"- {link} — {summary}" if summary else f"- {link}")
            lines.append("")
        write_atomic(library.wiki_dir / "index.md", ("\n".join(lines).rstrip() + "\n").encode("utf-8"))

    def _append_log(self, library: Library, language: str, source: SourceRef, result: WriteResult) -> None:
        text = LOG_TEXT.get(language, LOG_TEXT["en"])
        stamp = utc_now().replace("T", " ").removesuffix("Z")[:16] + " UTC"
        parts = ([text["notes_new"] if result.note_created else text["notes_updated"]]
                 if result.note_page_id else [])
        if result.created:
            parts.append(f"{text['added']}: {', '.join(result.created)}")
        if result.updated:
            parts.append(f"{text['updated']}: {', '.join(result.updated)}")
        if result.removed:
            parts.append(f"{text['removed']}: {', '.join(result.removed)}")
        material = f"[[Materials/{source.folder_name}/{source.title}/{source.file_stem}|{source.title}]]"
        line = f"- {stamp} — {'; '.join(parts)} — {text['from']} {material}\n"
        path = library.wiki_dir / "log.md"
        try:
            current = path.read_text(encoding="utf-8")
        except FileNotFoundError:
            current = "# Log\n"
        if not current.endswith("\n"):
            current += "\n"
        lines = current.rstrip("\n").splitlines()
        if lines and lines[-1].startswith("#"):
            current = current.rstrip("\n") + "\n\n"
        write_atomic(path, (current + line).encode("utf-8"))
