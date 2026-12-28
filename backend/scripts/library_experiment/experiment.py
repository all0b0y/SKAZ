"""Run paired, resumable retrieval trials. The model sees just one question and bounded tool results."""

from __future__ import annotations

import argparse
import asyncio
import json
import shutil
import subprocess
import tempfile
import time
from collections import defaultdict
from contextlib import closing
from pathlib import Path

from prepare import order
from skaz_index import SearchIndex
from sol import Sol

from skaz.gateways.codex_session import dynamic_tool

MODES = {
    "search": ["search", "read"],
    "grep": ["grep", "read"],
    "both": ["search", "grep", "read"],
    "related": ["search", "grep", "read", "neighbors"],
}
DESCRIPTIONS = {
    "search": (
        "query",
        "Полнотекстовый поиск SKAZ по словам с учётом русских окончаний. "
        "Все значимые слова должны встретиться. До 8 результатов с лучшими в начале.",
    ),
    "grep": (
        "pattern",
        "Поиск по тексту через ripgrep. Регулярное выражение без учёта регистра, "
        "без lookaround. Первые 8 совпавших абзацев в фиксированном порядке, без ранжирования.",
    ),
    "read": ("id", "Прочитать целиком найденный абзац по его ID."),
    "neighbors": ("id", "Найти до 8 других абзацев той же статьи по ID найденного абзаца."),
}
PROMPT = (
    "Найди один абзац, который прямо подтверждает ответ на вопрос. Выбирай только из показанных ID. "
    "Если нужно, уточняй или сокращай запрос. Можно искать по предполагаемому ответу. "
    "До 5 вызовов, можно закончить раньше. Ответ — только число (ID абзаца) либо NONE. Вопрос:\n"
)


def definitions(mode):
    tools = []
    for key in MODES[mode]:
        field, description = DESCRIPTIONS[key]
        tools.append(
            dynamic_tool(
                "skaz_" + key,
                description,
                {
                    "type": "object",
                    "properties": {field: {"type": "string"}},
                    "required": [field],
                    "additionalProperties": False,
                },
            )
        )
    return tools


class Corpus:
    def __init__(self, root: Path, *, plain: bool = False):
        self.root = root
        self.rg = shutil.which("rg")
        if not self.rg:
            raise RuntimeError("ripgrep not found")
        rows = json.loads((root / "raw/RuBQ_2.0_paragraphs.json").read_bytes())
        rows.sort(key=lambda p: order("paragraphs", p["uid"]))
        self.docs = {p["uid"]: p["text"] for p in rows}
        self.ids = list(self.docs)
        self.pages = {p["uid"]: p["ru_wiki_pageid"] for p in rows}
        self.groups = defaultdict(list)
        # Keep identifiers out of the text searched by rg, including numeric queries.
        self.lines = root / ("plain.txt" if plain else "passages.txt")
        for uid in self.docs:
            self.groups[self.pages[uid]].append(uid)
        if not self.lines.is_file():
            with tempfile.TemporaryDirectory(dir=root) as staging:
                path = Path(staging) / self.lines.name
                with path.open("w", encoding="utf8", newline="\n") as f:
                    for text in self.docs.values():
                        if plain:
                            text = text.replace("\u0301", "")
                        f.write(text.replace("\r", " ").replace("\n", " ") + "\n")
                path.replace(self.lines)

    def grep(self, pattern: str, lines: Path | None = None):
        p = subprocess.run(
            [
                self.rg,
                "--no-config",
                "-i",
                "--json",
                "-m",
                "8",
                "--regex-size-limit",
                "2M",
                "-e",
                pattern,
                str(lines or self.lines),
            ],
            capture_output=True,
            timeout=5,
            check=False,
            stdin=subprocess.DEVNULL,
        )
        if p.returncode == 1:
            return []
        if p.returncode:
            raise ValueError("Некорректное либо слишком сложное регулярное выражение")
        out = []
        for raw in p.stdout.splitlines():
            event = json.loads(raw)
            if event["type"] == "match":
                data = event["data"]
                uid = self.ids[data["line_number"] - 1]
                line = data["lines"]["text"]
                match = data["submatches"][0]
                start = len(line.encode()[: match["start"]].decode())
                left = max(0, min(start - 85, len(line) - 220))
                out.append((uid, line[left : left + 220].strip()))
        return out


class Trial:
    def __init__(self, corpus, index, mode):
        self.corpus, self.index, self.mode = corpus, index, mode
        self.calls = []
        self.seen = set()

    def handle(self, name, args):
        op = name.removeprefix("skaz_")
        if op not in MODES[self.mode] or len(self.calls) >= 5:
            return "Вызов недоступен"
        started = time.perf_counter()
        error = None
        rows = []
        try:
            field = DESCRIPTIONS[op][0]
            value = args.get(field)
            if not isinstance(value, str) or not value.strip() or len(value) > 300 or "\0" in value:
                raise ValueError("Передай непустую строку до 300 символов")
            if op == "search":
                rows = [(int(h["id"]), h["snippet"][:220]) for h in self.index.search(value, 8)]
            elif op == "grep":
                rows = self.corpus.grep(value)
            else:
                if not value.isdecimal() or int(value) not in self.seen:
                    raise ValueError("Нужен ID из предыдущих результатов")
                uid = int(value)
                if op == "read":
                    rows = [(uid, self.corpus.docs[uid])]
                else:
                    page = self.corpus.pages[uid]
                    rows = [
                        (x, self.corpus.docs[x][:220]) for x in self.corpus.groups[page] if x not in self.seen
                    ][:8]
        except (ValueError, subprocess.TimeoutExpired) as e:
            error = str(e) if isinstance(e, ValueError) else "Таймаут"
        ids = [i for i, _ in rows]
        self.seen.update(ids)
        self.calls.append(
            {
                "tool": name,
                "args": args,
                "ids": ids,
                "error": error,
                "ms": round(1000 * (time.perf_counter() - started), 2),
            }
        )
        return json.dumps(
            {
                "calls_left": 5 - len(self.calls),
                "error": error,
                "results": [{"id": str(i), "text": t} for i, t in rows],
            },
            ensure_ascii=False,
        )


async def run(args):
    root = args.root.resolve()
    if not (root / "manifest.json").exists():
        raise RuntimeError("Run prepare.py first")
    tasks = [json.loads(s) for s in (root / f"{args.split}.jsonl").read_text("utf8").splitlines()]
    if not 1 <= args.count <= len(tasks) or len(set(args.modes)) != len(args.modes):
        raise ValueError("Use distinct modes and a positive count no larger than the labelled split")
    if args.plain and args.modes != ["grep"]:
        raise ValueError("--plain requires --modes grep")
    prefix = args.split + ("_plain" if args.plain else "")
    target = root / f"{prefix}_runs.jsonl"
    done = set()
    if target.exists():
        for s in target.read_text("utf8").splitlines():
            r = json.loads(s)
            key = (r["uid"], r["mode"])
            if key in done:
                raise ValueError(f"Duplicate trace {key}")
            done.add(key)
    pending = asyncio.Queue()
    for q in tasks[: args.count]:
        for m in sorted(args.modes, key=lambda k: order(k, q["uid"])):
            if (q["uid"], m) not in done:
                pending.put_nowait((q, m))
    total = pending.qsize()
    print(f"{args.split} pending={total}", flush=True)
    if not total:
        return
    corpus = Corpus(root, plain=args.plain)
    stop = asyncio.Event()
    with closing(SearchIndex(root)) as index, target.open("a", encoding="utf8") as log:

        async def worker(w):
            async with Sol(root / "empty") as model:
                limits = await model.check()
                print(w, limits, flush=True)
                completed = 0
                while not pending.empty() and not stop.is_set():
                    if max(limits["usedPercent"].values(), default=0) >= 45:
                        stop.set()
                        print("Subscription reserve reached", flush=True)
                        break
                    q, m = pending.get_nowait()
                    trial = Trial(corpus, index, m)
                    start = time.perf_counter()
                    try:
                        result = await model.ask(PROMPT + q["question"], definitions(m), trial.handle)
                    except (TimeoutError, RuntimeError) as exc:
                        print("Unfinished", q["uid"], m, type(exc).__name__, str(exc)[:100], flush=True)
                        break
                    record = {
                        "uid": q["uid"],
                        "mode": m,
                        **result,
                        "calls": trial.calls,
                        "seconds": round(time.perf_counter() - start, 2),
                    }
                    print(json.dumps(record, ensure_ascii=False), file=log, flush=True)
                    done.add((q["uid"], m))
                    print(
                        q["uid"],
                        m,
                        result["answer"][:15],
                        len(trial.calls),
                        result["usage"].get("totalTokens"),
                        record["seconds"],
                        flush=True,
                    )
                    completed += 1
                    if completed % 8 == 0:
                        limits = await model.check()
                        print(w, limits, flush=True)

        async with asyncio.TaskGroup() as group:
            for i in range(min(args.workers, total)):
                group.create_task(worker(i))
    missing = sum((q["uid"], m) not in done for q in tasks[: args.count] for m in args.modes)
    if missing:
        raise SystemExit(f"{missing} pending trials. Re-run to resume this batch.")


if __name__ == "__main__":
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument("root", type=Path)
    p.add_argument("split", choices=["dev", "test"])
    p.add_argument("--count", type=int, required=True)
    p.add_argument("--workers", type=int, choices=range(1, 7), default=2)
    p.add_argument("--modes", choices=list(MODES), nargs="+", default=list(MODES))
    p.add_argument("--plain", action="store_true", help="Remove U+0301 only in the grep search copy")
    asyncio.run(run(p.parse_args()))
