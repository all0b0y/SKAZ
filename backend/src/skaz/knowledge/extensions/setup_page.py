"""The text and links of a page that explains how to install or connect something."""
from __future__ import annotations

import re
from dataclasses import dataclass, field
from html.parser import HTMLParser
from urllib.parse import urljoin

_SKIPPED = frozenset({"script", "style", "noscript", "template", "svg", "head", "iframe"})
_BLOCKS = frozenset({
    "p", "div", "section", "article", "main", "header", "footer", "aside", "nav", "li", "ul", "ol", "dl",
    "dt", "dd", "tr", "table", "blockquote", "pre", "figure", "h1", "h2", "h3", "h4", "h5", "h6", "br", "hr",
    "details", "summary", "form", "button",
})
_VOID = frozenset({"br", "hr", "img", "input", "meta", "link", "source", "wbr", "area", "base", "col"})


@dataclass(frozen=True)
class Page:
    url: str
    title: str
    text: str
    #: ``(words, address)`` in the order of the page, each address once.
    links: tuple[tuple[str, str], ...] = ()
    #: The skills found in a repository, as ``{"name", "url"}``.
    skills: tuple[dict[str, str], ...] = ()
    files: tuple[str, ...] = field(default=())
    #: A repository page can combine a file listing and text from different hosts.
    sources: tuple[str, ...] = ()


class _Reader(HTMLParser):
    def __init__(self, base: str) -> None:
        super().__init__(convert_charrefs=True)
        self.base = base
        self.title = ""
        self.parts: list[str] = []
        self.links: dict[str, str] = {}
        self._skip = 0
        self._in_title = False
        self._pre = 0
        self._link: tuple[str, int] | None = None

    def _line(self) -> None:
        if self.parts and not self.parts[-1].endswith("\n"):
            self.parts.append("\n")

    def handle_starttag(self, tag: str, attrs: list[tuple[str, str | None]]) -> None:
        if tag == "title" and not self.title:
            self._in_title = True
        if tag in _SKIPPED:
            self._skip += 1
        if tag in _BLOCKS and not self._skip:
            self._line()
            if tag == "li":
                self.parts.append("- ")
            elif len(tag) == 2 and tag[0] == "h" and tag[1].isdigit():
                self.parts.append("#" * int(tag[1]) + " ")
        if tag == "pre":
            self._pre += 1
        href = dict(attrs).get("href")
        if tag == "a" and href and not self._skip:
            try:
                target = urljoin(self.base, href.strip())
            except ValueError:
                return
            if target.startswith(("https://", "http://")):
                self._link = target.split("#", 1)[0], len(self.parts)

    def handle_endtag(self, tag: str) -> None:
        if tag == "title":
            self._in_title = False
        if tag in _SKIPPED and self._skip:
            self._skip -= 1
        if tag == "pre" and self._pre:
            self._pre -= 1
        if tag in _BLOCKS and tag not in _VOID and not self._skip:
            self._line()
        if tag == "a" and self._link is not None:
            url, start = self._link
            words = " ".join("".join(self.parts[start:]).split())[:100]
            if words or url not in self.links:
                self.links.setdefault(url, words)
            self._link = None

    def handle_data(self, data: str) -> None:
        if self._in_title:
            self.title += data
        if self._skip:
            return
        self.parts.append(data if self._pre else re.sub(r"\s+", " ", data))


def html_page(url: str, body: str) -> Page:
    reader = _Reader(url)
    reader.feed(body)
    reader.close()
    text = re.sub(r"[ \t]+\n", "\n", "".join(reader.parts))
    return Page(url, " ".join(reader.title.split())[:200], re.sub(r"\n{3,}", "\n\n", text).strip(),
                tuple((words, link) for link, words in reader.links.items()))


_USEFUL = re.compile(r"mcp|skill|install|setup|set-up|config|connect|auth|token|api.?key|github\.com|readme|"
                     r"getting.?started|quick.?start|docs", re.I)


def shown_links(page: Page, find: str | None) -> list[tuple[str, str]]:
    """Choose a display order before numbering, including a search in labels and addresses."""
    needle = (find or "").casefold()
    links = [(label, url) for label, url in page.links
             if needle in (label + " " + url).casefold()]
    return sorted(links, key=lambda pair: not _USEFUL.search(" ".join(pair)))
