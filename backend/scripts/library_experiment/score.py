"""Score completed RuBQ tool traces offline. Usage: python score.py DATA_ROOT {dev,test}."""

from __future__ import annotations

import argparse
import csv
import json
import math
import statistics
from collections import Counter, defaultdict
from itertools import combinations
from pathlib import Path

MODES = ("search", "grep", "both", "related")
TOKENS = ("totalTokens", "inputTokens", "cachedInputTokens", "outputTokens", "reasoningOutputTokens")


def ratio(n: float, d: int) -> float | None:
    return round(n / d, 6) if d else None


def score(run: dict, question: dict, pages: dict[int, int], copies: dict[int, set[int]]) -> dict:
    """A hit means shown to the model. A correct citation additionally requires selecting that ID."""
    gold = set(question["paragraphs_uids"]["with_answer"])
    calls = run["calls"]
    if not gold or len(calls) > 5:
        raise ValueError(f"Unlabelled question or over-budget trace: {run['uid']}")
    seen = set()
    first_hit = None
    for step, call in enumerate(calls, 1):
        if not call.get("error"):
            seen.update(map(int, call["ids"]))
            if first_hit is None and seen & gold:
                first_hit = step
    signatures = [(c["tool"], json.dumps(c["args"], sort_keys=True)) for c in calls]
    outcomes = {(sig, tuple(c["ids"]), c.get("error")) for sig, c in zip(signatures, calls, strict=True)}
    answer = str(run["answer"]).strip()
    chosen = int(answer) if answer.isascii() and answer.isdecimal() and len(answer) <= 10 else None
    valid = chosen in seen and chosen in pages
    article_ids = {pages[i] for i in gold}
    equivalent = gold.union(*(copies[i] for i in gold if i in copies))
    return {
        "uid": run["uid"],
        "mode": run["mode"],
        "model": run["model"],
        "question": question["question_text"],
        "gold": sorted(gold),
        "answer": answer,
        "none": answer == "NONE",
        "invalid": answer != "NONE" and not valid,
        "correct": valid and chosen in gold,
        "correct_article": valid and pages[chosen] in article_ids,
        "correct_or_exact_copy": valid and chosen in equivalent,
        "hit_or_exact_copy": bool(seen & equivalent),
        "article_seen": any(pages.get(i) in article_ids for i in seen),
        "first_hit": first_hit,
        "first_empty": bool(calls and not calls[0]["ids"] and not calls[0].get("error")),
        "calls": len(calls),
        "duplicates": len(calls) - len(set(signatures)),
        "redundant": len(calls) - len(outcomes),
        "tools": [c["tool"] for c in calls],
        "errors": [str(c["error"]) for c in calls if c.get("error")],
        "args_by_call": [c["args"] for c in calls],
        "ids_by_call": [c["ids"] for c in calls],
        "seconds": run["seconds"],
        "tool_ms": round(sum(c["ms"] for c in calls), 3),
        **{key: (run.get("usage") or {}).get(key) for key in TOKENS},
    }


def metrics(rows: list[dict]) -> dict:
    if not rows:
        return {"n": 0}
    n = len(rows)
    times = sorted(r["seconds"] for r in rows)
    empty = [r for r in rows if r["first_empty"]]
    keys = (
        "calls",
        "duplicates",
        "redundant",
        "none",
        "invalid",
        "correct",
        "correct_article",
        "article_seen",
        "correct_or_exact_copy",
        "hit_or_exact_copy",
    )
    counts = {key: sum(r[key] for r in rows) for key in keys}
    correct, calls = counts["correct"], counts["calls"]
    tokens = {
        key: sum(r[key] for r in rows) if all(r[key] is not None for r in rows) else None for key in TOKENS
    }
    total = tokens["totalTokens"]
    hits = {k: sum(r["first_hit"] is not None and r["first_hit"] <= k for r in rows) for k in (1, 3, 5)}
    errors = Counter(error for r in rows for error in r["errors"])
    return {
        "n": n,
        **counts,
        **{f"success_at_{k}": ratio(v, n) for k, v in hits.items()},
        "first_empty": len(empty),
        "recovery_rate": ratio(sum(r["first_hit"] is not None for r in empty), len(empty)),
        "correct_after_empty_rate": ratio(sum(r["correct"] for r in empty), len(empty)),
        "none_rate": ratio(counts["none"], n),
        "invalid_rate": ratio(counts["invalid"], n),
        "correct_rate": ratio(correct, n),
        "citation_precision": ratio(correct, n - counts["none"]),
        "correct_or_exact_copy_rate": ratio(counts["correct_or_exact_copy"], n),
        "success_or_exact_copy_at_5": ratio(counts["hit_or_exact_copy"], n),
        "correct_given_hit": ratio(correct, hits[5]),
        "correct_article_rate": ratio(counts["correct_article"], n),
        "article_seen_rate": ratio(counts["article_seen"], n),
        "mean_calls": ratio(calls, n),
        "duplicate_rate": ratio(counts["duplicates"], calls),
        "redundant_rate": ratio(counts["redundant"], calls),
        "tools": dict(Counter(tool for r in rows for tool in r["tools"])),
        "errors": dict(errors),
        "error_rate": ratio(errors.total(), calls),
        "tokens": tokens,
        "missing_usage": sum(r["totalTokens"] is None for r in rows),
        "mean_tokens": ratio(total, n) if total is not None else None,
        "tokens_per_correct": ratio(total, correct) if total is not None else None,
        "p50_seconds": round(statistics.median(times), 4),
        "p95_seconds": round(times[math.ceil(n * 0.95) - 1], 4),
        "mean_tool_ms_per_run": ratio(sum(r["tool_ms"] for r in rows), n),
    }


def paired(a: dict, b: dict, ids: set[int]) -> dict:
    """Two-sided exact McNemar test on discordant correct citation outcomes, unadjusted."""
    wins = sum(a[i]["correct"] and not b[i]["correct"] for i in ids)
    losses = sum(b[i]["correct"] and not a[i]["correct"] for i in ids)
    d = wins + losses
    p = min(1.0, 2 * sum(math.comb(d, k) for k in range(min(wins, losses) + 1)) / (1 << d))
    return {
        "n": len(ids),
        "wins": wins,
        "losses": losses,
        "ties": len(ids) - d,
        "mcnemar_exact_p": p if ids else None,
    }


def summarize(rows: dict[str, dict[int, dict]]) -> tuple[dict, set[int]]:
    modes = [m for m in MODES if rows[m]]
    common = set.intersection(*(set(rows[m]) for m in modes)) if modes else set()
    pairs = list(combinations(modes, 2))
    return {
        "missing_modes": [m for m in MODES if not rows[m]],
        "models": dict(Counter(r["model"] for mode in modes for r in rows[mode].values())),
        "all": {m: metrics(list(rows[m].values())) for m in modes},
        "common_n": len(common),
        "common": {m: metrics([rows[m][i] for i in sorted(common)]) for m in modes},
        "pairs_common": {f"{a}_vs_{b}": paired(rows[a], rows[b], common) for a, b in pairs},
        "pairs_available": {
            f"{a}_vs_{b}": paired(rows[a], rows[b], rows[a].keys() & rows[b].keys()) for a, b in pairs
        },
    }, common


def main(root: Path, split: str, *, plain: bool = False) -> None:
    def read(key: str) -> list[dict]:
        return json.loads((root / "raw" / f"RuBQ_2.0_{key}.json").read_bytes())

    pages: dict[int, int] = {}
    groups: dict[str, set[int]] = defaultdict(set)
    for p in read("paragraphs"):
        pages[p["uid"]] = p["ru_wiki_pageid"]
        groups[p["text"]].add(p["uid"])
    copies = {i: ids for ids in groups.values() if len(ids) > 1 for i in ids}
    questions = {q["uid"]: q for q in read(split)}
    rows: dict[str, dict[int, dict]] = {m: {} for m in MODES}
    prefix = split + ("_plain" if plain else "")
    with (root / f"{prefix}_runs.jsonl").open(encoding="utf-8-sig") as file:
        for line in file:
            if not line.strip():
                continue
            run = json.loads(line)
            uid, mode = run["uid"], run["mode"]
            if uid in rows[mode]:
                raise ValueError(f"Duplicate trace: {mode} {uid}")
            rows[mode][uid] = score(run, questions[uid], pages, copies)
    summary, common = summarize(rows)
    if plain:
        comparisons = {}
        controls = {m: {} for m in MODES}
        for line in (root / f"{split}_runs.jsonl").read_text("utf8").splitlines():
            run = json.loads(line)
            uid = run["uid"]
            controls[run["mode"]][uid] = score(run, questions[uid], pages, copies)
        for m, refs in controls.items():
            shared = common.intersection(refs)
            comparisons[m] = paired(rows["grep"], refs, shared)
        summary["plain_vs_original"] = comparisons
    report = json.dumps(
        {"split": split, "plain": plain, "unique_texts": len(groups), **summary}, indent=2, allow_nan=False
    )
    (root / f"{prefix}_summary.json").write_text(report + "\n", encoding="utf8")
    with (root / f"{prefix}_questions.csv").open("w", encoding="utf-8-sig", newline="") as file:
        writer = csv.writer(file)
        for m in MODES:
            for uid, row in sorted(rows[m].items()):
                if not file.tell():
                    writer.writerow(["common", *row])
                writer.writerow([uid in common, *(csv_value(v) for v in row.values())])
    print(report)


def csv_value(value: object) -> object:
    if isinstance(value, list):
        return json.dumps(value, ensure_ascii=False)
    if isinstance(value, str) and value.lstrip().startswith(("=", "+", "-", "@")):
        return "'" + value
    return value


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("data_root", type=Path)
    parser.add_argument("split", choices=("dev", "test"))
    parser.add_argument("--plain", action="store_true")
    args = parser.parse_args()
    main(args.data_root, args.split, plain=args.plain)
