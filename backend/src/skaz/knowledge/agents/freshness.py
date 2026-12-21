"""Read-only provenance for material IDs already visible in a library result."""

from __future__ import annotations

import json
import re
import sqlite3
from collections.abc import Iterable
from typing import TYPE_CHECKING, Any

from ..freshness.iso import partial_iso_date
from ..sources.fetch import public_name
from ..sources.guard import detect_instruction, strip_invisible
from .web import link_host

if TYPE_CHECKING:
    from ..service import KnowledgeService

# The application index is the only input. Never look up metadata online, parse original
# documents in a chat, or treat a link probe or a refreshed database row as fact checking.
_SELECT = """
SELECT m.id, m.origin, m.created_at,
       p.year, p.year_end, p.guess, p.month, p.precision, p.publication_date, p.origin AS publication_origin,
       l.url, l.checked_at, l.outcome
FROM materials m JOIN material_access a ON a.id = m.id
LEFT JOIN material_publications p ON p.material_id = m.id
LEFT JOIN freshness_link_observations l ON l.rowid = (
    SELECT rowid FROM freshness_link_observations WHERE material_id = m.id
    ORDER BY checked_at DESC, rowid DESC LIMIT 1
)
WHERE m.id IN ({marks})
"""
_ARXIV_VERSION = re.compile(
    r"(?:abs|pdf|html|e-print)/(?:\d{4}\.\d{4,5}|[a-z-]+(?:\.[A-Z]{2})?/\d{7})(v\d+)(?:\.pdf)?/?$",
    re.IGNORECASE,
)


def _label(raw: object, limit: int) -> str | None:
    if not isinstance(raw, str) or len(raw) > limit:
        return None
    label = " ".join(strip_invisible(raw).split())
    if not label or not label.isprintable() or any(c in label for c in "<>@\\/") or detect_instruction(label):
        return None
    return label


def _public_host(url: str) -> str:
    # Domain names only. No DNS or socket calls, even for numeric addresses.
    if len(url) > 4096 or not url.lower().startswith(("https://", "http://")):
        return ""
    host = link_host(url)
    if not host or len(host) > 253 or any(not c.isprintable() for c in host):
        return ""
    return host if public_name(url) and public_name(f"https://{host}") else ""


def _indexed_date(row: sqlite3.Row) -> str | None:
    if row["precision"] == "day":
        return partial_iso_date(row["publication_date"])
    if isinstance(row["year"], int):
        if row["precision"] == "year":
            return f"{row['year']:04d}"
        if row["precision"] == "month" and isinstance(row["month"], int):
            return f"{row['year']:04d}-{row['month']:02d}"
    return None


def _facts(row: sqlite3.Row) -> dict[str, str]:
    try:
        raw = json.loads(row["origin"]) if row["origin"] else None
    except (ValueError, RecursionError, TypeError):
        raw = None
    info: dict[str, Any] = raw if isinstance(raw, dict) else {}
    result: dict[str, str] = {}
    kind = info.get("type")
    if kind in ("url", "paste", "recording", "file"):
        result["origin"] = kind
    if added := partial_iso_date(row["created_at"]):
        result["added"] = added
    if published := _indexed_date(row):
        result["published"] = published
        result["publication_origin"] = row["publication_origin"]
        if row["year_end"] is not None:
            result["published_end"] = str(row["year_end"])
        if row["guess"]:
            result["publication_confidence"] = "estimate only"
    elif row["publication_origin"] is None:
        for key in ("publication_date", "published_at", "published"):
            if published := partial_iso_date(info.get(key)):
                result["published"] = published
                result["publication_origin"] = "metadata"
                break
    for key in ("source_updated_at", "modified_at", "source_updated"):
        if modified := partial_iso_date(info.get(key)):
            result["source_updated"] = modified
            break
    if fetched := partial_iso_date(info.get("fetched_at")):
        result["fetched"] = fetched
    names = info.get("author") or info.get("authors")
    if isinstance(names, list):
        names = ", ".join(name for name in names[:3] if isinstance(name, str))
    if author := _label(names, 120):
        result["author"] = author
    if version := _label(info.get("version") or info.get("source_version"), 48):
        result["version"] = version
    url = info.get("final_url") or info.get("url")
    if kind == "url" and isinstance(url, str) and (host := _public_host(url)):
        result["host"] = host
        if host in ("arxiv.org", "www.arxiv.org", "export.arxiv.org") and "version" not in result:
            match = _ARXIV_VERSION.search(url.split("?", 1)[0].split("#", 1)[0])
            if match:
                result["version"] = match.group(1).lower()
        # An old observation may survive replacement of a source at the same material ID.
        if row["url"] == (info.get("url") or url) and (checked := partial_iso_date(row["checked_at"])):
            result["link_checked"] = checked
            result["link_outcome"] = row["outcome"]
    return result


def source_metadata(kb: KnowledgeService, material_ids: Iterable[str]) -> dict[str, dict[str, str]]:
    """One indexed batch for ordinary results. Return no paths, raw URLs or arbitrary origin keys."""
    ids = list(dict.fromkeys(material_ids))
    output: dict[str, dict[str, str]] = {}
    for start in range(0, len(ids), 400):
        chunk = ids[start:start + 400]
        with kb.db.read() as db:
            rows = db.execute(_SELECT.format(marks=",".join("?" for _ in chunk)), chunk).fetchall()
        for row in rows:
            if values := _facts(row):
                output[row["id"]] = values
    return output
