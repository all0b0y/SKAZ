"""Full text as plain text (decision 3c′): TEI XML, an arXiv HTML page or an open article page.

Never a PDF: no PDF is downloaded or parsed here. The text is external data, never instructions —
callers hand it to agents through ``untrusted_block``.
"""

from __future__ import annotations

import re
from collections.abc import Iterable
from typing import TYPE_CHECKING
from unicodedata import normalize
from urllib.parse import parse_qsl, unquote, urlsplit

from lxml import etree  # type: ignore[import-untyped]

from ..sources.fetch import Fetched
from ..sources.fragments import Paragraph
from ..sources.html import ArticleRejected, decode_html, extract_article, extract_page
from ..sources.web_page import HTML_TYPES
from .ids import split_arxiv

if TYPE_CHECKING:
    from ..api.schemas_science import KbScienceWork

_TEI = "{http://www.tei-c.org/ns/1.0}"
#: Less than this is a stub (a landing page, a "no HTML version" note), not the article.
MIN_TEXT_LETTERS = 1500
MIN_TEI_LETTERS = 500
#: Long enough to recognise a passage rather than isolated words shared with the paper.
_PASSAGE = 32
_PARAGRAPH_LETTERS = 80
_SENTENCE_END = re.compile(r"""[.!?…。！？؟।]["'»”’)\]]*$""")
_ENTRY = re.compile(r"^[ \t]*(?:#{1,6}\s|[-*+•]\s|(?:\d+[.)]|\[\d+\])\s|\w+://\S+|\[[^\n\]]+\]\()")
# In plain text a table of contents often has no bullets, just a column of page numbers.
_PAGE_NUMBERS = re.compile(r"(?:^.*[ .\t]\d+[ \t]*(?:\n|$)){3,}", re.MULTILINE)


#: A stub abstract some sources send in place of a real one («Research article: <title>»).
_STUB_PREFIXES = ("research article:", "preprint:", "article:")
_SUBSTANTIVE = re.compile(
    r"\b(we|our|this (?:paper|study|work|article)|propos\w*|present\w*|investigat\w*|"
    r"evaluat\w*|demonstrat\w*|results? (?:show|suggest|indicate)|experiment\w*)\b", re.IGNORECASE,
)


def is_real_abstract(abstract: str | None, title: str | None = None) -> bool:
    text = (abstract or "").strip()
    if len(text) < 80 or text.lower().startswith(_STUB_PREFIXES):
        return False
    if title and text.lower() == title.strip().lower():
        return False
    return not ("proceedings of " in text.lower() and not _SUBSTANTIVE.search(text))


class PdfUrl(str):
    """An address explicitly identified as a PDF by the catalogue or article page."""


def is_pdf_url(url: str) -> bool:
    """Recognise an explicit PDF address without requesting it."""
    if isinstance(url, PdfUrl):
        return True
    try:
        parts = urlsplit(url)
    except ValueError:
        return False
    path = unquote(parts.path).lower().rstrip("/")
    if path.endswith(".pdf") or (parts.hostname in ("arxiv.org", "export.arxiv.org")
                                 and path.startswith("/pdf/")):
        return True
    return any(name.lower() in ("format", "type") and value.lower() in ("pdf", "application/pdf")
               for name, value in parse_qsl(parts.query))


def arxiv_copy(work: KbScienceWork) -> str | None:
    if work.arxiv_id:
        return work.arxiv_id
    for loc in work.locations:
        if loc.kind == "arxiv_html" and (found := split_arxiv(loc.url)):
            return found[0]
    for alt in work.access.free_alternative_ids:
        if alt.startswith("arxiv:") and (found := split_arxiv(alt)):
            return found[0]
    return None


def open_pages(work: KbScienceWork) -> list[str]:
    pages = [
        PdfUrl(loc.url) if loc.is_pdf else loc.url
        for loc in work.locations if loc.open_access and loc.kind == "open_page"
    ]
    pages.extend(alt for alt in work.access.free_alternative_ids if alt.startswith(("https://", "http://")))
    return list(dict.fromkeys(pages))


def listed_pdf(work: KbScienceWork) -> PdfUrl | None:
    """What is known even if no text page answered."""
    if arxiv_id := arxiv_copy(work):
        return PdfUrl(f"https://arxiv.org/pdf/{arxiv_id}")
    return next((PdfUrl(url) for url in open_pages(work) if is_pdf_url(url)), None)


def _letters(text: str) -> str:
    return "".join(char for char in normalize("NFKC", text).casefold() if char.isalpha())


def _prose(block: str, *, short_file: bool = False) -> bool:
    """A sentence, however short, or a sustained paragraph even without sentence punctuation."""
    if _ENTRY.match(block):
        return False
    size = len(block) if short_file else sum(char.isalpha() for char in block)
    if size < _PARAGRAPH_LETTERS and not _SENTENCE_END.search(block):
        return False
    # Initials, abbreviations and numbered entries can contain full stops too. A run of names
    # or titles starts most words with capitals, unlike prose (including scripts without case).
    starts = re.findall(r"\b[^\W\d_]", block)
    return len(starts) < 3 or sum(char.isupper() for char in starts) * 2 <= len(starts)


def file_has_body(text: str, abstract: str | None) -> bool:
    # Preserve hard wrapping, but never join separate list entries into an apparent paragraph.
    lines = ("" if _ENTRY.match(line) else line for line in text.splitlines())
    blocks = re.split(r"\n[ \t]*\n", _PAGE_NUMBERS.sub("\n\n", "\n".join(lines)).strip())
    prose = "\n\n".join(block for block in blocks if _prose(block.strip(), short_file=not abstract))
    return has_body(prose, abstract) if abstract else len(prose) >= 80


def has_body(text: str, abstract: str | None, minimum: int = MIN_TEXT_LETTERS) -> bool:
    """Count letters outside the catalogue abstract. Keep the original text intact for quoting."""
    total = sum(char.isalpha() for char in text)
    if total < minimum:
        return False
    if not abstract or total >= minimum + len(abstract):
        return True

    known, printed = _letters(abstract), _letters(text)
    if len(printed) >= minimum + len(known):
        return True
    if known in printed:
        return False

    # Headings can split a structured abstract even after removing spacing and punctuation.
    # Count the union of matching passages, without subtracting the gaps between them.
    passages = {known[i : i + _PASSAGE] for i in range(len(known) - _PASSAGE + 1)}
    end = 0
    for i in range(len(printed) - _PASSAGE + 1):
        if printed[i : i + _PASSAGE] in passages:
            total -= i + _PASSAGE - max(i, end)
            if total < minimum:
                return False
            end = i + _PASSAGE
    return True


def tei_text(body: bytes, abstract: str | None = None) -> str | None:
    """The body of a GROBID TEI document: section heads and paragraphs; ``None`` when there is none."""
    parser = etree.XMLParser(resolve_entities=False, no_network=True, huge_tree=False, load_dtd=False)
    try:
        root = etree.fromstring(body, parser=parser)
    except etree.XMLSyntaxError:
        return None
    text_body = root.find(f"{_TEI}text/{_TEI}body")
    if text_body is None:
        return None
    blocks: list[str] = []
    prose: list[str] = []
    for node in text_body.iter(f"{_TEI}head", f"{_TEI}p"):
        line = " ".join("".join(node.itertext()).split())
        if line:
            blocks.append(line)
            if node.tag == f"{_TEI}p" and _prose(line):
                prose.append(line)
    return "\n\n".join(blocks) if has_body("\n\n".join(prose), abstract, MIN_TEI_LETTERS) else None


def body_blocks(paragraphs: Iterable[Paragraph]) -> str:
    # Headings and lists belong in a quotation, but cannot establish that a page contains
    # an article. Some catalogues also put each entry in a separate paragraph.
    return "\n\n".join(
        p.text for p in paragraphs if p.role in ("paragraph", "quote") and _prose(p.text)
    )


def _without_lists(html: str) -> str | None:
    """Measure separately when inline links or hard breaks could have become one long block."""
    if not re.search(r"<(?:a|br)\b", html, re.I):
        return None
    root = etree.HTML(html, parser=etree.HTMLParser(no_network=True))
    if root is None:
        return None
    links = []
    for node in root.iter("a"):
        if not node.get("href"):
            continue
        # Keep linked words inside a sentence. A standalone link has no prose on either side.
        sibling = node.getprevious()
        before = sibling.tail if sibling is not None else node.getparent().text
        if not any(c.isalpha() for c in (before or "") + (node.tail or "")):
            links.append(node)
    breaks = list(root.iter("br"))
    if len(links) < 2 and len(breaks) < 2:
        return None
    for node in links:
        node.clear(keep_tail=True)
    for node in breaks:
        node.tag = "hr"
    return str(etree.tostring(root, method="html", encoding="unicode"))


def page_text(fetched: Fetched, abstract: str | None = None) -> str | None:
    """The article text of an HTML page; ``None`` when it is not HTML or holds too little text."""
    if fetched.content_type not in HTML_TYPES:
        return None
    try:
        url = urlsplit(fetched.url)
        arxiv = url.hostname in ("arxiv.org", "export.arxiv.org") and url.path.startswith("/html/")
        extract = extract_page if arxiv else extract_article
        html = decode_html(fetched.body, fetched.charset)
        extraction = extract(html)
        minimum = 3 * MIN_TEXT_LETTERS if extraction.password_fields else MIN_TEXT_LETTERS
        if not has_body(body_blocks(extraction.paragraphs), abstract, minimum):
            return None
        unlinked = _without_lists(html)
        if unlinked and not has_body(body_blocks(extract(unlinked).paragraphs), abstract, minimum):
            return None
    except ArticleRejected:
        return None
    return "\n\n".join(p.text for p in extraction.paragraphs)
