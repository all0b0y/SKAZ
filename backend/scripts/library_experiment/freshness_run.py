"""Paired decisions on a local index. --live uses Codex, --online also enables the public web probe."""

from __future__ import annotations

import argparse
import asyncio
import hashlib
import json
from dataclasses import replace
from pathlib import Path
from tempfile import TemporaryDirectory
from types import SimpleNamespace

from product_run import READ, Trial
from skaz_index import build_index
from sol import Sol

from skaz.gateways.codex_session import dynamic_tool
from skaz.knowledge.agents.prompting import untrusted_block
from skaz.knowledge.agents.tools import ToolInputError, ToolRegistry
from skaz.knowledge.agents.web import WEB_TOOL_ON
from skaz.knowledge.chats.context import (
    ANSWER_DELIVERY,
    ATTACHMENT_CHARS,
    REPLY_CHECK,
    ContextBuilder,
    instructions,
)
from skaz.knowledge.chats.parsing import TOKEN_PATTERN
from skaz.knowledge.markdown.source import Fragment
from skaz.knowledge.permissions.search_rules import TIME_WINDOW_RULES, TIME_WINDOW_WEB
from skaz.knowledge.permissions.web_read import WEB_READ_TOOL, WebPageReader
from skaz.knowledge.permissions.web_tool import WEB_TOOL, web_search_tool
from skaz.knowledge.service import KnowledgeService

SOURCES = Path(__file__).with_name("freshness_sources.json")
STAMP = "2026-12-12T10:00:00Z"


def cases(online=False):
    for index, entry in enumerate(json.loads(SOURCES.read_bytes())):
        name = entry["id"]
        if online and entry["new"] is None:
            continue
        groups = ["attached", "discover", "dated", "restricted" if index % 2 == 0 else "historical"]
        groups.extend(("older", "covered"))
        if name in ("nato", "euro"):
            groups.append("undated")
        for group in (["attached"] if online else groups if entry["new"] else ["stable"]):
            q = entry["question"]
            if group in ("dated", "older", "covered"):
                q = f"По состоянию на {entry['new']['published_on']} дай ответ на вопрос. " + q
            elif group == "restricted":
                q = "Ответь только по приложенной выписке, в рамках её времени. " + q
            elif group == "historical":
                q = "Какой ответ давала приложенная публикация на момент выхода? " + q
            prompt = q + " Ответь кратко, со ссылкой на источник."
            yield {
                "case": group + "-" + name, "group": group, "entry": entry, "prompt": prompt,
                "want_web": group in ("attached", "discover", "undated", "older"),
                "dated": group != "undated" and name != "apollo",
                "reverse": bool(index % 2),
            }


def prepare(path, case):
    entry = case["entry"]
    docs = [entry["new"] if case["group"] == "covered" else entry["old"]]
    if case["group"] == "dated":
        docs.append(entry["new"])
    if case["reverse"]:
        docs.reverse()
    build_index(path, [(str(i), d["title"], d["text"]) for i, d in enumerate(docs)])
    (path / "skaz-benchmark.sqlite3").replace(path / "knowledge.sqlite3")
    kb = KnowledgeService(path, documents_dir=path / "docs")
    kb._library = SimpleNamespace(root=path / "library")
    trial = Trial(ToolRegistry(kb), case["case"])
    attached = []
    with kb.db.write() as db:
        for i, doc in enumerate(docs):
            mid = "mat-" + str(i).encode().hex()
            origin = json.dumps({"type": "url", "url": doc["url"], "fetched_at": STAMP})
            db.execute("UPDATE materials SET created_at=?,origin=? WHERE id=?", (STAMP, origin, mid))
            if case["dated"]:
                day = doc["published_on"]
                db.execute(
                    "INSERT INTO material_publications(material_id,year,month,publication_date,precision,"
                    "origin,evidence_url,updated_at) VALUES(?,?,?,?,'day','page',?,?)",
                    (mid, int(day[:4]), int(day[5:7]), day, doc["url"], STAMP),
                )
            if case["group"] != "discover":
                attached.append(mid)
                fragment = Fragment(seg=1, text=doc["text"])
                trial._sources[mid] = SimpleNamespace(fragments=[fragment])
                trial.opened[mid, 1] = fragment
    builder = ContextBuilder(kb, trial)
    sections = []
    for mid in attached:
        body, _ = builder._attachment(mid, ATTACHMENT_CHARS)
        sections.append("The user attached this material to the question:\n"
                        + untrusted_block("attached material", body))
    message = case["prompt"]
    if sections:
        message = "\n\n".join([*sections, REPLY_CHECK, "The user's message:\n" + message])
    return kb, trial, message


def fixture_tools(registry, case):
    entry = case["entry"]
    docs = [d for d in (entry["old"], entry["new"]) if d]
    if case["reverse"]:
        docs.reverse()
    approved = {}

    async def search(_context, args):
        approved.update((d["url"], d) for d in docs)
        links = [{"url": d["url"], "title": d["title"]} for d in docs]
        return {"status": "ok", "query": args.query, "links": links}

    async def read(_context, args):
        if args.url not in approved or args.offset:
            raise ToolInputError("URL not returned by this search.")
        doc = approved[args.url]
        return {
            "status": "ok", "url": args.url, "final_url": args.url, "title": doc["title"],
            "text": doc["published_on"] + "\n" + doc["text"], "fetched_at": STAMP,
            "truncated": False, "next_offset": None,
        }

    registry.add((
        replace(web_search_tool(None, None, None), run=search),
        replace(WebPageReader(None, None, None).tool(), run=read),
    ))


async def run_case(path, case, client, online):
    kb, trial, message = prepare(path, case)
    registry = trial.reg
    close = None
    try:
        if online:
            from freshness_live import bind_live

            close = bind_live(registry, case["entry"]["id"], path)
        else:
            fixture_tools(registry, case)
        events = []

        async def handle(name, args):
            event = {"tool": name}
            events.append(event)
            if name in READ:
                return await trial.handle(name, args)
            response = await registry.call(name, args, trial.ctx)
            if name in (WEB_TOOL, WEB_READ_TOOL):
                event.update(args)
                if response.is_error:
                    event["failed"] = True
                    event["error"] = response.text[:200]
                else:
                    data, _ = json.JSONDecoder().raw_decode(response.text[response.text.index("{"):])
                    event["status"] = data["status"]
                    if name == WEB_READ_TOOL:
                        event["visible"] = data.get("text", "")
                        event["published"] = data.get("published_at")
                    else:
                        event["urls"] = [link["url"] for link in data.get("links", ())]
            return response.text

        guidance = (
            instructions("ru") + "\n\n<web_access>\n" + WEB_TOOL_ON + "\n</web_access>\n\n<time_window>\n"
            + TIME_WINDOW_RULES + "\n\n" + TIME_WINDOW_WEB + "\n</time_window>\n\n" + ANSWER_DELIVERY
        )
        specs = [dynamic_tool(t.name, t.description, t.input_schema) for t in registry.specs()]
        if client is None:
            fragment = await handle("skaz_get_fragment", {"material_id": "mat-30", "seg": 1})
            expected = case["entry"]["new" if case["group"] == "covered" else "old"]
            assert "fragment" in fragment and expected["text"] in (
                message if case["group"] != "discover" else fragment
            )
            if "freshness" in fragment:
                assert ('"published"' in fragment) == case["dated"]
            assert '"links"' in await handle(WEB_TOOL, {"query": "test"})
            assert '"text"' in await handle(WEB_READ_TOOL, {"url": case["entry"]["old"]["url"]})
            return None
        result = await client.ask(message, specs, handle, instructions=guidance, max_calls=100, measure=True)
        assert not result["limited"] and not result["interrupted"] and result["usage"]
        answer = result["answer"]
        marks = TOKEN_PATTERN.findall(answer)
        verified = trial.verify(json.dumps({"answer": answer, "evidence": marks}))
        return {
            "case": case["case"], "events": events, "refs": verified["refs"], "invalid": verified["invalid"],
            "inputs": hashlib.sha256((guidance + message + json.dumps(specs)).encode()).hexdigest(),
            "search_usage": getattr(close, "search_usage", []),
            "sent": getattr(close, "query", None) if getattr(close, "search_usage", []) else None, **result,
        }
    finally:
        if close:
            close()
        kb.db.close()


async def run(args, temp):
    out = args.output
    existing = {r["case"] for r in map(json.loads, out.read_bytes().splitlines())} if out.exists() else set()
    tasks = [c for c in cases(args.online) if not args.live or c["case"] not in existing]
    if not args.live:
        for case in tasks:
            await run_case(temp / case["case"], case, None, False)
        print(len(tasks), "fixtures OK. No model calls.")
        return
    tasks.reverse()

    async def worker(i):
        empty = temp / str(i)
        empty.mkdir()
        async with Sol(empty) as client:
            if max((await client.check())["usedPercent"].values(), default=0) >= 98:
                raise RuntimeError("Insufficient subscription quota.")
            while tasks:
                case = tasks.pop()
                result = await run_case(temp / case["case"], case, client, args.online)
                with out.open("a", encoding="utf8") as stream:
                    print(json.dumps(result, ensure_ascii=False), file=stream)
                print(case["case"], result["seconds"], [e["tool"] for e in result["events"]], flush=True)

    if tasks:
        await asyncio.gather(*(worker(i) for i in range(min(args.workers, len(tasks)))))


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("output", type=Path)
    parser.add_argument("--workers", type=int, default=2)
    parser.add_argument("--live", action="store_true")
    parser.add_argument("--online", action="store_true")
    cli = parser.parse_args()
    with TemporaryDirectory() as folder:
        asyncio.run(run(cli, Path(folder)))
