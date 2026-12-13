"""Validate the complete paired run and export measurements without page bodies, IDs or model text."""

from __future__ import annotations

import argparse
import json
from collections import Counter
from pathlib import Path
from statistics import median

from freshness_score import price, tokens
from sol import MODEL
from unified_run import CASES


def credits(usage):
    return round((usage["uncached"] * 50 + usage["cached"] * 2.5 + usage["output"] * 250) / 1e6, 7)


def measure(row):
    assert row["model"] == MODEL and row["tier"] in (None, "default")
    assert row["attempted"] == len(row["calls"]) and not row["limited"] and not row["interrupted"]
    usage = tokens(row["usage"])
    counts = Counter()
    events = Counter()
    for call in row["calls"]:
        tool = call["tool"]
        if tool == "skaz_science_search":
            assert row["arm"] in "CD"
            events[call["args"].get("provider", "openalex")] += 1
        elif tool == "skaz_web_search":
            assert row["arm"] in "BD"
            events["browser"] += 1
        elif tool == "skaz_web_read":
            assert row["arm"] != "A"
            mode = call["args"].get("mode", "html" if row["arm"] == "C" else "browser")
            events[f"read_{mode}"] += 1
        else:
            events["local"] += 1
        if call["error"] or call.get("status") in ("error", "denied", "cancelled"):
            counts["tool_errors"] += 1
    slots = row["slots"]
    for slot in slots:
        counts.update({key: int(slot[key]) for key in ("correct", "cited", "resolved", "supported")})
    if slots:
        for fact, slot in zip(json.loads(row["answer"])["facts"], slots, strict=True):
            if slot["supported"] and fact["cite"].startswith("⟦w:"):
                counts["web_supported"] += 1
        if CASES[row["question"]][-1] is None:
            counts["missing_abstained"] = int(slots[-1]["abstain"])
    return {
        "arm": row["arm"],
        "question": row["question"],
        "seconds": row["seconds"],
        "browser_tool_ms": round(
            sum(
                c["ms"]
                for c in row["calls"]
                if c["tool"].startswith("skaz_web") and row["arm"] in "BD" and c["args"].get("mode") != "html"
            ),
            1,
        ),
        "calls": row["attempted"],
        "tools": dict(events),
        "counts": dict(counts),
        "complete": row["complete"],
        **usage,
        "usd": price(usage),
        "credits": credits(usage),
    }


def report(rows):
    keys = {(r["arm"], r["question"]) for r in rows}
    assert len(keys) == len(rows) and keys == {(arm, q) for arm in "ABCD" for q in CASES}
    assert len({r["corpus"] for r in rows}) == 1
    results = [measure(row) for row in rows]
    summary = {}
    for arm in "ABCD":
        subset = [row for row in results if row["arm"] == arm]
        usage = {k: sum(r[k] for r in subset) for k in ("uncached", "cached", "output")}
        counts, events = Counter(), Counter()
        for row in subset:
            counts.update(row["counts"])
            events.update(row["tools"])
        summary[arm] = {
            "complete": sum(r["complete"] for r in subset),
            **counts,
            "seconds_median": median(r["seconds"] for r in subset),
            "calls": sum(r["calls"] for r in subset),
            "tools": dict(events),
            **usage,
            "usd": price(usage),
            "credits": credits(usage),
        }
    return {"model": MODEL, "corpus_sha256": rows[0]["corpus"], "summary": summary, "trials": results}


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("logs", type=Path)
    parser.add_argument("out", type=Path)
    parser.add_argument("--control", type=Path, help="Separate log for the single post-change check.")
    args = parser.parse_args()
    data = report([json.loads(line) for line in args.logs.read_text("utf-8").splitlines()])
    if args.control:
        control = json.loads(args.control.read_text("utf-8"))
        assert control["arm"] == "D" and control["question"] == "external"
        assert control["corpus"] == data["corpus_sha256"]
        data["post_change_control"] = measure(control)
    args.out.write_text(json.dumps(data, indent=2) + "\n", encoding="utf-8")
    print(json.dumps(data["summary"], indent=2))
