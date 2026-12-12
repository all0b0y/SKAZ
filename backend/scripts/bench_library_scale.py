"""Measure SKAZ 0.4.2 search, duplicate detection and graph updates in temporary libraries."""

import argparse
import json
import math
import platform
import sqlite3
import statistics
import sys
import tempfile
import time
import tomllib
from contextlib import contextmanager
from dataclasses import replace
from pathlib import Path
from types import SimpleNamespace

parser = argparse.ArgumentParser(description=__doc__)
parser.add_argument("backend", type=Path, help="0.4.2 backend directory to load")
parser.add_argument("--output", type=Path)
args = parser.parse_args()
root = args.backend.resolve()
if tomllib.loads((root / "pyproject.toml").read_text("utf-8"))["project"]["version"] != "0.4.2":
    parser.error("Expected SKAZ 0.4.2")
sys.path[:0] = [str(root / "src"), str(root / "tests/knowledge")]

# Imports must come from the selected snapshot, including its test fixtures.
# ruff: noqa: E402
from test_index_scale import synthetic_scan

from skaz.knowledge.index import indexer
from skaz.knowledge.index.search import search
from skaz.knowledge.ingest.drafts import ConceptDraft
from skaz.knowledge.ingest.matching import find_candidates
from skaz.knowledge.markdown.source import Origin
from skaz.knowledge.service import KnowledgeService
from skaz.knowledge.sources.duplicates import find_duplicate
from skaz.knowledge.sources.material_search import counts, search_materials
from skaz.knowledge.wiki.connections import Connections
from skaz.knowledge.wiki.graph import GraphIndex


@contextmanager
def database():
    with tempfile.TemporaryDirectory(prefix="skaz042-") as tmp:
        kb = KnowledgeService(Path(tmp), documents_dir=Path(tmp) / "docs")
        try:
            yield kb
        finally:
            kb.close()


def sample(fn, n=7):
    fn()
    times = []
    for _ in range(n):
        start = time.perf_counter_ns()
        fn()
        times.append((time.perf_counter_ns() - start) / 1e6)
    return {
        "n": n,
        "median_ms": round(statistics.median(times), 4),
        **({"p95_ms": round(sorted(times)[math.ceil(n * 0.95) - 1], 4)} if n >= 30 else {}),
    }


def query(kb, q):
    # Same calls and order as api/search.py:29-32, before response validation.
    hits = kb.search(q, limit=20)
    titles, ids = search_materials(kb.db, q, limit=20)
    return hits, titles, counts(kb.db, q, material_titles=ids)


def cases():
    with database() as kb:
        scan = synthetic_scan(11, 20, 26, blocks=1)
        for i, m in enumerate(scan.materials):
            text = "Энтропия" if i == 0 else "Энтропия в теории информации и сжатие данных"
            m.files.fragments[:] = [replace(f, text=text) for f in m.files.fragments[: 1 if i else 20]]
        for i, p in enumerate(scan.pages):
            title = f"А{i:02} Энтропия" if i < 25 else "Энтропия"
            scan.pages[i] = replace(p, title=title, meta=replace(p.meta, title=title))
        indexer.replace_index(kb.db, scan)
        rows = {}
        for q in ("энтропия", "энтропии", "что такое энтропия"):
            result, titles, total = query(kb, q)
            evidence = search(kb.db, q, evidence=True)
            assert not result.degraded and not evidence.degraded and not titles
            rows[q] = {
                "fragments": len(result.fragments),
                "distinct_materials": len({f.material_id for f in result.fragments}),
                "count_materials": total.materials,
                "count_wiki": total.wiki,
                "exact_page_in_top20": any(p.id == "pg-25" for p in result.pages),
                "evidence_distinct": len({f.material_id for f in evidence.fragments}),
            }
        return rows


def sql_limit():
    with database() as kb, kb.db.write() as c:
        actual = c.getlimit(sqlite3.SQLITE_LIMIT_VARIABLE_NUMBER)
        limit = min(actual, 32766)
        c.setlimit(sqlite3.SQLITE_LIMIT_VARIABLE_NUMBER, limit)
        sql = (
            "INSERT INTO pages(id,kind,title,rel_path,language,file_sha256,indexed_at) "
            "VALUES (?, 'concept', ?, ?, 'ru', 'h', '2026')"
        )
        c.executemany(sql, ((f"pg-{i}", f"C{i}", f"{i}.md") for i in range(limit)))
        passed = len(kb.pages(kind="concept"))
        c.execute(sql, ("pg-extra", "Extra", "extra.md"))
        try:
            outcome = len(kb.pages(kind="concept"))
        except sqlite3.OperationalError as exc:
            outcome = str(exc)
        return {"runtime_limit": actual, "tested_limit": limit, "passed": passed, "one_more": outcome}


def size(c):
    return c.execute("PRAGMA page_count").fetchone()[0] * c.execute("PRAGMA page_size").fetchone()[0]


def concepts(n):
    with database() as kb:
        scan = synthetic_scan(250, 100, n, blocks=4)
        for i, page in enumerate(scan.pages):
            meta = replace(page.meta, aliases=(f"Термин {i}", f"Понятие {i}"), folders=("fld-inbox",))
            blocks = tuple(
                replace(b, text=b.text + f" [[Concept {(i + j + 1) % n}]]") for j, b in enumerate(page.blocks)
            )
            scan.pages[i] = replace(page, meta=meta, blocks=blocks)
        indexer.replace_index(kb.db, scan)
        del scan
        graph = GraphIndex(kb.db)
        graph.refresh()
        page = kb.page_repo.get("pg-0")
        connections = Connections(SimpleNamespace(kb=kb, graph=graph))
        with kb.db.read() as c:
            stats = {
                "concepts": n,
                "db_bytes": size(c),
                "edges": c.execute("SELECT count(*) FROM edges").fetchone()[0],
            }
        for name, q in (
            ("miss", "сверхредкийтермин"),
            ("rare", "m249f99"),
            ("common", "entropy"),
            ("title", "concept"),
        ):
            assert not query(kb, q)[0].degraded
            stats[name] = sample(lambda term=q: query(kb, term), 40)
        q = "сверхредкийтермин"
        stats["miss_index"] = sample(lambda: kb.search(q))
        stats["miss_titles"] = sample(lambda: search_materials(kb.db, q, limit=20))
        stats["miss_counts"] = sample(lambda: counts(kb.db, q, material_titles=set()))
        draft = ConceptDraft(q, None)
        stats["one_draft"] = sample(lambda: find_candidates(kb, draft))
        stats["one_ranking"] = sample(lambda: connections.ranked(page))
        stats["neighbours"] = sample(lambda: graph.neighbours(page.id))

        def invalidate():
            with kb.db.write() as c:
                c.execute("UPDATE pages SET file_sha256=file_sha256||'x' WHERE id='pg-0'")
            assert graph.refresh()

        stats["one_hash_and_refresh"] = sample(invalidate)
        return stats


def materials(n):
    with database() as kb:
        scan = synthetic_scan(n, 1, 0)
        for i, m in enumerate(scan.materials):
            m.files.manifest.origin = Origin(type="file", file_name=f"{i}.mp3", sha256=f"{i:064x}")
        indexer.replace_index(kb.db, scan)
        del scan
        digest = "f" * 64
        result = {
            "materials": n,
            "miss_titles": sample(lambda: search_materials(kb.db, "сверхредкийтермин", limit=20)),
            "miss_digest": sample(lambda: find_duplicate(kb, digest=digest)),
        }
        return result


results = {
    "python": platform.python_version(),
    "os": platform.system(),
    "sqlite": sqlite3.sqlite_version,
    "cases": cases(),
    "parameter_limit": sql_limit(),
    "concepts": [],
    "materials": [],
}
for fn, sizes in ((concepts, (1000, 5000, 10000)), (materials, (1000, 10000, 50000))):
    for n in sizes:
        print(fn.__name__, n, file=sys.stderr, flush=True)
        results[fn.__name__].append(fn(n))
report = json.dumps(results, ensure_ascii=False, indent=2)
if args.output:
    args.output.write_text(report + "\n", encoding="utf-8")
else:
    print(report)
