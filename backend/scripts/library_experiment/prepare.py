"""Download and pin the original RuBQ 2.0 JSONs. Only the public paragraphs enter the index."""

from __future__ import annotations

import hashlib
import json
import sys
from pathlib import Path
from urllib.request import urlopen

from skaz_index import build_index

BASE = "https://raw.githubusercontent.com/vladislavneon/RuBQ/master/RuBQ_2.0"
HASHES = {
    "dev": "6cd20dcfad3404736691c5dcee271d19f579b6c5755a1aad4c4de644bc9dfd05",
    "test": "63d9e32a1bdefb2de713a9ccf3a0f9f0a4a48f2fdddd35b3908d6846b63dc85b",
    "paragraphs": "f91c2fd1d688b1d9f0f89f33c61d678c834e4e52ed9e1324bb76477374c5a6ab",
}


def order(key: str, uid: int) -> str:
    return hashlib.sha256(f"skaz-rubq-v1-{key}-{uid}".encode()).hexdigest()


def read(root: Path, key: str) -> list[dict]:
    path = root / "raw" / f"RuBQ_2.0_{key}.json"
    if not path.is_file():
        with urlopen(f"{BASE}/{path.name}", timeout=120) as response:
            raw = response.read()
    else:
        raw = path.read_bytes()
    if hashlib.sha256(raw).hexdigest() != HASHES[key]:
        raise ValueError(f"Unknown version of {path.name}")
    if not path.is_file():
        path.write_bytes(raw)
    return json.loads(raw)


def main(root: Path):
    (root / "raw").mkdir(exist_ok=True, parents=True)
    (root / "empty").mkdir(exist_ok=True)
    corpus = sorted(read(root, "paragraphs"), key=lambda p: order("paragraphs", p["uid"]))
    uids = {p["uid"] for p in corpus}
    assert len(corpus) == len(uids) == 56952
    manifest = {
        "source": BASE,
        "sha256": HASHES,
        "passages": len(corpus),
        "pages": len({p["ru_wiki_pageid"] for p in corpus}),
    }
    for split in ("dev", "test"):
        rows = read(root, split)
        eligible = [q for q in rows if q["paragraphs_uids"]["with_answer"]]
        assert all(set(q["paragraphs_uids"]["with_answer"]) <= uids for q in eligible)
        eligible.sort(key=lambda q: order(split, q["uid"]))
        manifest[split] = {"n": len(rows), "eligible": len(eligible)}
        # No answers, labels, page information, or tags in the question list.
        with (root / f"{split}.jsonl").open("w", encoding="utf8") as file:
            for q in eligible:
                print(
                    json.dumps({"uid": q["uid"], "question": q["question_text"]}, ensure_ascii=False),
                    file=file,
                )
    docs = [(str(p["uid"]), str(p["ru_wiki_pageid"]), p["text"]) for p in corpus]
    with (root / "text.txt").open("w", encoding="utf8", newline="\n") as file:
        for uid, _, text in docs:
            file.write(uid + "\t" + text.replace("\r", " ").replace("\n", " ") + "\n")
    print(manifest, flush=True)
    build_index(root, docs)
    (root / "manifest.json").write_text(json.dumps(manifest, indent=2) + "\n", encoding="utf8")
    print("Index ready", flush=True)


if __name__ == "__main__":
    main(Path(sys.argv[1]).resolve())
