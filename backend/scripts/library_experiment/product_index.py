"""Prepare a shared, isolated benchmark index with title and sentence boundaries intact."""

import json
import shutil
import sys
from pathlib import Path

from skaz_index import build_index

from skaz.knowledge.store.database import KNOWLEDGE_DB_NAME

if __name__ == "__main__":
    root = Path(sys.argv[1]).resolve()
    db_name = "skaz-benchmark.sqlite3"
    product = root / "product-search" / "data"
    ru = product / "rubq"
    ru.mkdir(exist_ok=True, parents=True)
    shutil.copyfile(root / "rubq" / db_name, ru / KNOWLEDGE_DB_NAME)
    hot = product / "hotpot"
    docs = json.loads((root / "hotpot/documents.json").read_text(encoding="utf8"))
    build_index(hot, [(key, d["title"], d["sentences"]) for key, d in docs.items()])
    (hot / db_name).replace(hot / KNOWLEDGE_DB_NAME)
    print("Indexed", len(docs), "HotpotQA documents.")
