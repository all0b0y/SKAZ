"""Publish only benchmark measurements, questions and citations. No web text or account identifiers."""
from __future__ import annotations

import argparse
import json
import re
from pathlib import Path
from statistics import mean, median
from urllib.parse import unquote, urlsplit

from browser_run import CASES

# No LLM judge. Check both the answer and what the model actually saw on its cited page.
EXPECTED = ("deepcopy", "28.4", "1990", "3.9", "3.8", "3.57",
            "2015", "1977", "-1", "3.10", "80.5", "1990")
KEYS = ("case", "engine", "utc", "start_ms", "tool_ms",
        "peak_rss_mib", "peak_private_mib", "cpu_s", "samples")
RATES = {"fresh_input": 2, "cached_input": 0.10, "output": 10}
ENGINES = ("chromium", "obscura")


def page(url):
    p = urlsplit(unquote(url))
    return p.netloc, p.path.rstrip("/")


def correct(text, number):
    wanted = EXPECTED[number - 1]
    text = text.lower().replace(",", ".").replace("−", "-")
    return bool(re.search(r"(?<!\d)" + re.escape(wanted) + r"(?!\d)", text))


def score(row, mode):
    result = {key: row[key] for key in KEYS}
    n = row["case"]
    reference = CASES[n - 1][-1]
    events = row["events"]
    if mode == "controls":
        search, read = events
        result.update(search_ms=search["ms"], read_ms=read["ms"], links=len(search.get("links", [])),
                      target_in_top20=any(page(u) == page(reference) for u in search.get("links", [])[:20]),
                      title=read.get("title", ""), chars=read.get("chars", 0),
                      errors=[e["error"] for e in events if e.get("error")])
        return result
    assert row["model"] == "gpt-6.2-sol" and row["tier"] in (None, "default")
    usage = row["usage"]
    cached, output = usage["cachedInputTokens"], usage["outputTokens"]
    fresh = usage["inputTokens"] - cached
    assert fresh >= 0 and usage["totalTokens"] == fresh + cached + output
    costs = (fresh * RATES["fresh_input"] + cached * RATES["cached_input"] + output * RATES["output"])
    result.update(seconds=row["seconds"], calls=row["attempted"], limited=row["limited"],
                  fresh_input=fresh, cached_input=cached, output=output, total_tokens=usage["totalTokens"],
                  usd=round(costs / 1e6, 7))
    answer = row["answer"]
    found = cited = seen = body_only = reference_read = False
    actions = []
    for event in events:
        data = event.get("data", {})
        action = {"ms": event["ms"], "tool": event["tool"], "status": data.get("status", "error")}
        if event["tool"] == "skaz_web_search":
            links = data.get("links", [])
            action.update(site=event["args"].get("site", "web"), count=len(links))
            found |= any(page(link["url"]) == page(reference) for link in links)
        elif url := data.get("final_url"):
            body = data.get("text", "")
            interstitial = body.strip().lower().startswith("cookies must be enabled")
            value_in_text = correct(body, n)
            # The heading of a release note supplies the version for the listed additions.
            version_heading = (n == 5 and "what’s new in python 3.8" in data["title"].lower()
                               and "added a new function math.isqrt" in body.lower())
            has_fact = (value_in_text or version_heading) and not interstitial
            # Ignore anchor differences within the same canonical document.
            has_citation = url.split("#")[0] in answer
            action.update(url=url, fact=has_fact, cited=has_citation, interstitial=interstitial,
                          title_used=version_heading and not value_in_text)
            cited |= has_citation and not interstitial
            reference_read |= page(url) == page(reference) and not interstitial
            body_only |= has_citation and value_in_text and not interstitial
            seen |= has_fact and has_citation
        actions.append(action)
    abstain = "НЕТ ДАННЫХ" in answer.upper()
    # Exclude numbers contained solely in the URL from the answer check.
    matches = correct(re.sub(r"https://[^\s)]+", "", answer), n) and not abstain
    result.update(actions=actions, target_in_results=found, target_read=reference_read,
                  citation_read=cited, value_correct=matches, body_only=matches and body_only,
                  grounded=matches and seen, abstain=abstain)
    return result


def summary(rows):
    out = {"n": len(rows)}
    for field in ("seconds", "start_ms", "tool_ms", "search_ms", "read_ms", "cpu_s",
                  "peak_rss_mib", "peak_private_mib", "calls", "total_tokens"):
        if field in rows[0]:
            values = [r[field] for r in rows]
            out[field] = {"median": round(median(values), 3), "mean": round(mean(values), 3),
                          "max": max(values)}
    for field in ("grounded", "body_only", "value_correct", "abstain", "citation_read",
                  "target_in_results", "target_read",
                  "target_in_top20", "limited", "fresh_input", "cached_input", "output", "total_tokens"):
        if field in rows[0]:
            out["sum_" + field] = sum(r[field] for r in rows)
    if "usd" in rows[0]:
        total = sum(r["usd"] for r in rows)
        hits = out["sum_grounded"]
        out.update(usd=round(total, 7), usd_per_task=round(total / len(rows), 7),
                   usd_per_grounded=round(total / hits, 7) if hits else None)
    return out


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("folder", type=Path)
    parser.add_argument("out", type=Path)
    parser.add_argument("--partial", action="store_true")
    args = parser.parse_args()
    output = {"model": "gpt-6.2-sol", "effort": "low", "tier": "standard", "usd_per_million": RATES,
              "cases": [{"id": i, "site": site, "query": query, "question": question,
                         "reference": url, "value": EXPECTED[i - 1]}
                        for i, (site, query, question, url) in enumerate(CASES, 1)]}
    for mode in ("controls", "sol", "autonomous"):
        lines = (args.folder / (mode + ".jsonl")).read_text(encoding="utf8").splitlines()
        rows = [score(json.loads(line), mode) for line in lines]
        assert all(r["samples"] > 0 and r["peak_rss_mib"] > 0 for r in rows)
        keys = {(r["case"], r["engine"]) for r in rows}
        assert len(keys) == len(rows)
        if not args.partial:
            assert keys == {(n, engine) for n in range(1, len(CASES) + 1) for engine in ENGINES}
        agg = {}
        for engine in ENGINES:
            group = [r for r in rows if r["engine"] == engine]
            if not group:
                continue
            agg[engine] = info = summary(group)
            print(mode, engine, len(group), info.get("sum_grounded"), info.get("usd"),
                  {key: info[key]["median"] for key in ("seconds", "start_ms", "tool_ms", "peak_rss_mib",
                                                        "peak_private_mib", "cpu_s") if key in info})
        output[mode] = {"summary": agg, "rows": rows}
    args.out.write_text(json.dumps(output, indent=2, ensure_ascii=False) + "\n", encoding="utf8")


if __name__ == "__main__":
    main()
