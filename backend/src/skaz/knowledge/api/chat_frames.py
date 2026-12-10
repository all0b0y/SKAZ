"""Read verified frames of a completed answer and pin live prepared frames."""
from __future__ import annotations

from base64 import b64encode
from typing import cast

from fastapi import Request
from pydantic import BaseModel, ConfigDict

from ..chats.service import ChatService
from ..sources.visual import VisualMediaType


class KbAnswerFrame(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    message_id: str
    frame_id: str
    material_id: str
    label: str
    timestamp_ms: int
    pinned: bool
    retained: bool = False


class KbRetainedAnswerFrame(BaseModel):
    frame_id: str
    media_type: VisualMediaType
    data: str
    size: int


def _chats(request: Request) -> ChatService:
    return cast(ChatService, request.app.state.runtime.kb_chats)


async def list_answer_frames(chat_id: str, request: Request) -> list[KbAnswerFrame]:
    choices = await _chats(request).answer_frames(chat_id)
    return [KbAnswerFrame.model_validate(choice) for choice in choices]


async def read_answer_frame(chat_id: str, message_id: str, frame_id: str,
                            request: Request) -> KbRetainedAnswerFrame:
    frame = await _chats(request).read_answer_frame(chat_id, message_id, frame_id)
    return KbRetainedAnswerFrame(frame_id=frame_id, media_type=frame.media_type,
                                 data=b64encode(frame.data).decode("ascii"), size=len(frame.data))


async def pin_answer_frame(chat_id: str, message_id: str, frame_id: str, request: Request) -> KbAnswerFrame:
    item = await _chats(request).pin_answer_frame(chat_id, message_id, frame_id)
    return KbAnswerFrame.model_validate(item)
