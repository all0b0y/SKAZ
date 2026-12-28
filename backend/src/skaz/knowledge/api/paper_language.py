"""Answer language for Paper. Keep live speech, wiki and summary preferences independent."""
from fastapi import APIRouter, HTTPException
from pydantic import BaseModel, ConfigDict

from ..chats.answer_language import KEY, LANGUAGES, answer_language
from .deps import KbDep, kb_call

router = APIRouter(prefix="/kb/paper/language", tags=["paper"], include_in_schema=False)


class Choice(BaseModel):
    model_config = ConfigDict(extra="forbid")
    output_language: str


@router.get("")
async def language(kb: KbDep) -> Choice:
    return Choice(output_language=await kb_call(answer_language, kb))


@router.put("")
async def choose(kb: KbDep, body: Choice) -> Choice:
    if body.output_language != "same" and body.output_language not in LANGUAGES:
        raise HTTPException(422, "Unknown answer language.")
    await kb_call(kb.settings.set, KEY, body.output_language)
    return body
