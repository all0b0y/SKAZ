"""[perf:P29] [perf:P30] [perf:P31] [perf:P31a] [perf:P34] [perf:P35] [perf:C07] [perf:C08]

Run backend.py DATA LIBRARY [--stress] [--rounds N] after library_seed.py.
In-process ASGI, including auth, parsing and response serialization. The UI
harness owns [perf:P32] and key-to-paint measurements. All latency and CPU
series use ms. SQL counts are collected in a separate pass without retaining
statement text. Lock wait covers acquisition of the shared SQLite RLock.
Peak RSS is process high-water, including the startup scan. C08 measures CPU
across the whole backend plus completed child processes during import and
competing reads. P35.catalog is backend list visibility, not renderer paint.
"""

from __future__ import annotations

import argparse
import asyncio
import json
import os
import resource
import secrets
import sys
import tempfile
from collections import defaultdict
from collections.abc import Iterator
from contextlib import contextmanager
from contextvars import ContextVar
from dataclasses import dataclass
from pathlib import Path
from time import perf_counter, process_time, thread_time
from typing import Any

import httpx

from skaz.app import create_app
from skaz.config import AppConfig
from skaz.knowledge.service import KnowledgeService
from skaz.secrets import MemorySecretStore

if __package__:
    from .library_seed import Size, connected, inventory, options, seed, temporary_dirs, verify
else:
    from library_seed import Size, connected, inventory, options, seed, temporary_dirs, verify

Samples = dict[str, list[float]]
MATERIALS = "/kb/paper/materials"
QUERIES = ("Garden", "Field", "лед", "Astrometry", "Electrons", "Ecology", "Оптика", "Геология")
# The pre-0.4.2 search index distinguishes е and ё. Use exact source words
# for the paired workload while retaining normalization tests on Paper.
COMMON_QUERIES = tuple("Лёд" if term == "лед" else term for term in QUERIES)
Clock = perf_counter


@dataclass
class Counters:
    sql: int = 0
    wait_ms: float = 0


current: ContextVar[Counters | None] = ContextVar("paper_counter", default=None)


def trace(statement: str) -> None:
    counter = current.get()
    if counter and not statement.startswith("--"):
        counter.sql += 1


class ObservedLock:
    """Keep the original reentrant lock. Only add the wait to its own request."""

    def __init__(self, base: Any):
        self.base = base

    def __enter__(self) -> None:
        counter = current.get()
        start = Clock()
        self.base.acquire()
        if counter is not None:
            counter.wait_ms += 1000 * (Clock() - start)

    def __exit__(self, *_: object) -> None:
        self.base.release()

    def __getattr__(self, name: str) -> Any:
        return getattr(self.base, name)


@contextmanager
def observe(kb: KnowledgeService, *, sql: bool = False) -> Iterator[None]:
    db: Any = kb.db
    original = db._lock
    db._lock = ObservedLock(original)
    try:
        if sql:
            with db.read() as connection:
                connection.set_trace_callback(trace)
        yield
    finally:
        if sql:
            with db.read() as connection:
                connection.set_trace_callback(None)
        db._lock = original


def peak_rss_mib() -> float:
    rss = resource.getrusage(resource.RUSAGE_SELF).ru_maxrss
    return rss / (1024**2 if sys.platform == "darwin" else 1024)


def cpu_time() -> float:
    child = resource.getrusage(resource.RUSAGE_CHILDREN)
    return process_time() + child.ru_utime + child.ru_stime


async def request(client: httpx.AsyncClient, out: Samples, key: str, url: str, *,
                  payload: dict[str, Any] | None = None, sql: bool = False) -> Any:
    counter = Counters()
    token = current.set(counter)
    try:
        cpu, start = cpu_time(), Clock()
        reply = await (client.get(url) if payload is None else client.post(url, json=payload))
        elapsed, cost = (Clock()-start)*1000, (cpu_time()-cpu)*1000
        reply.raise_for_status()
        if sql:
            if not counter.sql:
                raise RuntimeError(f"No SQL measured on {key}.")
            out[key + ".sql"].append(counter.sql)
        else:
            out[key].append(elapsed)
            out[key + ".lock_ms"].append(counter.wait_ms)
            if key in ("P31", "P31a"):
                out["C07" if key == "P31" else "C07.stress"].append(cost)
                out[key + ".peak_rss_mib"].append(peak_rss_mib())
        return reply.json()
    finally:
        current.reset(token)


async def remove(client: httpx.AsyncClient, mid: str) -> None:
    (await client.delete("/kb/materials/" + mid)).raise_for_status()


async def foreground(client: httpx.AsyncClient, out: Samples, wiki: str,
                     search_key: str, query: str, *, sql: bool = False) -> None:
    calls = {
        "P29.materials": MATERIALS + "?limit=40",
        "P29.chats": "/kb/chats?paged=true&limit=40",
        "P29.wiki": wiki,
        "P29.counts": MATERIALS + "/stats",
        search_key: "/kb/paper/search?q=" + query,
    }
    for metric, path in calls.items():
        result = await request(client, out, metric, path, sql=sql)
        if not result or (metric == "P29.materials" and not result["items"]):
            raise RuntimeError(f"No results in {metric}.")
        if metric == search_key and (result["degraded"] or (not result["wiki"] and not result["materials"])):
            raise RuntimeError("Search returned an incomplete result.")
    nonce = secrets.token_hex(8)
    payload = {"title": "Trial " + nonce, "folder_id": "fld-inbox",
               "text": "Short notebook entry " + nonce, "to_wiki": False}
    started = Clock()
    response = await request(client, out, "P30.write", "/kb/materials/text", payload=payload, sql=sql)
    if response.get("already_in_library"):
        raise RuntimeError("Unexpected temporary material collision.")
    mid = response["material"]["id"]
    try:
        page = await client.get(MATERIALS, params={"limit": 40})
        page.raise_for_status()
        if not any(row["id"] == mid for row in page.json()["items"]):
            raise RuntimeError("New material is absent from the most recent catalog page.")
        if not sql:
            out["P35.catalog"].append((Clock() - started) * 1000)
    finally:
        await remove(client, mid)


def text_pdf(nonce: str, pages: int = 100) -> bytes:
    """A real, deterministic, searchable text-layer PDF with a unique last-page token."""
    if not nonce.isascii() or not nonce.isalnum():
        raise ValueError("The PDF marker must be an ASCII word.")
    kids = " ".join(f"{n*2+4} 0 R" for n in range(pages))
    objects = [
        b"<< /Type /Catalog /Pages 2 0 R >>",
        f"<< /Type /Pages /Count {pages} /Kids [{kids}] >>".encode(),
        b"<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
    ]
    for n in range(1, pages + 1):
        objects.append((
            "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] "
            f"/Resources << /Font << /F1 3 0 R >> >> /Contents {n * 2 + 3} 0 R >>"
        ).encode())
        lines = [f"Field notes for notebook {n}, observations from the garden."]
        lines.extend(f"Sample {n:03} series {i:02} recorded {n*i} units over a period of three hours."
                     for i in range(1, 21))
        if n == pages:
            lines.append("Last measurement " + nonce)
        stream = ("BT /F1 11 Tf 14 TL 44 730 Td\n"
                  + "".join(f"({line}) Tj T*\n" for line in lines) + "ET\n").encode()
        objects.append(f"<< /Length {len(stream)} >>\nstream\n".encode() + stream + b"endstream")
    pdf = bytearray(b"%PDF-1.4\n%\xe2\xe3\xcf\xd3\n")
    offsets = []
    for i, body in enumerate(objects, 1):
        offsets.append(len(pdf))
        pdf.extend(f"{i} 0 obj\n".encode() + body + b"\nendobj\n")
    start = len(pdf)
    count = len(objects)+1
    pdf.extend(f"xref\n0 {count}\n0000000000 65535 f \n".encode())
    for offset in offsets:
        pdf.extend(f"{offset:010d} 00000 n \n".encode())
    pdf.extend(f"trailer << /Size {count} /Root 1 0 R >>\nstartxref\n{start}\n%%EOF\n".encode())
    return bytes(pdf)


def worker_qos() -> int:
    import ctypes

    read = ctypes.CDLL(None).qos_class_self
    read.restype = ctypes.c_uint
    return int(read())


async def pdf_load(client: httpx.AsyncClient, out: Samples, wiki: str, parent: Path) -> None:
    from skaz.file_import import file_import_call

    marker = "fieldprobe" + secrets.token_hex(8)
    pdf = parent / (marker + ".pdf")
    pdf.write_bytes(text_pdf(marker))
    payload = {"path": str(pdf), "selection_source": "picker", "folder_id": "fld-inbox", "to_wiki": False}
    polling = (("materials", MATERIALS), ("wiki", wiki), ("chats", "/kb/chats?limit=40&paged=true"))
    elapsed = cpu = worker = 0.0

    async def importing() -> httpx.Response:
        nonlocal elapsed, cpu, worker
        if sys.platform == "darwin":
            out["C08.worker_qos"].append(await file_import_call(worker_qos))
        before_worker = await file_import_call(thread_time)
        started, before = Clock(), cpu_time()
        response = await client.post("/kb/materials/file", json=payload)
        elapsed, cpu = Clock() - started, cpu_time() - before
        worker = await file_import_call(thread_time) - before_worker
        return response

    started = Clock()
    task = asyncio.create_task(importing())
    attempt = 0
    try:
        while not task.done():
            # Fixed foreground arrival interval. Ignore samples started after the import.
            await asyncio.wait({task}, timeout=.025)
            if task.done():
                break
            name, path = polling[attempt % len(polling)]
            await request(client, out, "P34." + name, path)
            attempt += 1
    finally:
        response = await task
    response.raise_for_status()
    added = response.json()
    if added.get("already_in_library"):
        raise RuntimeError("The PDF test must perform a new import.")
    mid = added["material"]["id"]
    try:
        if added["material"]["status"] != "ready":
            raise RuntimeError("The PDF import failed.")
        last_page = await client.get("/kb/search", params={"q": marker, "limit": 10})
        last_page.raise_for_status()
        if not any(item["material_id"] == mid and item["page"] == 100
                   for item in last_page.json()["fragments"]):
            raise RuntimeError("Full-text search could not find the PDF's final page.")
        out["P35.pdf100"].append((Clock() - started)*1000)
        out["C08.cores"].append(cpu / elapsed)
        out["C08.worker_cores"].append(worker / elapsed)
        out["C08.cpu_ms"].append(cpu * 1000)
        out["C08.process_nice"].append(os.getpriority(os.PRIO_PROCESS, 0))
        out["C08.peak_rss_mib"].append(peak_rss_mib())
    finally:
        await remove(client, mid)
        pdf.unlink()


async def bench(data: Path, root: Path, size: Size, rounds: int) -> Samples:
    data, root = temporary_dirs(data, root)
    config = AppConfig(secrets.token_urlsafe(32), data, documents_dir=root.parent,
                       documents_sandbox=root.parent)
    app = create_app(config, secret_store=MemorySecretStore())
    runtime = app.state.runtime
    kb = runtime.kb
    out: Samples = defaultdict(list)
    try:
        # Keep providers, scheduled jobs and agent workers off. Use the actual
        # HTTP handlers and SQLite connections with only local library services.
        connected(kb, root)
        verify(kb, size)
        with kb.db.read() as db:
            page = db.execute("SELECT id FROM pages WHERE kind='concept' ORDER BY id LIMIT 1").fetchone()[0]
        wiki = "/kb/wiki/pages/" + page
        search_key = "P31a" if size.fragments >= 1_000_000 else "P31"
        headers = {"Authorization": f"Bearer {config.token}"}
        async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app),
                                     base_url="http://127.0.0.1", headers=headers) as client:
            await foreground(client, defaultdict(list), wiki, search_key, QUERIES[0])
            with observe(kb, sql=True):
                for query in QUERIES:
                    await foreground(client, out, wiki, search_key, query, sql=True)
            with observe(kb):
                for i in range(rounds):
                    await foreground(client, out, wiki, search_key, QUERIES[i % len(QUERIES)])
                if search_key == "P31":
                    with tempfile.TemporaryDirectory(prefix="skaz-pdf-") as directory:
                        await pdf_load(client, defaultdict(list), wiki, Path(directory))
                        for _ in range(rounds):
                            await pdf_load(client, out, wiki, Path(directory))
            verify(kb, size)
        return {key: [round(x, 4) for x in values] for key, values in out.items()}
    finally:
        await runtime.http.aclose()
        runtime.close()


async def common_routes(client: httpx.AsyncClient, out: Samples, folder: str, page: str,
                        query: str, *, sql: bool = False) -> None:
    """Same payloads and list lengths for versions with and without Paper."""
    for metric, path in (
        ("P29.materials", "/kb/materials?folder_id=" + folder),
        ("P29.chats", "/kb/chats?limit=40"),
        ("P29.wiki", "/kb/wiki/pages/" + page),
        ("P31", "/kb/search?q=" + query + "&limit=12"),
    ):
        result = await request(client, out, metric, path, sql=sql)
        if not result or (metric in {"P29.materials", "P29.chats"} and len(result) != 40):
            raise RuntimeError(f"Unexpected result size for {metric}.")
        if metric == "P31" and (result["degraded"] or not result["fragments"]):
            raise RuntimeError(f"Shared search did not return indexed results for benchmark term {query}.")
    nonce = secrets.token_hex(8)
    payload = {"title": "Trial " + nonce, "folder_id": folder,
               "text": "Short notebook entry " + nonce, "to_wiki": False}
    added = await request(client, out, "P30.write", "/kb/materials/text", payload=payload, sql=sql)
    if added.get("already_in_library"):
        raise RuntimeError("Unexpected shared material collision.")
    await remove(client, added["material"]["id"])


async def compatibility(rounds: int, size: Size) -> dict[str, Any]:
    """CI comparison only. Never use an existing library or run background workers."""
    with tempfile.TemporaryDirectory(prefix="skaz-paper-compat-") as directory:
        base = Path(directory).resolve()
        documents = base / "Documents"
        documents.mkdir()
        config = AppConfig(secrets.token_urlsafe(32), base / "data", documents_dir=documents,
                           documents_sandbox=documents)
        app = create_app(config, secret_store=MemorySecretStore())
        runtime = app.state.runtime
        kb = runtime.kb
        out: Samples = defaultdict(list)
        try:
            kb.connect(None)
            seed(kb, size, shared_profile=True)
            kb.rescan()
            counts = inventory(kb)
            if counts != vars(size):
                raise ValueError(f"Incorrect shared corpus counts: {counts}")
            with kb.db.read() as db:
                page = db.execute("SELECT id FROM pages WHERE kind='concept' ORDER BY title LIMIT 1")
                page_id = page.fetchone()[0]
                folder = db.execute("SELECT folder_id FROM materials WHERE title='Garden notebook 0000'")
                folder_id = folder.fetchone()[0]
            headers = {"Authorization": f"Bearer {config.token}"}
            transport = httpx.ASGITransport(app=app)
            async with httpx.AsyncClient(transport=transport, base_url="http://127.0.0.1",
                                         headers=headers) as client:
                await common_routes(client, defaultdict(list), folder_id, page_id, COMMON_QUERIES[0])
                with observe(kb, sql=True):
                    for query in COMMON_QUERIES:
                        await common_routes(client, out, folder_id, page_id, query, sql=True)
                for i in range(rounds):
                    query = COMMON_QUERIES[i % len(COMMON_QUERIES)]
                    await common_routes(client, out, folder_id, page_id, query)
            if inventory(kb) != counts:
                raise ValueError("Shared workload changed its corpus.")
            return {"counts": counts, "samples": {k: v for k, v in out.items() if not k.endswith("lock_ms")}}
        finally:
            await runtime.http.aclose()
            runtime.close()


if __name__ == "__main__" and "--compatibility" in sys.argv:
    import skaz

    parser = argparse.ArgumentParser(description=compatibility.__doc__)
    parser.add_argument("--compatibility", action="store_true", required=True)
    parser.add_argument("--source-root", type=Path, required=True)
    parser.add_argument("--rounds", type=int, default=24)
    shared = parser.parse_args()
    if not Path(skaz.__file__).resolve().is_relative_to(shared.source_root.resolve(strict=True)):
        parser.error("The loaded skaz package does not match the selected checkout.")
    if not 1 <= shared.rounds <= 1_000:
        parser.error("--rounds must be between 1 and 1000")
    print(json.dumps(asyncio.run(compatibility(shared.rounds, Size())), sort_keys=True))
elif __name__ == "__main__":
    args = options(measure=True)
    values = asyncio.run(bench(args.data, args.root, Size.profile(args.stress), args.rounds))
    print(json.dumps(values, sort_keys=True))
