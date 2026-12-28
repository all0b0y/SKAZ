"""Interpret an authorised turn once, independently of the chat transport."""
from __future__ import annotations

import re
from collections.abc import Callable, Sequence
from contextlib import suppress

from ..chats.model import Message, MessageInput
from ..errors import KnowledgeError
from ..quoted_words import REPORTED_BEFORE
from ..study.store import StudyBlock
from .adapters import is_branching
from .experience import original, own_input
from .graph import GraphState
from .observations import Admission
from .policy import Projection, TurnContext, format_instruction, review_requested, task_for

StudyLookup = Callable[[str], StudyBlock | None]


def projection_version(state: GraphState, admitted: frozenset[Admission]) -> str:
    """An observation-only update cannot revoke an unrelated explicit rule."""
    revision = state.entries_revision if state.entries_revision is not None else state.revision
    key = f"{state.generation}/{state.controls.epoch}/{revision}"
    if admitted:
        key += f"/{','.join(sorted(admitted))}/{state.revision}"
    return key


_SOURCE_REQUEST = re.compile(
    r"^(?:(?:пожалуйста|please),? )?(?:"
    r"(?:найди|поищи|подбери|отыщи)(?:те)? (?:"
    r"в (?:интернете|сети)|"
    r"(?:(?:\d+|два|две|три|четыре|пять|несколько) )?"
    r"(?:(?:первичн|научн|надежн|свеж|официальн|актуальн)\w{2} )?"
    r"(?:источник(?:и|а|ов)?|ссылк[аиу]|стат(?:ью|ьи|ей)|публикаци[июй]|исследовани[ейя]))"
    r"|(?:can you |could you )?(?:"
    r"search (?:the )?(?:web|internet) for"
    r"|(?:find|locate|look for|search for) "
    r"(?:(?:\d+|a|two|three|four|five|some|several) )?"
    r"(?:(?:primary|reliable|recent|official|scientific|peer-reviewed) )?"
    r"(?:sources?|links?|papers?|articles?|references?|research|studies|publications?)))\b",
)
_REPORTED_OR_CANCELLED = re.compile(
    r"\b(?:попросил\w*|предложил\w*|asked|suggested|не ищи\w*|не надо|не нужно|"
    r"do not|don['’]t|never mind)\b",
)


def _source_request(text: str) -> bool:
    """Recognise a direct request for sources, never a topic, selection or tool invocation."""
    words = " ".join(text.casefold().replace("ё", "е").split())
    return bool(_SOURCE_REQUEST.match(words)
                and not REPORTED_BEFORE.search(words)
                and not _REPORTED_OR_CANCELLED.search(words))


def turn_context(state: GraphState, chat_id: str, given: MessageInput, *,
                 study: StudyLookup | None = None, question: Message | None = None,
                 prior: Sequence[Message] = (), available_bytes: int | None = None) -> TurnContext:
    # A page open beside the chat is not the author of the typed command. Quotations
    # and attachments still cannot act as instructions or provide learning evidence.
    text = "" if given.quotes or given.attachments or given.mentions else given.text
    picked = given.selection
    block_id = picked.block_id if picked is not None and picked.kind == "study" else None
    if block_id is None and review_requested(text):
        block_id = given.context.study_id
    practice = None
    if block_id and study:
        with suppress(KnowledgeError):
            block = study(block_id)
            if (block is not None and block.chat_id == chat_id and block.kind == "deck"
                    and block.mode in {"due", "hard", "quick10", "all"}):
                practice = block.id
    task = task_for(text, practice is not None)
    if task == "unknown" and question is not None and is_branching(question, prior):
        task = "branching"
    clean = own_input(given) and given.selection is None
    # Only the local chat owns authorised original answers. BB's receipt history
    # can certify branch IDs, never the quoted content of an old answer.
    recall = (original(state.replies, question, prior)
              if clean and question is not None and state.controls.learning_epoch("chat") else None)
    return TurnContext(chat_id, text, task, practice is not None, practice, saved_original=recall,
                       experience_allowed=clean, available_bytes=available_bytes,
                       search_scope=given.selection is None and _source_request(text))


def format_directive(projection: Projection) -> str:
    """Only approved reply shapes, never free text, can become a format instruction."""
    return format_instruction(projection.reply_format)
