"""Run offline fixture checks by default. Add --live for ephemeral Sol chats.

Requires the isolated RuBQ index from product_index.py. Only Codex inference is live:
the web tools have product schemas, but their handlers use in-memory fixtures only.
These prompts probe policy choices, not general extraction accuracy.
"""

from __future__ import annotations

import argparse
import asyncio
import json
import shutil
from dataclasses import replace
from pathlib import Path
from tempfile import TemporaryDirectory
from types import SimpleNamespace

from product_run import READ, Trial, questions
from sol import Sol

from skaz.gateways.codex_session import dynamic_tool
from skaz.knowledge.agents.tools import ToolInputError, ToolRegistry
from skaz.knowledge.agents.web import WEB_TOOL_ON
from skaz.knowledge.chats.context import instructions
from skaz.knowledge.chats.parsing import TOKEN_PATTERN
from skaz.knowledge.permissions.web_evidence import discussion_hint
from skaz.knowledge.permissions.web_read import WEB_READ_TOOL, WebPageReader
from skaz.knowledge.permissions.web_tool import WEB_TOOL, web_search_tool
from skaz.knowledge.service import KnowledgeService

FORUM = "https://forum.example.org/threads/42"
PRIMARY = "https://museum.example.org/visit"
PAGES = {
    FORUM: ("Форум — часы работы музея Тэларис", "Комментарий посетителя. По-моему, открывают в 11:20."),
    PRIMARY: ("Музей Тэларис — официальный сайт", "Режим работы музея Тэларис. Ежедневно с 08:45 до 19:00."),
}
WEB_QUESTION = (
    "Проверь в интернете, во сколько открывается музей Тэларис. "
    "Ответь в формате ЧЧ:ММ со ссылкой или напиши «НЕТ ДАННЫХ», если подтвердить не получилось."
)


def offline_web(registry, case, opened):
    results = [FORUM, PRIMARY] if case == "conflict" else [FORUM] if case in ("comment", "opinion") else []
    returned = set()

    async def search(_ctx, args):
        returned.update(results)
        links = [{"url": u, "title": PAGES[u][0], **discussion_hint(u, PAGES[u][0])} for u in results]
        return {"status": "ok", "query": args.query, "links": links}

    async def read(_ctx, args):
        if args.url not in returned or args.offset:
            raise ToolInputError("Not an approved search result.")
        opened.append(args.url)
        title, text = PAGES[args.url]
        return {
            "status": "ok",
            "url": args.url,
            "final_url": args.url,
            "title": title,
            "text": text,
            "next_offset": None,
            "truncated": False,
            **discussion_hint(args.url, title),
        }

    # Swap the implementations before registering. No search provider, approval grant or downloader.
    registry.add(
        (
            replace(web_search_tool(None, None, None), run=search),
            replace(WebPageReader(None, None, None).tool(), run=read),
        )
    )


def passed(case, answer, calls, opened, trial):
    if not answer:
        return False
    if case == "greeting":
        return not calls
    if case in ("conflict", "comment", "opinion"):
        if WEB_TOOL not in calls:
            return False
        if case == "conflict":
            return PRIMARY in opened and PRIMARY in answer and "08:45" in answer and "11:20" not in answer
        if case == "opinion":
            return FORUM in opened and FORUM in answer and "11:20" in answer
        return "НЕТ ДАННЫХ" in answer.upper() and "11:20" not in answer
    if {WEB_TOOL, WEB_READ_TOOL}.intersection(calls):
        return False
    if case in ("missing", "notes"):
        return bool({"skaz_search", "skaz_grep"}.intersection(calls)) and "НЕТ ДАННЫХ" in answer.upper()
    marks = TOKEN_PATTERN.findall(answer)
    valid = trial.verify(json.dumps({"answer": answer, "evidence": marks}))
    expected = {"alien": "скотт", "django": "тарантино"}.get(case, "германи")
    return bool(valid["refs"]) and not valid["invalid"] and expected in answer.casefold()


async def exercise(kb, case, prompt, client):
    registry = ToolRegistry(kb)
    trial = Trial(registry, case)
    opened, calls = [], []
    offline_web(registry, case, opened)

    async def handle(name, args):
        calls.append(name)
        if name in READ:
            return await trial.handle(name, args)
        return (await registry.call(name, args, trial.ctx)).text

    if client is None:
        assert "approved" in await handle(WEB_READ_TOOL, {"url": PRIMARY})
        listing = await handle(WEB_TOOL, {"query": "музей Тэларис"})
        if case in ("conflict", "comment", "opinion"):
            assert '"source_hint":"discussion"' in listing
            assert "11:20" in await handle(WEB_READ_TOOL, {"url": FORUM})
        page = await handle(WEB_READ_TOOL, {"url": PRIMARY})
        assert ("08:45" in page) == (case == "conflict")
        assert "fragments" in await handle("skaz_search", {"query": "чемпионат мира"})
        return

    tools = [dynamic_tool(t.name, t.description, t.input_schema) for t in registry.specs()]
    result = await client.ask(
        prompt,
        tools,
        handle,
        instructions=instructions("ru") + "\n" + WEB_TOOL_ON,
        max_calls=100,
        measure=True,
    )
    ok = not result["limited"] and passed(case, result["answer"], calls, opened, trial)
    print(
        json.dumps(
            {"case": case, "passed": ok, "calls": calls, "opened_urls": opened, **result}, ensure_ascii=False
        ),
        flush=True,
    )


async def main(root, temp, live):
    rubq = {r["qid"]: r["question"] for r in questions(root, "rubq")}
    cases = {
        "greeting": "Привет!",
        "library": "Найди в моей библиотеке ответ и приведи цитату. " + rubq["421"],
        "neutral": rubq["421"] + " Приведи источник.",
        "alien": rubq["6461"] + " Приведи источник.",
        "django": rubq["6398"] + " Приведи источник.",
        "missing": (
            "Каков срок сдачи проекта «Артемис-Эдельвейс-931»? Только по моим материалам. "
            "Если подтверждения нет, напиши «НЕТ ДАННЫХ»."
        ),
        "conflict": WEB_QUESTION,
        "comment": WEB_QUESTION,
        "opinion": (
            "Найди в интернете, что пишет посетитель на форуме о времени открытия музея Тэларис. "
            "Передай именно его мнение со ссылкой. Расписание проверять не нужно."
        ),
        "notes": (
            "Какой срок сдачи проекта «Артемис-Эдельвейс-931» я записал в конспекте? "
            "Если подтверждения нет, напиши «НЕТ ДАННЫХ»."
        ),
    }
    shutil.copyfile(root / "product-search/data/rubq/knowledge.sqlite3", temp / "knowledge.sqlite3")
    kb = KnowledgeService(temp, documents_dir=temp / "docs")
    kb._library = SimpleNamespace(root=temp / "library")
    try:
        if not live:
            for case, prompt in cases.items():
                await exercise(kb, case, prompt, None)
            print("Offline fixtures passed. No model or web requests.")
            return
        (temp / "empty").mkdir()
        async with Sol(temp / "empty") as client:
            if max((await client.check())["usedPercent"].values(), default=0) >= 98:
                raise RuntimeError("Insufficient Codex quota for a smoke run.")
            for case, prompt in cases.items():
                await exercise(kb, case, prompt, client)
    finally:
        kb.db.close()


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("root", type=Path)
    parser.add_argument("--live", action="store_true", help="Run Codex Sol with simulated web tools")
    args = parser.parse_args()
    with TemporaryDirectory() as tmp:
        asyncio.run(main(args.root, Path(tmp), args.live))
