"""Combine verified HotpotQA batches, match trials by question, and reconcile Standard costs."""

from __future__ import annotations

import argparse
import csv
import hashlib
import json
import math
from itertools import combinations
from pathlib import Path

from hotpot_prepare import NAME
from hotpot_score import MODES, csv_value, metrics, score, summarize


def paired(a, b, field):
    wins = sum(a[q][field] and not b[q][field] for q in a)
    losses = sum(b[q][field] and not a[q][field] for q in a)
    n = wins + losses
    exact = 2 * sum(math.comb(n, k) for k in range(min(wins, losses) + 1)) / 2**n
    return {"wins": wins, "losses": losses, "ties": len(a) - n, "mcnemar_p": min(1.0, exact)}


def main(root: Path):
    docs = json.loads((root / "documents.json").read_bytes())
    questions = {q["_id"]: q for q in json.loads((root / "raw" / NAME).read_bytes())}
    samples = json.loads((root / "runs_questions.json").read_bytes())
    ids = [q["qid"] for q in samples]
    rows, pilot, usd = [], [], {}
    for batch in ("pilot", "runs", "extra"):
        check = json.loads((root / f"{batch}_verified.json").read_bytes())
        logs = (root / f"{batch}.jsonl").read_bytes()
        assert check["verified"] and check["trace_sha256"] == hashlib.sha256(logs).hexdigest()
        trials = [json.loads(line) for line in logs.splitlines()]
        assert all(r["tier"] == "default" for r in trials)
        results = [score(r, questions[r["qid"]], docs) for r in trials]
        for item, r in zip(results, trials, strict=True):
            item["sequence"] = " → ".join(c["tool"].removeprefix("skaz_") for c in r["calls"])
            item["queries"] = [c["args"] for c in r["calls"]]
            item["cited_passages"] = [
                [
                    ref,
                    docs[ref.split(":")[0]]["title"],
                    docs[ref.split(":")[0]]["sentences"][int(ref.split(":")[1])],
                ]
                for ref in item["evidence"] or []
                if ref not in item["invalid_refs"]
            ]
        usd[batch] = check["total"]["usd_standard"]
        assert math.isclose(metrics(results)["usd"], usd[batch], abs_tol=1e-8)
        (pilot if batch == "pilot" else rows).extend(results)
    by_mode = {m: {r["qid"]: r for r in rows if r["mode"] == m} for m in MODES}
    assert len(rows) == 700 and len(set(ids)) == 100 and all(set(v) == set(ids) for v in by_mode.values())
    assert len(pilot) == 10 and not set(ids).intersection(r["qid"] for r in pilot)
    result = summarize(rows)
    result["paired"] = {
        f"{a}_vs_{b}": {
            field: paired(by_mode[a], by_mode[b], field)
            for field in ("strict", "joint_em", "both_read", "answer_em")
        }
        for a, b in combinations(MODES, 2)
    }
    result["pilot"] = metrics(pilot)
    result["including_pilot"] = metrics(rows + pilot)
    result["usd_by_batch"] = usd
    for mode, group in by_mode.items():
        stats = result["common"][mode]
        stats["max_calls"] = max(stats["calls_histogram"])
        stats["usd_per_joint_em"] = stats["usd"] / sum(r["joint_em"] for r in group.values())
        stats["usd_no_cache"] = (
            stats["tokens"]["inputTokens"] * 2 + stats["tokens"]["outputTokens"] * 10
        ) / 1e6
        stats["answer_without_both"] = sum(r["answer_em"] and not r["both_cited"] for r in group.values())
    (root / "comparison.json").write_text(
        json.dumps(result, indent=2, allow_nan=False) + "\n", encoding="utf8"
    )
    with (root / "questions.csv").open("w", newline="", encoding="utf-8-sig") as out:
        writer = csv.writer(out)
        writer.writerow(rows[0].keys())
        for q in ids:
            for m in MODES:
                writer.writerow([csv_value(v) for v in by_mode[m][q].values()])
    with (root / "budgets.csv").open("w", newline="", encoding="utf-8-sig") as out:
        writer = csv.writer(out)
        keys = [
            "both_found",
            "both_read",
            "both_cited",
            "strict",
            "answer_em",
            "joint_em",
            "joint_f1",
            "source_precision",
            "source_recall",
            "support_f1",
            "mean_calls",
            "max_calls",
            "p95_calls",
            "mean_tokens",
            "cache_share",
            "p50_seconds",
            "p95_seconds",
            "usd",
            "credits",
            "usd_per_question",
            "usd_per_strict",
            "usd_per_joint_em",
            "usd_no_cache",
        ]
        writer.writerow(["mode", *keys])
        for m in MODES:
            writer.writerow([m, *(round(result["common"][m][k], 8) for k in keys)])
    for k in ["total", "including_pilot"]:
        print(k, {key: result[k][key] for key in ("n", "usd", "credits", "tokens", "calls")})
    for a, b in (("3", "4"), ("4", "5"), ("5", "10"), ("10", "40"), ("40", "auto"), ("10", "auto")):
        print(a, b, result["paired"][f"{a}_vs_{b}"]["strict"])


if __name__ == "__main__":
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument("root", type=Path)
    main(p.parse_args().root)
