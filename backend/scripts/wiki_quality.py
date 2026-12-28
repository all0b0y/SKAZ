#!/usr/bin/env python3
"""Measure the wiki SKAZ builds from the labelled materials (a real agent; not part of pytest).

``run`` gives every material of ``tests/knowledge/fixtures/wiki_quality`` to the product's own ingest, one
after another in a throwaway library, and saves the resulting concept pages. ``score`` compares them with
the labels. ``--src`` runs an older source tree, for a before/after pair.

Usage (from ``backend/``)::

    .venv/bin/python scripts/wiki_quality.py run --login <folder with the Codex sign-in> --out after.json \\
        [--src <other checkout>/backend/src] [--server <llama-server> --decisions <file.gguf>]
    .venv/bin/python scripts/wiki_quality.py score after.json --before before.json \\
        --server <llama-server> --judge <file.gguf>

Measures: faithful (statements that follow from the passages they cite), complete (labelled facts found on
the pages), extra pages (labelled as not worth a page), missing pages, duplicates, wrong merges (a page
resting on two materials labelled as different), and cost. A model judges the first two, so ``score`` lists
everything it refused: read that list before trusting a number. The last lines hold the result against the
limits the owner approved (``LIMITS``); ``score`` ends with 1 for an incomplete result or broken limit.
Use ``score --only`` for a diagnosis on a subset, without a verdict on the full set.
"""
from __future__ import annotations

import argparse
import asyncio
import json
import math
import shutil
import subprocess
import sys
import tempfile
import time
from collections.abc import AsyncIterator
from contextlib import asynccontextmanager
from pathlib import Path
from typing import Any

ROOT = Path(__file__).resolve().parents[1]
FIXTURES = ROOT / "tests" / "knowledge" / "fixtures" / "wiki_quality"
TOKEN = "wiki-quality"

#: Approved by the owner on 2026-12-23 (.dev/docs/WIKI-QUALITY.md): the least or the most a share may be.
LIMITS: dict[str, tuple[str, float]] = {
    "faithful": ("min", 0.98), "facts": ("min", 0.85), "wanted pages": ("min", 0.95),
    "extra pages": ("max", 0.05), "duplicates": ("max", 0), "wrong merges": ("max", 0),
    "time against before": ("max", 1.25),
}


def broken_limits(measured: dict[str, float]) -> list[str]:
    """The limits a result breaks; what was not measured is not judged."""
    return [name for name, (kind, limit) in LIMITS.items() if name in measured
            and (measured[name] < limit if kind == "min" else measured[name] > limit)]


def materials() -> list[dict[str, Any]]:
    across = json.loads((FIXTURES / "across.json").read_text(encoding="utf-8"))
    return [{"id": name, **json.loads((FIXTURES / f"{name}.json").read_text(encoding="utf-8"))}
            for name in across["order"]]


@asynccontextmanager
async def decision_server(server: str, model: str) -> AsyncIterator[str]:
    from httpx import AsyncClient
    from scripts.decisions_benchmark import free_port, wait_health

    port = free_port()
    process = subprocess.Popen(
        [server, "-m", model, "--host", "127.0.0.1", "--port", str(port), "--no-webui", "-np", "1",
         "-c", "8192", "-b", "8192", "-ub", "8192", "-ngl", "999"],
        stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    try:
        async with AsyncClient() as http:
            await wait_health(http, f"http://127.0.0.1:{port}", process)
        yield f"http://127.0.0.1:{port}"
    finally:
        process.terminate()
        process.wait(10)


class NativeLayer:
    """The product's decision client with its thresholds, on a server this script started."""

    id = "local"

    def __init__(self, http: Any, base: str) -> None:
        from skaz.knowledge.decisions.llama import LlamaClient
        from skaz.knowledge.decisions.local import T_DECISION_2B
        from skaz.knowledge.decisions.policy import apply_thresholds

        self.client, self.base = LlamaClient(http, timeout_s=120), base
        self.apply, self.thresholds = apply_thresholds, T_DECISION_2B.thresholds
        self.by_job: dict[str, list[tuple[int, int, float]]] = {}

    def totals(self, jobs: set[str]) -> dict[str, Any]:
        turns = [turn for job in jobs for turn in self.by_job.get(job, ())]
        return {"asked": sum(n for n, _, _ in turns), "undecided": sum(n for _, n, _ in turns),
                "seconds": round(sum(t for _, _, t in turns), 3)}

    async def ask(self, question: Any) -> Any:
        return (await self.ask_many([question]))[0]

    async def ask_many(self, questions: Any) -> list[Any]:
        from skaz.knowledge.decisions.protocol import Undecided
        from skaz.knowledge.ingest.execution import current_execution

        started = time.monotonic()
        answers = [self.apply(question, answer, self.thresholds)
                   for question in questions
                   for answer in await self.client.answer(self.base, [question], mode="native")]
        scope = current_execution()
        self.by_job.setdefault(scope.job_id if scope else "", []).append((
            len(answers), sum(isinstance(a, Undecided) for a in answers), time.monotonic() - started))
        return answers


# ------------------------------------------------------------------------------------- run

async def run(args: argparse.Namespace) -> None:
    import httpx

    if args.decisions:
        async with decision_server(args.server, args.decisions) as base, httpx.AsyncClient() as http:
            await build(args, NativeLayer(http, base))
    else:
        await build(args, None)


async def build(args: argparse.Namespace, layer: NativeLayer | None) -> None:
    from skaz.app import create_app
    from skaz.config import AppConfig
    from skaz.knowledge.ingest.pages import description
    from skaz.knowledge.markdown.page import parse_page
    from skaz.knowledge.markdown.source import FragmentInput
    from skaz.secrets import MemorySecretStore

    home = Path(tempfile.mkdtemp(prefix="skaz-wiki-quality-"))
    data, documents = home / "data", home / "Documents"
    data.mkdir()
    documents.mkdir()
    # The sign-in of one agent in a SKAZ profile, linked and never read here.
    login = data / ("codex" if args.engine == "codex" else f"agents/{args.engine}")
    login.parent.mkdir(exist_ok=True)
    login.symlink_to(Path(args.login).expanduser().resolve())
    app = create_app(AppConfig(token=TOKEN, data_dir=data, documents_dir=documents,
                               documents_sandbox=documents), secret_store=MemorySecretStore())
    runtime = app.state.runtime
    kb, ingest = runtime.kb, runtime.kb_ingest
    try:
        kb.connect(None)
        ingest.update_settings(language=args.language, engine=args.engine, model=args.model,
                               effort=args.effort, background_connections=False,
                               write_notes_automatically=False)
        ingest.decisions = layer
        ids: dict[str, str] = {}
        rows = []
        main_jobs: set[str] = set()
        follow_ups: dict[str, dict[str, Any]] = {}
        wait_seconds = 0.0
        for material in materials():
            if args.only and material["id"] not in args.only:
                continue
            folder = next((item for item in kb.folders() if item.name == material["folder"]), None)
            folder_id = folder.id if folder else kb.create_folder(material["folder"]).id
            made = kb.create_material(folder_id, material["title"], material["kind"],
                                      [FragmentInput(text=text) for text in material["paragraphs"]],
                                      languages=("ru",))
            ids[made.manifest.id] = material["id"]
            started = time.monotonic()
            job = await ingest.request_ingest(made.manifest.id)
            while not (record := ingest.job(job.id)).finished or job.id in ingest.active_jobs():
                await asyncio.sleep(0.2)
            finished = time.monotonic()
            seconds = round(finished - started, 1)
            main_jobs.add(job.id)
            # busy includes the gap between publishing "done" and starting the listeners.
            # Finish this root before timing the next material or reading its final pages.
            while ingest.busy or runtime.kb_wiki.busy:
                await asyncio.sleep(0.02)
            wait_seconds += time.monotonic() - finished
            record = ingest.job(job.id)
            root = record.execution.root_job_id if record.execution else job.id
            for child in ingest.jobs.list_all():
                if (child.id in main_jobs or child.id in follow_ups or child.execution is None
                        or child.execution.root_job_id != root):
                    continue
                follow_ups[child.id] = {
                    "id": child.id, "material": material["id"], "kind": child.kind,
                    "state": child.state, "error": child.error,
                    "model_seconds": child.execution.usage.duration_ms / 1000,
                    "usage": usage(kb, child.id),
                }
            rows.append({"id": material["id"], "state": record.state, "error": record.error,
                         "seconds": seconds, "counters": record.counters, "usage": usage(kb, job.id),
                         "journal": [entry.message for entry in record.journal]})
            print(f"{material['id']:<18} {record.state} {seconds} s", flush=True)
        pages = []
        for page in kb.pages(kind="concept"):
            document = parse_page((kb.library_root / page.rel_path).read_text(encoding="utf-8"))
            pages.append({
                "title": page.title, "original": page.original, "aliases": list(document.meta.aliases),
                "statements": [
                    {"kind": block.kind, "text": description(block.body, 2_000),
                     "cites": [{"material": ids.get(cite.material_id, cite.material_id), "seg": cite.seg,
                                "quote": cite.quote} for cite in block.cites]}
                    for block in document.blocks()
                    if block.kind in ("from_source", "explanation", "connection") and block.cites]})
    finally:
        runtime.close()
    shutil.rmtree(home)  # removes the link to the sign-in, not what it points to
    background = background_usage(follow_ups, wait_seconds, layer)
    print("Follow-up jobs:", len(follow_ups), "additional wait:", background["seconds"], "s",
          background["usage"], flush=True)
    Path(args.out).write_text(json.dumps({
        "name": Path(args.out).stem, "model": args.model, "effort": args.effort,
        "decisions": Path(args.decisions).name if args.decisions else None,
        "decision_layer": layer.totals(main_jobs) if layer else None,
        "follow_ups": background,
        "materials": rows, "pages": pages}, ensure_ascii=False, indent=1), encoding="utf-8")
    print(f"wrote {args.out}")


def background_usage(jobs: dict[str, dict[str, Any]], seconds: float,
                     layer: NativeLayer | None) -> dict[str, Any]:
    """Wall time beyond the main jobs and model time of the individual, possibly parallel jobs."""
    totals = {}
    for key in ("calls", "input_tokens", "output_tokens"):
        values = [job["usage"][key] for job in jobs.values()]
        totals[key] = None if None in values else sum(values)
    return {"seconds": round(seconds, 3), "jobs": list(jobs.values()), "usage": totals,
            "decision_layer": layer.totals(set(jobs)) if layer else None}


def usage(kb: Any, job_id: str) -> dict[str, Any]:
    """What the writing agent read and wrote for one job, as SKAZ itself records it."""
    from skaz.knowledge.ingest.execution import execution_view

    with kb.db.read() as connection:
        row = connection.execute("SELECT data FROM wiki_execution WHERE job_id = ?", (job_id,)).fetchone()
    view = execution_view(row[0] if row else None)
    if view is None:
        return {"calls": 0, "input_tokens": None, "output_tokens": None, "stages": {}}
    return {"calls": view.usage.calls, "input_tokens": view.usage.input_tokens,
            "output_tokens": view.usage.output_tokens,
            "stages": {stage.stage: stage.usage.calls for stage in view.stages}}


# ----------------------------------------------------------------------------------- score

def names_of(page: dict[str, Any]) -> set[str]:
    from skaz.knowledge.ingest.pages import match_key

    title = page["title"]
    bare = title[:title.rindex("(")] if title.endswith(")") and title.count("(") else title
    names = (title, bare.strip(), page["original"] or "", *page["aliases"])
    return {match_key(name) for name in names if name}


async def supported(layer: NativeLayer, pairs: list[tuple[str, str]]) -> list[float | None]:
    from skaz.knowledge.decisions.protocol import YesNoAnswer
    from skaz.knowledge.ingest.support import Claim, support_question

    result: list[float | None] = []
    for passage, statement in pairs:
        answers = await layer.client.answer(layer.base, [support_question(Claim(passage, statement))],
                                            mode="native")
        answer = answers[0] if len(answers) == 1 else None
        result.append(answer.p_yes if isinstance(answer, YesNoAnswer) and 0 <= answer.p_yes <= 1 else None)
    return result


async def score(args: argparse.Namespace) -> bool:
    import httpx

    before = json.loads(Path(args.before).read_text(encoding="utf-8")) if args.before else None
    kept = True
    async with decision_server(args.server, args.judge) as base, httpx.AsyncClient() as http:
        for path in args.results:
            data = json.loads(Path(path).read_text(encoding="utf-8"))
            measured = await score_one(data, NativeLayer(http, base), before=before, only=args.only)
            kept = report(measured) and kept
    return kept


def report(measured: dict[str, float]) -> bool:
    if measured.get("incomplete"):
        print("INCOMPLETE — no verdict on the limits.")
        return False
    if measured.get("subset"):
        print("Diagnostic subset only — not a full result. Limits apply to the full set.")
        return True
    broken = broken_limits(measured)
    for name, (kind, limit) in LIMITS.items():
        if name in measured:
            state = "BROKEN" if name in broken else "ok"
            print(f"    limit {name}: {measured[name]:.2f} ({kind} {limit}) {state}")
    return not broken


def _completed(data: dict[str, Any], expected: set[str], *, timed: bool) -> dict[str, dict[str, Any]]:
    rows = {}
    for row in data.get("materials", []):
        name = row["id"]
        if name not in expected:
            continue
        if name in rows or row.get("state") != "done":
            raise ValueError(f"{name}: duplicate or unfinished material")
        seconds = row.get("seconds")
        if timed and (type(seconds) not in (int, float) or not math.isfinite(seconds) or seconds <= 0):
            raise ValueError(f"{name}: missing or invalid time")
        rows[name] = row
    if missing := expected - rows.keys():
        raise ValueError(f"missing materials: {', '.join(sorted(missing))}")
    return rows


async def score_one(data: dict[str, Any], judge: NativeLayer, *, before: dict[str, Any] | None = None,
                    only: list[str] | None = None) -> dict[str, float]:
    from skaz.knowledge.ingest.checks import CheckedBlock
    from skaz.knowledge.ingest.pages import match_key
    from skaz.knowledge.ingest.support import ABOUT, Passages
    from skaz.knowledge.markdown.source import Fragment

    print(f"\n## {data['name']} · {data['model']} {data['effort']} · decisions: {data['decisions']}")
    labels = {material["id"]: material for material in materials()}
    expected = set(only or labels)
    measured: dict[str, float] = {}
    if only:
        print("Diagnostic subset — not a full result:", ", ".join(only))
        measured["subset"] = 1
    # Check the whole comparison before spending any judge calls. Never time just the intersection.
    try:
        if not expected <= labels.keys():
            raise ValueError("unknown material requested")
        rows = _completed(data, expected, timed=before is not None)
        if before is not None:
            baseline = _completed(before, expected, timed=True)
            measured["time against before"] = (sum(row["seconds"] for row in rows.values())
                                               / sum(row["seconds"] for row in baseline.values()))
    except ValueError as error:
        print("INCOMPLETE:", error)
        return {"incomplete": 1}
    labels = {name: label for name, label in labels.items() if name in expected}
    across = json.loads((FIXTURES / "across.json").read_text(encoding="utf-8"))
    passages = {name: Passages([Fragment(seg=seg, text=text) for seg, text in
                                enumerate(material["paragraphs"], start=1)])
                for name, material in labels.items()}
    claims = []
    for page in data["pages"]:
        for statement in page["statements"]:
            if statement["kind"] != "from_source":
                continue
            name = statement["cites"][0]["material"]
            if name not in labels:
                continue
            cites = [cite for cite in statement["cites"] if cite["material"] == name]
            block = CheckedBlock("from_source", statement["text"], tuple(cite["seg"] for cite in cites),
                                 quotes=tuple((cite["seg"], cite["quote"] or "") for cite in cites))
            claim = ABOUT.format(name=page["title"], text=statement["text"])
            claims.append((passages[name].of(block), claim))
    verdicts = await supported(judge, claims)
    faithful = sum(v is not None and v >= 0.5 for v in verdicts)

    total = {"pages": 0, "wanted": 0, "found": 0, "extra": 0, "facts": 0, "known": 0, "unknown": 0}
    for name, material in labels.items():
        mine = [page for page in data["pages"]  # a connection that names the material makes no page from it
                if any(cite["material"] == name for s in page["statements"] if s["kind"] != "connection"
                       for cite in s["cites"])]
        keys = [names_of(page) for page in mine]

        def on_page(group: list[str], keys: list[set[str]] = keys) -> list[int]:
            wanted = {match_key(item) for item in group}
            return [index for index, names in enumerate(keys) if names & wanted]

        found = [group for group in material["pages"] if on_page(group)]
        known = {index for group in [*material["pages"], *material["optional"]] for index in on_page(group)}
        extra = sorted(set(range(len(mine))) - known)
        text = "\n".join(f"{page['title']}: {s['text']}" for page in data["pages"] for s in page["statements"]
                         if any(cite["material"] == name for cite in s["cites"]))
        kept: list[float | None] = (await supported(judge, [(text, fact) for fact in material["facts"]])
                                    if text else [0.0] * len(material["facts"]))
        row = rows[name]
        passed = sum(value is not None and value >= 0.5 for value in kept)
        total = {key: total[key] + value for key, value in {
            "pages": len(mine), "wanted": len(material["pages"]), "found": len(found), "extra": len(extra),
            "facts": len(kept), "known": passed, "unknown": kept.count(None)}.items()}
        thin = sum(len(page["statements"]) == 1 for page in mine)
        print(f"{name:<17} pages {len(mine):>3} (one statement: {thin}) · wanted found "
              f"{len(found)}/{len(material['pages'])} · facts {passed}/{len(kept)} · "
              f"{row.get('seconds', '?')} s, {row['usage']['calls']} calls, "
              f"{row['usage']['input_tokens']}+{row['usage']['output_tokens']} tokens")
        print("    not labelled as a page:", ", ".join(mine[index]["title"] for index in extra) or "-")
        print("    missing pages:", ", ".join(g[0] for g in material["pages"] if g not in found) or "-")
        print("    missing facts:", " | ".join(
            fact for fact, value in zip(material["facts"], kept, strict=True)
            if value is not None and value < 0.5) or "-")
        if None in kept:
            print("    unknown facts:", " | ".join(
                fact for fact, value in zip(material["facts"], kept, strict=True) if value is None))
    print(f"TOTAL faithful {faithful}/{len(claims)}"
          f" · facts {total['known']}/{total['facts']} · wanted pages {total['found']}/{total['wanted']}"
          f" · extra pages {total['extra']}/{total['pages']}"
          f" · unknown: {verdicts.count(None)} claims, {total['unknown']} facts")
    for value, (_, claim) in zip(verdicts, claims, strict=True):
        if value is None:
            print(f"    unknown: {claim}")
        elif value < 0.5:
            print(f"    not supported ({value:.2f}): {claim}")
    duplicates = merges = 0
    for pair in across["same"]:
        if not set(pair["materials"]) <= expected:
            continue
        wanted = {match_key(item) for item in pair["names"]}
        holding = [page["title"] for page in data["pages"] if names_of(page) & wanted]
        duplicates += max(0, len(holding) - 1)
        print(f"    same «{pair['concept']}»: {len(holding)} page(s) {holding}")
    for pair in across["apart"]:
        if not set(pair["materials"]) <= expected:
            continue
        joined = [page["title"] for page in data["pages"] if set(pair["materials"]) <= {
            cite["material"] for s in page["statements"] if s["kind"] == "from_source"
            for cite in s["cites"]}]  # a connection may name both, a page's own statements may not
        merges += len(joined)
        verdict = f"WRONG MERGE {joined}" if joined else "ok"
        print(f"    apart «{pair['concept']}»: {verdict}")
    if data["decision_layer"]:
        print("    decision layer:", data["decision_layer"])
    if background := data.get("follow_ups"):
        print("    follow-up jobs:", len(background["jobs"]), "additional wait:", background["seconds"],
              "s", background["usage"], "decision layer:", background["decision_layer"])

    def share(part: int, whole: int, empty: float) -> float:
        return part / whole if whole else empty

    return {**measured, "faithful": share(faithful, len(claims), 0.0),
            "faithful unknown": verdicts.count(None), "facts unknown": total["unknown"],
            "incomplete": verdicts.count(None) + total["unknown"],
            "facts": share(total["known"], total["facts"], 1.0),
            "wanted pages": share(total["found"], total["wanted"], 1.0),
            "extra pages": share(total["extra"], total["pages"], 0.0),
            "duplicates": duplicates, "wrong merges": merges}


def main() -> None:
    parser = argparse.ArgumentParser(
        description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    commands = parser.add_subparsers(dest="command", required=True)
    runner = commands.add_parser("run")
    runner.add_argument("--src", default=str(ROOT / "src"))
    runner.add_argument("--login", required=True)
    runner.add_argument("--out", required=True)
    runner.add_argument("--engine", default="codex")
    runner.add_argument("--model", default="gpt-6-luna")
    runner.add_argument("--effort", default="medium")
    runner.add_argument("--language", default="ru")
    runner.add_argument("--only", nargs="*", help="ids of the materials to run, all by default")
    runner.add_argument("--server")
    runner.add_argument("--decisions")
    scorer = commands.add_parser("score")
    scorer.add_argument("results", nargs="+")
    scorer.add_argument("--only", nargs="+", help="diagnose selected material ids without a full verdict")
    scorer.add_argument("--before", help="a result of the older code, to hold the time against")
    scorer.add_argument("--server", required=True)
    scorer.add_argument("--judge", required=True)
    args = parser.parse_args()
    sys.path.insert(0, getattr(args, "src", str(ROOT / "src")))
    if args.command == "run":
        asyncio.run(run(args))
    elif not asyncio.run(score(args)):
        sys.exit(1)


if __name__ == "__main__":
    sys.path.insert(0, str(ROOT))
    main()
