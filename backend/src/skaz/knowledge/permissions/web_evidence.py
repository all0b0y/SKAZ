"""Optional provenance cues for screened web results. They never grant or deny access."""
from __future__ import annotations

import re
from urllib.parse import unquote, urlsplit

# Only explicit destinations and section labels count. Articles can mention forums
# or include a comment section without being forum posts themselves.
_DISCUSSION_PATH = re.compile(
    r"/(?:forums?|threads?|discussions?|comments?|viewtopic\.php|showthread\.php)(?:/|$)"
)
_COMMENT_ANCHOR = re.compile(r"(?:comments?|issuecomment|discussion_r)(?:[-_]?\d+)?")
_COMMENT_QUERY = re.compile(r"(?:^|&)(?:comment_?id|replytocom)=\d+(?:&|$)")
_DISCUSSION_TITLE = re.compile(
    r"^(?:forums?|discussion thread|форум|комментарии)\s*[:|—–-]\s+"
    r"|(?:^|\s)[|—–-]\s*(?:forums?|discussion thread|форум|комментарии)$"
)


def discussion_hint(url: str, title: str) -> dict[str, str]:
    """A missing hint says nothing about reliability. Only inspect already screened metadata."""
    parts = urlsplit(url)
    host = (parts.hostname or "").removeprefix("www.")
    if (host.startswith(("forum.", "forums.", "discuss.", "discussions."))
            or _DISCUSSION_PATH.search(unquote(parts.path).casefold())
            or _COMMENT_ANCHOR.fullmatch(unquote(parts.fragment).casefold())
            or _COMMENT_QUERY.search(parts.query.casefold())
            or _DISCUSSION_TITLE.search(title.strip().casefold())):
        return {"source_hint": "discussion"}
    return {}
