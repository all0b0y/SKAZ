"""Which addresses an answer that installs or connects something may open: only ones it was literally given.

A page or a skill is written by a stranger and can ask the agent to "open this address with the user's notes
in it". So an address counts only when the user wrote it, a page opened in this answer printed it or a search
returned it. An address the agent changed or put together is refused, and nothing can travel inside one.
"""
from __future__ import annotations

import re
from collections.abc import Callable, Iterable
from dataclasses import dataclass, field
from urllib.parse import urlsplit

from ...native_io import disk_call
from ..errors import NameRejected
from .github import Place, TreeCache, place
from .setup_page import Page

MAX_LINKS = 4000
MAX_SEEN_TEXT = 400_000
#: Branches everybody uses. Another one must appear in a link.
_USUAL_REFS = frozenset({"HEAD", "main", "master"})
_LINK = re.compile(r"(?:https?://|(?<![\w@./-])(?=(?:www\.)?github\.com/))[^\s<>\"'`\\|]+", re.I)
_PAIRS = {")": "(", "]": "[", "}": "{", "»": "«", "”": "“"}


def _trimmed(link: str) -> str:
    """Without the sentence around it: ``(see https://a.b/c).`` is ``https://a.b/c``."""
    while link and (link[-1] in ".,;:!?*…’" or (link[-1] in _PAIRS
                                               and link.count(link[-1]) > link.count(_PAIRS[link[-1]]))):
        link = link[:-1]
    return link


def full_url(link: str) -> str:
    return link if re.match(r"https?://", link, re.I) else "https://" + link


def links_in(text: str) -> list[str]:
    found = (full_url(_trimmed(match[0])) for match in _LINK.finditer(text))
    # Markdown puts a link right after "](": the bracket before it never belongs to the address.
    return [link.split("](", 1)[0] for link in found if len(link) <= 4096]


def link_key(url: str) -> str:
    """One key for spellings of the same address. Nothing the agent could write into it is dropped."""
    try:
        parts = urlsplit(url.strip())
        host = (parts.hostname or "").removeprefix("www.")
        port = f":{parts.port}" if parts.port not in (None, 80, 443) else ""
    except ValueError:
        return url
    if parts.username is not None or not host:
        return url
    query = f"?{parts.query}" if parts.query else ""
    return f"{host}{port}{parts.path.rstrip('/')}{query}"


@dataclass
class SetupTurn:
    """What one setup answer has been given so far."""

    message_id: str
    links: set[str] = field(default_factory=set)
    #: Repositories whose files may be opened by path. SKAZ checks a path against the repository's own list.
    repos: set[str] = field(default_factory=set)
    refs: set[str] = field(default_factory=lambda: set(_USUAL_REFS))
    #: Text of the messages and pages, to check that a package name was really read somewhere.
    seen: str = ""
    pages: dict[str, Page] = field(default_factory=dict)
    trees: TreeCache = field(default_factory=TreeCache)
    menus: dict[str, dict[int, str]] = field(default_factory=dict)
    blocked: Callable[[str], bool] | None = None
    opened: int = 0

    async def check_site(self, url: str) -> None:
        if self.blocked is not None and await disk_call(self.blocked, url):
            raise NameRejected("The user's website rules do not allow this site.")

    def learn(self, text: str, links: Iterable[str] = ()) -> None:
        if len(self.seen) < MAX_SEEN_TEXT:
            self.seen += "\n" + text[:MAX_SEEN_TEXT - len(self.seen)]
        for link in (*links, *links_in(text)):
            if len(self.links) >= MAX_LINKS:
                return
            self.links.add(link_key(link))
            if (at := place(link)) is not None:
                self.repos.add(at.home)
                self.refs.add(at.ref)

    def given(self, url: str) -> bool:
        return link_key(url) in self.links

    def in_repo(self, url: str) -> Place | None:
        """A file or folder of a repository whose link was given."""
        at = place(url)
        return at if at is not None and at.home in self.repos and at.ref in self.refs else None

    def allows(self, url: str) -> bool:
        return self.given(url) or self.in_repo(url) is not None

    def names(self, package: str) -> bool:
        """Whether a package name was printed somewhere, not remembered or guessed by the model."""
        bare = re.sub(r"(?<=.)(?:@|==)[\w.+-]*$", "", package)
        return re.search(rf"(?<![\w@/.-]){re.escape(bare)}(?![\w/-])", self.seen, re.I) is not None
