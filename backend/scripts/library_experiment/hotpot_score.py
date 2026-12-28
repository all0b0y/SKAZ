"""Offline HotpotQA evaluation. Run: python hotpot_score.py DATA_ROOT [--file pilot].

Scoring conventions: https://github.com/hotpotqa/hotpot/blob/master/hotpot_evaluate_v1.py
Only successful skaz_read calls authorize citations. Invalid citations are false positives.
Cost estimates use the specified Standard rates, with cache hits removed from input first.
"""

from __future__ import annotations

import argparse
import csv
import json
import math
import re
import statistics
import string
from collections import Counter
from pathlib import Path

MODES = ("3", "4", "5", "10", "20", "40", "auto")
RATES = {"input": 50, "cached": 2.5, "output": 250}
CREDITS_PER_USD = 25
TOKENS = ("inputTokens", "cachedInputTokens", "outputTokens", "totalTokens")
MEANS = (
    "answer_em",
    "answer_f1",
    "support_em",
    "support_f1",
    "joint_em",
    "joint_f1",
    "source_precision",
    "source_recall",
    "source_f1",
    "both_found",
    "both_read",
    "both_cited",
    "strict",
    "invalid",
    "limited",
)


def normalize(text: str) -> str:
    text = text.lower().translate(str.maketrans("", "", string.punctuation))
    return " ".join(re.sub(r"\b(?:a|an|the)\b", " ", text).split())


def harmonic(p: float, r: float) -> float:
    return 2 * p * r / (p + r) if p + r else 0.0


def pr(tp: int, predicted: int, gold: int) -> tuple[float, float]:
    return (tp / predicted if predicted else 0.0, tp / gold if gold else 0.0)


def answer_scores(answer: str, reference: str) -> tuple[bool, float, float]:
    pred, gold = normalize(answer), normalize(reference)
    if pred != gold and {pred, gold} & {"yes", "no", "noanswer"}:
        return False, 0.0, 0.0
    overlap = (Counter(pred.split()) & Counter(gold.split())).total()
    return pred == gold, *pr(overlap, len(pred.split()), len(gold.split()))


def evidence(refs: list, opened: set[str], documents: dict) -> tuple[set, set, list]:
    """Map Dnn:sentence to official (title, index) pairs. Keep bad references outside gold."""
    support: set = set()
    sources: set = set()
    invalid = []
    for ref in refs:
        doc_id, _, index = ref.rpartition(":") if isinstance(ref, str) else ("", "", "")
        if doc_id in opened and re.fullmatch(r"[0-9]{1,10}", index):
            doc = documents[doc_id]
            if int(index) < len(doc["sentences"]):
                support.add((doc["title"], int(index)))
                sources.add(doc["title"])
                continue
        # Keep set semantics: duplicates do not change HotpotQA scores.
        bad = json.dumps(ref, sort_keys=True, ensure_ascii=False)
        support.add((None, bad))
        sources.add((None, doc_id or bad))
        invalid.append(ref)
    return support, sources, invalid


def score(run: dict, question: dict, documents: dict) -> dict:
    """Score one trace. 'strict' requires answer EM and the exact cited article set."""
    calls = run["calls"]
    mode = str(run["mode"])
    if mode not in MODES or (mode != "auto" and len(calls) > int(mode)):
        raise ValueError(f"Invalid mode or over-budget run: {mode} {run['qid']}")
    gold = {(title, i) for title, i in question["supporting_facts"]}
    titles = {title for title, _ in gold}
    found: set[str] = set()
    opened: set[str] = set()
    signatures = set()
    for call in calls:
        signatures.add((call["tool"], json.dumps(call["args"], sort_keys=True)))
        if call.get("error"):
            continue
        found.update(documents[i]["title"] for i in call["ids"])
        if call["tool"] == "skaz_read":
            opened.update(call["ids"])
    read = {documents[i]["title"] for i in opened}

    try:
        reply = json.loads(run["answer"])
    except (TypeError, ValueError):
        reply = {}
    if not isinstance(reply, dict):
        reply = {}
    answer, refs = reply.get("answer"), reply.get("evidence")
    malformed = not isinstance(answer, str) or not isinstance(refs, list)
    support, sources, bad = evidence(refs if isinstance(refs, list) else [], opened, documents)
    em, ap, ar = answer_scores(answer, question["answer"]) if isinstance(answer, str) else (False, 0.0, 0.0)
    sp, sr = pr(len(support & gold), len(support), len(gold))
    dp, dr = pr(len(sources & titles), len(sources), len(titles))
    usage = run.get("usage") or {}
    tokens = {k: usage.get(k) for k in TOKENS}
    credits = None
    if None not in tokens.values():
        uncached = tokens["inputTokens"] - tokens["cachedInputTokens"]
        if uncached < 0 or min(tokens.values()) < 0:
            raise ValueError(f"Invalid usage: {run['qid']}")
        credits = (
            uncached * RATES["input"]
            + tokens["cachedInputTokens"] * RATES["cached"]
            + tokens["outputTokens"] * RATES["output"]
        ) / 1e6
    return {
        "qid": run["qid"],
        "mode": mode,
        "model": run.get("model"),
        "tier": run.get("tier"),
        "type": question["type"],
        "question": question["question"],
        "gold_answer": question["answer"],
        "answer": answer,
        "gold_support": sorted(gold),
        "evidence": refs,
        "invalid_refs": bad,
        "malformed": malformed,
        "invalid": malformed or bool(bad),
        "answer_em": em,
        "answer_f1": harmonic(ap, ar),
        "support_em": support == gold,
        "support_f1": harmonic(sp, sr),
        "joint_em": em and support == gold,
        "joint_f1": harmonic(ap * sp, ar * sr),
        "source_precision": dp,
        "source_recall": dr,
        "source_f1": harmonic(dp, dr),
        "both_found": titles <= found,
        "both_read": titles <= read,
        "both_cited": titles == sources,
        "strict": em and titles == sources and not malformed,
        "limited": run["limited"],
        "interrupted": run.get("interrupted", False),
        "attempted": run.get("attempted", len(calls)),
        "at_cap": mode != "auto" and len(calls) == int(mode),
        "calls": len(calls),
        "duplicates": len(calls) - len(signatures),
        "tools": [c["tool"] for c in calls],
        "errors": sum(bool(c.get("error")) for c in calls),
        "seconds": run["seconds"],
        "tool_ms": sum(c["ms"] for c in calls),
        **tokens,
        "credits": credits,
        "usd": credits / CREDITS_PER_USD if credits is not None else None,
    }


def ratio(num: float | None, den: int | None) -> float | None:
    return num / den if den and num is not None else None


def metrics(rows: list[dict]) -> dict:
    """Scores are macro averages. A missing usage record leaves cost totals undefined."""
    n = len(rows)
    if not n:
        return {"n": 0}
    times = sorted(row["seconds"] for row in rows)
    calls = sorted(row["calls"] for row in rows)
    duplicates = sum(row["duplicates"] for row in rows)
    successes = sum(row["strict"] for row in rows)
    missing = sum(row["credits"] is None for row in rows)
    tokens = {k: None if missing else sum(row[k] for row in rows) for k in TOKENS}
    result = {
        "n": n,
        **{k: statistics.fmean(row[k] for row in rows) for k in MEANS},
        "strict_count": successes,
        "invalid_count": sum(row["invalid"] for row in rows),
        "malformed_count": sum(row["malformed"] for row in rows),
        "invalid_citations": sum(len(row["invalid_refs"]) for row in rows),
        "limited_count": sum(row["limited"] for row in rows),
        "interrupted_count": sum(row["interrupted"] for row in rows),
        "at_cap_count": sum(row["at_cap"] for row in rows),
        "attempted_calls": sum(row["attempted"] for row in rows),
        "calls": sum(calls),
        "mean_calls": statistics.fmean(calls),
        "p50_calls": statistics.median(calls),
        "p95_calls": calls[math.ceil(n * 0.95) - 1],
        "calls_histogram": dict(Counter(calls)),
        "tools": dict(Counter(tool for row in rows for tool in row["tools"])),
        "errors": sum(row["errors"] for row in rows),
        "duplicates": duplicates,
        "duplicate_rate": ratio(duplicates, sum(calls)),
        "seconds": math.fsum(times),
        "mean_seconds": statistics.fmean(times),
        "p50_seconds": statistics.median(times),
        "p95_seconds": times[math.ceil(n * 0.95) - 1],
        "mean_tool_ms_per_run": statistics.fmean(row["tool_ms"] for row in rows),
        "tokens": tokens,
        "missing_usage": missing,
        "cache_share": ratio(tokens["cachedInputTokens"], tokens["inputTokens"]),
        "mean_tokens": ratio(tokens["totalTokens"], n),
        "tokens_per_strict": ratio(tokens["totalTokens"], successes),
    }
    for key in ("credits", "usd"):
        total = None if missing else math.fsum(row[key] for row in rows)
        result[key] = total
        result[f"{key}_per_question"] = ratio(total, n)
        result[f"{key}_per_strict"] = ratio(total, successes)
    return result


def summarize(rows: list[dict], modes: tuple[str, ...] = MODES) -> dict:
    """Compute the paired subset across modes present, including partial runs separately."""
    grouped: dict[str, dict] = {}
    for row in rows:
        mode, qid = row["mode"], row["qid"]
        group = grouped.setdefault(mode, {})
        if qid in group:
            raise ValueError(f"Duplicate run: {mode} {qid}")
        group[qid] = row
    common = set.intersection(*(set(group) for group in grouped.values())) if grouped else set()
    result = {
        "standard_credits_per_million": RATES,
        "credits_per_usd": CREDITS_PER_USD,
        "models": dict(Counter(r["model"] for r in rows)),
        "tiers": dict(Counter(r["tier"] for r in rows)),
        "missing_modes": [m for m in modes if m not in grouped],
        "total": metrics(rows),
        "common_n": len(common),
        "all": {},
        "common": {},
        "by_type": {},
    }
    for mode in MODES:
        if mode in grouped:
            group = grouped[mode]
            result["all"][mode] = metrics(list(group.values()))
            result["common"][mode] = metrics([group[q] for q in sorted(common)])
            result["by_type"][mode] = {
                kind: metrics([r for r in group.values() if r["type"] == kind])
                for kind in sorted({r["type"] for r in group.values()})
            }
    return result


def csv_value(value: object) -> object:
    if isinstance(value, (list, dict)):
        return json.dumps(value, ensure_ascii=False)
    if isinstance(value, str) and value.lstrip().startswith(("=", "+", "-", "@")):
        return "'" + value
    return value


def main(root: Path, name: str = "runs") -> None:
    if not re.fullmatch(r"[\w-]+", name):
        raise ValueError("Expected a file stem, e.g. runs or pilot")
    documents = json.loads((root / "documents.json").read_bytes())
    raw = root / "raw" / "hotpot_dev_distractor_v1.json"
    questions = {q["_id"]: q for q in json.loads(raw.read_bytes())}
    with (root / f"{name}.jsonl").open(encoding="utf-8-sig") as traces:
        rows = []
        for line in traces:
            if line.strip():
                run = json.loads(line)
                rows.append(score(run, questions[run["qid"]], documents))
    if not rows:
        raise ValueError(f"No completed runs in {name}.jsonl")
    summary = summarize(rows, MODES[:2] if name == "extra" else MODES[2:])
    report = json.dumps(summary, indent=2, allow_nan=False)
    (root / f"{name}_summary.json").write_text(report + "\n", encoding="utf8")
    with (root / f"{name}_scores.csv").open("w", encoding="utf-8-sig", newline="") as file:
        writer = csv.writer(file)
        writer.writerow(rows[0].keys())
        writer.writerows([csv_value(v) for v in row.values()] for row in rows)
    print(json.dumps(summary["all"], indent=2))


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("data_root", type=Path)
    parser.add_argument("--file", default="runs")
    args = parser.parse_args()
    main(args.data_root.resolve(), args.file)
