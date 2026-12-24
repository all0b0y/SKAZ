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
limits the owner approved (``LIMITS``); ``score`` ends with 1 when one of them is broken.
"""
from __future__ import annotations

import argparse
import asyncio
import json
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
    from decisions_benchmark import free_port, wait_health
    from httpx import AsyncClient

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
        self.asked = self.undecided = 0
        self.seconds = 0.0

    async def ask(self, question: Any) -> Any:
        return (await self.ask_many([question]))[0]

    async def ask_many(self, questions: Any) -> list[Any]:
        from skaz.knowledge.decisions.protocol import Undecided

        started = time.monotonic()
        answers = [self.apply(question, answer, self.thresholds)
                   for question in questions
                   for answer in await self.client.answer(self.base, [question], mode="native")]
        self.seconds += time.monotonic() - started
        self.asked += len(answers)
        self.undecided += sum(isinstance(answer, Undecided) for answer in answers)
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
            seconds = round(time.monotonic() - started, 1)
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
        while ingest.active_jobs() or runtime.kb_wiki.busy:
            await asyncio.sleep(0.2)  # follow-up jobs still hold the database
    finally:
        runtime.close()
    shutil.rmtree(home)  # removes the link to the sign-in, not what it points to
    Path(args.out).write_text(json.dumps({
        "name": Path(args.out).stem, "model": args.model, "effort": args.effort,
        "decisions": Path(args.decisions).name if args.decisions else None,
        "decision_layer": {"asked": layer.asked, "undecided": layer.undecided,
                           "seconds": round(layer.seconds, 1)} if layer else None,
        "materials": rows, "pages": pages}, ensure_ascii=False, indent=1), encoding="utf-8")
    print(f"wrote {args.out}")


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


async def supported(layer: NativeLayer, pairs: list[tuple[str, str]]) -> list[float]:
    from skaz.knowledge.decisions.protocol import YesNoAnswer
    from skaz.knowledge.ingest.support import Claim, support_question

    result = []
    for passage, statement in pairs:
        [answer] = await layer.client.answer(layer.base, [support_question(Claim(passage, statement))],
                                             mode="native")
        result.append(answer.p_yes if isinstance(answer, YesNoAnswer) else 0.5)
    return result


async def score(args: argparse.Namespace) -> bool:
    import httpx

    before = json.loads(Path(args.before).read_text(encoding="utf-8")) if args.before else None
    kept = True
    async with decision_server(args.server, args.judge) as base, httpx.AsyncClient() as http:
        for path in args.results:
            data = json.loads(Path(path).read_text(encoding="utf-8"))
            measured = await score_one(data, NativeLayer(http, base))
            if before is not None:
                spent = {row["id"]: row["seconds"] for row in before["materials"] if row["state"] == "done"}
                both = [row for row in data["materials"] if row["state"] == "done" and row["id"] in spent]
                if both:
                    measured["time against before"] = (
                        sum(row["seconds"] for row in both) / sum(spent[row["id"]] for row in both))
            broken = broken_limits(measured)
            for name, value in measured.items():
                kind, limit = LIMITS[name]
                state = "BROKEN" if name in broken else "ok"
                print(f"    limit {name}: {value:.2f} ({kind} {limit}) {state}")
            kept = kept and not broken
    return kept


async def score_one(data: dict[str, Any], judge: NativeLayer) -> dict[str, float]:
    from skaz.knowledge.ingest.checks import CheckedBlock
    from skaz.knowledge.ingest.pages import match_key
    from skaz.knowledge.ingest.support import ABOUT, Passages
    from skaz.knowledge.markdown.source import Fragment

    ran = {row["id"] for row in data["materials"]}
    labels = {material["id"]: material for material in materials() if material["id"] in ran}
    across = json.loads((FIXTURES / "across.json").read_text(encoding="utf-8"))
    passages = {name: Passages([Fragment(seg=seg, text=text) for seg, text in
                                enumerate(material["paragraphs"], start=1)])
                for name, material in labels.items()}
    claims, about = [], []
    for page in data["pages"]:
        for statement in page["statements"]:
            if statement["kind"] != "from_source":
                continue
            name = statement["cites"][0]["material"]
            cites = [cite for cite in statement["cites"] if cite["material"] == name]
            block = CheckedBlock("from_source", statement["text"], tuple(cite["seg"] for cite in cites),
                                 quotes=tuple((cite["seg"], cite["quote"] or "") for cite in cites))
            claim = ABOUT.format(name=page["title"], text=statement["text"])
            claims.append((passages[name].of(block), claim))
            about.append(name)
    verdicts = await supported(judge, claims)
    refused = [(value, claims[index][1]) for index, value in enumerate(verdicts) if value < 0.5]

    print(f"\n## {data['name']} · {data['model']} {data['effort']} · decisions: {data['decisions']}")
    total = {"pages": 0, "wanted": 0, "found": 0, "extra": 0, "facts": 0, "known": 0}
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
        kept = await supported(judge, [(text, fact) for fact in material["facts"]]) if text else (
            [0.0] * len(material["facts"]))
        row = next(item for item in data["materials"] if item["id"] == name)
        total = {key: total[key] + value for key, value in {
            "pages": len(mine), "wanted": len(material["pages"]), "found": len(found), "extra": len(extra),
            "facts": len(kept), "known": sum(value >= 0.5 for value in kept)}.items()}
        thin = sum(len(page["statements"]) == 1 for page in mine)
        print(f"{name:<17} pages {len(mine):>3} (one statement: {thin}) · wanted found "
              f"{len(found)}/{len(material['pages'])} · facts {sum(v >= 0.5 for v in kept)}/{len(kept)} · "
              f"{row['seconds']} s, {row['usage']['calls']} calls, "
              f"{row['usage']['input_tokens']}+{row['usage']['output_tokens']} tokens")
        print("    not labelled as a page:", ", ".join(mine[index]["title"] for index in extra) or "-")
        print("    missing pages:", ", ".join(g[0] for g in material["pages"] if g not in found) or "-")
        print("    missing facts:", " | ".join(
            fact for fact, value in zip(material["facts"], kept, strict=True) if value < 0.5) or "-")
    print(f"TOTAL faithful {len(claims) - len(refused)}/{len(claims)}"
          f" · facts {total['known']}/{total['facts']} · wanted pages {total['found']}/{total['wanted']}"
          f" · extra pages {total['extra']}/{total['pages']}")
    for value, claim in refused:
        print(f"    not supported ({value:.2f}): {claim}")
    duplicates = merges = 0
    for pair in across["same"]:
        wanted = {match_key(item) for item in pair["names"]}
        holding = [page["title"] for page in data["pages"] if names_of(page) & wanted]
        duplicates += max(0, len(holding) - 1)
        print(f"    same «{pair['concept']}»: {len(holding)} page(s) {holding}")
    for pair in across["apart"]:
        joined = [page["title"] for page in data["pages"] if set(pair["materials"]) <= {
            cite["material"] for s in page["statements"] if s["kind"] == "from_source"
            for cite in s["cites"]}]  # a connection may name both, a page's own statements may not
        merges += len(joined)
        verdict = f"WRONG MERGE {joined}" if joined else "ok"
        print(f"    apart «{pair['concept']}»: {verdict}")
    if data["decision_layer"]:
        print("    decision layer:", data["decision_layer"])

    def share(part: int, whole: int, empty: float) -> float:
        return part / whole if whole else empty

    return {"faithful": share(len(claims) - len(refused), len(claims), 0.0),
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
    main()
