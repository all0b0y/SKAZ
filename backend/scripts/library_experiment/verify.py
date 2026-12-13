"""Replay saved tools against RuBQ without a model and check the paired experimental design."""

from __future__ import annotations

import argparse
import json
import statistics
from collections import Counter, defaultdict
from contextlib import closing
from pathlib import Path

from experiment import MODES, Corpus, Trial
from prepare import order, read
from score import paired
from skaz_index import SearchIndex
from sol import MODEL


def lines(path: Path):
    return [json.loads(x) for x in path.read_text("utf8").splitlines()]


def verify(root: Path, split: str, n: int, *, plain: bool = False) -> dict:
    modes = ("grep",) if plain else tuple(MODES)
    prefix = split + ("_plain" if plain else "")
    labelled = [q for q in read(root, split) if q["paragraphs_uids"]["with_answer"]]
    selected = sorted(labelled, key=lambda q: order(split, q["uid"]))[:n]
    questions = {q["uid"]: q["question_text"] for q in selected}
    assert len(questions) == n
    assert list(questions.items()) == [(q["uid"], q["question"]) for q in lines(root / f"{split}.jsonl")[:n]]
    gold = {q["uid"]: set(q["paragraphs_uids"]["with_answer"]) for q in selected}
    direct = {r["uid"]: r["ids"] for r in lines(root / "direct.jsonl") if r["split"] == split}
    runs = lines(root / f"{prefix}_runs.jsonl")
    assert len(runs) == n * len(modes)
    assert {(r["uid"], r["mode"]) for r in runs} == {(i, m) for i in gold for m in modes}
    rows = {m: Counter() for m in modes}
    times = defaultdict(list)
    outcomes = {m: {} for m in modes}
    first_hits = {m: {} for m in modes}
    summary = json.loads((root / f"{prefix}_summary.json").read_bytes())
    assert summary["common_n"] == n
    corpus = Corpus(root, plain=plain)
    expected = "".join(s.replace("\r", " ").replace("\n", " ") + "\n" for s in corpus.docs.values())
    if plain:
        expected = expected.replace("\u0301", "")
    assert corpus.lines.read_bytes() == expected.encode()
    with closing(SearchIndex(root)) as index:
        for run in runs:
            mode, uid = run["mode"], run["uid"]
            c = rows[mode]
            assert run["model"] == MODEL and len(run["calls"]) <= 5
            trial = Trial(corpus, index, mode)
            hit = None
            for step, call in enumerate(run["calls"], 1):
                tool = call["tool"]
                trial.handle(tool, call["args"])
                assert len(trial.calls) == step
                replay = trial.calls[-1]
                assert (call["ids"], call["error"]) == (replay["ids"], replay["error"]), (mode, uid, step)
                c["replayed_calls"] += 1
                times[tool].append(call["ms"])
                if step == 1:
                    c["started_" + tool] += 1
                if hit is None and gold[uid].intersection(call["ids"]):
                    hit = step
                    c["first_hit_" + tool] += 1
            correct = run["answer"] in {str(i) for i in gold[uid] & trial.seen}
            outcomes[mode][uid] = {"correct": correct}
            first_hits[mode][uid] = {"correct": bool(hit)}
            for k in (1, 3, 5):
                c[f"hit_{k}"] += int(bool(hit) and hit <= k)
            c["correct"] += int(correct)
            c["shown_but_not_selected"] += int(bool(hit) and not correct)
            c["not_shown"] += int(not hit)
            c["full_budget"] += int(len(trial.calls) == 5)
            c["used_grep"] += int(any(a["tool"] == "skaz_grep" for a in trial.calls))
            c["used_neighbors"] += int(any(a["tool"] == "skaz_neighbors" for a in trial.calls))
            if run["calls"] and not run["calls"][0]["ids"] and not run["calls"][0].get("error"):
                c["first_empty"] += 1
                c["found_after_empty"] += int(bool(hit))
                c["correct_after_empty"] += int(correct)
        for mode, c in rows.items():
            stats = summary["common"][mode]
            assert c["replayed_calls"] == stats["calls"] and c["correct"] == stats["correct"]
            for k in (1, 3, 5):
                assert round(c[f"hit_{k}"] / n, 6) == stats[f"success_at_{k}"]
    return {
        "n": n,
        "unique_questions": len(set(questions.values())),
        "mode_counts": rows,
        "direct_hits_same_questions": {
            k: sum(bool(g & set(direct[i][:k])) for i, g in gold.items()) for k in (1, 3, 8)
        },
        "median_tool_ms": {tool: statistics.median(vals) for tool, vals in times.items()},
        "correct_in_any": sum(any(outcomes[m][i]["correct"] for m in modes) for i in questions),
        "correct_in_all": sum(all(outcomes[m][i]["correct"] for m in modes) for i in questions),
        "shown_in_any": sum(any(first_hits[m][i]["correct"] for m in modes) for i in questions),
        "paired_hit_5_search_vs_grep": None
        if plain
        else paired(first_hits["search"], first_hits["grep"], set(questions)),
    }


if __name__ == "__main__":
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument("root", type=Path)
    p.add_argument("split", choices=["dev", "test"])
    p.add_argument("--count", required=True, type=int)
    p.add_argument("--plain", action="store_true")
    args = p.parse_args()
    output = json.dumps(verify(args.root.resolve(), args.split, args.count, plain=args.plain), indent=2)
    prefix = args.split + ("_plain" if args.plain else "")
    (args.root / f"{prefix}_verified.json").write_text(output + "\n", encoding="utf8")
    print(output)
