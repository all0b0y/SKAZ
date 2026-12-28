"""Pin HotpotQA dev, pool all context paragraphs and isolate the evidence from the search index."""

from __future__ import annotations

import hashlib
import json
import sys
from collections import Counter, defaultdict
from pathlib import Path
from urllib.request import urlopen

from skaz_index import build_index

NAME = "hotpot_dev_distractor_v1.json"
URL = "https://huggingface.co/datasets/RAGLAB/data/resolve/main/eval_datasets/HotPotQA/" + NAME
SHA = "4e9ecb5c8d3b719f624d66b60f8d56bf227f03914f5f0753d6fa1b359d7104ea"


def order(s: str) -> str:
    return hashlib.sha256(("skaz-multi-v1/" + s).encode()).hexdigest()


def prepare(root: Path, *, control_only: bool = False):
    (root / "raw").mkdir(parents=True, exist_ok=True)
    (root / "empty").mkdir(exist_ok=True)
    path = root / "raw" / NAME
    if not path.exists():
        with urlopen(URL, timeout=120) as response:
            content = response.read()
        if hashlib.sha256(content).hexdigest() != SHA:
            raise ValueError("Dataset version mismatch")
        path.write_bytes(content)
    raw = path.read_bytes()
    if hashlib.sha256(raw).hexdigest() != SHA:
        raise ValueError("Dataset version mismatch")
    qs = json.loads(raw)
    variants = defaultdict(Counter)
    for q in qs:
        for title, sentences in q["context"]:
            variants[title][tuple(sentences)] += 1
    titles = sorted(variants, key=order)
    texts = {t: variants[t].most_common(1)[0][0] for t in titles}
    docs = {f"D{i:05d}": {"title": t, "sentences": texts[t]} for i, t in enumerate(titles)}
    grouped = defaultdict(list)
    assigned = set()
    for q in sorted(qs, key=lambda x: order(x["_id"])):
        targets = {title for title, _ in q["supporting_facts"]}
        if len(targets) != 2 or any(len(variants[t]) != 1 for t in targets):
            continue
        context = dict(q["context"])
        if not all(t in context and 0 <= n < len(context[t]) for t, n in q["supporting_facts"]):
            continue
        key = q["question"].strip().casefold()
        if key in assigned:
            continue
        assigned.add(key)
        grouped[q["type"]].append({"qid": q["_id"], "question": q["question"]})
    selected = [q for pair in zip(grouped["bridge"], grouped["comparison"], strict=False) for q in pair]
    assert len(selected) >= 132
    if control_only:
        (root / "control_questions.json").write_text(
            json.dumps(selected[102:132], ensure_ascii=False) + "\n", encoding="utf8"
        )
        return
    catalog = [(i, doc["title"], doc["title"] + " — " + "".join(doc["sentences"])) for i, doc in docs.items()]
    with (root / "corpus.txt").open("w", encoding="utf8", newline="\n") as file:
        for _, _, text in catalog:
            print(text.replace("\r", " ").replace("\n", " "), file=file)

    def save(name, obj):
        (root / (name + ".json")).write_text(json.dumps(obj, ensure_ascii=False) + "\n", encoding="utf8")

    save("documents", docs)
    save("runs_questions", selected[:100])
    save("pilot_questions", selected[100:102])
    save("control_questions", selected[102:132])
    info = {
        "sha256": SHA,
        "source": URL,
        "questions": len(qs),
        "documents": len(docs),
        "ambiguous_titles": sum(len(v) > 1 for v in variants.values()),
        "eligible": {k: len(v) for k, v in grouped.items()},
        "question_ids": [q["qid"] for q in selected[:100]],
    }
    print({k: v for k, v in info.items() if k != "question_ids"}, flush=True)
    build_index(root, catalog)
    save("manifest", info)
    print("Ready", flush=True)


if __name__ == "__main__":
    prepare(Path(sys.argv[1]).resolve(), control_only="--control-only" in sys.argv[2:])
