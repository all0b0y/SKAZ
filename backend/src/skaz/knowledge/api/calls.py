"""Steps of the main agent of Explore for the screen: the cards, Undo, and the notes to specialists."""
from __future__ import annotations

from typing import Annotated, cast

from fastapi import APIRouter, Depends, Query, Request

from ...native_io import disk_call
from ..explore.actions import AgentActions
from .contract_routes import ERROR_RESPONSES, ContractRoute, service_for
from .schemas_calls import (
    KbExploreCall,
    KbExploreCalls,
    KbTopicHandoffCreate,
    KbTopicHandoffs,
    KbTopicHandoffTaken,
    KbTopicNoteToSpecialist,
    KbTopicSort,
)
from .schemas_topics import KbTopicSorting, KbTopicSortingAsk
from .topics import EntityPath

router = APIRouter(prefix="/kb/explore", tags=["kb-explore"], route_class=ContractRoute,
                   responses=ERROR_RESPONSES)


def get_actions(request: Request) -> AgentActions:
    return cast(AgentActions, service_for(request, "calls"))


Actions = Annotated[AgentActions, Depends(get_actions)]


@router.get("/calls", response_model=KbExploreCalls)
async def list_calls(
    actions: Actions, chat_id: Annotated[str, Query(min_length=1, max_length=200)]
) -> KbExploreCalls:
    """What was done in one conversation, oldest first."""
    return KbExploreCalls(items=[call.view() for call in await disk_call(actions.calls.of_chat, chat_id)])


@router.post("/calls/{call_id}/undo", response_model=KbExploreCall)
async def undo_call(call_id: EntityPath, actions: Actions) -> KbExploreCall:
    """Takes back what was done, or the answer kept in a dossier."""
    return (await actions.undo(call_id)).view()


@router.post("/calls/{call_id}/save", response_model=KbExploreCall)
async def save_call(call_id: EntityPath, actions: Actions) -> KbExploreCall:
    """The answer of a one-time copy becomes a line of the topic's dossier."""
    return (await actions.save(call_id)).view()


@router.post("/calls/{call_id}/run", response_model=KbExploreCall)
async def run_call(call_id: EntityPath, actions: Actions) -> KbExploreCall:
    """The user has just allowed the paper catalogues: what waited for that goes on."""
    return (await actions.allowed(call_id)).view()


@router.post("/calls/{call_id}/take", response_model=KbTopicHandoffTaken)
async def take_note(call_id: EntityPath, actions: Actions) -> KbTopicHandoffTaken:
    """The note for the specialist, once: a second window gets 409."""
    return KbTopicHandoffTaken(text=await actions.take(call_id))


@router.put("/calls/{call_id}/note", response_model=KbExploreCall)
async def correct_note(call_id: EntityPath, body: KbTopicNoteToSpecialist, actions: Actions) -> KbExploreCall:
    return (await actions.correct(call_id, body.text)).view()


@router.get("/topics/{topic_id}/handoffs", response_model=KbTopicHandoffs)
async def topic_handoffs(topic_id: EntityPath, actions: Actions) -> KbTopicHandoffs:
    """Notes from the main agent, so the conversation of the topic can tell them from the user's words."""
    return await actions.handoffs(topic_id)


@router.post("/topics/{topic_id}/handoffs", response_model=KbExploreCall)
async def hand_over(topic_id: EntityPath, body: KbTopicHandoffCreate, actions: Actions) -> KbExploreCall:
    """The user pressed the way into a topic: its specialist gets this note."""
    return (await actions.handoff(body.chat_id, topic_id, body.text)).view()


@router.post("/topics/{topic_id}/sorting", response_model=KbTopicSorting)
async def waiting_papers(topic_id: EntityPath, body: KbTopicSortingAsk, actions: Actions) -> KbTopicSorting:
    """Papers that wait for a decision, with what the specialist would do. Nothing is changed by it."""
    return await actions.sorter.sorting(topic_id, advise=body.advise)


@router.post("/topics/{topic_id}/sort", response_model=KbExploreCall)
async def sort_papers(topic_id: EntityPath, body: KbTopicSort, actions: Actions) -> KbExploreCall:
    """What the user has decided. Papers to keep are added one by one: the step is running meanwhile."""
    return (await actions.sorter.sort(topic_id, body)).view()
