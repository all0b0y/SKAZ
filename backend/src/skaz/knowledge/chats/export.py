"""Export of a chat as Markdown, plain text or linked quotes (the UI saves it through the native dialog).

Chips become readable references (source title · time or page, wiki page
title); ids, tool steps and SKAZ markup are left out.
"""
from __future__ import annotations

import re
from collections.abc import Callable, Mapping, Sequence
from dataclasses import dataclass
from typing import Literal
from urllib.parse import quote
from uuid import uuid4

from ..agents.registry import ENGINE_NAMES
from ..answer_blocks import md
from ..answer_blocks.md import Refs
from ..answer_blocks.part import BlockPart, MaterialSource, PageSource
from ..answer_blocks.text import block_markdown
from ..markdown.text import format_timestamp
from ..service import KnowledgeService
from .model import Chat, CitePart, ConnectionPart, Message, PagePart, Part, TextPart, WebCitePart
from .text import DEFAULT_TITLE, plain_text

_FILE_FORBIDDEN = re.compile(r'[/\\:*?"<>|\x00-\x1f]')
MAX_FILE_STEM = 120
ExportFormat = Literal["markdown", "text", "quotes"]


@dataclass(frozen=True)
class ChatExport:
    file_name: str
    format: ExportFormat
    content: str


def file_name(title: str) -> str:
    stem = " ".join(_FILE_FORBIDDEN.sub(" ", title).split()).lstrip(". ")[:MAX_FILE_STEM].rstrip()
    return f"{stem or DEFAULT_TITLE}.md"


class _Sources:
    """Only real citation parts mark a line. User text that resembles a link does not."""

    def __init__(self) -> None:
        self.prefix = f"skaz-{uuid4().hex}-"
        self.marker = re.compile(self.prefix + r"(\d+);")
        self.targets: list[tuple[str, str]] = []
        self.used: dict[str, str] = {}
        self.links: dict[str, str] = {}
        self.quotes: list[str] = []

    def add(self, label: str, url: str) -> str:
        self.targets.append((label, url))
        return f"{self.prefix}{len(self.targets) - 1};"

    def _linked(self, match: re.Match[str]) -> str:
        return md.link(*self.targets[int(match[1])])

    def _reference(self, match: re.Match[str]) -> str:
        title, url = self.targets[int(match[1])]
        if url in self.used:
            return self.used[url]
        base = md.label(title) or "Source"
        label = base
        number = 1
        while label.casefold() in self.links:
            number += 1
            label = f"{base} · {number}"
        self.links[label.casefold()] = url
        self.used[url] = f"[{label}]"
        return self.used[url]

    def render(self, body: str) -> str:
        for line in body.splitlines():
            if self.marker.search(line):
                self.quotes.append("> " + self.marker.sub(self._linked, line.strip().removeprefix("> ")))
        return self.marker.sub(self._reference, body)

    def appendix(self) -> list[str]:
        if not self.used:
            return []
        references = [f"{label}: <{url}>" for url, label in self.used.items()]
        return ["## Sources", "", *(f"- {label}" for label in self.used.values()), "", *references]


class _Labels:
    def __init__(self, kb: KnowledgeService, sources: _Sources | None = None) -> None:
        self.kb = kb
        self.sources = sources

    def link(self, title: str, url: str) -> str:
        if self.sources is None:
            return md.link(title, url)
        return self.sources.add(title, quote(url, safe="/:#?@!$&'*+,;=%~"))

    def cite(self, material_id: str, seg: int, status: str | None = None) -> str:
        if status == "out_of_focus":
            return "[Source outside Focus]"
        record = self.kb.material_repo.get(material_id)
        if record is None:
            from ..api.citation_details import Details, citation_details

            with self.kb.db.read() as connection:
                meta = citation_details(connection, self.kb.view().library_id or "", {material_id})
            removed = meta.get(material_id, Details()).get("deleted_at")
            if removed:
                return f"[source removed on {removed[:10]}]"
            return "[source no longer in the library]"
        found = self.kb.material_repo.fragment_map({(material_id, seg)}).get((material_id, seg))
        where = ""
        if found is not None:
            fragment = found[0]
            if fragment.start_ms is not None:
                where = f" · {format_timestamp(fragment.start_ms)}"
            elif fragment.page is not None:
                where = f" · p. {fragment.page}"
        path = quote(f"{record.rel_dir}/{record.source_file}")
        note = {"mismatch": " [quote mismatch]", "short": " [quote too short]"}.get(status or "", "")
        return self.link(f"{record.title}{where}", f"{path}#^seg-{seg}") + note

    def time(self, material_id: str, seg: int) -> str | None:
        found = self.kb.material_repo.fragment_map({(material_id, seg)}).get((material_id, seg))
        start = found[0].start_ms if found is not None else None
        return format_timestamp(start) if start is not None else None

    def block(self, part: BlockPart) -> str:
        """An answer block as Markdown (the serializer the in-app Copy uses), its sources as labels."""
        labels: list[str] = []
        times: list[str | None] = []
        for source in part.sources:
            if isinstance(source, MaterialSource):
                labels.append(self.cite(source.material_id, source.seg, source.quote_status))
                times.append(self.time(source.material_id, source.seg))
            elif isinstance(source, PageSource):
                labels.append(self.page(PagePart(source.page_id, source.block_id, source.title, source.kind)))
                times.append(None)
            else:
                labels.append(self.link(source.title or source.url, source.url))
                times.append(None)
        return block_markdown(part, Refs(labels, times))

    def page(self, part: PagePart) -> str:
        record = self.kb.page_repo.get(part.page_id)
        if not record:
            return f"[{md.label(part.title)}]"
        anchor = f"#^{quote(part.block_id)}" if part.block_id else ""
        return self.link(record.title, quote(record.rel_path) + anchor)

    def folder(self, folder_id: str) -> str:
        folder = self.kb.folder_repo.get(folder_id)
        return folder.name if folder else "Folder"


def _render_parts(parts: Sequence[Part], labels: _Labels) -> str:
    out: list[str] = []

    def chip(label: str) -> None:
        spaced = not out or out[-1][-1:].isspace()
        out.append(label if spaced else " " + label)

    for part in parts:
        if isinstance(part, TextPart):
            out.append(part.text)
        elif isinstance(part, CitePart):
            chip(labels.cite(part.material_id, part.seg, part.quote_status))
        elif isinstance(part, WebCitePart):
            chip(labels.link(part.title or part.url, part.url))
        elif isinstance(part, PagePart):
            chip(labels.page(part))
        elif isinstance(part, BlockPart):
            markdown = labels.block(part)  # a broken or unfinished block has none: left out
            if markdown:
                out.append(f"\n\n{markdown}\n\n")
        elif isinstance(part, ConnectionPart):
            count = len({side.folder_id for side in part.sides})
            lines = [f"\n\n> **Connection across folders** ({count} folders)"]
            for side in part.sides:
                lines.append(f"> - {labels.folder(side.folder_id)}: {side.text} "
                             f"{labels.cite(side.material_id, side.seg)}")
            if part.inference:
                lines.append(f"> - *Agent inference:* {part.inference}")
            out.append("\n".join(lines) + "\n\n")
    return "".join(out).strip()


def plain_markdown(markdown: str, *, selection: bool = False) -> str:
    """Keep link text and code contents while removing the surrounding Markdown syntax."""
    lines: list[str] = []
    fence = ""
    for line in markdown.splitlines():
        if fence:
            if line.strip().startswith(fence):
                fence = ""
            else:
                lines.append(line)
            continue
        if line.strip().startswith(("```", "~~~")):
            fence = line.strip()[:3]
            continue
        line = re.sub(r"^\s*(?:#{1,6}|>+|[-+*])\s+", "", line)
        if selection:
            line = re.sub(r"^\s*\d+[.)]\s+", "", line)
        line = re.sub(r"!?\[([^]\n]*)\]\([^)\n]*\)", r"\1", line)
        line = re.sub(r"(?<!\w)(\*{1,2}|_{1,2}|~~|`)(?=\S)(.+?)\1(?!\w)", r"\2", line)
        if re.fullmatch(r"\s*[-=|: ]{3,}", line):
            continue
        line = re.sub(r"[ \t]+(?=[,.;:!?])", "", line)
        lines.append(line.strip().strip("|").replace(" | ", "\t").rstrip())
    return "\n".join(lines).strip()


def _conversation(messages: Sequence[Message], files: Mapping[str, list[str]] | None) -> str:
    turns: list[str] = []
    for message in messages:
        if message.role == "system":
            continue
        name = ENGINE_NAMES.get(message.engine, "Assistant") if message.engine else "Assistant"
        if message.role == "user":
            name = "You"
        text = message.input.text if message.input else plain_text(
            [part for part in message.parts if not isinstance(part, PagePart)]
        )
        if text.strip():
            turns.append(f"{name}: {plain_markdown(text)}")
        if files is not None:
            if message.input:
                turns.extend("> " + " ".join(q.text.split()) for q in message.input.quotes)
                turns.extend(files.get(message.id, []))
            if message.state == "cancelled":
                turns.append("Answer stopped.")
            elif message.state in ("failed", "interrupted"):
                turns.append("Answer interrupted…")
    return "\n\n".join(turns) + ("\n" if turns else "")


def export_chat(kb: KnowledgeService, chat: Chat, messages: Sequence[Message],
                now: Callable[[], str], format: ExportFormat = "markdown", *,
                files: Mapping[str, list[str]] | None = None) -> ChatExport:
    if format == "text":
        return ChatExport(file_name(chat.title)[:-3] + ".txt", format, _conversation(messages, files))
    sources = _Sources()
    labels = _Labels(kb, sources)
    lines = [f"# {chat.title}", "", f"*Exported from SKAZ on {now()[:10]}.*", ""]
    for message in messages:
        if message.role == "system":
            lines += [f"*{sources.render(_render_parts(message.parts, labels))}*", ""]
            continue
        when = message.created_at[:16].replace("T", " ")
        # Older local entries have no offset. Only label the zone recorded by the sender.
        zone = re.search(r"(?:Z|[+-]\d{2}:\d{2})$", message.created_at)
        if zone:
            when += " UTC" if zone[0] in ("Z", "+00:00") else f" {zone[0]}"
        stamp = f" · {when}" if when else ""
        if message.role == "user":
            lines += [f"## You{stamp}", ""]
            given = message.input
            question = (given.text if given is not None
                        else sources.render(_render_parts(message.parts, labels)))
            lines.append(question)
            for quoted in given.quotes if given is not None else ():
                origin = "AI answer" if quoted.source == "chat" else quoted.source
                lines += ["", f"> *Quoted ({origin}):* " + " ".join(quoted.text.split())]
            if files:
                for filename in files.get(message.id, []):
                    lines += ["", "- " + md.label(filename)]
            lines.append("")
            continue
        name = ENGINE_NAMES.get(message.engine, "Assistant") if message.engine else "Assistant"
        lines += [f"## {name}{stamp}", ""]
        body = sources.render(_render_parts(message.parts, labels))
        if body:
            lines.append(body)
        if message.state in ("interrupted", "failed") and message.failure is not None:
            lines += ["", f"*Answer interrupted: {message.failure.message}*"]
        elif message.state in ("interrupted", "failed") and files is not None:
            lines += ["", "*Answer interrupted…*"]
        elif message.state == "cancelled":
            lines += ["", "*Answer stopped.*"]
        lines.append("")
    if format == "quotes":
        quotes = "\n\n".join(sources.quotes)
        return ChatExport(file_name(f"{chat.title} - Quotes"), format, quotes + ("\n" if quotes else ""))
    lines += sources.appendix()
    return ChatExport(file_name(chat.title), format, "\n".join(lines).rstrip() + "\n")
