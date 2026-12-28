"""Offline sensitivity analysis. Replay the first grep pattern without acute accents, no model."""

from __future__ import annotations

import json
import sys
from pathlib import Path
from tempfile import TemporaryDirectory

from experiment import Corpus
from prepare import read
from score import paired
from verify import lines


def measure(root: Path):
    corpus = Corpus(root)
    gold = {q["uid"]: set(q["paragraphs_uids"]["with_answer"]) for q in read(root, "test")}
    runs = [r for r in lines(root / "test_runs.jsonl") if r["mode"] == "grep"]
    accented = [r["uid"] for r in runs if any("\u0301" in corpus.docs[i] for i in gold[r["uid"]])]
    raw, plain = {}, {}
    with TemporaryDirectory(dir=root) as tmp:
        path = Path(tmp) / "unaccented.txt"
        path.write_bytes(corpus.lines.read_bytes().replace("\u0301".encode(), b""))
        for r in runs:
            first = r["calls"][0]
            assert first["tool"] == "skaz_grep" and not first["error"]
            uid = r["uid"]
            ids = [i for i, _ in corpus.grep(first["args"]["pattern"], lines=path)]
            raw[uid] = {"correct": bool(gold[uid].intersection(first["ids"]))}
            plain[uid] = {"correct": bool(gold[uid].intersection(ids))}
    return {
        "description": "First grep pattern, identical order, 8 results. Remove U+0301 in corpus only.",
        "n": len(runs),
        "questions_with_accented_gold": len(accented),
        "hits_original": sum(v["correct"] for v in raw.values()),
        "hits_without_acute": sum(v["correct"] for v in plain.values()),
        "paired_without_vs_original": paired(plain, raw, set(raw)),
        "gained": sorted(i for i in raw if plain[i]["correct"] and not raw[i]["correct"]),
        "lost": sorted(i for i in raw if raw[i]["correct"] and not plain[i]["correct"]),
    }


if __name__ == "__main__":
    root = Path(sys.argv[1])
    result = json.dumps(measure(root), indent=2)
    (root / "accents.json").write_text(result + "\n", encoding="utf8")
    print(result)
