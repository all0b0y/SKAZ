"""Read verified frames of a completed answer and pin live prepared frames."""
from __future__ import annotations

from typing import cast

from fastapi import Request
from pydantic import BaseModel, ConfigDict

from ..chats.service import ChatService
from .schemas_sources import KbRetainedAnswerFrame


class KbAnswerFrame(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    message_id: str
    frame_id: str
    material_id: str
    label: str
    timestamp_ms: int
    pinned: bool
    retained: bool = False



def _chats(request: Request) -> ChatService:
    return cast(ChatService, request.app.state.runtime.kb_chats)


async def list_answer_frames(chat_id: str, request: Request) -> list[KbAnswerFrame]:
    choices = await _chats(request).answer_frames(chat_id)
    return [KbAnswerFrame.model_validate(choice) for choice in choices]


async def read_answer_frame(chat_id: str, message_id: str, frame_id: str,
                            request: Request) -> KbRetainedAnswerFrame:
    frame = await _chats(request).read_answer_frame(chat_id, message_id, frame_id)
    return KbRetainedAnswerFrame.from_visual(frame_id, frame)


async def pin_answer_frame(chat_id: str, message_id: str, frame_id: str, request: Request) -> KbAnswerFrame:
    item = await _chats(request).pin_answer_frame(chat_id, message_id, frame_id)
    return KbAnswerFrame.model_validate(item)
