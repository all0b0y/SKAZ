"""Verify the completed trial matrix, input hashes, read ranges, citation texts and metering offline."""

from __future__ import annotations

import hashlib
import json
import sqlite3
import sys
from collections import Counter
from contextlib import closing
from pathlib import Path

from hotpot_prepare import SHA
from prepare import HASHES
from product_run import READ, questions
from sol import MODEL

from skaz.knowledge.chats.parsing import CiteToken, parse_token
from skaz.knowledge.ingest.checks import MIN_QUOTE_CHARS
from skaz.knowledge.markdown.text import normalize_text, quote_in_fragment


def digest(path: Path):
    with path.open("rb") as stream:
        return hashlib.file_digest(stream, "sha256").hexdigest()


def check_trace(run, model, mode, connection):
    assert run["model"] == model and run["mode"] == mode
    assert run["tier"] == "default" and not run["interrupted"] and not run["limited"]
    assert len(run["calls"]) == run["attempted"] <= 100
    stats = run["usage"]
    assert stats["totalTokens"] == stats["inputTokens"] + stats["outputTokens"]
    assert 0 <= stats["cachedInputTokens"] <= stats["inputTokens"]
    # Reconstruct opening eligibility using only the trace and independently stored corpus.
    opened = {}
    for call in run["calls"]:
        if call["tool"] not in READ or call["error"]:
            continue
        args = call["args"]
        mid = args["material_id"]
        assert mid == "mat-" + bytes.fromhex(mid[4:]).hex()
        lo = args.get("seg", args.get("from_seg", 1))
        hi = args.get("seg", args.get("to_seg", 2**63 - 1))
        for seg, text in connection.execute(
            "SELECT seg,text FROM fragments WHERE material_id=? AND seg BETWEEN ? AND ? "
            "ORDER BY seg LIMIT 128",
            (mid, lo, min(hi, 2**63 - 1)),
        ):
            opened[mid, seg] = text
    raw = run["answer"]
    answer, _ = json.JSONDecoder().raw_decode(raw[raw.index("{") :])
    assert answer["answer"] == run["span"]
    valid = []
    for mark in answer["evidence"]:
        if not isinstance(mark, str) or not mark.startswith("⟦") or not mark.endswith("⟧"):
            continue
        token = parse_token(mark[1:-1])
        if not isinstance(token, CiteToken) or not token.quote:
            continue
        text = opened.get((token.material_id, token.seg))
        if (
            text
            and quote_in_fragment(token.quote, text)
            and (len(normalize_text(token.quote)) >= min(MIN_QUOTE_CHARS, len(normalize_text(text))))
        ):
            valid.append(f"{bytes.fromhex(token.material_id[4:]).decode()}:{token.seg - 1}")
    assert valid == run["refs"] and len(answer["evidence"]) - len(valid) == run["invalid"], run["qid"]


def verify(root, out):
    work = root / "product-search"
    assert digest(root / "hotpot/raw/hotpot_dev_distractor_v1.json") == SHA
    for label, sha in HASHES.items():
        assert digest(root / "rubq/raw" / f"RuBQ_2.0_{label}.json") == sha
    report = {}
    for dataset in ("hotpot", "rubq", "reviews"):
        group = questions(root, dataset)
        offset = 100 if dataset == "hotpot" else 800
        modes = [("before", "", group[:100]), ("after", "", group[:100])]
        if dataset != "reviews":
            modes.extend(
                [
                    ("titles", "", group[:100]),
                    ("before", "_control", group[offset : offset + 30]),
                    ("after", "_control", group[offset : offset + 30]),
                    ("after", "_gpt-6-luna", group[offset : offset + 10]),
                ]
            )
        with closing(
            sqlite3.connect((work / "data" / dataset / "knowledge.sqlite3").as_uri() + "?mode=ro", uri=True)
        ) as db:
            for mode, suffix, expected in modes:
                log = work / f"{dataset}_{mode}{suffix}.jsonl"
                model = "gpt-6-luna" if suffix == "_gpt-6-luna" else MODEL
                runs = list(map(json.loads, log.read_bytes().splitlines()))
                assert Counter(r["qid"] for r in runs) == Counter(q["qid"] for q in expected)
                for run in runs:
                    check_trace(run, model, mode, db)
                report[log.name] = {
                    "sha256": digest(log),
                    "n": len(runs),
                    "model": model,
                    "validated_quotes": sum(len(r["refs"]) for r in runs),
                    "invalid_quotes": sum(r["invalid"] for r in runs),
                    "reported_cost": sum(bool(r["meter"]) for r in runs),
                }
    out.mkdir(parents=True, exist_ok=True)
    (out / "verified.json").write_text(json.dumps(report, indent=2) + "\n", encoding="utf8")
    print("Verified", sum(r["n"] for r in report.values()), "completed turns")


if __name__ == "__main__":
    verify(Path(sys.argv[1]).resolve(), Path(sys.argv[2]))
