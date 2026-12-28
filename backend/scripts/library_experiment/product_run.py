"""Paired Codex evaluation of the real SKAZ library registry on an isolated index.

Set PYTHONPATH to the selected checkout's backend/src before starting Python.
No filesystem tools, answers, source labels or user library are available to Sol.
"""

from __future__ import annotations

import argparse
import asyncio
import json
import shutil
import time
from pathlib import Path
from tempfile import TemporaryDirectory
from types import SimpleNamespace

from sol import MODEL, Sol

import skaz
from skaz.gateways.codex_session import dynamic_tool
from skaz.knowledge.agents.tools import ToolContext, ToolRegistry
from skaz.knowledge.chats.context import INSTRUCTIONS
from skaz.knowledge.chats.parsing import CiteToken, parse_token
from skaz.knowledge.chats.resolve import MaterialReader
from skaz.knowledge.markdown.source import Fragment
from skaz.knowledge.service import KnowledgeService

BASE = ("skaz_search", "skaz_read_material", "skaz_get_fragment", "skaz_list_materials", "skaz_list_folders")
RULES = """
Use only SKAZ library evidence. Read the passages supporting the answer, then stop.
Return only JSON {"answer":"short answer","evidence":["⟦m:mat-123abc:1|exact words from the passage⟧"]}.
Use the shortest exact answer span in the question's language, or yes/no. Cite only fragments opened
with skaz_read_material or skaz_get_fragment. Use their real material ID and integer seg. Each quotation
must be an exact contiguous substring, at least 12 characters or the whole shorter fragment. Include
the minimal complete set of supporting sentences, including necessary links between facts. If evidence
is incomplete give your best supported short answer with only the evidence found. No extra prose.
"""
READ = ("skaz_read_material", "skaz_get_fragment")


def questions(root, dataset):
    if dataset == "hotpot":
        return [
            q
            for part in ("runs", "control")
            if (path := root / "hotpot" / f"{part}_questions.json").exists()
            for q in json.loads(path.read_text("utf8"))
        ]
    if dataset == "rubq":
        rows = (root / "rubq/test.jsonl").read_text("utf8").splitlines()
        return [{"qid": str(item["uid"]), "question": item["question"]} for item in map(json.loads, rows)]
    return json.loads((root / "product-search" / (dataset + ".json")).read_text("utf8"))


def corpus_id(mid):
    return bytes.fromhex(mid.removeprefix("mat-")).decode()


class Trial(MaterialReader):
    """The benchmark only has an index. Supply exactly the texts opened to the SKAZ checker."""

    def __init__(self, registry, qid):
        super().__init__(registry.kb)
        self.reg = registry
        self.ctx = ToolContext(qid, "codex")
        self.calls = []
        self.opened = {}

    def fragment(self, material_id, seg):
        return self.opened.get((material_id, seg))

    async def handle(self, name, args):
        start = time.perf_counter()
        response = await self.reg.call(name, args, self.ctx)
        ids = []
        research = {}
        if not response.is_error:
            payload, _ = json.JSONDecoder().raw_decode(response.text[response.text.index("{") :])
            if "research" in payload:
                research["checkpoint"] = payload["research"]
            if name == "skaz_research_status":
                research["reviewed"] = len(payload.get("topics", []))
                research["quote_matches"] = payload.get("quote_matches")
            if name in READ:
                mid = payload["material"]["id"]
                for f in [payload["fragment"]] if "fragment" in payload else payload["fragments"]:
                    self.opened[mid, f["seg"]] = Fragment(seg=f["seg"], text=f["text"])
                    ids.append(mid)
            else:
                ids.extend(f["material_id"] for f in payload.get("fragments", []))
                ids.extend(f["id"] for f in payload.get("materials", []))
        self.calls.append(
            {
                "tool": name,
                "args": args,
                "ids": list(dict.fromkeys(map(corpus_id, ids))),
                "error": response.text[:180] if response.is_error else "",
                "ms": round((time.perf_counter() - start) * 1000, 1),
                **research,
            }
        )
        return response.text

    def verify(self, raw):
        try:
            obj, _ = json.JSONDecoder().raw_decode(raw[raw.index("{") :])
            evidence = obj["evidence"]
            if not isinstance(evidence, list) or not isinstance(obj["answer"], str):
                raise TypeError
        except (ValueError, TypeError, KeyError):
            return {"span": "", "refs": [], "invalid": 1, "malformed": True}
        refs = []
        for s in evidence:
            if isinstance(s, str) and s.startswith("⟦") and s.endswith("⟧"):
                t = parse_token(s[1:-1])
                if isinstance(t, CiteToken) and self.checked_quote(t.material_id, t.seg, t.quote):
                    refs.append(f"{corpus_id(t.material_id)}:{t.seg - 1}")
        return {"span": obj["answer"], "refs": refs, "invalid": len(evidence) - len(refs), "malformed": False}


async def run(args, temp):
    root = args.root.resolve()
    work = root / "product-search"
    directory = work / "data" / args.dataset
    assert (directory / "knowledge.sqlite3").is_file()
    # Migrations (e.g. BB activation counters) must never upgrade the shared baseline.
    shutil.copyfile(directory / "knowledge.sqlite3", temp / "knowledge.sqlite3")
    kb = KnowledgeService(temp, documents_dir=temp / "docs")
    kb._library = SimpleNamespace(root=temp / "library")
    names = BASE + (("skaz_grep",) if args.mode in ("after", "memory") else ())
    if args.mode == "memory":
        names += ("skaz_research_status",)
    reg = ToolRegistry(kb)
    assert ("format" in reg.get("skaz_search").args.model_fields) == (args.mode != "before")
    specs = [dynamic_tool(t.name, t.description, t.input_schema) for t in reg.specs(names)]
    start = INSTRUCTIONS.index("<data_trust>")
    guidance = INSTRUCTIONS[start : INSTRUCTIONS.index("</tools>", start) + 8]
    if args.mode == "titles":
        src = work / "before/backend/src/skaz/knowledge/chats/context.py"
        source = src.read_text("utf8").split("INSTRUCTIONS = " + '"""' + "\\\n<role>")[-1]
        guidance = source[source.index("<data_trust>") : source.index("</tools>") + 8].replace("\\\n", "")
    print(skaz.__file__, names, len(guidance), flush=True)
    if args.check:
        trial = Trial(reg, "check")
        print(
            (
                await trial.handle(
                    "skaz_search", {"query": "David Croft" if args.dataset == "hotpot" else "Статуя Свободы"}
                )
            )[:500]
        )
        if trial.calls[0]["ids"]:
            mid = "mat-" + trial.calls[0]["ids"][0].encode().hex()
            print((await trial.handle("skaz_read_material", {"material_id": mid}))[:500])
        kb.db.close()
        return
    tag = "" if args.model == MODEL else "_" + args.model
    out = work / f"{args.dataset}_{args.mode}{args.suffix}{tag}.jsonl"
    existing = (
        {json.loads(line)["qid"] for line in out.read_text("utf8").splitlines()} if out.exists() else set()
    )
    pending = [
        q
        for q in questions(root, args.dataset)[args.offset : args.offset + args.count]
        if q["qid"] not in existing
    ]
    pending.reverse()
    print(len(pending), "pending", flush=True)
    stop = asyncio.Event()

    async def worker(i):
        folder = temp / str(i)
        folder.mkdir()
        async with Sol(folder, args.model) as codex:
            status = await codex.check()
            if not i:
                print(status, flush=True)
            if max(status["usedPercent"].values(), default=0) >= 98:
                stop.set()
                return
            while pending and not stop.is_set():
                q = pending.pop()
                trial = Trial(reg, q["qid"])
                try:
                    result = await codex.ask(
                        q["question"],
                        specs,
                        trial.handle,
                        instructions=guidance + RULES,
                        max_calls=100,
                        measure=True,
                    )
                except (RuntimeError, TimeoutError, OSError) as exc:
                    print(i, q["qid"], repr(exc), flush=True)
                    return
                record = dict(
                    **result,
                    qid=q["qid"],
                    mode=args.mode,
                    calls=trial.calls,
                    **trial.verify(result["answer"]),
                )
                with out.open("a", encoding="utf8") as stream:
                    print(json.dumps(record, ensure_ascii=False), file=stream)
                existing.add(q["qid"])
                if len(existing) % 10 == 0 or len(existing) <= 2:
                    print(
                        len(existing),
                        q["qid"],
                        len(trial.calls),
                        len(record["refs"]),
                        record["invalid"],
                        result["seconds"],
                        flush=True,
                    )
                if not result["usage"]:
                    stop.set()

    try:
        if pending:
            await asyncio.gather(*(worker(i) for i in range(args.workers)))
    finally:
        kb.db.close()


if __name__ == "__main__":
    p = argparse.ArgumentParser()
    p.add_argument("root", type=Path)
    p.add_argument("dataset")
    p.add_argument("mode", choices=["before", "titles", "after", "memory"])
    p.add_argument("--count", type=int, default=100)
    p.add_argument("--offset", type=int, default=0)
    p.add_argument("--suffix", default="")
    p.add_argument("--workers", type=int, default=6)
    p.add_argument("--model", choices=[MODEL, "gpt-6-luna"], default=MODEL)
    p.add_argument("--check", action="store_true")
    with TemporaryDirectory() as d:
        asyncio.run(run(p.parse_args(), Path(d)))
