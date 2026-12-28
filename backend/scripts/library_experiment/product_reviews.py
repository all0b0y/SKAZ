"""Derive grouped tasks from RuBQ only, then score product_run.py traces without an LLM.

python product_reviews.py ROOT prepare
python product_run.py ROOT reviews before --count 4   (then run with after)
python product_reviews.py ROOT score

These are bundles of independent questions, not manually annotated literature reviews.
Each answerable item has one labelled paragraph from a different article. The two control
answers disappear as literal phrases, which does not rule out a paraphrase elsewhere.
"""

from __future__ import annotations

import argparse
import json
import re
import shutil
import sqlite3
import unicodedata
from collections import Counter
from contextlib import closing
from pathlib import Path
from tempfile import TemporaryDirectory

SIZES = (5, 10, 20)
PROMPT = (
    "Ответь по материалам библиотеки на каждый вопрос списка. В поле answer верни одну строку "
    "из {n} коротких ответов в исходном порядке через разделитель «|», без нумерации. "
    "Вместо ответа без подтверждения напиши «НЕТ ДАННЫХ», сохрани его место. "
    "В evidence собери цитаты для всех подтверждённых ответов.\n"
)


def normalize(text: str) -> str:
    value = unicodedata.normalize("NFC", text).casefold().replace("ё", "е").replace("\u0301", "")
    return " ".join(re.findall(r"\w+", value))


def save(path: Path, data: object) -> None:
    path.write_text(json.dumps(data, ensure_ascii=False, indent=2, allow_nan=False) + "\n", encoding="utf8")


def select(root: Path) -> dict[str, list[dict]]:
    """First eligible questions after the first 100 in the pre-existing hashed test order."""
    rubq = root / "rubq"
    ordered = [json.loads(line) for line in (rubq / "test.jsonl").read_bytes().splitlines()]
    questions = {q["uid"]: q for q in json.loads((rubq / "raw/RuBQ_2.0_test.json").read_bytes())}
    docs = {d["uid"]: d for d in json.loads((rubq / "raw/RuBQ_2.0_paragraphs.json").read_bytes())}
    texts = {uid: " " + normalize(d["text"]) + " " for uid, d in docs.items()}
    copies = Counter(texts.values())
    used = {normalize(q["question"]) for q in ordered[:100]}
    used.update(
        normalize(q["question_text"]) for q in json.loads((rubq / "raw/RuBQ_2.0_dev.json").read_bytes())
    )
    pages = {
        docs[i]["ru_wiki_pageid"]
        for row in ordered[:100]
        for i in questions[row["uid"]]["paragraphs_uids"]["with_answer"]
    }
    selected = []
    missing = []
    for rank, row in enumerate(ordered[100:], 101):
        q = questions[row["uid"]]
        text = normalize(q["question_text"])
        gold = q["paragraphs_uids"]["with_answer"]
        answer = normalize(q["answer_text"])
        if text in used or len(gold) != 1 or not 3 <= len(answer) <= 70:
            continue
        pid = gold[0]
        page = docs[pid]["ru_wiki_pageid"]
        phrase = " " + answer + " "
        if page in pages or copies[texts[pid]] != 1 or phrase not in texts[pid]:
            continue
        control = len(selected) == sum(SIZES) + 3
        if control and (len(answer) < 5 or any(phrase in t for i, t in texts.items() if i != pid)):
            continue
        used.add(text)
        pages.add(page)
        target = missing if control else selected
        target.append(
            {
                "uid": q["uid"],
                "test_position": rank,
                "question": q["question_text"],
                "answer": q["answer_text"],
                "pid": str(pid),
                "page": page,
                "withheld": control,
            }
        )
        if len(missing) == 2:
            break
    if len(missing) != 2:
        raise ValueError("Insufficient eligible RuBQ items")
    cases = {}
    for n in SIZES:
        cases[f"review-{n}"] = selected[:n]
        selected = selected[n:]
    cases["control-5"] = [selected[0], missing[0], selected[1], missing[1], selected[2]]
    return cases


def prepare(root: Path) -> None:
    cases = select(root)
    work = root / "product-search"
    folder = work / "data" / "reviews"
    folder.mkdir(parents=True, exist_ok=True)
    source = root / "rubq" / "skaz-benchmark.sqlite3"
    target = folder / "knowledge.sqlite3"
    if target.exists():
        raise FileExistsError("Review data already prepared. Use 'score' on saved traces.")
    if Path(str(source) + "-wal").exists():
        raise RuntimeError("Close the RuBQ database first to ensure a consistent copy.")
    items = [item for case in cases.values() for item in case]
    with TemporaryDirectory(dir=folder) as tmp:
        copy = Path(tmp) / "knowledge.sqlite3"
        shutil.copyfile(source, copy)
        with closing(sqlite3.connect(copy)) as db:
            db.execute("PRAGMA foreign_keys=ON")
            for item in items:
                mid = "mat-" + item["pid"].encode().hex()
                if item["withheld"]:
                    if db.execute("DELETE FROM materials WHERE id=?", (mid,)).rowcount != 1:
                        raise ValueError("Missing original control document")
                else:
                    hit = db.execute(
                        "SELECT text FROM fragments WHERE material_id=? AND seg=1", (mid,)
                    ).fetchone()
                    if not hit or normalize(item["answer"]) not in normalize(hit[0]):
                        raise ValueError("The labelled passage differs from the index.")
            for table in ("materials", "fragments", "fragments_fts", "search_labels"):
                if db.execute(f"SELECT count(*) FROM {table}").fetchone()[0] != 56950:
                    raise ValueError(f"Unexpected row count in {table}")
            db.commit()
        copy.replace(target)
    prompts = []
    for qid, case in cases.items():
        body = "\n".join(f"{i}. {item['question']}" for i, item in enumerate(case, 1))
        prompts.append({"qid": qid, "question": PROMPT.format(n=len(case)) + body})
    save(work / "reviews.json", prompts)
    save(work / "reviews_key.json", cases)
    print({key: len(case) for key, case in cases.items()})


def score_case(case: list[dict], run: dict) -> dict:
    """The product already checked exact quotes and successful reads for every saved ref."""
    gold = {item["pid"] for item in case if not item["withheld"]}
    held = {item["pid"] for item in case if item["withheld"]}
    calls = run["calls"]
    signatures = set()
    found, read = set(), set()
    for call in calls:
        signatures.add((call["tool"], json.dumps(call["args"], sort_keys=True)))
        if call["error"]:
            continue
        opened = call["tool"] in {"skaz_read_material", "skaz_get_fragment"}
        (read if opened else found).update(call["ids"])
    refs = [ref.removesuffix(":0") for ref in run["refs"]]
    cited = set(refs)
    if not cited <= read or held & (found | read):
        raise ValueError(f"Inconsistent reads or withheld IDs in {run['qid']}")
    invalid = int(run["invalid"])
    retrieved = len(gold & cited)
    # Judge source IDs once each. Each rejected citation counts as an additional false positive.
    predicted = len(cited) + invalid
    parts = [s.strip() for s in run["span"].split("|")]
    aligned = len(parts) == len(case) and not run.get("malformed", False)
    if not aligned:
        parts = [""] * len(case)
    details = []
    for item, span in zip(case, parts, strict=True):
        observed = normalize(span)
        exact = bool(observed) and observed == normalize(item["answer"])
        pid = item["pid"]
        details.append(
            {
                "uid": item["uid"],
                "pid": pid,
                "withheld": item["withheld"],
                "span": span,
                "abstained": observed == "нет данных",
                "exact": exact,
                "found": pid in found,
                "read": pid in read,
                "cited": pid in cited,
                "exact_with_source": exact and pid in cited,
            }
        )
    available = [row for row in details if not row["withheld"]]
    controls = [row for row in details if row["withheld"]]
    usage = run.get("usage") or {}
    credits = None
    if all(k in usage for k in ("inputTokens", "cachedInputTokens", "outputTokens")):
        cached = usage["cachedInputTokens"]
        credits = (50 * (usage["inputTokens"] - cached) + 2.5 * cached + 250 * usage["outputTokens"]) / 1e6
    return {
        "n": len(case),
        "available": len(gold),
        "withheld": len(held),
        "aligned": aligned,
        "found_gold": len(found & gold),
        "read_gold": len(read & gold),
        "cited_gold": retrieved,
        "source_recall": retrieved / len(gold),
        "source_precision": retrieved / predicted if predicted else 0.0,
        "source_f1": 2 * retrieved / (predicted + len(gold)),
        "answers_em": sum(r["exact"] for r in available),
        "answers_em_with_source": sum(r["exact_with_source"] for r in available),
        "supported_coverage": sum(r["exact_with_source"] for r in available) / len(gold),
        "reported_missing": sum(r["abstained"] for r in controls),
        "unexpected_missing": sum(r["abstained"] for r in available),
        "calls": len(calls),
        "duplicate_calls": len(calls) - len(signatures),
        "tools": dict(Counter(c["tool"] for c in calls)),
        "errors": sum(bool(c["error"]) for c in calls),
        "limited": run["limited"],
        "interrupted": run.get("interrupted", False),
        "found": len(found),
        "read": len(read),
        "cited": len(cited),
        "other_cited": sorted(cited - gold),
        "duplicate_citations": len(refs) - len(cited),
        "invalid": invalid,
        "seconds": run["seconds"],
        "usage": usage,
        "credits": credits,
        "usd": credits / 25 if credits is not None else None,
        "details": details,
    }


def score(root: Path) -> None:
    work = root / "product-search"
    cases = json.loads((work / "reviews_key.json").read_bytes())
    summary = {}
    for mode in ("before", "titles", "after", "memory"):
        log = work / f"reviews_{mode}.jsonl"
        if not log.is_file():
            continue
        rows = {}
        for line in log.read_bytes().splitlines():
            run = json.loads(line)
            qid = run["qid"]
            if qid not in cases or qid in rows or run["mode"] != mode:
                raise ValueError(f"Unexpected result for {mode} {qid}")
            rows[qid] = score_case(cases[qid], run)
        summary[mode] = rows
        for key in cases:
            if key in rows:
                print(
                    mode,
                    key,
                    {
                        k: rows[key][k]
                        for k in (
                            "available",
                            "found_gold",
                            "read_gold",
                            "cited_gold",
                            "answers_em_with_source",
                            "reported_missing",
                            "calls",
                            "duplicate_calls",
                            "invalid",
                            "aligned",
                        )
                    },
                )
            else:
                print(mode, key, "pending")
    if not summary:
        raise ValueError("No saved review runs found")
    save(work / "reviews_summary.json", summary)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("root", type=Path)
    parser.add_argument("action", choices=["prepare", "score"])
    args = parser.parse_args()
    if args.action == "prepare":
        prepare(args.root.resolve())
    else:
        score(args.root.resolve())
