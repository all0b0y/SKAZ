"""Seed an app-owned disposable SKAZ library with synthetic timed fragments."""
from __future__ import annotations

import argparse
import json
import secrets
from pathlib import Path

from skaz.knowledge.markdown.source import FragmentInput
from skaz.knowledge.service import KnowledgeService


ALLOWED_TITLE = "Product smoke recording"
OUTSIDE_TITLE = "Product smoke outside scope"


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("profile", type=Path)
    args = parser.parse_args()
    profile = args.profile.resolve()
    if not profile.is_relative_to(Path("/private/tmp")) or profile.name != "user-data":
        raise ValueError("Product smoke requires a disposable user-data profile in /private/tmp")
    documents = profile / "Documents"
    documents.mkdir(parents=True, mode=0o700)
    data = profile / "data"
    kb = KnowledgeService(data, documents_dir=documents, documents_sandbox=documents)
    try:
        library = kb.connect(None)
        if library.state != "ready":
            raise RuntimeError("Synthetic product library did not open")
        folder = kb.create_folder("Product smoke recordings")
        allowed_word = "SKAZ-FIXTURE-" + secrets.token_hex(5).upper()
        forbidden_word = "SKAZ-OUTSIDE-" + secrets.token_hex(5).upper()
        allowed = kb.create_material(folder.id, ALLOWED_TITLE, "recording", [
            FragmentInput(f"The synthetic observing station reported the tracking code {allowed_word}.",
                          start_ms=12000, end_ms=16200, speaker="Fixture narrator"),
        ])
        outside = kb.create_material(folder.id, OUTSIDE_TITLE, "recording", [
            FragmentInput(f"The separate synthetic recording reported the tracking code {forbidden_word}.",
                          start_ms=19000, end_ms=24000, speaker="Fixture narrator"),
        ])
        print(json.dumps({
            "libraryId": library.library_id,
            "allowed": {"id": allowed.manifest.id, "title": ALLOWED_TITLE, "word": allowed_word, "seg": 1},
            "outside": {"id": outside.manifest.id, "title": OUTSIDE_TITLE, "word": forbidden_word, "seg": 1},
        }))
    finally:
        kb.close()


if __name__ == "__main__":
    main()
