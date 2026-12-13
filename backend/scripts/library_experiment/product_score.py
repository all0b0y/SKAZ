"""Offline paired evaluation of the SKAZ registry. No generation, external judge or user data."""

from __future__ import annotations

import argparse
import csv
import json
import math
import random
import statistics
from collections import Counter
from pathlib import Path

from hotpot_score import CREDITS_PER_USD, RATES, TOKENS, score
from product_reviews import normalize

READ = {"skaz_read_material", "skaz_get_fragment"}
VERSIONS = ("before", "titles", "after")
LUNA_RATES = {"input": 2.5, "cached": 0.25, "output": 12.5}


def read(path):
    return json.loads(path.read_bytes())


def measure(run, q, docs, *, model="gpt-6.2-sol"):
    calls = run["calls"]
    found = {i for c in calls if not c["error"] and c["tool"] not in READ for i in c["ids"]}
    opened = {i for c in calls if not c["error"] and c["tool"] in READ for i in c["ids"]}
    refs = {r.rpartition(":")[0] for r in run["refs"]}
    assert refs <= opened
    assert run["model"] == model and run["tier"] == "default"
    rates = {"gpt-6.2-sol": RATES, "gpt-6-luna": LUNA_RATES}[model]
    usage = run["usage"]
    assert usage["totalTokens"] == usage["inputTokens"] + usage["outputTokens"]
    assert 0 <= usage["cachedInputTokens"] <= usage["inputTokens"]
    tokens = {k: usage[k] for k in TOKENS}
    credits = (
        (usage["inputTokens"] - usage["cachedInputTokens"]) * rates["input"]
        + usage["cachedInputTokens"] * rates["cached"]
        + usage["outputTokens"] * rates["output"]
    ) / 1e6
    row = dict(
        qid=run["qid"],
        mode=run["mode"],
        invalid=run["invalid"],
        malformed=run["malformed"],
        calls=len(calls),
        grep=sum(c["tool"] == "skaz_grep" for c in calls),
        errors=sum(bool(c["error"]) for c in calls),
        duplicates=len(calls) - len({(c["tool"], json.dumps(c["args"], sort_keys=True)) for c in calls}),
        at_limit=len(calls) == 100,
        seconds=run["seconds"],
        tool_ms=sum(c["ms"] for c in calls),
        found_count=len(found),
        read_count=len(opened),
        cited_count=len(refs),
        citations=len(run["refs"]),
        credits=credits,
        usd=credits / CREDITS_PER_USD,
        **tokens,
    )
    if docs is None:
        gold = set(map(str, q["paragraphs_uids"]["with_answer"]))
        answer = normalize(run["span"])
        row.update(
            found=bool(found & gold),
            opened=bool(opened & gold),
            cited=bool(refs & gold),
            first_cited=bool(run["refs"] and run["refs"][0].split(":")[0] in gold),
            source_precision=len(refs & gold) / max(1, len(refs) + run["invalid"]),
            em=bool(answer and answer == normalize(q["answer_text"])),
        )
        row["success"] = row["cited"]
    else:
        # Preserve the old HotpotQA scorer, but only after checking native SKAZ quotes.
        compatible = dict(
            run,
            mode="auto",
            calls=[dict(c, tool="skaz_read") if c["tool"] in READ else c for c in calls],
            answer=json.dumps(
                {"answer": run["span"], "evidence": run["refs"] + ["invalid"] * run["invalid"]}
            ),
        )
        s = score(compatible, q, docs)
        titles = {t for t, _ in q["supporting_facts"]}
        row.update(
            found=titles <= {docs[i]["title"] for i in found},
            opened=s["both_read"],
            cited=s["both_cited"],
            source_precision=s["source_precision"],
            em=s["answer_em"],
            success=s["strict"],
            answer_f1=s["answer_f1"],
            joint_em=s["joint_em"],
            joint_f1=s["joint_f1"],
            type=q["type"],
        )
    row["em_with_source"] = row["em"] and row["cited"]
    row["stage"] = next((key for key in ("found", "opened", "cited", "em") if not row[key]), "ok")
    return row


def summary(rows):
    n = len(rows)
    average = (
        "calls",
        "seconds",
        "tool_ms",
        "found_count",
        "read_count",
        "cited_count",
        "source_precision",
        "answer_f1",
        "joint_f1",
    )
    sums = (
        "found",
        "opened",
        "cited",
        "em",
        "first_cited",
        "success",
        "em_with_source",
        "joint_em",
        "duplicates",
        "errors",
        "grep",
        "credits",
        "usd",
        "invalid",
        "malformed",
        "at_limit",
        "citations",
        *TOKENS,
    )
    d = {k: sum(r[k] for r in rows) for k in sums if k in rows[0]}
    d.update({k: statistics.mean(r[k] for r in rows) for k in average if k in rows[0]})
    d.update(
        n=n,
        usd_per_question=d["usd"] / n,
        usd_per_success=d["usd"] / d["success"] if d["success"] else None,
        median_s=statistics.median(r["seconds"] for r in rows),
        p95_s=sorted(r["seconds"] for r in rows)[math.ceil(0.95 * n) - 1],
        grep_questions=sum(r["grep"] > 0 for r in rows),
        max_calls=max(r["calls"] for r in rows),
        stages=dict(Counter(r["stage"] for r in rows)),
    )
    if "type" in rows[0]:
        d["success_by_type"] = dict(Counter(r["type"] for r in rows if r["success"]))
    return d


def compare(rows, other):
    a = {r["qid"]: r for r in rows}
    b = {r["qid"]: r for r in other}
    assert a.keys() == b.keys() and len(a) == len(rows) == len(other)
    rng = random.Random(621)
    change = {}
    for metric in ["success", "usd", "calls", "em_with_source"]:
        delta = [b[k][metric] - a[k][metric] for k in sorted(a)]
        n = len(delta)
        samples = sorted(sum(rng.choices(delta, k=n)) / n for _ in range(10000))
        change[metric] = {
            "mean": sum(delta) / n,
            "bootstrap_95": [samples[249], samples[9749]],
            "up": sum(x > 0 for x in delta),
            "down": sum(x < 0 for x in delta),
        }
    return change


def main(root, out, control):
    work = root / "product-search"
    docs = read(root / "hotpot/documents.json")
    questions = {
        "hotpot": {q["_id"]: q for q in read(root / "hotpot/raw/hotpot_dev_distractor_v1.json")},
        "rubq": {str(q["uid"]): q for q in read(root / "rubq/raw/RuBQ_2.0_test.json")},
    }
    out.mkdir(parents=True, exist_ok=True)
    report = {}
    for dataset, source in questions.items():
        for suffix in ("", "_control") if control else ("",):
            name = dataset + suffix
            results = {}
            for mode in ("before", "after") if suffix else VERSIONS:
                traces = [
                    json.loads(s)
                    for s in (work / f"{dataset}_{mode}{suffix}.jsonl").read_bytes().splitlines()
                ]
                assert len(traces) == (30 if suffix else 100)
                assert all(t["mode"] == mode for t in traces)
                rows = [measure(t, source[t["qid"]], docs if dataset == "hotpot" else None) for t in traces]
                results[mode] = sorted(rows, key=lambda r: r["qid"])
                stats = summary(rows)
                print(
                    name,
                    mode,
                    *(
                        f"{k}={stats[k]:.4g}"
                        for k in (
                            "found",
                            "opened",
                            "cited",
                            "em",
                            "em_with_source",
                            "success",
                            "calls",
                            "usd",
                            "grep_questions",
                        )
                    ),
                )
            report[name] = {k: summary(v) for k, v in results.items()}
            report[name]["paired"] = {
                k: compare(results["before"], results[k]) for k in results if k != "before"
            }
            with (out / (name + ".csv")).open("w", encoding="utf8", newline="") as stream:
                writer = csv.DictWriter(stream, fieldnames=list(results["before"][0]), lineterminator="\n")
                writer.writeheader()
                for rows in results.values():
                    writer.writerows(rows)
            if suffix and (path := work / f"{dataset}_after_gpt-6-luna.jsonl").exists():
                luna = [json.loads(s) for s in path.read_bytes().splitlines()]
                keys = {r["qid"] for r in luna}
                sol = [r for r in results["after"] if r["qid"] in keys]
                assert len(keys) == len(luna) == len(sol) == 10
                sample = [
                    measure(t, source[t["qid"]], docs if dataset == "hotpot" else None, model="gpt-6-luna")
                    for t in luna
                ]
                report[name]["compatibility"] = {"sol": summary(sol), "luna": summary(sample)}
    (out / "summary.json").write_text(
        json.dumps(report, indent=2, ensure_ascii=False) + "\n", encoding="utf8"
    )
    if (work / "reviews_summary.json").exists():
        data = read(work / "reviews_summary.json")
        reduced = {
            mode: {
                k: {f: v for f, v in row.items() if f not in ("details", "other_cited")}
                for k, row in group.items()
            }
            for mode, group in data.items()
        }
        (out / "reviews.json").write_text(
            json.dumps(reduced, indent=2, ensure_ascii=False) + "\n", encoding="utf8"
        )


if __name__ == "__main__":
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument("root", type=Path)
    p.add_argument("out", type=Path)
    p.add_argument("--control", action="store_true")
    args = p.parse_args()
    main(args.root, args.out, args.control)
