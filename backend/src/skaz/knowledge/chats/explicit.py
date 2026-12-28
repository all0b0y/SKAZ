"""One bounded text window per material, independent of how many controls point at it."""
from __future__ import annotations

from collections.abc import Iterable
from dataclasses import dataclass

from ..agents.prompting import untrusted_block
from ..markdown.source import Fragment
from ..markdown.text import format_timestamp


@dataclass(frozen=True)
class Window:
    state: str
    section: str = ""
    useful: int = 0
    from_seg: int | None = None
    start_char: int | None = None
    error: str | None = None


@dataclass(frozen=True)
class Document:
    key: str
    label: str
    header: str
    fragments: list[Fragment]
    quoted: frozenset[int]
    selected: bool
    pages: tuple[int, ...] = ()
    region: str = ""

    def fit(self, chars: int, byte_limit: int) -> Window:
        # Budget includes labels, metadata, escaping, delimiters, continuation and separators.
        base = untrusted_block(self.label, self.header)
        room = chars - len(base) - 2
        remaining = byte_limit - len(base.encode()) - 2
        if self.region:
            snippet = "\nSelected area (text only): " + self.region
            if len(snippet) > room or len(snippet.encode()) > remaining:
                return Window("omitted", error="BB_SELECTION_LIMIT")
            return Window("included", untrusted_block(self.label, self.header + snippet), len(self.region))
        ordered = (sorted(self.fragments, key=lambda row: row.seg not in self.quoted)
                   if self.quoted else self.fragments)
        lines = [self.header]
        useful = 0
        for index, f in enumerate(ordered):
            where = [f"{self.key}:{f.seg}"]
            if f.page is not None:
                where.append(f"p. {f.page}")
            if f.start_ms is not None:
                where.append(format_timestamp(f.start_ms))
            if f.speaker:
                where.append(f.speaker)
            if f.seg in self.quoted:
                where.append("quoted material")
            prefix = "\n[" + " · ".join(where) + "] "
            if not index:
                prefix += f"⟦m:{self.key}:{f.seg}⟧ "
            pages = f" and page {self.pages[0]}" if len(self.pages) == 1 else ""
            marker = (f"\n…[continue reading: call skaz_read_material with material_id {self.key}"
                      f" and from_seg {f.seg}{pages} and start_char ")
            reserve = marker + "0" * 15 + "]"
            tail = index + 1 < len(ordered)
            complete = prefix + f.text
            if (len(complete) + (len(reserve) if tail else 0) <= room
                    and len(complete.encode()) + (len(reserve.encode()) if tail else 0) <= remaining):
                lines.append(complete)
                room -= len(complete)
                remaining -= len(complete.encode())
                useful += len(f.text)
                continue
            if self.selected or f.seg in self.quoted:
                return Window("omitted", error="BB_SELECTION_LIMIT")
            count = max(0, room - len(reserve) - len(prefix))
            bound = max(0, remaining - len(reserve.encode()) - len(prefix.encode()))
            excerpt = f.text[:count].encode()[:bound].decode(errors="ignore")
            if excerpt and excerpt.strip():
                lines.append(prefix + excerpt)
                useful += len(excerpt)
            else:
                excerpt = ""
            if not useful:
                return Window("omitted", error="BB_CONTEXT_LIMIT")
            lines.append(marker + str(len(excerpt)) + "]")
            return Window("partial", untrusted_block(self.label, "".join(lines)), useful, f.seg, len(excerpt))
        if not useful:
            return Window("unavailable", error="BB_SOURCE_NO_TEXT")
        return Window("included", untrusted_block(self.label, "".join(lines)), useful)


def allocate(documents: Iterable[Document], chars: int, byte_limit: int, per_file: int) -> dict[str, Window]:
    """Fully serve small documents, share their unused capacity among longer documents."""
    pending = {doc.key: doc for doc in documents}
    result: dict[str, Window] = {}
    while pending:
        share = min(per_file, chars // len(pending))
        byte_share = byte_limit // len(pending)
        fitted = {key: doc.fit(share, byte_share) for key, doc in pending.items()}
        finished = [key for key, item in fitted.items() if item.state == "included"]
        if not finished:
            result.update(fitted)
            break
        for key in finished:
            result[key] = item = fitted[key]
            chars -= len(item.section) + 2
            byte_limit -= len(item.section.encode()) + 2
            del pending[key]
    return result
