"""Budgeted, permission-first retrieval before generation. All search hits must be reopened."""

from __future__ import annotations

import json
import math
import re
import sqlite3
import time
from collections import Counter
from collections.abc import Iterable
from dataclasses import dataclass
from itertools import zip_longest

from ..agents.context_parts import ContextKind
from ..agents.freshness import source_metadata
from ..agents.library_reads import MAX_LIBRARY_READS
from ..agents.prompting import untrusted_block
from ..agents.tools import SearchArgs, ToolInputError, scoped_search
from ..index.keys import identifiers, search_key
from ..index.source_queries import id_clause
from ..permissions.source_scope import SourceScope
from ..service import KnowledgeService
from ..sources.guard.visibility import ExclusionsUnreadable, excluded_segs
from .intent import ResearchPlan, small_number
from .stages import enabled

MAX_SOURCES = 15
MAX_ROWS = 1500
MAX_CHARS = 240_000
#: Below these shares of the best match a source has only common words in common with the question.
WEAK_TERM = 0.5
WEAK_TOTAL = 0.3
MAX_WEAK = 3
#: Lines of one source that differ only in their numbers, such as log records.
MAX_ALIKE = 3
_ALL = re.compile(
    r"\b(?:все[хм]?|кажд\w*|all|each|every)\s+(?:документ|материал|источник|запис|файл|"
    r"страниц|стать|documents?|materials?|sources?|files?|records?|pages?)\w*",
    re.I,
)
_CATALOG = re.compile(
    r"(?:просмотри|прочитай|проверь|изучи|read|check|review)\s+"
    r"(?:все\s+(?:документы|материалы|файлы)|all\s+(?:documents|materials|files))[.?! ]*",
    re.I,
)
_INSTRUCTIONS = (
    "Independent local evidence. Excerpts are not a statistical sample. "
    "Check contrary observations. Separate observations from proposed causes. Never infer missing fields. "
    "If evidence is insufficient, state the gap. Cite only sources supporting each claim.\n"
)
_OMITTED = "Similar or weaker matches are left out. Search again or open a source by its id to see them.\n"


@dataclass(frozen=True)
class Passage:
    source: str
    ref: str
    text: str
    title: str
    rank: int = 0
    focus: int = 0
    metadata: tuple[tuple[str, str | int], ...] = ()

    def excerpt(self, limit: int = 850, also: Iterable[str] = ()) -> str:
        """Preserve literal excerpts, even when a hit lies far beyond the first screen."""
        data: dict[str, object] = {"ref": self.ref, "title": self.title[:160], **dict(self.metadata)}
        copies = list(also)
        if copies:
            data["also"] = copies[:MAX_SOURCES]
        if len(self.text) <= limit:
            data["text"] = self.text
        elif self.focus > 0:
            offset = min(max(0, self.focus - limit // 3), len(self.text) - limit)
            data.update(text=self.text[offset : offset + limit], start_char=offset, length=len(self.text))
        else:
            # Keep the end separate: never splice distant words into a purported quotation.
            head = limit // 3
            end = len(self.text) - (limit - head)
            data.update(
                text=self.text[:head], tail=self.text[end:], tail_start_char=end, length=len(self.text)
            )
        return json.dumps(data, ensure_ascii=False, separators=(",", ":"))


#: One distinct text with the address of every source that repeats it.
_Item = tuple[Passage, dict[str, str]]


def _stages(groups: dict[str, list[_Item]], weak: frozenset[str]) -> tuple[list[list[_Item]], bool]:
    """Matching passages of the relevant sources in turn, a glance at a few weaker ones, then context.

    A document that shares one common word must not take the place of a second matching
    passage. A long log must not either: after a few alike lines only its new wording counts.
    The last value tells whether anything was left out."""
    hits: dict[str, list[_Item]] = {}
    context: dict[str, list[_Item]] = {}
    strong = [source for source in groups if source not in weak]
    omitted = False
    for source in strong:
        shapes: Counter[str] = Counter()
        for item in groups[source]:
            text = item[0].text
            shape = re.sub(r"\d+", "#", text)
            shapes[shape] += 1
            if len(strong) > 1 and shapes[shape] > MAX_ALIKE and "|" not in text and "\t" not in text:
                omitted = True
            elif item[0].rank and source in hits:
                context.setdefault(source, []).append(item)
            else:
                hits.setdefault(source, []).append(item)
    others = [items for source, items in groups.items() if source in weak]
    omitted |= len(others) > MAX_WEAK or any(len(items) > 1 for items in others)
    first, last = (
        [item for row in zip_longest(*part.values()) for item in row if item is not None]
        for part in (hits, context)
    )
    return [first, [items[0] for items in others[:MAX_WEAK]], last], omitted


@dataclass(frozen=True)
class Evidence:
    candidates: tuple[str, ...] = ()
    passages: tuple[Passage, ...] = ()
    partial: bool = False
    failed: bool = False
    probes: int = 0
    #: Read, but matched only by words that most of the library has as well.
    weak: frozenset[str] = frozenset()

    @property
    def read(self) -> tuple[str, ...]:
        return tuple(dict.fromkeys(p.source for p in self.passages))

    def note(self, budget: int = 11500, *, source_chars: Counter[ContextKind] | None = None) -> str:
        # De-duplicate only in the writer's view. The calculator still sees every row,
        # including repeated prices, different records, duplicates and dated revisions.
        groups: dict[str, list[_Item]] = {}
        origins: dict[str, dict[str, str]] = {}
        for part in sorted(self.passages, key=lambda p: p.rank):
            key = " ".join(part.text.split())
            if not key:
                continue
            if key not in origins:
                origins[key] = {}
                groups.setdefault(part.source, []).append((part, origins[key]))
            origins[key].setdefault(part.source, part.ref)
        if not groups:
            return ""
        header = _INSTRUCTIONS
        if self.partial or self.failed:
            header += (
                f"Incomplete local pass. Read {len(self.read)} of {len(self.candidates)} "
                "identified sources. More sources or passages may remain.\n"
            )
        balanced = enabled("BALANCE")
        strong = [source for source in groups if source not in self.weak]
        if balanced:
            stages, omitted = _stages(groups, self.weak)
            header += _OMITTED if omitted else ""
        else:
            stages = [[item for items in groups.values() for item in items]]
        remaining = budget - len(header) - len(untrusted_block("local excerpts", ""))
        # With one good source there is nobody to make room for.
        ceiling = budget * (0.4 if len(strong) >= 3 else 0.6) if balanced and len(strong) > 1 else budget
        used: dict[str, int] = {}
        delayed: list[tuple[ContextKind, str]] = []
        entries: list[tuple[ContextKind, str]] = []
        for part, refs in (item for stage in stages for item in stage):
            if remaining <= 0:
                break
            also = [ref for owner, ref in refs.items() if owner != part.source]
            line = part.excerpt(400 if part.source in self.weak else 850, also)
            if len(line) >= remaining and part.source not in used:
                for limit in (400, 160, 64):
                    line = part.excerpt(limit, also)
                    if len(line) < remaining:
                        break
            size = len(line) + 1
            kind: ContextKind = "wiki" if part.ref.startswith("⟦p:") else "materials"
            if used.get(part.source, 0) + size > ceiling:
                delayed.append((kind, line))
            elif size <= remaining:
                entries.append((kind, line))
                remaining -= size
                used[part.source] = used.get(part.source, 0) + size
        for kind, line in delayed:
            if len(line) < remaining:
                entries.append((kind, line))
                remaining -= len(line) + 1
        if not entries:
            return ""
        # Charge only distinct excerpts that survived clipping and the shared budget.
        if source_chars is not None:
            for kind, line in entries:
                source_chars[kind] += len(line)
        return header + untrusted_block("local excerpts", "\n".join(line for _, line in entries))


def _anchor(text: str, terms: tuple[str, ...]) -> int:
    for term in terms:
        # Match the original characters. Case folding and Unicode normalization can
        # change the length, so offsets into a normalized copy are not interchangeable.
        pattern = re.escape(term).replace("ё", "е").replace("Ё", "е").replace("Е", "е")
        if match := re.search(r"(?<!\w)" + pattern.replace("е", "[её]"), text, re.I):
            return match.start()
    return 0


def _hit_terms(snippet: str, query: str) -> tuple[str, ...]:
    # The index may have matched a different ending, a spelling correction or a translation.
    highlighted = re.findall(r"\*\*(.+?)\*\*", snippet)
    return (search_key(query), *highlighted)


def _read(
    kb: KnowledgeService,
    mid: str,
    matching: set[int],
    full: bool,
    room: int,
    terms: tuple[str, ...],
    anchors: dict[tuple[str, int | str], tuple[str, ...]],
    dates: dict[str, str],
    *,
    focused: bool,
) -> tuple[list[Passage], bool]:
    hidden = excluded_segs(kb, mid)
    record = kb.material_repo.get(mid)
    if not record:
        return [], True
    neighbors = {seg + off for seg in matching for off in (-1, 0, 1)}
    # Do not stop at the first search window. A late passage in a short enough book can
    # contradict the first 100 hits. Very large documents need a bounded seek instead.
    sparse = focused and len(matching) <= 2 and record.fragment_count > 60
    restrict = bool(neighbors and (record.fragment_count > MAX_ROWS or sparse) and not full)
    extra = " AND seg IN (SELECT value FROM json_each(?))" if restrict else ""
    args: list[object] = [mid]
    if restrict:
        args.append(json.dumps(sorted(neighbors)))
    if hidden:
        extra += " AND seg NOT IN (SELECT value FROM json_each(?))"
        args.append(json.dumps(sorted(hidden)))
    priority = ""
    if not full and matching:
        # A long preface must not consume the allowance before the actual hit is opened.
        priority = "seg IN (SELECT value FROM json_each(?)) DESC,"
        args.append(json.dumps(sorted(matching)))
    items: list[Passage] = []
    partial = restrict and record.fragment_count > MAX_ROWS
    with kb.db.read() as conn:
        rows = conn.execute(
            "SELECT seg,text,page,start_ms FROM fragments WHERE material_id=?"
            + extra
            + f" ORDER BY {priority}ordinal LIMIT ?",
            (*args, MAX_ROWS + 1),
        )
        for seg, body, page, start_ms in rows:
            if len(items) >= MAX_ROWS or room <= 0:
                partial = True
                break
            info: dict[str, str | int] = dict(dates)
            if page is not None:
                info["page"] = page
            if start_ms is not None:
                info["start_ms"] = start_ms
            focus = _anchor(body, anchors.get((mid, seg), terms)) if len(body) > 280 else 0
            if len(body) > room:
                partial = True
                start = min(max(0, focus - room // 3), len(body) - room)
                info["segment_offset"] = start
                body = body[start : start + room]
                focus -= start
            rank = 0 if seg in matching else 1 if seg in neighbors else 2
            items.append(
                Passage(mid, f"⟦m:{mid}:seg-{seg}⟧", body, record.title, rank, focus, tuple(info.items()))
            )
            room -= len(body)
    return items, partial


def _wiki(
    kb: KnowledgeService,
    pid: str,
    matching: set[str],
    room: int,
    terms: tuple[str, ...],
    anchors: dict[tuple[str, int | str], tuple[str, ...]],
) -> tuple[list[Passage], bool]:
    # A search snippet is marked and abbreviated. Reopen blocks before quoting them.
    result: list[Passage] = []
    with kb.db.read() as conn:
        rows = conn.execute(
            "SELECT b.block_id,b.text,p.title FROM blocks b JOIN pages p ON p.id=b.page_id "
            "WHERE b.page_id=? ORDER BY b.block_id IN (SELECT value FROM json_each(?)) DESC,b.ordinal "
            "LIMIT ?",
            (pid, json.dumps(sorted(matching)), MAX_ROWS + 1),
        )
        for bid, body, title in rows:
            if len(result) >= MAX_ROWS or room <= 0:
                return result, True
            focus = _anchor(body, anchors.get((pid, bid), terms)) if len(body) > 280 else 0
            start = min(max(0, focus - room // 3), max(0, len(body) - room))
            result.append(
                Passage(
                    pid,
                    f"⟦p:{pid}#{bid}⟧",
                    body[start:start + room],
                    title,
                    0 if bid in matching else 2,
                    focus - start,
                )
            )
            room -= len(body)
    return result, room < 0


def _links(
    kb: KnowledgeService, pages: dict[str, set[str]], scope: SourceScope | None, limit: int
) -> list[tuple[str, int, str]]:
    """Follow a single authorized hop. A back-reference never starts a second traversal.

    Every cited material gets one turn before the next passage of the same one."""
    where, params = id_clause("l.material_id", scope.only if scope else None, scope.excluded if scope else ())
    with kb.db.read() as conn:
        rows = conn.execute(
            "WITH hits AS (SELECT key AS pid,value AS bids FROM json_each(?)), "
            "links AS (SELECT c.material_id,c.seg,h.pid FROM hits h JOIN citations c ON c.page_id=h.pid "
            "WHERE json_array_length(h.bids)=0 OR c.block_id IN (SELECT value FROM json_each(h.bids)) "
            "UNION SELECT s.material_id,0,h.pid FROM hits h JOIN page_sources s ON s.page_id=h.pid "
            "WHERE NOT EXISTS (SELECT 1 FROM citations c WHERE c.page_id=h.pid)) "
            "SELECT l.material_id,l.seg,min(l.pid),"
            "row_number() OVER (PARTITION BY l.material_id ORDER BY l.seg) AS turn "
            "FROM links l JOIN materials m ON m.id=l.material_id "
            f"WHERE 1{where} GROUP BY l.material_id,l.seg ORDER BY turn,l.material_id LIMIT ?",
            (json.dumps({k: sorted(v) for k, v in pages.items()}), *params, limit + 1),
        )
        return [(mid, seg, pid) for mid, seg, pid, _ in rows]


def _relevance(
    kb: KnowledgeService, question: str, matches: dict[str, set[str]]
) -> tuple[dict[str, float], frozenset[str]]:
    """Rank by how rare the matched words are. A word found everywhere says little about a source."""
    with kb.db.read() as conn:
        total = conn.execute(
            "SELECT (SELECT count(*) FROM materials)+(SELECT count(*) FROM pages)"
        ).fetchone()[0]
    weights: dict[str, float] = {}
    for term, ids in matches.items():
        if ids:
            # A search page filled with different sources means that many more have the word.
            spread = len(ids) if len(ids) < MAX_SOURCES else max(len(ids), total // 2)
            weights[term] = math.log1p(total / spread)
    scores: dict[str, float] = {}
    peaks: dict[str, float] = {}
    for term, weight in weights.items():
        # A name, code or number is the subject even when half of the library mentions it.
        # The capital that merely opens the sentence says nothing.
        named = any(ch.isdigit() for ch in term) or (term[0].isupper() and not question.startswith(term))
        for key in matches[term]:
            scores[key] = scores.get(key, 0.0) + weight
            peaks[key] = max(peaks.get(key, 0.0), math.inf if named else weight)
    if not scores:
        return scores, frozenset()
    best, rarest = max(scores.values()), max(weights.values())
    return scores, frozenset(
        key for key, score in scores.items()
        if score < WEAK_TOTAL * best and peaks[key] < WEAK_TERM * rarest
    )


def collect(
    kb: KnowledgeService, task: ResearchPlan, scope: SourceScope | None, *, selected: tuple[str, ...] = ()
) -> Evidence:
    def allowed(key: str) -> bool:
        return scope is None or scope.allows(key)

    browse = _CATALOG.fullmatch(task.question)
    if not enabled("PRESEARCH"):
        return Evidence(partial=True)
    if (not task.queries and not browse) or (scope is not None and scope.only == frozenset()):
        return Evidence()
    inventory = bool(_ALL.search(task.question))
    full = (task.exhaustive or inventory) and enabled("DEEP")
    retry = enabled("RETRY")
    cap = MAX_LIBRARY_READS - 1 if full else MAX_SOURCES
    found: dict[str, set[int]] = {k: set() for k in selected if allowed(k)}
    seen = set(found)
    matches: dict[str, set[str]] = {}
    anchors: dict[tuple[str, int | str], tuple[str, ...]] = {}
    wiki: dict[str, set[str]] = {}
    failed = False
    partial = (task.exhaustive or inventory) and not full
    probes = 0
    began = time.monotonic()
    if browse:
        where, params = id_clause("id", scope.only if scope else None, scope.excluded if scope else ())
        try:
            probes += 1
            with kb.db.read() as conn:
                catalog = conn.execute(
                    f"SELECT id FROM materials WHERE 1{where} ORDER BY id LIMIT ?", (*params, cap + 1)
                )
                for (mid,) in catalog:
                    found.setdefault(mid, set())
        except sqlite3.Error:
            failed = True
    terms = () if browse else task.queries
    if len(terms) > 1 and not retry:
        terms = terms[:1]
        partial = True
    for term in terms:
        if probes and time.monotonic() - began > (1.5 if full else 0.45):
            partial = True
            break
        ids: set[str] = set()
        cursor: str | None = None
        # A full scan needs distinct documents, not thousands of snippets. Read each
        # selected file from the start so table headers and all observations stay together.
        while True:
            if probes + len(seen) >= MAX_LIBRARY_READS:
                partial = True
                break
            try:
                probes += 1
                result = scoped_search(
                    kb,
                    SearchArgs(
                        query=term,
                        recover=retry and not task.required_subject,
                        limit=30 if full else MAX_SOURCES,
                        format="titles" if full else "full",
                        cursor=cursor,
                    ),
                    scope,
                )
            except (ToolInputError, sqlite3.Error, OSError):
                failed = True
                break
            failed |= bool(result.get("incomplete"))
            if len(terms) > 1 and small_number(term) and result.get("has_more"):
                # The number stands all over the library, so these lines share it by chance.
                break
            for item in result.get("materials", []):
                if allowed(item["id"]):
                    found.setdefault(item["id"], set())
                    ids.add(item["id"])
            for hit in result.get("fragments", []):
                mid = hit["material_id"]
                if allowed(mid):
                    found.setdefault(mid, set()).add(hit["seg"])
                    query = hit.get("matched_query", term)
                    anchors.setdefault((mid, hit["seg"]), _hit_terms(hit["snippet"], query))
                    if adjacent := hit.get("adjacent"):
                        found[mid].add(adjacent["seg"])
                        anchors.setdefault((mid, adjacent["seg"]), _hit_terms(adjacent["snippet"], query))
                    ids.add(mid)
            for block in result.get("blocks", []):
                pid = block["page_id"]
                if allowed(pid):
                    wiki.setdefault(pid, set()).add(block["block_id"])
                    anchors.setdefault((pid, block["block_id"]),
                                       _hit_terms(block["snippet"], block.get("matched_query", term)))
                    ids.add(pid)
            for page in result.get("pages", []):
                pid = page["id"]
                if allowed(pid):
                    wiki.setdefault(pid, set())
                    ids.add(pid)
            if not result.get("has_more"):
                break
            if scope and scope.only is not None and (scope.only - scope.excluded).issubset(ids):
                # Only additional hits within files we will already open.
                break
            cursor = result.get("next_cursor")
            if not full or not retry or not cursor or len(found) + len(wiki) + probes >= MAX_LIBRARY_READS:
                partial = True
                break
        seen |= ids
        matches[term] = ids
    try:
        scores, weak = _relevance(kb, task.question, matches)
    except sqlite3.Error:
        scores, weak, failed = {}, frozenset(), True
    if wiki:
        try:
            links = _links(kb, wiki, scope, cap)
            partial |= len(links) > cap
            for mid, seg, pid in links[:cap]:
                if allowed(mid) and seg not in excluded_segs(kb, mid):
                    found.setdefault(mid, set())
                    if seg:
                        found[mid].add(seg)
                    # The original behind a matching page is as relevant as that page, just after it.
                    if pid not in weak:
                        weak -= {mid}
                        scores[mid] = max(scores.get(mid, 0.0), 0.9 * scores.get(pid, 0.0))
                    elif mid not in scores:
                        weak |= {mid}
        except (ExclusionsUnreadable, OSError, sqlite3.Error):
            failed = True
    # A full page of equally ranked passages must not crowd out an entire source type.
    merged = (key for pair in zip_longest(found, wiki) for key in pair if key is not None)
    order = sorted(merged, key=lambda k: (k not in selected, -scores.get(k, 0.0)))
    take = min(cap, MAX_LIBRARY_READS - probes)
    partial |= len(order) > take
    queue = order[:take]
    focused = len(order) > take or (len(task.queries) == 1 and bool(identifiers(task.queries[0])))
    passages: list[Passage] = []
    remaining = MAX_CHARS
    try:
        facts = source_metadata(kb, (mid for mid in queue if mid not in wiki))
    except (OSError, sqlite3.Error):
        facts = {}
        failed = True
    for index, mid in enumerate(queue):
        room = remaining // (len(queue) - index)
        try:
            if mid in wiki:
                rows, cut = _wiki(kb, mid, wiki[mid], room, task.queries, anchors)
            else:
                dates = {
                    key: value
                    for key, value in facts.get(mid, {}).items()
                    if key
                    in {
                        "published",
                        "published_end",
                        "publication_origin",
                        "publication_confidence",
                        "source_updated",
                        "version",
                    }
                }
                rows, cut = _read(kb, mid, found[mid], full, room, task.queries, anchors, dates,
                                  focused=focused)
        except (ExclusionsUnreadable, OSError, sqlite3.Error):
            failed = True
            continue
        partial |= cut
        passages.extend(rows)
        remaining -= sum(len(row.text) for row in rows)
    weak -= frozenset(selected)
    return Evidence(tuple(order), tuple(passages), partial, failed, probes, weak)
