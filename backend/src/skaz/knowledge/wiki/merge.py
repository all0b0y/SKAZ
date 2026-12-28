"""Move one concept into another without asking the model to interpret the user's choice."""
from __future__ import annotations

import re
from dataclasses import replace
from pathlib import Path

from ..ingest.pages import (
    NAV_RELATED_ID,
    NAV_TITLES,
    insert_into_section,
    page_links,
    set_nav,
    spaced,
    statement_text,
)
from ..markdown.page import SECTION_TITLES, Block, Heading, PageDocument, Part, RawText, render_page
from ..markdown.text import match_key
from ..service import KnowledgeService
from .graph import NAV_IDS, GraphIndex
from .nav import refresh_concept_nav
from .page_ops import (
    PageDeletePlan,
    PageRef,
    _linking_pages,
    _map_parts,
    _read,
    _Rewrite,
    _rewrite_text,
    _Target,
    execute_page_delete,
)
from .pages_io import PageChanging, is_user_part


def _checked(kb: KnowledgeService, pid: str) -> tuple[PageRef, Path, bytes, PageDocument]:
    read = _read(kb.require(), kb, pid)
    if read is None or read[3].meta.skaz_id != pid or read[3].meta.kind != read[0].kind:
        raise PageChanging("A page is missing or changed. Rescan the library and try again.")
    return read


def _claim(block: Block) -> tuple[str, str, tuple[str, ...]]:
    return block.kind, statement_text(block.body), tuple(sorted(c.token for c in block.cites))


def _combine(kb: KnowledgeService, old: _Target, new: _Target, source: PageDocument,
             target: PageDocument, anchors: dict[str, str]) -> PageDocument:
    language = target.meta.language or "en"
    parts = list(target.parts)
    known = {_claim(b): b for b in target.blocks() if b.cites and not is_user_part(b) and not b.retired}
    ids = {b.id for b in target.blocks()}
    additions: dict[str, list[Part]] = {}
    headings = {label for group in SECTION_TITLES.values() for label in group.values()}
    headings.update(label for group in NAV_TITLES.values() for label in group.values())
    for part in source.parts:
        if isinstance(part, Heading) and (part.level != 2 or part.title not in headings):
            additions.setdefault("user_note", []).append(part)
        if isinstance(part, RawText) and part.text.strip():
            additions.setdefault("user_note", []).append(part)
        if not isinstance(part, Block) or (part.id in NAV_IDS and not is_user_part(part)):
            continue
        if part.cites and not is_user_part(part) and not part.retired:
            same = known.get(_claim(part))
            if same is not None and same.attrs == part.attrs:
                anchors[part.id] = same.id
                continue
            known[_claim(part)] = part
        if part.id in ids:
            raise PageChanging("Two different blocks have the same ID. The pages were left as they were.")
        ids.add(part.id)
        additions.setdefault(part.kind, []).append(part)
    for kind, items in additions.items():
        insert_into_section(parts, kind, language, items)

    related: dict[str, str] = {}
    for doc in (target, source):
        nav = doc.block(NAV_RELATED_ID)
        if nav and not is_user_part(nav):
            for ref in page_links(nav.body):
                if not old.matches(ref.target) and not new.matches(ref.target):
                    related.setdefault(ref.target, ref.link())
    set_nav(parts, NAV_RELATED_ID, "related", language, ", ".join(related.values()) or None)

    aliases = {match_key(a): a for a in target.meta.aliases}
    for alias in (old.record.title, source.meta.title, source.meta.original, *source.meta.aliases):
        if alias and match_key(alias) != match_key(new.record.title):
            aliases.setdefault(match_key(alias), alias)
    sources = tuple(dict.fromkeys((*target.meta.sources, *source.meta.sources)))
    meta = replace(target.meta, aliases=tuple(aliases.values()), sources=sources)
    return refresh_concept_nav(kb, replace(target, parts=spaced(parts), meta=meta))


def merge(kb: KnowledgeService, graph: GraphIndex, source_id: str, into_id: str) -> str:
    old, new = _Target(kb, source_id), _Target(kb, into_id)
    if source_id == into_id or old.record.kind != "concept" or new.record.kind != "concept":
        raise PageChanging("Choose two different concept pages.")
    src, src_path, src_bytes, source = _checked(kb, source_id)
    dst, dst_path, dst_bytes, target = _checked(kb, into_id)
    anchors: dict[str, str] = {}
    combined = _combine(kb, old, new, source, target, anchors)

    def relink(match: re.Match[str]) -> str | None:
        written, anchor, label = match[1], match[2] or "", match[3]
        if not old.matches(written, anchor):
            return None
        if anchor.startswith("#^") and anchor[2:] in anchors:
            anchor = "#^" + anchors[anchor[2:]]
        # A bare link has visible words too. Keep those words when changing the address.
        shown = label if label is not None else written.strip().rsplit("/", 1)[-1]
        return f"[[{new.path}{anchor}|{shown}]]"

    def agent(block: Block) -> Block:
        body, count = _rewrite_text(block.body, relink)
        return replace(block, body=body, raw=None).remarked() if count else block

    # The two pages' own notes retain even their Markdown. A link to the old title
    # in them resolves through the merged name, without editing the user's paragraph.
    combined, _, _ = _map_parts(combined, agent=agent, user=lambda text: (text, 0))
    plan = PageDeletePlan(src, src_path, src_bytes, merged_into=into_id)
    plan.linking.append(_Rewrite(dst, dst_path, dst_bytes, render_page(combined)))
    for pid in _linking_pages(kb, graph, source_id):
        if pid == into_id:
            continue
        ref, path, original, doc = _checked(kb, pid)
        updated, count, _ = _map_parts(doc, agent=agent, user=lambda text: _rewrite_text(text, relink))
        if count:
            plan.linking.append(_Rewrite(ref, path, original, render_page(updated)))
    execute_page_delete(kb, plan)
    assert plan.undo_id
    return plan.undo_id
