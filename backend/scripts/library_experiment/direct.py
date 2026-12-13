"""Evaluate the full, unmodified RuBQ question in SKAZ and in fixed-string ripgrep."""

from __future__ import annotations

import argparse
import json
import math
import statistics
import subprocess
import time
from contextlib import closing
from pathlib import Path

from prepare import order, read
from skaz_index import SearchIndex

SPLITS = ("dev", "test")


def resume(path: Path) -> dict[tuple[str, int], dict]:
    """Keep completed calls, dropping only an interrupted last write."""
    rows: dict[tuple[str, int], dict] = {}
    if not path.exists():
        return rows
    with path.open("r+b") as file:
        while line := file.readline():
            if not line.endswith(b"\n"):
                file.truncate(file.tell() - len(line))
                break
            row = json.loads(line)
            key = row["split"], row["uid"]
            if key in rows:
                raise ValueError(f"Duplicate result {key} in {path}")
            rows[key] = row
    return rows


def run_skaz(root: Path, questions: dict[str, list[dict]]) -> dict[tuple[str, int], dict]:
    path = root / "direct.jsonl"
    rows = resume(path)
    with closing(SearchIndex(root)) as index, path.open("a", encoding="utf8") as out:
        for split, items in questions.items():
            for q in items:
                key = split, q["uid"]
                if key in rows:
                    continue
                start = time.perf_counter_ns()
                hits = index.search(q["question_text"], limit=8)
                ms = (time.perf_counter_ns() - start) / 1e6
                ids = [int(hit["id"]) for hit in hits]
                row = {"split": split, "uid": q["uid"], "ids": ids, "ms": ms}
                print(json.dumps(row), file=out, flush=True)
                rows[key] = row
                if len(rows) % 100 == 0:
                    print(f"{len(rows)} questions completed", flush=True)
    return rows


def run_literal(root: Path, questions: dict[str, list[dict]]) -> dict:
    """One fixed-string batch. The batch duration is not a per-question latency."""
    patterns = {q["question_text"]: [] for items in questions.values() for q in items}
    if any(not p or "\n" in p or "\r" in p for p in patterns):
        raise ValueError("Every question must be one nonempty line")
    command = ["rg", "--no-config", "--no-filename", "--no-line-number", "-i", "-F", "-f", "-", "--"]
    start = time.perf_counter_ns()
    result = subprocess.run(
        [*command, str(root / "text.txt")],
        input=("\n".join(patterns) + "\n").encode(),
        stdout=subprocess.PIPE,
    )
    ms = (time.perf_counter_ns() - start) / 1e6
    if result.returncode not in (0, 1):
        result.check_returncode()
    for line in result.stdout.decode().split("\n"):
        if line:
            uid, text = line.split("\t", 1)
            folded = text.casefold()
            for question, ids in patterns.items():
                if question.casefold() in folded and len(ids) < 8:
                    ids.append(int(uid))
    summary = {"batch_ms": ms, "unique_patterns": len(patterns)}
    for split, items in questions.items():
        summary[split] = metrics(items, [patterns[q["question_text"]] for q in items])
    return summary


def metrics(questions: list[dict], rankings: list[list[int]]) -> dict:
    """Macro-average each metric over questions. Empty lists score zero."""
    values: list[dict] = []
    for q, ids in zip(questions, rankings, strict=True):
        gold = set(q["paragraphs_uids"]["with_answer"])
        rank = next((k for k, uid in enumerate(ids[:8], 1) if uid in gold), 0)
        top = ids[:3]
        tp = len(gold.intersection(top))
        values.append(
            {
                "success_at_1": int(rank == 1),
                "success_at_3": int(0 < rank <= 3),
                "success_at_8": int(rank > 0),
                "precision_up_to_3": tp / len(top) if top else 0.0,
                "recall_up_to_3": tp / len(gold),
                "f1_up_to_3": 2 * tp / (len(top) + len(gold)),
                "mrr_at_8": 1 / rank if rank else 0.0,
            }
        )
    return {
        "n": len(values),
        "empty": sum(not ids for ids in rankings),
        **{key: round(statistics.fmean(row[key] for row in values), 6) for key in values[0]},
    }


def main(root: Path) -> None:
    questions = {
        split: sorted(
            (q for q in read(root, split) if q["paragraphs_uids"]["with_answer"]),
            key=lambda q: order(split, q["uid"]),
        )
        for split in SPLITS
    }
    rows = run_skaz(root, questions)
    summary = {}
    for split, items in questions.items():
        results = [rows[split, q["uid"]] for q in items]
        times = sorted(r["ms"] for r in results)
        summary[split] = {
            **metrics(items, [r["ids"] for r in results]),
            "p50_ms": round(statistics.median(times), 4),
            "p95_ms": round(times[math.ceil(0.95 * len(times)) - 1], 4),
        }
    summary["literal_rg"] = run_literal(root, questions)
    report = json.dumps(summary, indent=2)
    (root / "direct_summary.json").write_text(report + "\n", encoding="utf8")
    print(report)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("data_root", type=Path)
    main(parser.parse_args().data_root.resolve())
