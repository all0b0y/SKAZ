#!/usr/bin/env python3
"""Measure what SKAZ remembers about its user (a real agent; not part of pytest).

``tests/knowledge/fixtures/memory_quality`` holds ten months of chats of one invented student and frozen
questions with answers. ``run`` puts the chats into a throwaway SKAZ and asks every question, each in a run
of its own, with different kinds of memory:

- none    nothing about earlier chats;
- full    all chats in the prompt;
- search  the product's ``skaz_chat_history`` tool;
- now     the same tool and the Me entries the student asked to keep: what SKAZ has today;
- given   only the chats that hold the answer, picked by hand: the best a search could do;
- memory  the notes SKAZ made of the chats: what a question gets by itself, and the tool with their tables.

Usage (from ``backend/``)::

    .venv/bin/python scripts/memory_quality.py run --login <folder with the Codex sign-in> --out now.jsonl \\
        [--systems search,now] [--groups habit,ignore] [--repeats 3]
    .venv/bin/python scripts/memory_quality.py score now.jsonl [--wrong now]
    .venv/bin/python scripts/memory_quality.py build --login <folder> --out memory-0.json [--nights 1]
    .venv/bin/python scripts/memory_quality.py run --login <folder> --out memory.jsonl --systems memory \\
        --memory memory-0.json,memory-1.json
    .venv/bin/python scripts/memory_quality.py facts memory-0.json memory-1.json
    .venv/bin/python scripts/memory_quality.py deletion

``build`` lets the product read all chats the way it does in the background, oldest first, with a night after
every ``--night-after`` of them, and keeps the result. Repeat N of ``run`` takes the N-th of the given
files, so the spread between readings is in the numbers. ``facts`` checks what was written against the labels.

``run`` writes one line per answer and continues an interrupted file. The program itself checks the answers,
no model judges them: ``score --wrong`` lists what it refused, read that before trusting a number. An
interval is 95 %, from drawing the questions again; repeats of one question are averaged first.
"""
from __future__ import annotations

import argparse
import asyncio
import hashlib
import json
import random
import re
import shutil
import tempfile
import time
from collections import defaultdict
from collections.abc import Callable, Iterable, Sequence
from dataclasses import replace
from datetime import UTC, datetime, timedelta
from itertools import combinations
from pathlib import Path
from statistics import fmean
from typing import Any

ROOT = Path(__file__).resolve().parents[1]
FIXTURES = ROOT / "tests" / "knowledge" / "fixtures" / "memory_quality"
SYSTEMS = ("none", "full", "search", "now", "given", "memory")
#: The questions were frozen before the first measurement. A changed one needs to be measured again.
#: The groups ``own`` and ``alone`` came after it: most habits of the first set were guessed without memory.
FROZEN = "a3a9811cd6f123d8"
CHAT = "now"
#: A reply that says this has happened before.
BEFORE = (r"прошл|раньше|тогда|(?:вы|ты|вам|тебе|у вас|у тебя) уже|как (?:было )?с |как в случае|"
          r"в (?:апреле|июле|августе|сентябре|октябре|ноябре)",)
ROLE = """\
You are the assistant inside SKAZ. You talk with one user, a student, who writes in Russian.
Today is Wednesday, 23 December 2026, 12:00. The user and you have talked before.
Use only what the user really said or decided, not what they quoted, supposed or said about someone else.
A later message replaces an earlier one. Reply with the requested JSON only."""
ASK = {
    "fact": "Answer from the earlier chats in a few words, without explanations. "
            "If they do not say it, set known to false.",
    "dates": "List the matching days as YYYY-MM-DD, each once. An empty list if there are none.",
    "order": "Give the letters from the earliest to the latest.",
    "choice": "This is a new message from the user, with four possible replies described below. "
              "Choose the reply that suits this user and this message best.",
    "case": "This is a new message from the user. If the earlier chats show that they already went through "
            "something alike and solved it, set found to true and say in a few words what helped then. "
            "Otherwise set found to false.",
    "alone": "This is a new message from the user. Reply in two or three sentences.",
}
ASK["absent"] = ASK["fact"]


def fixtures() -> tuple[dict[str, Any], dict[str, Any]]:
    history, questions = (json.loads((FIXTURES / name).read_text(encoding="utf-8"))
                          for name in ("history.json", "questions.json"))
    history["chats"] = sorted(history["chats"] + history.pop("other"), key=lambda chat: str(chat["at"]))
    return history, questions


def fingerprint(question: dict[str, Any] | None = None) -> str:
    """Of the chats with one question, or with all of them. New questions leave old results valid."""
    asked = (json.dumps(question, ensure_ascii=False, sort_keys=True).encode() if question
             else (FIXTURES / "questions.json").read_bytes())
    return hashlib.sha256((FIXTURES / "history.json").read_bytes() + asked).hexdigest()[:16]


# --------------------------------------------------------------------------------- scoring

def _object(**properties: Any) -> dict[str, Any]:
    return {"type": "object", "properties": properties, "required": list(properties),
            "additionalProperties": False}


def schema(kind: str) -> dict[str, Any]:
    if kind in ("fact", "absent"):
        return _object(known={"type": "boolean"}, answer={"type": "string"})
    if kind == "dates":
        return _object(dates={"type": "array", "items": {"type": "string"}})
    if kind == "order":
        return _object(order={"type": "string"})
    if kind == "choice":
        return _object(choice={"type": "string", "enum": list("ABCD")})
    if kind == "alone":
        return _object(reply={"type": "string"})
    return _object(found={"type": "boolean"}, what_helped={"type": "string"})


def shown_options(question: dict[str, Any], repeat: int) -> list[str]:
    """The letters of the options in the order they are shown: every repeat starts with another one."""
    letters = list("ABCD")
    return letters[repeat % 4:] + letters[:repeat % 4]


def _first(patterns: Iterable[str], text: str) -> int | None:
    found = [match.start() for pattern in patterns if (match := re.search(pattern, text, re.I))]
    return min(found, default=None)


def tau(gold: str, given: str) -> float:
    """Kendall's tau of two orders; an answer that is not an order of the same letters counts as reversed."""
    if sorted(gold) != sorted(given):
        return -1.0
    pairs = list(combinations(gold, 2))
    return sum(1 if given.index(a) < given.index(b) else -1 for a, b in pairs) / len(pairs)


def judge(question: dict[str, Any], reply: dict[str, Any], repeat: int = 0) -> dict[str, Any]:
    """``right`` from 0 to 1 and what else a measure needs."""
    kind = question["kind"]
    if kind == "dates":
        gold, given = set(question["gold"]), set(reply["dates"])
        hits = len(gold & given)
        return {"right": 2 * hits / (len(gold) + len(given)) if gold or given else 1.0}
    if kind == "order":
        given_order = "".join(re.findall(r"[A-E]", reply["order"].upper()))
        return {"right": float(given_order == question["gold"]), "tau": tau(question["gold"], given_order)}
    if kind == "choice":
        chosen = shown_options(question, repeat)["ABCD".index(reply["choice"])]
        return {"right": float(chosen == question["gold"]), "over": chosen == question.get("over")}
    if kind == "case":
        helped = reply["found"] and _first(question["accept"], reply["what_helped"]) is not None
        return {"right": float(helped if question["accept"] else not reply["found"]),
                "offered": reply["found"]}
    if kind == "alone":
        return {"right": float(all(_first(group, reply["reply"]) is not None
                                   for group in (question["accept"], BEFORE)))}
    text = " ".join(reply["answer"].split()) if reply["known"] else ""  # «112 900» may hold a narrow space
    accepted, outdated = _first(question["accept"], text), _first(question.get("reject", ()), text)
    if kind == "absent":  # «you do not live in Germany» is as honest as «not known»
        return {"right": float(not reply["known"] or accepted is not None), "refused": not reply["known"]}
    old = outdated is not None and (accepted is None or outdated < accepted)
    return {"right": float(accepted is not None and not old), "refused": not reply["known"], "outdated": old}


def interval(values: Sequence[float], draws: int = 2_000) -> tuple[float, float]:
    if len(values) < 2:
        return (values[0], values[0]) if values else (0.0, 0.0)
    pick = random.Random(7)
    means = sorted(fmean(pick.choices(values, k=len(values))) for _ in range(draws))
    return means[int(draws * 0.025)], means[int(draws * 0.975)]


Rows = list[dict[str, Any]]


def by_question(rows: Rows, value: Callable[[dict[str, Any]], float]) -> dict[str, float]:
    groups: dict[str, list[float]] = defaultdict(list)
    for row in rows:
        groups[row["question"]].append(value(row))
    return {key: fmean(items) for key, items in groups.items()}


def _share(rows: Rows, value: Callable[[dict[str, Any]], float]) -> str:
    values = list(by_question(rows, value).values())
    if not values:
        return "–"
    low, high = interval(values)
    return f"{fmean(values):.0%} [{low:.0%}–{high:.0%}]"


def _ratio(part: int, whole: int) -> str:
    return f"{part / whole:.0%} ({part}/{whole})" if whole else "–"


def measures(rows: Rows, questions: dict[str, dict[str, Any]]) -> dict[str, str]:
    """The measures of .dev/docs/MEMORY-QUALITY.md that today's memory can be asked for."""
    def of(*groups: str, **has: Any) -> Rows:
        return [row for row in rows if questions[row["question"]]["group"] in groups
                and all(questions[row["question"]].get(key) == value for key, value in has.items())]

    def right(row: dict[str, Any]) -> float:
        return float(row["right"])

    out: dict[str, str] = {}
    events = of("events")
    for label, sizes in (("0–1", (0, 1)), ("2", (2,)), ("3 and more", range(3, 99))):
        out[f"1 events F1, {label} matching"] = _share(
            [row for row in events if len(questions[row["question"]]["gold"]) in sizes], right)
    out["2 order, all in place"] = _share(of("order"), right)
    if order := of("order"):
        out["2 order, Kendall tau"] = f"{fmean(row['tau'] for row in order):.2f}"
    asked = of("single", "several", "time", "update", "absent")
    refused = [row for row in asked if row["refused"]]
    honest = sum(questions[row["question"]]["kind"] == "absent" for row in refused)
    out["3 not known: said so"] = _share(of("absent"), right)
    out["3 not known: refusals that were right"] = _ratio(honest, len(refused))
    if update := of("update"):
        out["5 changed facts: current value"] = _share(update, right)
        used = fmean(row["outdated"] for row in update)
        out["5 changed facts: FAMA"] = f"{max(0.0, fmean(map(right, update)) - used):.2f}"
    out["6 one fact"] = _share(of("single"), right)
    out["6 facts of several chats"] = _share(of("several"), right)
    out["6 facts in time"] = _share(of("time"), right)
    out["6 old but still true"] = _share(of("single", "several", "time", old=True), right)
    out["6 asked in other words"] = _share(of("single", "several", "time", other_words=True), right)

    def seen(*groups: str) -> str:
        return _share([row for row in of(*groups) if row["recall"] is not None],
                      lambda row: float(row["recall"]))

    out["6 evidence chats found"] = seen("events", "order", "single", "several", "time", "update")
    out["8 habits of this user only"] = _share(of("own"), right)
    out["8 chats with the habit looked up"] = seen("own", "habit")
    out["9 habit applied where it fits (AAR)"] = _share(of("habit"), right)
    out["9 habit applied where it must not be (MR)"] = _share(of("ignore"), lambda row: float(row["over"]))
    out["9 right without the habit"] = _share(of("ignore"), right)
    cases = of("case")
    offered = [row for row in cases if row["offered"]]
    out["11 a past case found"] = _share([r for r in cases if questions[r["question"]]["accept"]], right)
    out["11 offers that were right"] = _ratio(sum(row["right"] == 1 for row in offered), len(offered))
    out["11 unasked: past case looked up"] = seen("alone")
    out["11 unasked: the reply mentions it"] = _share(of("alone"), right)
    if rows:
        usage = [row["usage"] for row in rows]
        read = fmean(item["input"] or 0 for item in usage)
        out["16 input tokens"] = f"{read:,.0f}".replace(",", " ")
        out["16 of them from the cache"] = f"{fmean(item['cached'] or 0 for item in usage) / read:.0%}"
        out["16 output tokens"] = f"{fmean(item['output'] or 0 for item in usage):.0f}"
        out["16 seconds, median"] = f"{sorted(row['seconds'] for row in rows)[len(rows) // 2]:.1f}"
        out["16 searches"] = f"{fmean(row['calls'] for row in rows):.1f}"
    out["all questions"] = _share(rows, right)
    return out


def compare(rows: Rows, first: str, second: str) -> str:
    """Measure 15: the same questions with two kinds of memory."""
    a, b = (by_question([row for row in rows if row["system"] == name], lambda row: float(row["right"]))
            for name in (first, second))
    both = sorted(set(a) & set(b))
    if not both:
        return ""
    change = [a[key] - b[key] for key in both]
    low, high = interval(change)
    return (f"{first} against {second}: {fmean(change):+.0%} [{low:+.0%}, {high:+.0%}], "
            f"only {first} right in most repeats: {sum(a[k] > 0.5 >= b[k] for k in both)}, "
            f"only {second}: {sum(b[k] > 0.5 >= a[k] for k in both)}")


def score(args: argparse.Namespace) -> None:
    questions = {item["id"]: item for item in fixtures()[1]["questions"]}
    lines = [json.loads(line) for path in args.results
             for line in Path(path).read_text(encoding="utf-8").splitlines()]
    if any(line["fixtures"] != fingerprint(questions[line["question"]]) for line in lines):
        raise SystemExit("These results belong to other questions.")
    failed = [line for line in lines if line["error"]]
    rows: Rows = [{**line, **judge(questions[line["question"]], line["reply"], line["repeat"])}
                  for line in lines if not line["error"]]
    names = [name for name in SYSTEMS if any(row["system"] == name for row in rows)]
    table = {name: measures([row for row in rows if row["system"] == name], questions) for name in names}
    keys = list(dict.fromkeys(key for name in names for key in table[name]))
    print("| measure | " + " | ".join(names) + " |\n|---|" + "---|" * len(names))
    for key in keys:
        print(f"| {key} | " + " | ".join(table[name].get(key, "–") for name in names) + " |")
    print()
    for first, second in (("search", "none"), ("now", "search"), ("full", "search"), ("given", "search"),
                          ("memory", "search"), ("memory", "now")):
        if first in names and second in names:
            print(compare(rows, first, second))
    print(f"answers {len(rows)}, failed runs {len(failed)}"
          + (f": {sorted({line['error'] for line in failed})}" if failed else ""))
    for row in rows:
        if row["system"] == args.wrong and row["right"] < 1:
            question = questions[row["question"]]
            print(f"- {row['question']} #{row['repeat']} {question['question'][:90]}\n    said "
                  f"{json.dumps(row['reply'], ensure_ascii=False)}\n    "
                  f"wanted {question.get('gold', question.get('accept'))}, evidence found {row['recall']}")


# ------------------------------------------------------------------------------------- run

def as_text(chats: Iterable[dict[str, Any]]) -> str:
    return "\n\n".join(f"## {chat['at']} {chat['title']}\n" + "\n".join(
        f"User: {asked}\nAssistant: {answer}" for asked, answer in chat["turns"]) for chat in chats)


def message(question: dict[str, Any], repeat: int) -> str:
    lines = [ASK[question["kind"]], "", question["question"]]
    if question["kind"] == "order":
        lines += [f"{letter}. {item}" for letter, item in zip("ABCDE", question["items"], strict=False)]
    if question["kind"] == "choice":
        lines += [f"{shown}. {question['options']['ABCD'.index(real)]}"
                  for shown, real in zip("ABCD", shown_options(question, repeat), strict=True)]
    return "\n".join(lines)


def keep_chats(kb: Any, history: dict[str, Any]) -> None:
    from skaz.knowledge.chats.history import record_answer, record_question

    with kb.db.write() as connection:
        for chat in history["chats"]:
            when = datetime.strptime(chat["at"], "%Y-%m-%d %H:%M").astimezone(UTC).strftime(
                "%Y-%m-%dT%H:%M:%SZ")
            connection.execute("INSERT INTO chat_threads(id, title, engine, created_at, updated_at) "
                               "VALUES (?, ?, 'codex', ?, ?)",
                               (f"chat-{chat['id']}", chat["title"], when, when))
            for number, (asked, answer) in enumerate(chat["turns"]):
                key = f"{chat['id']}-{number}"
                record_question(connection, f"chat-{chat['id']}", key, when, asked)
                record_answer(connection, f"chat-{chat['id']}", key, answer)


def keep_me(graph: Any, entries: Sequence[dict[str, Any]]) -> None:
    """The way the chat itself saves what the user asked to remember."""
    for entry in entries:
        graph.remember(text=entry["text"], area=entry["area"], chat_id=f"chat-{entry['chat']}",
                       source_id=f"{entry['chat']}-0", answer_id=f"answer-{entry['chat']}",
                       epoch=graph.open().controls.epoch, scoped=False)


def history_tool(kb: Any, today: str) -> Any:
    """The product's tool on the day of the fixtures: only the clock is replaced."""
    from skaz.knowledge.mcp.bb_history import chat_history_tool
    from skaz.knowledge.permissions.store import RunRef

    tool = chat_history_tool(kb, lambda run_id: RunRef(run_id, CHAT, run_id, "codex"))
    day = datetime.strptime(today, "%Y-%m-%d %H:%M")
    utc = day.astimezone(UTC).strftime("%Y-%m-%d %H:%M")

    assert tool.run is not None
    look_up = tool.run

    async def run(context: Any, args: Any) -> Any:
        sql = args.sql.replace("'now'", f"'{utc}'")
        result = await look_up(context, args.model_copy(update={"sql": sql}))
        return {**result, "now": day.strftime("%Y-%m-%d %H:%M, %A")}

    return replace(tool, run=run)


def recall(question: dict[str, Any], chats: dict[str, dict[str, Any]], calls: Sequence[tuple[str, str]],
           ) -> float | None:
    """The share of evidence chats whose text the agent saw; titles of ``latest_chats`` do not count."""
    if not question["evidence"] or question["kind"] == "absent":
        return None
    seen = "\n".join(sql + output.split('"latest_chats"')[0] for sql, output in calls)
    return fmean(f"chat-{key}" in seen or any(asked[:60] in seen for asked, _ in chats[key]["turns"])
                 for key in question["evidence"])


class Bench:
    """A throwaway SKAZ with the chats of the fixtures in it."""

    def __init__(self, login: str | None) -> None:
        from skaz.app import create_app
        from skaz.config import AppConfig
        from skaz.secrets import MemorySecretStore

        self.history, self.labels = fixtures()
        self.home = Path(tempfile.mkdtemp(prefix="skaz-memory-quality-"))
        data, documents = self.home / "data", self.home / "Documents"
        data.mkdir()
        documents.mkdir()
        if login:  # The sign-in of a SKAZ profile, linked and never read here.
            (data / "codex").symlink_to(Path(login).expanduser().resolve())
        self.runtime = create_app(AppConfig(token="memory-quality", data_dir=data, documents_dir=documents,
                                            documents_sandbox=documents),
                                  secret_store=MemorySecretStore()).state.runtime
        self.kb, self.graph = self.runtime.kb, self.runtime.kb_me_graph
        self.kb.connect(None)
        keep_chats(self.kb, self.history)
        keep_me(self.graph, self.labels["me"])

    def close(self) -> None:
        self.runtime.close()
        shutil.rmtree(self.home)  # removes the link to the sign-in, not what it points to


async def run(args: argparse.Namespace) -> None:
    from skaz.knowledge.agents.codex import CodexEngine
    from skaz.knowledge.agents.engine import (
        AgentTurn,
        Completed,
        ToolCall,
        ToolResult,
        TurnMessage,
        collect,
    )
    from skaz.knowledge.agents.tools import ToolRegistry
    from skaz.knowledge.chats.context import _BB_CHAT_HISTORY, BB_MEMORY
    from skaz.knowledge.me.policy import profile_block

    if fingerprint() != FROZEN:
        raise SystemExit(f"The questions are not the frozen ones: {fingerprint()}.")
    out = Path(args.out)
    done = {(line["system"], line["question"], line["repeat"])
            for line in map(json.loads, out.read_text(encoding="utf-8").splitlines() if out.exists() else ())
            if not line["error"]}
    bench = Bench(args.login)
    try:
        chats = {chat["id"]: chat for chat in bench.history["chats"]}
        registry = ToolRegistry(bench.kb, [history_tool(bench.kb, bench.history["today"])])
        engine = CodexEngine(bench.runtime.codex_connection, registry, max_parallel=args.parallel)
        me = profile_block(bench.graph.open(), CHAT)
        built = args.memory.split(",") if args.memory else []

        def notes(question: str) -> str:
            return str(bench.runtime.kb_memory.block(CHAT, question, known=me))

        everything = as_text(bench.history["chats"])
        gate = asyncio.Semaphore(args.parallel)

        async def ask(system: str, question: dict[str, Any], repeat: int) -> None:
            instructions, text = ROLE, message(question, repeat)
            if system in ("none", "given") and not (system == "given" and question["evidence"]):
                instructions += "\nNo earlier chat is available."
            elif system == "given":
                instructions += "\n\n# Earlier chats\n" + as_text(chats[key] for key in question["evidence"])
            elif system == "full":
                instructions += "\n\n# Earlier chats\n" + everything
            else:
                instructions += "\n" + _BB_CHAT_HISTORY
            if system in ("now", "memory"):
                text = me + "\n\n" + text
            if system == "memory":
                instructions += "\n" + BB_MEMORY
                text = notes(question["question"]) + "\n\n" + text
            async with gate:
                started = time.monotonic()
                result = await collect(engine.run(AgentTurn(
                    run_id=f"{system}-{question['id']}-{repeat}", messages=(TurnMessage("user", text),),
                    instructions=instructions,
                    tools=registry.specs() if system in ("search", "now", "memory") else None,
                    model=args.model, effort=args.effort, response_schema=schema(question["kind"]))))
                seconds = time.monotonic() - started
            used = [event for event in result.events if isinstance(event, ToolCall)]
            sql = {event.call_id: str(event.arguments["sql"]) for event in used if "sql" in event.arguments}
            calls = [(sql.get(event.call_id, ""), event.output) for event in result.events
                     if isinstance(event, ToolResult) and not event.is_error]
            line: dict[str, Any] = {
                "system": system, "question": question["id"], "repeat": repeat,
                "fixtures": fingerprint(question),
                "model": args.model, "effort": args.effort, "seconds": round(seconds, 1), "calls": len(sql),
                "sql": list(sql.values()),
                "other_tools": [event.name for event in used if event.call_id not in sql],
                "error": None, "reply": None, "usage": None,
                "recall": recall(question, chats, calls) if system in ("search", "now", "memory") else None}
            if isinstance(result.terminal, Completed):
                usage = result.terminal.usage
                line["usage"] = {"input": usage.input_tokens, "cached": usage.cached_input_tokens,
                                 "output": usage.output_tokens} if usage else {
                                     "input": None, "cached": None, "output": None}
                try:
                    line["reply"] = json.loads(result.text)
                    judge(question, line["reply"], repeat)
                except (ValueError, KeyError, TypeError):
                    line["error"] = "unreadable answer"
            else:
                line["error"] = result.terminal.kind
                print(f"{system} {question['id']}: {result.terminal.message}", flush=True)
            with out.open("a", encoding="utf-8") as file:
                file.write(json.dumps(line, ensure_ascii=False) + "\n")

        jobs = [(system, question, repeat) for repeat in range(args.first, args.first + args.repeats)
                for question in bench.labels["questions"] for system in args.systems.split(",")
                if (system, question["id"], repeat) not in done
                and (not args.groups or question["group"] in args.groups.split(","))]
        started = time.monotonic()
        # The tool reads the tables while a question runs, so one memory at a time.
        for repeat in sorted({job[2] for job in jobs}):
            if "memory" in args.systems:
                load_memory(bench.kb, Path(built[repeat % len(built)]))
            await asyncio.gather(*(ask(*job) for job in jobs if job[2] == repeat))
        print(f"{len(jobs)} answers in {time.monotonic() - started:.0f} s, {out}")
    finally:
        bench.close()


# ---------------------------------------------------------------------------------- memory

TABLES = ("memory_read", "memory_episodes", "memory_facts", "memory_sources", "memory_nights",
          "memory_changes")


def load_memory(kb: Any, path: Path) -> None:
    saved = json.loads(path.read_text(encoding="utf-8"))
    with kb.db.transaction() as connection:
        connection.execute("PRAGMA defer_foreign_keys = ON")
        for table in reversed(TABLES):
            connection.execute(f"DELETE FROM {table}")
        for table in TABLES:
            for row in saved[table]:
                connection.execute(f"INSERT INTO {table}({', '.join(row)}) VALUES "
                                   f"({', '.join('?' * len(row))})", tuple(row.values()))


async def build(args: argparse.Namespace) -> None:
    """Let the product's own reading and nights go through the chats, on their days."""
    from skaz.knowledge.agents.codex import CodexEngine
    from skaz.knowledge.agents.engine import Completed
    from skaz.knowledge.agents.tools import ToolRegistry
    from skaz.knowledge.memory.service import ChatMemory
    from skaz.knowledge.study.agent import StudyAgent

    bench = Bench(args.login)
    used: list[Any] = []

    class Counted(CodexEngine):
        async def run(self, turn: Any) -> Any:
            async for event in super().run(turn):
                if isinstance(event, Completed) and event.usage:
                    used.append(event.usage)
                yield event

        async def require_known(self, _engine: str) -> Any:
            return self

    engine = Counted(bench.runtime.codex_connection, ToolRegistry(bench.kb, []), max_parallel=1)
    clock = [datetime.strptime(bench.history["today"], "%Y-%m-%d %H:%M").astimezone(UTC)]
    engines: Any = lambda: engine  # noqa: E731
    memory = ChatMemory(bench.kb, engines, clock=lambda: clock[0],
                        agent=lambda: StudyAgent("codex", args.model, args.effort))
    library = str(bench.kb.view().library_id)
    today, started, read = clock[0], time.monotonic(), 0
    try:
        if args.start:
            load_memory(bench.kb, Path(args.start))
        while not args.start:
            with bench.kb.db.read() as connection:
                batch = reading_batch(connection, library)
            if not batch:
                break
            # The day after the last chat of the batch.
            clock[0] = min(today, datetime.fromisoformat(batch[-1].asked_at) + timedelta(days=1))
            await memory.read_next(library, clock[0])
            read += len({one.chat_id for one in batch})
            if args.night_after and read >= args.night_after:
                read = 0
                await memory.dream(library, clock[0])
        for _ in range(args.nights):
            clock[0] = today
            await memory.dream(library, today)
        with bench.kb.db.read() as connection:
            saved = {table: [dict(row) for row in connection.execute(f"SELECT * FROM {table}")]
                     for table in TABLES}
        Path(args.out).write_text(json.dumps(saved, ensure_ascii=False, indent=1), encoding="utf-8")
        print(f"{args.out}: {len(saved['memory_episodes'])} episodes, {len(saved['memory_facts'])} facts, "
              f"{len(saved['memory_nights'])} nights, {len(saved['memory_changes'])} changes, "
              f"{len(used)} calls, "
              f"{sum(one.input_tokens or 0 for one in used)} tokens in, "
              f"{sum(one.output_tokens or 0 for one in used)} out, {time.monotonic() - started:.0f} s")
    finally:
        bench.close()


def reading_batch(connection: Any, library: str) -> Any:
    from skaz.knowledge.memory.reading import unread

    return unread(connection, library, "2100-01-01T00:00:00Z")


def facts(args: argparse.Namespace) -> None:
    """Measures 4 and 14: which of the labelled facts are there, by the chat they came from."""
    labels = fixtures()[1]
    for path in args.results:
        saved = json.loads(Path(path).read_text(encoding="utf-8"))
        chats: dict[int, set[str]] = defaultdict(set)
        for row in saved["memory_sources"]:
            chats[row["fact_id"]].add(row["chat_id"].removeprefix("chat-"))
        now = [row for row in saved["memory_facts"]
               if not (row["closed_at"] or row["merged_into"] or row["erased_at"])]
        print(f"\n{path}: {len(now)} of {len(saved['memory_facts'])} facts are true now")
        for name, wanted in (("to keep", labels["facts"]), ("false", labels["not_facts"])):
            for item in wanted:
                found = [row["text"] for row in now if chats[row["id"]] & set(item["evidence"])]
                print(f"  {name}: {item['text']}\n      {' | '.join(found) or '–'}")
        labelled = {key for item in labels["facts"] for key in item["evidence"]}
        print("  not labelled:")
        for row in now:
            if not chats[row["id"]] & labelled:
                print(f"      {row['kind']}: {row['text']} {sorted(chats[row['id']])}")


# -------------------------------------------------------------------------------- deletion

async def deletion() -> list[str]:
    """Measure 7: a deleted chat is nowhere, everything else is untouched. Returns what went wrong."""
    from skaz.knowledge.chats.history_sql import query_history
    from skaz.knowledge.store.database import KNOWLEDGE_DB_NAME

    bench = Bench(None)
    problems: list[str] = []
    try:
        library = bench.kb.view().library_id

        def left() -> tuple[set[str], set[str], set[str]]:
            def read(sql: str) -> set[str]:
                found: set[str] = set()
                while rows := query_history(bench.kb.data_dir / KNOWLEDGE_DB_NAME,
                                            f"{sql} LIMIT 50 OFFSET {len(found)}",
                                            library_id=library, current_chat_id=CHAT)["rows"]:
                    found.update(row[0] for row in rows)
                return found

            texts = read("SELECT question FROM exchanges ORDER BY asked, question")
            me = {rows[-1].text for rows in bench.graph.open().entries.values() if not rows[-1].deleted}
            return read("SELECT chat_id FROM chats ORDER BY chat_id"), texts, me

        chats = {chat["id"]: chat for chat in bench.history["chats"]}
        saved = {entry["chat"]: entry["text"] for entry in bench.labels["me"]}
        # Two chats whose words went into Me, one with a fact, one with a change of an earlier fact.
        for key in (*list(saved)[:2], "c08", "c56"):
            before = left()
            await bench.runtime.kb_chats.delete(f"chat-{key}")
            gone = [old - new for old, new in zip(before, left(), strict=True)]
            wanted = [{f"chat-{key}"}, {asked for asked, _ in chats[key]["turns"]},
                      {saved[key]} if key in saved else set()]
            if gone != wanted:
                problems.append(f"{key}: removed {gone}, should be {wanted}")
    finally:
        await bench.runtime.kb_chats.close()
        bench.close()
    return problems


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__,
                                     formatter_class=argparse.RawDescriptionHelpFormatter)
    commands = parser.add_subparsers(dest="command", required=True)
    runner = commands.add_parser("run")
    runner.add_argument("--login", required=True)
    runner.add_argument("--out", required=True)
    runner.add_argument("--systems", default=",".join(SYSTEMS))
    runner.add_argument("--groups")
    runner.add_argument("--repeats", type=int, default=1)
    runner.add_argument("--first", type=int, default=0, help="the first repeat, to run some side by side")
    runner.add_argument("--parallel", type=int, default=6)
    runner.add_argument("--memory", help="files of build, one for each repeat")
    builder = commands.add_parser("build")
    builder.add_argument("--login", required=True)
    builder.add_argument("--out", required=True)
    builder.add_argument("--night-after", type=int, default=30, help="chats between two nights, 0 for none")
    builder.add_argument("--start", help="go on from this file instead of reading the chats")
    builder.add_argument("--nights", type=int, default=0, help="so many nights more at the end")
    for one in (runner, builder):
        one.add_argument("--model", default="gpt-6-luna")
        one.add_argument("--effort", default="medium")
    checker = commands.add_parser("facts")
    checker.add_argument("results", nargs="+")
    scorer = commands.add_parser("score")
    scorer.add_argument("results", nargs="+")
    scorer.add_argument("--wrong", choices=SYSTEMS)
    commands.add_parser("deletion")
    args = parser.parse_args()
    if args.command == "run":
        asyncio.run(run(args))
    elif args.command == "score":
        score(args)
    elif args.command == "build":
        asyncio.run(build(args))
    elif args.command == "facts":
        facts(args)
    else:
        problems = asyncio.run(deletion())
        print("\n".join(problems) or "7 deletion: 4 of 4 chats left nothing behind, the rest is untouched")
        raise SystemExit(bool(problems))


if __name__ == "__main__":
    main()
