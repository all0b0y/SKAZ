"""``/kb/study``: decks and tests in chats, FSRS grades, test answers, saving, deck pages (0.3.1 S)."""
from __future__ import annotations

import functools
from collections.abc import Callable, Mapping
from typing import Annotated, Any, Literal, cast

from fastapi import APIRouter, Depends, HTTPException, Request, Response

from ...native_io import disk_call
from ..chats.service import ChatService
from ..errors import KnowledgeError
from ..ids import new_id
from ..markdown.page import Cite
from ..study.activity import StudyAction, StudyActivity, StudyObserver
from ..study.agent import StudyAgent
from ..study.agent import choose as choose_agent
from ..study.agent import chosen as chosen_agent
from ..study.checks import Refused
from ..study.plan import PlanIn, TestPlan
from ..study.service import StudyService
from ..study.store import StudyBlock
from ..study.unclear import unclear_overview
from ..wiki.jobs import JobContext
from .ingest import job_view
from .schemas import KbCitation
from .schemas_ingest import KbJob
from .schemas_study import (
    KbDeckPreview,
    KbDeckRequest,
    KbDeckStudy,
    KbDeckStudyResult,
    KbDeckView,
    KbPreviewCard,
    KbStudyAgent,
    KbStudyAlsoRight,
    KbStudyAnswerIn,
    KbStudyCard,
    KbStudyChatRef,
    KbStudyCountIn,
    KbStudyGradeIn,
    KbStudyGroups,
    KbStudyIdeaRecheck,
    KbStudyIdeaReview,
    KbStudyIntervals,
    KbStudyMarkIn,
    KbStudyModelPiece,
    KbStudyMove,
    KbStudyOption,
    KbStudyOverview,
    KbStudyPart,
    KbStudyPassIn,
    KbStudyPile,
    KbStudyQuestion,
    KbStudyRecheckIn,
    KbStudyRenameIn,
    KbStudyResponse,
    KbStudyResult,
    KbStudyResultRow,
    KbStudyRetake,
    KbStudyReview,
    KbStudyReviewStart,
    KbStudySave,
    KbStudySaveIn,
    KbStudySettings,
    KbStudySettingsPatch,
    KbStudyUnclearClear,
    KbStudyUnclearItem,
    KbStudyUnclearList,
    KbTestPlan,
    KbTestPlanView,
)
from .wiki import WikiDep

router = APIRouter(prefix="/kb/study", tags=["kb"])
CHECK_STOPPED = "The check stopped before the agent answered. Try again."


async def get_study(request: Request) -> StudyService:
    study = cast(StudyService, request.app.state.runtime.kb_study)
    study.remember_loop()  # an async dependency runs on the loop; the work then goes to a thread
    return study


def get_chats(request: Request) -> ChatService:
    return cast(ChatService, request.app.state.runtime.kb_chats)


StudyDep = Annotated[StudyService, Depends(get_study)]
ChatsDep = Annotated[ChatService, Depends(get_chats)]
CitationFn = Callable[[str, int, str | None], KbCitation]


def _http(error: KnowledgeError) -> HTTPException:
    return HTTPException(status_code=error.status_code, detail=error.message)


def _card(row: dict[str, Any], citation: CitationFn) -> KbStudyCard:
    intervals = row["intervals"]
    return KbStudyCard(
        id=row["id"], page_id=row["page_id"], question=row["question"], answer=row["answer"],
        basis="agent" if row.get("basis") == "agent" else "source",
        citations=[citation(cite.material_id, cite.seg, cite.quote)
                   for cite in cast(tuple[Cite, ...], row["cites"])],
        explanation=row["explanation"], group=row["group"], state=row["state"], suspended=row["suspended"],
        marked_hard=row["marked_hard"], intervals=KbStudyIntervals(**intervals), graded=row["graded"],
        due=row["due"], unclear=bool(row.get("unclear")),
    )


def _option(option: Mapping[str, Any]) -> KbStudyOption:
    right = (
        bool(option["right"])
        if "right" in option
        else (str(option.get("id", "")).startswith("r") or option.get("origin") == "source")
    )
    return KbStudyOption(
        id=str(option["id"]),
        text=str(option["text"]),
        origin="agent" if option.get("origin") == "agent" else "source",
        right=right,
    )


def _cites(cites: Any, citation: CitationFn) -> list[KbCitation]:
    return [citation(str(c["material_id"]), int(c["seg"]), c.get("quote")) for c in cites or []]


def _review(given: dict[str, Any], citation: CitationFn,
            rechecking: Callable[[str], bool] = lambda _idea: False) -> KbStudyReview | None:
    """The stored review of an open answer (P3-a), its quotes as citations.

    ``rechecking`` says whether a recheck of an idea really runs: a stored flag whose task is gone
    (the app quit meanwhile) would show «Rechecking…» forever (Q1 p3 M3).
    """
    review = given.get("review")
    if not isinstance(review, dict):
        return None
    ideas = []
    for idea in review.get("ideas") or []:
        recheck = idea.get("recheck")
        ideas.append(KbStudyIdeaReview(
            id=idea["id"], text=idea["text"], citations=_cites(idea.get("cites"), citation),
            status=idea.get("status", "missing"), yours=idea.get("yours"), why=idea.get("why"),
            why_basis=idea.get("why_basis"), why_citations=_cites(idea.get("why_cites"), citation),
            by_user=bool(idea.get("by_user")),
            recheck=KbStudyIdeaRecheck(status=recheck.get("status"), note=recheck.get("note"),
                                       words=str(recheck.get("words") or "")) if recheck else None,
            rechecking=bool(idea.get("rechecking")) and rechecking(str(idea["id"]))))
    return KbStudyReview(
        ideas=ideas,
        model_answer=[KbStudyModelPiece(text=p["text"], idea=p.get("idea"), added=bool(p.get("added")))
                      for p in review.get("model") or []],
        also_right=[KbStudyAlsoRight(text=a["text"], basis=a.get("basis", "agent"),
                                     citations=_cites(a.get("cites"), citation))
                    for a in review.get("also") or []],
        comment=review.get("comment"))


def study_part(study: StudyService, block: StudyBlock, citation: CitationFn) -> KbStudyPart:
    """What the block shows now (cards re-read from the deck page, states from the database)."""
    cards: list[KbStudyCard] = []
    questions: list[KbStudyQuestion] = []
    held_back = int(block.payload.get("held_back") or 0)
    if block.kind == "deck":
        rows = study.card_view(block)
        cards = [_card(row, citation) for row in rows]
        groups = study.groups(rows)
        total = len(cards)
    else:
        attempt = study.attempt(block)
        items = (attempt.answers.get("items") if attempt else None) or {}
        by_id = {q.id: q for q in study.questions(block)}
        order = [item_id for item_id in study._test_order(block) if item_id in by_id]
        # Every question of the test, also those a «tricky ones» retake leaves out (Q1 p3 L10).
        marked = study.unclear_of(list(by_id))
        unclear = len(marked)
        for item_id in order:
            question = by_id[item_id]
            given = items.get(item_id)
            # A stored «checking» whose task is gone (the app quit mid-check, Q1 p3 M3) is a stopped check.
            running = functools.partial(study.running, attempt.id if attempt else "", item_id)
            stopped = bool(given and given.get("checking")) and not running()
            response = KbStudyResponse(
                choices=list(given.get("choices") or []), text=given.get("text"),
                checked=bool(given.get("checked")),
                score=given.get("score"), verdict=given.get("verdict"), missing=given.get("missing"),
                comment=given.get("comment"), checked_by=given.get("checked_by"),
                checking=bool(given.get("checking")) and not stopped,
                error=CHECK_STOPPED if stopped else given.get("error"),
                status=given.get("status"),
                review=_review(given, citation, running),
            ) if given else None
            questions.append(KbStudyQuestion(
                id=question.id, type=question.type, question=question.question,
                basis=question.basis,
                options=[_option(option) for option in study.options(block, question)],
                answers=list(question.answers),
                citations=[citation(c.material_id, c.seg, c.quote) for c in question.cites],
                explanation=question.explanation, response=response, unclear=question.id in marked))
        groups = {"new": 0, "learning": 0, "known": 0, "hard": 0}
        total = len(questions)
    if block.kind == "deck":
        unclear = sum(1 for card in cards if card.unclear)
    result = study.result(block) if block.kind == "test" else None
    made_in = study.made_in(block)
    return KbStudyPart(
        type="study", id=block.id, kind=block.kind, title=block.title, engine=block.engine,
        origin=block.origin,
        mode=block.mode if block.mode in ("due", "new", "hard", "quick10", "all") else "due",  # type: ignore[arg-type]
        place=block.place, position=min(block.position, total), side=block.side, total=total, cards=cards,
        questions=questions, groups=KbStudyGroups(**groups), held_back=held_back,
        save=KbStudySave(status=block.save_status, path=study.proposed_path(block), page_id=block.page_id),
        result=KbStudyResult(correct=result["correct"], total=result["total"], mistakes=result["mistakes"],
                             partly=result["partly"],
                             rows=[KbStudyResultRow(**row) for row in result["rows"]]) if result else None,
        chat_id=block.chat_id, message_id=block.message_id, pile=_pile(study, block), unclear=unclear,
        made_in=KbStudyChatRef(id=made_in[0], title=made_in[1]) if made_in else None,
    )


def _pile(study: StudyService, block: StudyBlock) -> KbStudyPile | None:
    if block.kind != "deck":
        return None
    current = study.pile(block)
    return KbStudyPile(queue=current.queue, known=len(current.known), again=len(current.again),
                       can_back=bool(current.thrown))


def _presenter(request: Request) -> CitationFn:
    from .chats import Presenter

    return Presenter(request.app.state.runtime.kb).citation


async def _view(study: StudyService, request: Request, block: StudyBlock) -> KbStudyPart:
    citation = _presenter(request)
    return await disk_call(study_part, study, block, citation)


def _outline(body: KbDeckRequest) -> TestPlan | None:
    if body.plan is None:
        return None
    try:
        return PlanIn(**body.plan.model_dump()).checked()
    except Refused as error:
        raise HTTPException(status_code=422, detail=str(error)) from error


@router.post("/decks/plan")
async def plan_test(body: KbDeckRequest, study: StudyDep) -> KbTestPlanView:
    """What a test on these sources would be about: the user approves or changes it, then it is written."""
    try:
        title, plan = await study.plan_test(body.sources, body.count, body.instruction)
    except KnowledgeError as error:
        raise _http(error) from error
    return KbTestPlanView(title=title, plan=KbTestPlan(
        about=plan.about, topics=list(plan.topics), count=plan.count, types=list(plan.types)))


@router.post("/decks/preview")
async def preview_deck(body: KbDeckRequest, study: StudyDep, response: Response) -> KbDeckPreview:
    try:
        plan = await study.preview_deck(body.sources, body.count, body.kind, body.title,
                                        make=body.make, instruction=body.instruction,
                                        outline=_outline(body))
    except KnowledgeError as error:
        raise _http(error) from error
    response.headers["ETag"] = plan.etag
    return KbDeckPreview(title=plan.title, cards=[
        KbPreviewCard(front=c.draft.question, back=c.draft.answer, source=c.source, kind=c.kind)
        for c in plan.cards
    ] + [
        KbPreviewCard(front=q.item.question, back="; ".join(q.item.answers), source=q.source,
                      kind=q.item.type, wrong=list(q.item.wrong))
        for q in plan.questions
    ])


@router.post("/decks", status_code=202)
async def create_deck(
    body: KbDeckRequest, study: StudyDep, wiki: WikiDep, request: Request, response: Response,
) -> KbJob:
    try:
        plan = await study.preview_deck(
            body.sources, body.count, body.kind, body.title, make=body.make, instruction=body.instruction,
            outline=_outline(body), create=True, if_match=request.headers.get("If-Match"),
        )
    except KnowledgeError as error:
        raise _http(error) from error
    page_id = new_id("pg")

    async def save(job: JobContext) -> None:
        await disk_call(study.publish_deck, plan, page_id)
        await job.count(blocks_written=len(plan.cards) + len(plan.questions))

    try:
        job = await wiki.jobs.start("deck", page_id, "saving", save)
        response.headers["Location"] = f"/kb/study/decks/{page_id}"
        return job_view(job)
    except KnowledgeError as error:
        raise _http(error) from error


@router.get("/settings")
async def read_study_settings(study: StudyDep) -> KbStudySettings:
    agent = await disk_call(chosen_agent, study.kb.settings)
    return KbStudySettings(new_per_day=await disk_call(study.new_per_day),
                           exam_date=await disk_call(study.exam_date),
                           agent=None if agent is None else KbStudyAgent(
                               engine=agent.engine, model=agent.model, effort=agent.effort))


@router.patch("/settings")
async def change_study_settings(body: KbStudySettingsPatch, study: StudyDep) -> KbStudySettings:
    try:
        if body.new_per_day is not None:
            await disk_call(study.set_new_per_day, body.new_per_day)
        if "exam_date" in body.model_fields_set:
            await disk_call(study.set_exam_date, body.exam_date)
        if "agent" in body.model_fields_set:
            agent = body.agent
            await disk_call(choose_agent, study.kb.settings, None if agent is None else
                            StudyAgent(agent.engine, agent.model, agent.effort))
        return await read_study_settings(study)
    except KnowledgeError as error:
        raise _http(error) from error


@router.get("/unclear")
async def read_unclear(study: StudyDep, chats: ChatsDep, chat_id: str | None = None,
                       page_id: str | None = None) -> KbStudyUnclearList:
    """P3-b: what is marked «Unclear» in a chat's scope (its folders, or the whole library) or on a page."""
    folders: tuple[str, ...] = ()
    if chat_id is not None:
        chat = await disk_call(chats.repo.get, chat_id)
        folders = tuple(chat.folder_ids) if chat is not None else ()
    found = await disk_call(unclear_overview, study, folders, page_id)
    scope: Literal["folders", "library", "page"] = (
        "page" if page_id is not None else "folders" if folders else "library")
    return KbStudyUnclearList(scope=scope, items=[KbStudyUnclearItem(**item) for item in found])


@router.post("/unclear/clear")
async def clear_unclear(body: KbStudyUnclearClear, study: StudyDep, chats: ChatsDep,
                        chat_id: str | None = None) -> KbStudyUnclearList:
    """«Clear now»: the user clears marks after talking them through (the agent never changes marks)."""
    await disk_call(study.clear_unclear, body.item_ids)
    return await read_unclear(study, chats, chat_id=chat_id)


@router.get("/decks/{page_id}")
async def read_deck(page_id: str, study: StudyDep, request: Request) -> KbDeckView:
    try:
        deck = await disk_call(study.deck, page_id)
    except KnowledgeError as error:
        raise _http(error) from error
    citation = _presenter(request)
    cards = await disk_call(lambda: [_card(row, citation) for row in deck["cards"]])
    return KbDeckView(page_id=deck["page_id"], title=deck["title"], cards=cards,
                      groups=KbStudyGroups(**deck["groups"]), due=deck["due"], unclear=deck["unclear"])


@router.post("/decks/{page_id}/marks")
async def mark_deck_cards(page_id: str, body: KbStudyMarkIn, study: StudyDep, request: Request) -> KbDeckView:
    try:
        await disk_call(study.mark, None, body.item_ids, body.mark, page_id=page_id)
    except KnowledgeError as error:
        raise _http(error) from error
    return await read_deck(page_id, study, request)


@router.post("/decks/{page_id}/study")
async def study_deck(page_id: str, body: KbDeckStudy, study: StudyDep, chats: ChatsDep,
                     request: Request) -> KbDeckStudyResult:
    """"Study" / "Take the test" on a deck or test page: the block beside the chat only, never in the
    open chat's thread; opened again, it goes on where it stopped (bug 1, 2026-10-26)."""
    try:
        chat_id, block = await chats.study_from_deck(study, page_id, body.mode, body.card_ids, body.chat_id)
        block = await disk_call(study.move, block.id, place="panel")
    except KnowledgeError as error:
        raise _http(error) from error
    return KbDeckStudyResult(chat_id=chat_id, study=await _view(study, request, block))


@router.get("/overview")
async def study_overview(study: StudyDep) -> KbStudyOverview:
    try:
        return KbStudyOverview.model_validate(await disk_call(study.overview))
    except KnowledgeError as error:
        raise _http(error) from error


@router.post("/review")
async def start_study_review(body: KbStudyReviewStart, study: StudyDep, chats: ChatsDep,
                             request: Request) -> KbDeckStudyResult:
    """Start a fresh pass from the same queue as the overview, beside the current chat."""
    try:
        chat_id, block = await chats.study_review(study, body.page_ids, body.mode, body.limit)
        block = await disk_call(study.move, block.id, place="panel")
    except KnowledgeError as error:
        raise _http(error) from error
    return KbDeckStudyResult(chat_id=chat_id, study=await _view(study, request, block))


@router.get("/{block_id}")
async def read_block(block_id: str, study: StudyDep, request: Request) -> KbStudyPart:
    try:
        block = await disk_call(study.get, block_id)
    except KnowledgeError as error:
        raise _http(error) from error
    return await _view(study, request, block)


async def _act(request: Request, study: StudyService, call: Callable[[], StudyBlock]) -> KbStudyPart:
    try:
        block = await disk_call(call)
    except KnowledgeError as error:
        raise _http(error) from error
    return await _view(study, request, block)


async def _study_observer(study: StudyService) -> StudyObserver | None:
    capture = study.capture_activity
    return await capture() if capture is not None else None


async def _observe_study(observer: StudyObserver | None, block: StudyBlock, *,
                         item_id: str, kind: StudyAction) -> None:
    if observer is None:
        return
    session = str(block.state.get("attempt") or block.id)
    await observer(StudyActivity(
        block.id, block.message_id or block.id, session, item_id, block.updated_at, kind,
    ))


@router.patch("/{block_id}")
async def move_block(block_id: str, body: KbStudyMove, study: StudyDep, request: Request) -> KbStudyPart:
    return await _act(request, study, lambda: study.move(block_id, place=body.place, position=body.position,
                                                         side=body.side))


@router.post("/{block_id}/grade")
async def grade_card(block_id: str, body: KbStudyGradeIn, study: StudyDep, request: Request) -> KbStudyPart:
    return await _act(request, study, lambda: study.grade(block_id, body.item_id, body.grade))


@router.post("/{block_id}/pass")
async def study_pass(block_id: str, body: KbStudyPassIn, study: StudyDep, request: Request) -> KbStudyPart:
    """P3-d: one step of a pass — «I know this», a skip, ← back, or «Go through again»."""
    if body.action not in ("skip", "restart"):
        return await _act(request, study, lambda: study.study_pass(block_id, body.action, body.item_id))
    observer = await _study_observer(study)
    try:
        block = await disk_call(study.study_pass, block_id, body.action, body.item_id)
    except KnowledgeError as error:
        raise _http(error) from error
    await _observe_study(observer, block, item_id=body.item_id or block.id,
                         kind="skip" if body.action == "skip" else "repeat")
    return await _view(study, request, block)


@router.post("/{block_id}/mark")
async def mark_cards(block_id: str, body: KbStudyMarkIn, study: StudyDep, request: Request) -> KbStudyPart:
    def run() -> StudyBlock:
        study.mark(block_id, body.item_ids, body.mark)
        return study.get(block_id)

    return await _act(request, study, run)


@router.post("/{block_id}/answer")
async def answer_question(block_id: str, body: KbStudyAnswerIn, study: StudyDep,
                          request: Request) -> KbStudyPart:
    observer = await _study_observer(study)
    try:
        block = await disk_call(study.answer, block_id, body.item_id, choices=body.choices, text=body.text)
    except KnowledgeError as error:
        raise _http(error) from error
    await _observe_study(observer, block, item_id=body.item_id, kind="attempt")
    return await _view(study, request, block)


@router.post("/{block_id}/check-open")
async def check_open_answer(block_id: str, body: KbStudyAnswerIn, study: StudyDep,
                            request: Request) -> KbStudyPart:
    observer = await _study_observer(study)
    try:
        async with study.checking_open(block_id, body.item_id, body.text or "") as block:
            await _observe_study(observer, block, item_id=body.item_id, kind="attempt")
            return await _view(study, request, block)
    except KnowledgeError as error:
        raise _http(error) from error


@router.post("/{block_id}/recheck")
async def recheck_idea(block_id: str, body: KbStudyRecheckIn, study: StudyDep,
                       request: Request) -> KbStudyPart:
    """«I did say this» (P3-a 6a): the agent rechecks ONE key idea; its answer arrives as a block update."""
    try:
        async with study.rechecking_idea(block_id, body.item_id, body.idea_id, body.words) as block:
            return await _view(study, request, block)
    except KnowledgeError as error:
        raise _http(error) from error


@router.post("/{block_id}/count")
async def count_idea(block_id: str, body: KbStudyCountIn, study: StudyDep, request: Request) -> KbStudyPart:
    """«Count it»: the user counts a key idea as said («counted by you»); the score is recomputed."""
    return await _act(request, study, lambda: study.count_idea(block_id, body.item_id, body.idea_id,
                                                               body.counted))


@router.post("/{block_id}/finish")
async def finish_test(block_id: str, study: StudyDep, request: Request) -> KbStudyPart:
    return await _act(request, study, lambda: study.finish(block_id))


@router.post("/{block_id}/retake")
async def retake_test(block_id: str, body: KbStudyRetake, study: StudyDep, request: Request) -> KbStudyPart:
    observer = await _study_observer(study)
    try:
        block = await disk_call(study.retake, block_id, mistakes_only=body.mistakes_only)
    except KnowledgeError as error:
        raise _http(error) from error
    await _observe_study(observer, block, item_id=block.id, kind="repeat")
    return await _view(study, request, block)


@router.post("/{block_id}/save")
async def save_block(block_id: str, body: KbStudySaveIn, study: StudyDep, request: Request) -> KbStudyPart:
    return await _act(request, study, lambda: study.save(block_id, body.decision))


@router.post("/{block_id}/rename")
async def rename_block(block_id: str, body: KbStudyRenameIn, study: StudyDep,
                       request: Request) -> KbStudyPart:
    """A new title without a new agent run (U3-a); a saved deck/test renames its page and links follow."""
    return await _act(request, study, lambda: study.rename(block_id, body.title))
