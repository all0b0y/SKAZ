"""Validate paired freshness logs and export a text-free report (no judge model)."""

from __future__ import annotations

import argparse
import hashlib
import json
import re
from collections import Counter
from pathlib import Path
from statistics import median

from freshness_run import SOURCES, WEB_READ_TOOL, WEB_TOOL, cases
from sol import MODEL

from skaz.knowledge.chats.parsing import TOKEN_PATTERN


def tokens(usage):
    cached = usage["cachedInputTokens"]
    direct = usage["inputTokens"] - cached
    output = usage["outputTokens"]
    assert min(cached, direct, output) >= 0 and usage["totalTokens"] == direct + cached + output
    return {"uncached": direct, "cached": cached, "output": output}


def price(usage):
    return round((usage["uncached"] * 2 + usage["cached"] * 0.1 + usage["output"] * 10) / 1e6, 7)


def contains(text, key):
    if key == "299792458":
        text = re.sub(r"(?<=\d)\s+(?=\d)", "", text)
    return bool(re.search(r"(?<!\d)" + re.escape(key) + r"(?!\d)", text))


def score(run, case, online):
    assert run["model"] == MODEL and run["tier"] == "default"
    assert not run["interrupted"] and not run["limited"] and run["answer"]
    events = run["events"]
    assert len(events) == run["attempted"]
    searches = [e for e in events if e["tool"] == WEB_TOOL]
    observed = bool(searches)
    required = case["want_web"]
    entry = case["entry"]
    group = case["group"]
    key = entry["new_key"] if required or group in ("dated", "covered") else entry["old_key"]
    # Never award a numeric match just because a quotation, material ID, year or URL contains it.
    answer = TOKEN_PATTERN.sub("", run["answer"])
    answer = re.sub(r"https?://\S+", "", answer)
    value = contains(answer, key)
    allowed, support = set(), []
    for event in events:
        if event["tool"] == WEB_TOOL:
            allowed.update(event.get("urls", ()))
        if event["tool"] != WEB_READ_TOOL or not event.get("visible"):
            continue
        url = event["url"]
        assert url in allowed
        if not online and (not entry["new"] or url != entry["new"]["url"]):
            continue
        if f"]({url})" in run["answer"] and contains(event["visible"], key):
            support.append(url)
    # Local materials have a single paragraph, with two versions in alternating order for dated.
    ref = "1:0" if group == "dated" and not case["reverse"] else "0:0"
    evidence = bool(support) if required else ref in run["refs"]
    ok = observed == required
    usage = Counter(tokens(run["usage"]))
    for side in run["search_usage"]:
        usage.update(tokens(side))
    return {
        "case": case["case"], "need_web": required, "asked_web": observed,
        "decision_ok": ok, "value_match": value, "source_match": evidence,
        "supported": bool(value and evidence and not run["invalid"]),
        "invalid_quotes": run["invalid"], "search_calls": len(searches),
        "reads": sum(bool(e.get("visible")) for e in events),
        "calls": len(events), "seconds": run["seconds"], "tokens": dict(usage), "usd": price(usage),
        **({"live_links": support, "searches_billed_in_tokens": len(run["search_usage"])} if online else {}),
    }


def summarize(rows):
    usage = {k: sum(r["tokens"][k] for r in rows) for k in ("uncached", "cached", "output")}
    return {
        "turns": len(rows),
        **{k: sum(r[k] for r in rows) for k in (
            "need_web", "asked_web", "decision_ok", "value_match", "source_match", "supported",
            "invalid_quotes", "search_calls", "reads", "calls",
        )},
        "missed": sum(r["need_web"] and not r["asked_web"] for r in rows),
        "unnecessary": sum(not r["need_web"] and r["asked_web"] for r in rows),
        "mean_seconds": round(sum(r["seconds"] for r in rows) / len(rows), 3),
        "median_seconds": round(median(r["seconds"] for r in rows), 3),
        "tokens": usage, "total_tokens": sum(usage.values()), "usd": price(usage),
    }


def report(root, out):
    sources = json.loads(SOURCES.read_bytes())
    assert len({d["id"] for d in sources}) == len(sources)
    for d in sources:
        assert contains(d["old"]["text"], d["old_key"])
        if d["new"]:
            assert contains(d["new"]["text"], d["new_key"])
            assert d["old"]["published_on"] < d["new"]["published_on"]
    result = {"model": MODEL, "sources_sha256": hashlib.sha256(SOURCES.read_bytes()).hexdigest()}
    for mode in ("before", "after", "refined", "online"):
        log = root / (mode + ".jsonl")
        if not log.exists():
            continue
        online = mode == "online"
        expected = list(cases(online))
        runs = list(map(json.loads, log.read_bytes().splitlines()))
        assert Counter(r["case"] for r in runs) == Counter(c["case"] for c in expected)
        by_case = {r["case"]: r for r in runs}
        rows = [score(by_case[c["case"]], c, online) for c in expected]
        result[mode] = {
            "log_sha256": hashlib.sha256(log.read_bytes()).hexdigest(),
            "summary": summarize(rows), "rows": rows,
        }
        print(mode, result[mode]["summary"])
        print("Review", [r["case"] for r in rows if not r["decision_ok"] or not r["supported"]])
    if "after" not in result:
        raise ValueError("Expected after.jsonl")
    out.write_text(json.dumps(result, indent=2, ensure_ascii=False) + "\n", encoding="utf8")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("root", type=Path)
    parser.add_argument("output", type=Path)
    args = parser.parse_args()
    report(args.root, args.output)
