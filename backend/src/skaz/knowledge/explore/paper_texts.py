"""The full text of a paper of Explore: a free copy from the catalogue, or the one in the user's Materials."""
from __future__ import annotations

import asyncio
from collections import OrderedDict
from typing import TYPE_CHECKING

from ...native_io import disk_call
from ..api.schemas_science import KbScienceWork
from ..chats.resolve import MaterialReader
from ..errors import KnowledgeError
from ..science.fulltext import body_blocks, has_body, is_pdf_url, listed_pdf
from ..science.protocols import ScienceConsentRequired, ScienceDailyLimit, SciencePdfReader, ScienceStop
from ..sources.pdf import extract_pdf, open_pdf
from .reading import FULL_TEXT_KINDS

if TYPE_CHECKING:
    from .service import ExploreFunnel

#: Full texts kept in memory, so reading on does not download the paper again.
KEPT_TEXTS = 8
PDF_TIMEOUT_S = 60
MAX_PDF_PAGES = 400
_CLOSED = "The user has not allowed the paper catalogues, so only the abstract is here."
_PDF = "A free PDF is listed, but SKAZ could not read it. This is the abstract."
_UNAVAILABLE = "The full text could not be opened now. This is the abstract."
_LIMIT = "The daily limit of the catalogue is used up, so only the abstract is here."


def _pdf_text(data: bytes, abstract: str | None) -> str | None:
    """Check the page tree before extracting any text. Only visible prose counts toward the threshold."""
    if len(open_pdf(data).pages) > MAX_PDF_PAGES:
        return None
    result = extract_pdf(data)
    if result.failure or not has_body(body_blocks(result.paragraphs), abstract):
        return None
    return "\n\n".join(p.text for p in result.paragraphs)


class PaperTexts:
    def __init__(self, funnel: ExploreFunnel) -> None:
        self.funnel = funnel
        self._texts: OrderedDict[str, tuple[str, str | None]] = OrderedDict()

    async def full(
        self, work: KbScienceWork, *, page_timeout: float = 25.0, read_url: str | None = None,
    ) -> tuple[tuple[str, str | None] | None, str | None]:
        """The text with its address, or why there is only the abstract."""
        work_id = work.id
        science = self.funnel.science
        if science is None or not await self.funnel.science_enabled():
            return None, _CLOSED
        if work_id in self._texts:
            self._texts.move_to_end(work_id)
            return self._texts[work_id], None
        note = "There is no free full text. This is the abstract."
        listed = listed_pdf(work) is not None or bool(read_url and is_pdf_url(read_url))
        try:
            async with asyncio.timeout(page_timeout):
                text = await science.read_text(work_id)
        except ScienceConsentRequired:
            return None, _CLOSED
        except ScienceDailyLimit:
            return None, _LIMIT
        except (ScienceStop, KnowledgeError, TimeoutError):
            note = _UNAVAILABLE
        else:
            if text.kind in FULL_TEXT_KINDS and text.text.strip():
                return self._remember(work_id, text.text, text.source_url), None
            listed = listed or getattr(text, "pdf_listed", False)

        if isinstance(science, SciencePdfReader):
            try:
                async with asyncio.timeout(PDF_TIMEOUT_S) as timer:
                    if not await self.funnel.science_enabled():
                        return None, _CLOSED
                    pdf = await science.read_pdf(work_id)
                    if pdf is None:
                        return None, _PDF if listed else note
                    listed = True
                    # The worker has no access to the cache. A late result is discarded on cancellation.
                    body = await asyncio.to_thread(_pdf_text, pdf.body, work.abstract)
                if body and not timer.expired():
                    return self._remember(work_id, body, pdf.url), None
            except ScienceConsentRequired:
                return None, _CLOSED
            except ScienceDailyLimit:
                return None, _LIMIT
            except TimeoutError:
                return None, _PDF
            except (ScienceStop, KnowledgeError):
                note = _UNAVAILABLE
        return None, _PDF if listed else note

    def _remember(self, work_id: str, body: str, url: str | None) -> tuple[str, str | None]:
        self._texts[work_id] = body, url
        if len(self._texts) > KEPT_TEXTS:
            self._texts.popitem(last=False)
        return self._texts[work_id]

    async def own(self, material_id: str) -> str:
        """What the user's own copy says, without passages that were shut out as possible instructions."""
        source = await disk_call(MaterialReader(self.funnel.kb).source, material_id)
        return "\n\n".join(fragment.text for fragment in source.fragments) if source else ""
