"""Isolated SKAZ agent search on a passage corpus. No user profile or library is loaded."""

from __future__ import annotations

import sys
from contextlib import closing
from pathlib import Path
from tempfile import TemporaryDirectory

sys.path.append(str(Path(__file__).resolve().parents[2] / "src"))

from skaz.knowledge.index import indexer
from skaz.knowledge.index.scanner import ScannedMaterial, ScanResult
from skaz.knowledge.index.search import search
from skaz.knowledge.library.library import FolderEntry, MaterialFiles
from skaz.knowledge.markdown.source import Fragment, MaterialManifest
from skaz.knowledge.store.database import KnowledgeDatabase

_DATABASE = "skaz-benchmark.sqlite3"
_STAMP = "2026-01-01T00:00:00Z"


def build_index(root: Path, documents: list[tuple[str, str, str | list[str]]]) -> None:
    """Index (corpus id, title, passage) using the normal SKAZ scan and FTS writer."""
    if not documents or len({doc_id for doc_id, _, _ in documents}) != len(documents):
        raise ValueError("A nonempty corpus with unique document IDs is required")

    scan = ScanResult()
    folder_path = "Materials/Benchmark"
    folder = FolderEntry("fld-benchmark", "Benchmark", True, _STAMP, root / folder_path)
    scan.folders.append(folder)
    scan.folder_paths[folder.id] = folder_path
    for doc_id, title, text in documents:
        # SKAZ material IDs have a restricted alphabet. Keep corpus IDs lossless and
        # avoid using arbitrary document titles or raw IDs as filesystem paths.
        material_id = "mat-" + doc_id.encode("utf-8").hex()
        manifest = MaterialManifest(
            id=material_id, kind="text", status="ready", title=title, folder=folder.id, created_at=_STAMP
        )
        directory = f"{folder_path}/{material_id}"
        source = f"{directory}/source.md"
        fragments = (
            [Fragment(seg=1, text=text)]
            if isinstance(text, str)
            else [Fragment(seg=i, text=s.strip()) for i, s in enumerate(text, 1) if s.strip()]
        )
        files = MaterialFiles(
            manifest,
            title,
            folder.id,
            root / directory,
            root / source,
            fragments,
        )
        scan.materials.append(ScannedMaterial(files, directory, source))

    # Publish only a completed index. No material files are written or read.
    root.mkdir(parents=True, exist_ok=True)
    with TemporaryDirectory(dir=root) as tmp:
        database = Path(tmp) / _DATABASE
        with closing(KnowledgeDatabase(database)) as db:
            indexer.replace_index(db, scan)
        database.replace(root / _DATABASE)


class SearchIndex:
    """Return the material hits of the agent's evidence search in their native order."""

    def __init__(self, root: Path) -> None:
        path = root / _DATABASE
        if not path.is_file():
            raise FileNotFoundError(path)
        self._db = KnowledgeDatabase(path)

    def search(self, query: str, limit: int = 8) -> list[dict[str, str]]:
        hits = search(self._db, query, limit=limit, evidence=True)
        if hits.degraded:
            raise RuntimeError("SKAZ search failed. This is not an empty result.")
        return [
            {
                "id": bytes.fromhex(hit.material_id.removeprefix("mat-")).decode("utf-8"),
                "title": hit.material_title,
                "snippet": "".join(f"**{p.text}**" if p.match else p.text for p in hit.snippet),
            }
            for hit in hits.fragments
        ]

    def close(self) -> None:
        self._db.close()
