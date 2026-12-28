"""Restore only an existing frame with source, answer and authenticated index provenance."""
from __future__ import annotations

from collections.abc import Iterator, Sequence

from ...visual_transport041.authorization import DEFAULT_MAX_VISUAL_BYTES
from ...visual_transport041.video_frames import AnswerFrame, frame_citation
from ..errors import NotFound
from ..permissions.source_scope import SourceScope
from ..sources.saved_frames import read_saved_frame, saved_frames_for_material
from ..sources.service import SourceService
from ..sources.visual import PreparedVisual, RetainedFrameRecord
from .model import Message, TextPart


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
                    try:
                        by_material[material_id] = saved_frames_for_material(sources, material_id)
                    except NotFound:
                        by_material[material_id] = (), ""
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
        return read_saved_frame(sources, entry.material_id, record, max_bytes=DEFAULT_MAX_VISUAL_BYTES)
    raise NotFound("Saved frame not found.")
