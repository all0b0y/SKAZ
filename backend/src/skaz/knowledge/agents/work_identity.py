"""Per-answer identity hints. No titles, raw links, queries or page text leave this index."""
from __future__ import annotations

import hashlib
import re
from dataclasses import dataclass, field
from typing import TYPE_CHECKING, Any
from urllib.parse import unquote, urlsplit

from ..index.keys import doi_of, url_key
from ..science.ids import is_openalex_work, normalize_doi, split_arxiv

if TYPE_CHECKING:
    from ..service import KnowledgeService

_MAX_KEYS = 4096


def _digest(key: str) -> bytes:
    return hashlib.sha256(key.encode("utf-8", "replace")).digest()


def _identify(row: dict[str, Any]) -> tuple[set[bytes], set[str]]:
    keys: set[bytes] = set()
    versions: set[str] = set()

    def paper(value: str) -> None:
        if doi := normalize_doi(value):
            keys.add(_digest("doi:" + doi))
        if parsed := split_arxiv(value):
            keys.add(_digest("arxiv:" + parsed[0].lower()))
            if parsed[1]:
                versions.add(parsed[1])
        if is_openalex_work(value):
            keys.add(_digest("oa:" + value))

    for name in ("doi", "arxiv_id", "openalex_id"):
        if isinstance(value := row.get(name), str):
            paper(value)
    if isinstance(version := row.get("arxiv_version"), str) and re.fullmatch(r"v[0-9]{1,8}", version):
        versions.add(version)
    for name in ("url", "alternate_url"):
        url = row.get(name)
        if not isinstance(url, str):
            continue
        try:
            parsed = urlsplit(url)
        except ValueError:
            continue
        if parsed.scheme not in {"http", "https"} or not parsed.hostname:
            continue
        if normalized := url_key(url):
            keys.add(_digest(normalized))
        host = parsed.hostname.removeprefix("www.")
        if host in {"arxiv.org", "export.arxiv.org"}:
            paper("https://arxiv.org" + parsed.path)
        elif host == "openalex.org":
            paper(unquote(parsed.path.lstrip("/")))
        elif doi := doi_of(url):
            paper(doi)
    return keys, versions


@dataclass(eq=False)
class _Work:
    keys: set[bytes] = field(default_factory=set)
    versions: set[str] = field(default_factory=set)
    results: int = 0
    opened: bool = False
    discussion: bool = False
    retracted: bool = False

    def merge(self, other: _Work) -> None:
        self.keys.update(other.keys)
        self.versions.update(other.versions)
        self.results += other.results
        self.opened |= other.opened
        self.discussion |= other.discussion
        self.retracted |= other.retracted


class WorkIndex:
    def __init__(self) -> None:
        self.by_key: dict[bytes, _Work] = {}
        self.clipped = False

    def observe(self, row: dict[str, Any], *, opened: bool = False) -> None:
        keys, versions = _identify(row)
        if not keys:
            return
        if len(self.by_key) + len(keys - self.by_key.keys()) > _MAX_KEYS:
            self.clipped = True
            return
        # A later catalog row may bridge two previously separate results (DOI and preprint).
        group = _Work(keys, versions, int(not opened), opened, row.get("source_hint") == "discussion",
                      row.get("is_retracted") is True)
        for previous in {self.by_key[key] for key in keys if key in self.by_key}:
            group.merge(previous)
        for key in group.keys:
            self.by_key[key] = group

    def summary(self) -> dict[str, Any]:
        works = set(self.by_key.values())
        if not works:
            return {}
        listed = [work for work in works if work.results]
        return {
            "result_rows": sum(work.results for work in listed),
            "distinct_results": len(listed),
            "unopened_results": sum(not work.opened for work in listed),
            "opened_sources": sum(work.opened for work in works),
            "multiple_versions": sum(len(work.versions) > 1 for work in works),
            "discussion_sources": sum(work.discussion for work in works),
            "retraction_flags": sum(work.retracted for work in works),
            "truncated": self.clipped,
        }


def library_overlap(kb: KnowledgeService, read: set[str], identities: dict[bytes, _Work]) -> dict[str, Any]:
    """Compare only already opened, currently visible material keys. Never send their URLs to a tool."""
    if not read or not identities:
        return {}
    matched: set[str] = set()
    different: set[str] = set()
    ids = sorted(read)
    for start in range(0, len(ids), 400):
        chunk = ids[start:start + 400]
        marks = ",".join("?" for _ in chunk)
        with kb.db.read() as db:
            rows = db.execute(f"SELECT material_id, kind, value FROM material_keys "
                              f"WHERE material_id IN ({marks})", chunk).fetchall()
        for row in rows:
            keys, versions = _identify({row["kind"]: row["value"]})
            for key in keys:
                work = identities.get(key)
                if work is None:
                    continue
                matched.add(row["material_id"])
                if versions and work.versions - versions:
                    different.add(row["material_id"])
    if not matched:
        return {}
    return {"library_matches": len(matched), "matching_materials": sorted(matched)[:8],
            "other_versions_seen": sorted(different)[:8]}
