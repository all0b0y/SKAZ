"""The last useful full run nominates pages. Their current contents decide what is still safe to offer."""
from __future__ import annotations

import hashlib
from dataclasses import dataclass

from ..ingest.pages import statement_text
from ..ingest.selection import MENTION_CHARS
from ..service import KnowledgeService
from .graph import GraphIndex


@dataclass(frozen=True)
class ReviewPage:
    id: str
    title: str
    material: str
    statement: str
    revision: str
    file_sha256: str


def offer(kb: KnowledgeService, graph: GraphIndex, page_id: str | None = None) -> list[ReviewPage]:
    library = kb.require()
    graph.refresh()
    with kb.db.read() as conn:
        rows = conn.execute("""
            SELECT p.id,p.title,m.id,m.title,b.text,p.rel_path,p.file_sha256
            FROM wiki_omitted o
            JOIN pages p ON p.id=o.page_id AND p.kind='concept'
            JOIN page_sources s ON s.page_id=p.id AND s.material_id=o.material_id
            JOIN materials m ON m.id=s.material_id
            JOIN blocks b ON b.page_id=p.id AND b.kind='from_source' AND NOT b.retired
            WHERE o.library_id=? AND (? IS NULL OR p.id=?)
            AND NOT EXISTS (SELECT 1 FROM wiki_kept k WHERE k.library_id=o.library_id AND k.page_id=p.id)
            AND NOT EXISTS (SELECT 1 FROM page_sources x WHERE x.page_id=p.id AND x.material_id<>m.id)
            AND NOT EXISTS (SELECT 1 FROM blocks x WHERE x.page_id=p.id AND
                (x.owner<>'agent' OR (x.block_id<>b.block_id AND NOT x.retired
                    AND x.block_id NOT IN ('c-in-folders','c-related','c-concepts'))))
            AND NOT EXISTS (SELECT 1 FROM wiki_history h WHERE h.page_id=p.id AND h.author='user')
            AND EXISTS (SELECT 1 FROM citations c WHERE c.page_id=p.id AND c.block_id=b.block_id
                        AND c.material_id=m.id)
            AND NOT EXISTS (SELECT 1 FROM citations c WHERE c.page_id=p.id AND c.material_id<>m.id)
            AND NOT EXISTS (SELECT 1 FROM edges e JOIN pages d ON d.id=e.src_id
                WHERE e.dst_id=p.id AND e.src_kind='page' AND e.dst_kind='page' AND d.kind IN ('deck','test'))
            -- Study made from an agent statement points to its source fragment instead of the page.
            AND NOT EXISTS (SELECT 1 FROM citations c
                JOIN citations t ON t.material_id=c.material_id AND t.seg=c.seg
                JOIN pages d ON d.id=t.page_id
                WHERE c.page_id=p.id AND c.block_id=b.block_id AND d.kind IN ('deck','test'))
            ORDER BY p.title COLLATE NOCASE,p.id
        """, (library.library_id, page_id, page_id)).fetchall()
    pages = []
    for pid, title, mid, material, body, path, digest in rows:
        statement = statement_text(body)
        if not statement or len(statement) > MENTION_CHARS:
            continue
        try:
            if hashlib.sha256((library.root / path).read_bytes()).hexdigest() != digest:
                continue  # The watcher has not yet seen an external edit.
        except OSError:
            continue
        # Unlinking another selected page may change navigation while the choices are applied.
        revision = hashlib.sha256(repr((pid, title, mid, material, statement)).encode()).hexdigest()
        pages.append(ReviewPage(pid, title, material, statement, revision, digest))
    return pages


def keep(kb: KnowledgeService, page_id: str) -> None:
    library = kb.require()
    with kb.db.write() as conn:
        conn.execute("INSERT OR IGNORE INTO wiki_kept VALUES(?,?)", (library.library_id, page_id))
