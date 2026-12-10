"""Restore only an existing frame with source, answer and authenticated index provenance."""
from __future__ import annotations

from collections.abc import Iterator, Sequence

from ...media_source import InvalidMediaSource, video_source
from ...visual_transport041.authorization import DEFAULT_MAX_VISUAL_BYTES
from ...visual_transport041.video_frames import AnswerFrame, frame_citation
from ..errors import KnowledgeError, NotFound
from ..permissions.source_scope import SourceScope
from ..sources.service import SourceService
from ..sources.visual import PreparedVisual, RetainedFrameRecord
from .model import Message, TextPart


def _material_frames(sources: SourceService, material_id: str) -> tuple[tuple[RetainedFrameRecord, ...], str]:
    material = sources.kb.material_repo.get(material_id)
    origin = (material.origin or {}).get("url") if material is not None else None
    if material is None or material.kind != "video_link" or not isinstance(origin, str):
        return (), ""
    try:
        current_url = video_source(origin).url
        frames = sources.list_retained_frames(material_id)
    except (InvalidMediaSource, KnowledgeError, OSError):
        return (), ""
    eligible = tuple(frame for frame in frames if frame.locator.kind == "video_frame"
                     and frame.locator.material_id == material_id and frame.locator.source_url == current_url)
    return eligible, material.title


def _retained(sources: SourceService, messages: Sequence[Message], scope: SourceScope | None
              ) -> Iterator[tuple[AnswerFrame, RetainedFrameRecord]]:
    by_material: dict[str, tuple[tuple[RetainedFrameRecord, ...], str]] = {}
    seen: set[tuple[str, str]] = set()
    for message in messages:
        if message.role != "assistant" or message.state != "done":
            continue
        for part in message.parts:
            if not isinstance(part, TextPart):
                continue
            for citation in part.frame_citations:
                if part.text[citation.offset:citation.offset + len(citation.markdown)] != citation.markdown:
                    continue
                material_id = citation.material_id
                if scope is not None and not scope.allows(material_id):
                    continue
                if material_id not in by_material:
                    by_material[material_id] = _material_frames(sources, material_id)
                frames, title = by_material[material_id]
                for record in frames:
                    key = message.id, record.frame_id
                    url = record.locator.source_url
                    if (key in seen or url is None or not record.retained_because
                            or record.locator.timestamp_ms != citation.timestamp_ms
                            or message.id not in record.citation_refs
                            or frame_citation(url, citation.timestamp_ms) != citation.markdown):
                        continue
                    seen.add(key)
                    yield AnswerFrame(message.id, record.frame_id, material_id, title, citation.timestamp_ms,
                                      "pinned" in record.retained_because, retained=True), record


def list_historic_frames(sources: SourceService, messages: Sequence[Message],
                         scope: SourceScope | None) -> list[AnswerFrame]:
    return [entry for entry, _ in _retained(sources, messages, scope)]


def read_historic_frame(sources: SourceService, message: Message, scope: SourceScope | None,
                        frame_id: str) -> PreparedVisual:
    for entry, record in _retained(sources, [message], scope):
        if entry.frame_id != frame_id:
            continue
        try:
            image = sources.visual.read_retained_frame(entry.material_id, frame_id,
                                                       max_bytes=DEFAULT_MAX_VISUAL_BYTES)
        except (KnowledgeError, OSError) as error:
            raise NotFound("Saved frame not found.") from error
        if image.sha256 == record.sha256 and image.locator == record.locator:
            return image
    raise NotFound("Saved frame not found.")
