"""Verify HotpotQA inputs, replay all logged tools offline, and audit Standard token costs."""

from __future__ import annotations

import argparse
import hashlib
import json
import math
from collections import Counter, defaultdict
from contextlib import closing
from pathlib import Path

from hotpot_prepare import NAME, SHA, URL
from hotpot_run import EXTRA_MODES, GUARD, MODES, Library, Trial
from sol import MODEL

TOKENS = ("totalTokens", "inputTokens", "cachedInputTokens", "outputTokens")


def require(condition: bool, message: str) -> None:
    if not condition:
        raise ValueError(message)


def order(value: str) -> bytes:
    return hashlib.sha256(f"skaz-multi-v1/{value}".encode()).digest()


def check_inputs(root: Path, batch: str, library: Library) -> tuple[set[str], dict]:
    """Reconstruct selection from the pinned raw source, without using any generated labels."""
    raw = (root / "raw" / NAME).read_bytes()
    require(hashlib.sha256(raw).hexdigest() == SHA, "HotpotQA digest mismatch")
    questions = json.loads(raw)
    by_id = {q["_id"]: q for q in questions}
    require(len(by_id) == len(questions) == 7405, "Wrong number of unique raw questions")
    variants = defaultdict(Counter)
    for question in questions:
        for title, sentences in question["context"]:
            variants[title][tuple(sentences)] += 1

    # Verify all IDs, title variants and text against both the FTS backing table and grep input.
    titles = sorted(variants, key=order)
    require(len(titles) == len(library.ids), "Corpus cardinality mismatch")
    title_ids = {}
    sql = "SELECT m.id, m.title, f.seg, f.text FROM materials m JOIN fragments f ON m.id=f.material_id"
    with library.index._db.read() as db, library.lines.open("rb") as lines:
        for i, (title, db_row) in enumerate(zip(titles, db.execute(sql + " ORDER BY m.id"), strict=True)):
            doc_id = f"D{i:05d}"
            title_ids[title] = doc_id
            sentences = list(max(variants[title], key=variants[title].__getitem__))
            expected = {"title": title, "sentences": sentences}
            require(library.ids[i] == doc_id and library.docs[doc_id] == expected, f"documents.json {doc_id}")
            text = title + " — " + "".join(sentences)
            require(tuple(db_row) == ("mat-" + doc_id.encode().hex(), title, 1, text), f"Index {doc_id}")
            line = text.replace("\r", " ").replace("\n", " ") + "\n"
            require(lines.readline() == line.encode(), f"corpus.txt line {i + 1}")
        require(not lines.read(1), "Extra lines in corpus.txt")

    groups = defaultdict(list)
    seen = set()
    for qid in sorted(by_id, key=order):
        q = by_id[qid]
        support = q["supporting_facts"]
        targets = {title for title, _ in support}
        if len(targets) != 2 or any(len(variants.get(title, {})) != 1 for title in targets):
            continue
        context = dict(q["context"])
        if any(title not in context or not 0 <= idx < len(context[title]) for title, idx in support):
            continue
        key = q["question"].strip().casefold()
        if key not in seen:
            groups[q["type"]].append(qid)
            seen.add(key)
    selected = [groups[kind][i] for i in range(51) for kind in ("bridge", "comparison")]
    require(len(set(selected)) == 102, "Overlap in pilot and main question IDs")
    for name, section in (("pilot", selected[100:]), ("runs", selected[:100])):
        recorded = json.loads((root / f"{name}_questions.json").read_bytes())
        expected_sample = [{"qid": k, "question": by_id[k]["question"]} for k in section]
        require(recorded == expected_sample, f"Question sample or order mismatch in {name}")
    manifest = json.loads((root / "manifest.json").read_bytes())
    expected_manifest = {
        "sha256": SHA,
        "source": URL,
        "questions": len(questions),
        "documents": len(titles),
        "ambiguous_titles": sum(len(v) > 1 for v in variants.values()),
        "eligible": {k: len(v) for k, v in groups.items()},
        "question_ids": selected[:100],
    }
    require(manifest == expected_manifest, "Experiment manifest mismatch")
    sample = set(selected[100:] if batch == "pilot" else selected[:100])
    facts = 0
    for qid in sample:
        q = by_id[qid]
        context = dict(q["context"])
        sources = set()
        for title, idx in q["supporting_facts"]:
            doc_id = title_ids[title]
            doc = library.docs[doc_id]
            require(doc["sentences"] == context[title] and 0 <= idx < len(doc["sentences"]), f"Gold {qid}")
            sources.add(doc_id)
            facts += 1
        require(len(sources) == 2, f"Missing source {qid}")
    return sample, {
        "raw_sha256": SHA,
        "documents_checked": len(titles),
        "questions": len(sample),
        "types": dict(Counter(by_id[q]["type"] for q in sorted(sample))),
        "source_mappings": 2 * len(sample),
        "supporting_facts": facts,
    }


def replay(library: Library, row: dict) -> Counter:
    mode, calls = row["mode"], row["calls"]
    trial = Trial(library, mode)
    label = f"{row['qid']} mode={mode}"
    require(row["model"] == MODEL, f"{label}: wrong model")
    limit, attempted = trial.budget, row["attempted"]
    require(len(calls) == min(attempted, limit) and attempted <= limit + 2, f"{label}: call count")
    require(row["limited"] is (attempted > limit), f"{label}: limited flag")
    require(row["interrupted"] is (attempted >= limit + 2), f"{label}: interruption flag")
    usage = row["usage"]
    require(all(type(usage[k]) is int and usage[k] >= 0 for k in TOKENS), f"{label}: invalid token counts")
    require(usage["totalTokens"] == usage["inputTokens"] + usage["outputTokens"], f"{label}: token sum")
    require(usage["cachedInputTokens"] <= usage["inputTokens"], f"{label}: cache count")
    require(0 <= usage.get("reasoningOutputTokens", 0) <= usage["outputTokens"], f"{label}: reasoning")
    require(math.isfinite(row["seconds"]) and row["seconds"] >= 0, f"{label}: elapsed time")
    counters = Counter({k: usage[k] for k in TOKENS})
    counters.update(
        runs=1,
        replayed_calls=len(calls),
        denied=attempted - len(calls),
        limited=int(row["limited"]),
        interrupted=int(row["interrupted"]),
    )
    for step, logged in enumerate(calls, 1):
        tool = logged["tool"]
        require(tool in {"skaz_search", "skaz_grep", "skaz_read"}, f"{label}: unexpected tool")
        require(math.isfinite(logged["ms"]) and logged["ms"] >= 0, f"{label}: tool duration")
        trial.handle(tool, logged["args"])
        actual = trial.calls[-1]
        require(
            (logged["ids"], logged["error"]) == (actual["ids"], actual["error"]),
            f"{label} step {step}: expected {logged['ids']}, got {actual['ids']} or unequal errors",
        )
        counters[tool] += 1
        counters["tool_errors"] += int(logged["error"] is not None)
    return counters


def cost(counts: Counter) -> dict:
    """Integer tenths of a microdollar avoid cumulative rounding on individual traces."""
    cached = counts["cachedInputTokens"]
    uncached = counts["inputTokens"] - cached
    usd = (20 * uncached + cached + 100 * counts["outputTokens"]) / 10_000_000
    return {**counts, "noncachedInputTokens": uncached, "usd_standard": usd}


def verify(root: Path, batch: str) -> dict:
    trace = (root / f"{batch}.jsonl").read_bytes()
    rows = [json.loads(line) for line in trace.splitlines() if line.strip()]
    count = 2 if batch == "pilot" else 100
    budgets = EXTRA_MODES if batch == "extra" else MODES
    require(len(rows) == count * len(budgets), f"Expected {count * len(budgets)} traces, got {len(rows)}")
    totals = Counter()
    modes = {m: Counter() for m in budgets}
    with closing(Library(root)) as library:
        sample, details = check_inputs(root, batch, library)
        pairs = {(row["qid"], row["mode"]) for row in rows}
        require(pairs == {(q, m) for q in sample for m in budgets}, "Missing or duplicate question/mode")
        for row in rows:
            counts = replay(library, row)
            totals.update(counts)
            modes[row["mode"]].update(counts)
    return {
        "verified": True,
        "batch": batch,
        "trace_sha256": hashlib.sha256(trace).hexdigest(),
        **details,
        "model": MODEL,
        "auto_guard": GUARD,
        "tiers": dict(Counter(row["tier"] for row in rows)),
        "total": cost(totals),
        "by_mode": {m: cost(v) for m, v in modes.items()},
    }


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("data_root", type=Path)
    parser.add_argument("batch", choices=("pilot", "runs", "extra"))
    args = parser.parse_args()
    root = args.data_root.resolve()
    report = verify(root, args.batch)
    output = json.dumps(report, indent=2, allow_nan=False)
    (root / f"{args.batch}_verified.json").write_text(output + "\n", encoding="utf8")
    print(output)
