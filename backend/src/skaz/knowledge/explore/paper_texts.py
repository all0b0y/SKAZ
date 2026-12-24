"""The full text of a paper of Explore: a free copy from the catalogue, or the one in the user's Materials."""
from __future__ import annotations

from collections import OrderedDict
from typing import TYPE_CHECKING

from ...native_io import disk_call
from ..chats.resolve import MaterialReader
from ..errors import KnowledgeError
from ..science.protocols import ScienceConsentRequired, ScienceDailyLimit, ScienceStop
from .reading import FULL_TEXT_KINDS

if TYPE_CHECKING:
    from .service import ExploreFunnel

#: Full texts kept in memory, so reading on does not download the paper again.
KEPT_TEXTS = 8
_CLOSED = "The user has not allowed the paper catalogues, so only the abstract is here."


class PaperTexts:
    def __init__(self, funnel: ExploreFunnel) -> None:
        self.funnel = funnel
        self._texts: OrderedDict[str, tuple[str, str | None]] = OrderedDict()

    async def full(self, work_id: str) -> tuple[tuple[str, str | None] | None, str | None]:
        """The text with its address, or why there is only the abstract."""
        if work_id in self._texts:
            self._texts.move_to_end(work_id)
            return self._texts[work_id], None
        science = self.funnel.science
        if science is None or not await self.funnel.science_enabled():
            return None, _CLOSED
        try:
            text = await science.read_text(work_id)
        except ScienceConsentRequired:
            return None, _CLOSED
        except ScienceDailyLimit:
            return None, "The daily limit of the catalogue is used up, so only the abstract is here."
        except (ScienceStop, KnowledgeError):
            return None, "The full text could not be opened now. This is the abstract."
        if text.kind not in FULL_TEXT_KINDS or not text.text.strip():
            return None, "There is no free full text. This is the abstract."
        self._texts[work_id] = text.text, text.source_url
        if len(self._texts) > KEPT_TEXTS:
            self._texts.popitem(last=False)
        return self._texts[work_id], None

    async def own(self, material_id: str) -> str:
        """What the user's own copy says, without passages that were shut out as possible instructions."""
        source = await disk_call(MaterialReader(self.funnel.kb).source, material_id)
        return "\n\n".join(fragment.text for fragment in source.fragments) if source else ""
