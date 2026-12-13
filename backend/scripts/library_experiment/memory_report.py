"""Check saved RuBQ review logs offline and export metrics without queries or excerpts."""

from __future__ import annotations

import argparse
import json
import sqlite3
from collections import Counter
from contextlib import closing
from pathlib import Path

from product_reviews import save, score_case, select
from product_verify import check_trace, digest
from sol import MODEL

FIELDS = (
    "available", "withheld", "found_gold", "read_gold", "cited_gold", "answers_em_with_source",
    "reported_missing", "unexpected_missing", "invalid", "errors", "calls", "tools", "seconds",
    "usage", "credits", "usd",
)


def report(root: Path, policy: Path) -> dict:
    work = root / "product-search"
    cases = json.loads((work / "reviews_key.json").read_bytes())
    assert select(root) == cases
    index = work / "data/reviews/knowledge.sqlite3"
    result = {"model": MODEL, "reviews": {}, "sha256": {}, "simulated_web": {}}
    with closing(sqlite3.connect(index.as_uri() + "?mode=ro", uri=True)) as db:
        for version in ("after", "memory", "memory_topics"):
            log = work / f"reviews_{version}.jsonl"
            if version != "memory" and not log.exists():
                continue  # Historical comparison logs are optional on a new installation.
            mode = "memory" if version == "memory_topics" else version
            result["sha256"][log.name] = digest(log)
            runs = list(map(json.loads, log.read_bytes().splitlines()))
            assert Counter(r["qid"] for r in runs) == Counter(cases.keys())
            rows = result["reviews"][version] = {}
            for run in sorted(runs, key=lambda r: list(cases).index(r["qid"])):
                check_trace(run, MODEL, mode, db)
                data = score_case(cases[run["qid"]], run)
                assert data["aligned"]
                rows[run["qid"]] = {
                    **{k: data[k] for k in FIELDS},
                    "checkpoints": sum("checkpoint" in c for c in run["calls"]),
                    "annotated_calls": sum(
                        bool({"topic", "claim", "check_quote", "checks", "topics"} & c["args"].keys())
                        for c in run["calls"]
                    ),
                }
    result["sha256"][policy.name] = digest(policy)
    for line in policy.read_text("utf-8-sig").splitlines():
        item = json.loads(line)
        case = item["case"]
        assert case not in result["simulated_web"] and item["model"] == MODEL
        result["simulated_web"][case] = {
            "passed": item["passed"],
            "calls": item["calls"],
            "seconds": item["seconds"],
            "usage": item["usage"],
        }
    assert set(result["simulated_web"]) == {
        "greeting", "library", "neutral", "alien", "django", "missing", "notes",
        "conflict", "comment", "opinion",
    }
    return result


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("root", type=Path)
    parser.add_argument("policy", type=Path)
    parser.add_argument("output", type=Path)
    args = parser.parse_args()
    save(args.output, report(args.root.resolve(), args.policy))
