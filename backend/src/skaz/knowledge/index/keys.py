"""Stable lookup keys shared by imports, schema backfill and searches."""
from __future__ import annotations

import re
from urllib.parse import unquote, urlsplit, urlunsplit

from ..markdown.text import name_key

_DOI_HOSTS = frozenset({"doi.org", "dx.doi.org", "www.doi.org"})
_DOI = re.compile(r"^(10\.\d{4,9}/\S+)$")
_PUBLISHER_DOI = re.compile(r"/doi/(?:abs/|full/|pdf/|epdf/)?(10\.\d{4,9}/[^?#\s]+)", re.IGNORECASE)


def search_key(text: str) -> str:
    """Do not relax filenames, source identity or the verbatim snippet."""
    return name_key(text).replace("ё", "е")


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
