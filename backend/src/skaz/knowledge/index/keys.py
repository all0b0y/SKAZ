"""Stable lookup keys shared by imports, schema backfill and searches."""
from __future__ import annotations

import re
import unicodedata
from urllib.parse import unquote, urlsplit, urlunsplit

from ..markdown.text import name_key

_DOI_HOSTS = frozenset({"doi.org", "dx.doi.org", "www.doi.org"})
_DOI = re.compile(r"^(10\.\d{4,9}/\S+)$")
_PUBLISHER_DOI = re.compile(r"/doi/(?:abs/|full/|pdf/|epdf/)?(10\.\d{4,9}/[^?#\s]+)", re.IGNORECASE)


def search_key(text: str) -> str:
    """Do not relax filenames, source identity or the verbatim snippet."""
    return name_key(text).replace("ё", "е")


_HYPHENS = str.maketrans("‐‑‒–−", "-----")


def identifiers(query: str) -> tuple[re.Pattern[str], ...]:
    """Match alphanumeric codes and standalone numbers. A trailing * explicitly means prefix."""
    normalized = unicodedata.normalize("NFC", query).translate(_HYPHENS).strip()
    numbers = tuple(
        re.compile(r"(?<!\w)(?<!\d[.,])" + re.escape(n) + r"(?!\w|[.,]\d)")
        for n in dict.fromkeys(re.findall(r"(?<!\w)(?<!\d[.,])\d+(?:[.,]\d+)?(?!\w|\*|[.,]\d)", normalized))
    )
    tokens = re.findall(r"\w+(?:-\w+)*\*?", normalized)
    return numbers + tuple(
        re.compile(r"(?<![\w-])" + re.escape(token.rstrip("*").casefold().replace("ё", "е"))
                   + ("" if token.endswith("*") else r"(?![\w-])"))
        for token in dict.fromkeys(tokens)
        if any(c.isdigit() for c in token) and any(c.isalpha() for c in token)
    )


def matches_identifiers(text: str, query: str) -> bool:
    """Keep the code's boundaries, hyphens, script and leading zeros across all indexes."""
    haystack = unicodedata.normalize("NFC", text).translate(_HYPHENS).casefold().replace("ё", "е")
    return all(pattern.search(haystack) for pattern in identifiers(query))


def url_key(url: str | None) -> str | None:
    """The address compared for \"the same link\" (see the module note); ``None`` when it isn't one."""
    if not url:
        return None
    try:
        parts = urlsplit(url.strip())
        port = parts.port
    except ValueError:
        return None
    scheme = parts.scheme.lower()
    host = (parts.hostname or "").lower().rstrip(".")
    if scheme not in ("http", "https") or not host:
        return None
    if ":" in host:
        host = f"[{host}]"
    if port is not None and (scheme, port) not in (("http", 80), ("https", 443)):
        host = f"{host}:{port}"
    path = parts.path or "/"
    if len(path) > 1 and path.endswith("/"):
        path = path[:-1]
    return urlunsplit((scheme, host, path, parts.query, ""))


def doi_of(url: str | None) -> str | None:
    """The DOI a link names (lower case), else ``None``."""
    if not url:
        return None
    try:
        parts = urlsplit(url.strip())
    except ValueError:
        return None
    host = (parts.hostname or "").lower().rstrip(".")
    path = unquote(parts.path)
    found: str | None = None
    if host in _DOI_HOSTS:
        match = _DOI.match(path.lstrip("/"))
        found = match.group(1) if match else None
    else:
        match = _PUBLISHER_DOI.search(path)
        found = match.group(1) if match else None
    return found.rstrip("/").lower() if found else None
