"""Backend-authenticated control plane used by Electron main only."""
from __future__ import annotations

from collections import Counter
from collections.abc import Callable
from typing import Annotated, ParamSpec, TypeVar, cast

from fastapi import APIRouter, BackgroundTasks, Depends, HTTPException, Query, Request, Response
from fastapi.responses import JSONResponse

from ...native_io import disk_call
from ..agents.context_parts import ContextKind
from ..api.deps import kb_call
from ..api.schemas import KbCitation
from ..api.schemas_chats import KbSavedAnalysis
from ..chats.context import bb_instructions
from ..chats.explore_prompt import explore_instructions
from ..chats.turn_context import Addition, check_hint, cost, fit, unavailable
from ..ingest.settings import read_settings
from ..memory.switch import memory_enabled
from ..skills.settings import is_enabled
from .bb_adoptions import BbAdoption
from .bb_batch_export import router as batch_export_router
from .bb_bindings import BbBindingConflict, ResolvedBinding
from .bb_capabilities import router as capabilities_router
from .bb_chat_actions import BbChatExport, BbExportTranscript, export, save
from .bb_citations import resolve_citations, visible_activity
from .bb_compose import Preview, compose, preview
from .bb_deletions import deletion_action, pending_deletions
from .bb_explore import explore_scope
from .bb_files import chat_file_ids, file_store, forget_files, save_to_library, thumbnail
from .bb_history import CHAT_HISTORY, Personalization, fill_history, keep_answer, open_chats
from .bb_models import (
    AllSources,
    BbActivate,
    BbAddFile,
    BbBind,
    BbBinding,
    BbCheckDispatch,
    BbCitations,
    BbComplete,
    BbCompose,
    BbFile,
    BbHistory,
    BbMaterialActivity,
    BbOpenChats,
    BbPreview,
    BbRelease,
    BbRevoke,
    BbSaveAnswer,
    BbSetScope,
    BbSyncChat,
    BbThread,
    BbTranscript,
    BbTurnInputs,
    Identifier,
)
from .bb_plan import PLANNERS
from .bb_research import prepare
from .bb_runtime import BbChatMcp, _wall_time_ms
from .bb_setup_mode import is_setup
from .bb_tool_grants import ToolAction, tool_grants
from .bb_turns import (
    BbSourceWithdrawn,
    TurnInputs,
    check_dispatch,
    complete_turn,
    remember_input,
    render_release,
    reply_check,
    turn_inputs,
)

P = ParamSpec("P")
T = TypeVar("T")
router = APIRouter(prefix="/kb/internal/bb", include_in_schema=False)
router.include_router(batch_export_router)
router.include_router(capabilities_router)


def _runtime(request: Request) -> BbChatMcp:
    return cast(BbChatMcp, request.app.state.runtime.kb_bb_mcp)


BbRuntime = Annotated[BbChatMcp, Depends(_runtime)]


async def _control(function: Callable[P, T], *args: P.args, **kwargs: P.kwargs) -> T:
    try:
        return await kb_call(function, *args, **kwargs)
    except BbBindingConflict as error:
        raise HTTPException(status_code=409, detail=error.code) from error


@router.post("/tool-grants/{chat_id}")
async def manage_tool_grants(
    chat_id: Identifier, request: ToolAction, runtime: BbRuntime,
) -> dict[str, object]:
    return await _control(tool_grants, runtime.bindings, chat_id, request)


@router.get("/bindings")
async def list_bindings(runtime: BbRuntime, include_archived: bool = False) -> dict[str, list[BbBinding]]:
    return {"bindings": await _control(runtime.bindings.list, include_archived=include_archived)}


@router.get("/bindings/{chat_id}")
async def read_binding(chat_id: Identifier, runtime: BbRuntime) -> BbBinding:
    try:
        return await _control(runtime.bindings.read, chat_id)
    except HTTPException as error:
        if error.status_code == 404:
            raise HTTPException(status_code=404, detail="BB_BINDING_NOT_FOUND") from error
        raise


@router.get("/adoption/{chat_id}")
async def read_adoption(chat_id: Identifier, runtime: BbRuntime) -> BbAdoption:
    try:
        return await _control(runtime.bindings.adoption, chat_id)
    except HTTPException as error:
        if error.status_code == 404:
            raise HTTPException(status_code=404, detail="BB_ADOPTION_NOT_FOUND") from error
        raise


@router.post("/bind")
async def bind(request: BbBind, runtime: BbRuntime) -> BbBinding:
    result, _created = await _control(runtime.bindings.bind, request)
    return result


def _clear_chat_refs(app_request: Request, chat_id: str, *, keep_request_id: str | None = None) -> None:
    app = app_request.app.state.runtime
    if getattr(app, "kb_bb_wiki_fixes", None) is not None:
        app.kb_bb_wiki_fixes.clear_chat(chat_id, keep_request_id=keep_request_id)


@router.post("/scope")
async def set_scope(request: BbSetScope, runtime: BbRuntime, app_request: Request) -> BbBinding:
    updated = await _control(runtime.bindings.set_scope, request)
    runtime.forget_chat(request.chat_id)
    _clear_chat_refs(app_request, request.chat_id)
    return updated


@router.post("/archive")
async def archive(request: BbThread, runtime: BbRuntime, app_request: Request) -> BbBinding:
    archived = await _control(runtime.bindings.archive, request, _wall_time_ms())
    runtime.forget_chat(request.chat_id)
    _clear_chat_refs(app_request, request.chat_id)
    return archived


@router.post("/restore")
async def restore(request: BbThread, runtime: BbRuntime) -> BbBinding:
    return await _control(runtime.bindings.restore, request)


@router.get("/deletions")
async def pending_delete(runtime: BbRuntime) -> list[BbThread]:
    return await _control(pending_deletions, runtime.bindings)


@router.post("/deletions/prepare", status_code=204)
async def prepare_delete(request: BbThread, runtime: BbRuntime, app_request: Request) -> Response:
    await _control(deletion_action, runtime.bindings, request, "prepare")
    runtime.forget_chat(request.chat_id)
    _clear_chat_refs(app_request, request.chat_id)
    return Response(status_code=204)


@router.post("/deletions/cancel", status_code=204)
async def cancel_delete(request: BbThread, runtime: BbRuntime) -> Response:
    await _control(deletion_action, runtime.bindings, request, "cancel")
    return Response(status_code=204)


@router.post("/deletions/finish", status_code=204)
async def finish_delete(request: BbThread, runtime: BbRuntime, app_request: Request) -> Response:
    await _control(deletion_action, runtime.bindings, request, "finish")
    files = await _control(chat_file_ids, runtime.bindings.kb, request.chat_id)
    runtime.forget_chat(request.chat_id)
    _clear_chat_refs(app_request, request.chat_id)
    await app_request.app.state.runtime.kb_chats.delete(request.chat_id, keep_experience=True)
    app_request.app.state.runtime.kb_extensions.results.forget(request.chat_id)
    await _control(forget_files, runtime.bindings.kb, files)
    return Response(status_code=204)


@router.post("/files", status_code=201)
async def add_file(request: BbAddFile, runtime: BbRuntime) -> BbFile:
    """Keep a private copy of a file the user gave to a chat. It does not enter the library."""
    kb = runtime.bindings.kb
    if runtime.first_file():
        await _control(forget_files, kb, set())
    store = file_store(kb)
    added = await _control(store.add_bytes, request.data, request.name) if request.data else await _control(
        store.add, request.path or "", name=request.name, expected_size=request.expected_size)
    return BbFile(id=added.id, name=added.name, size=added.size, kind=added.kind)


@router.get("/files/{file_id}/picture")
async def file_picture(file_id: str, runtime: BbRuntime) -> Response:
    picture = await _control(thumbnail, runtime.bindings.kb, file_id)
    return Response(picture, media_type="image/png", headers={"Cache-Control": "no-store"})


@router.post("/files/{file_id}/save", status_code=201)
async def save_file(file_id: str, runtime: BbRuntime, app_request: Request) -> BbFile:
    """Put an attached file into the user's Inbox, only when they ask for it."""
    sources = app_request.app.state.runtime.kb_sources
    saved = await _control(save_to_library, runtime.bindings.kb, sources, file_id)
    return BbFile(id=saved.material_id, name=saved.title, size=0, kind="material")


@router.post("/citations")
async def citations(request: BbCitations, runtime: BbRuntime) -> list[KbCitation]:
    return await _control(resolve_citations, runtime.bindings, request)


@router.post("/material-activity")
async def material_activity(request: BbMaterialActivity, runtime: BbRuntime) -> list[int]:
    return await _control(visible_activity, runtime.bindings, request)


@router.post("/preview", response_model_exclude_none=True)
async def preview_turn(request: BbPreview, runtime: BbRuntime, app_request: Request) -> Preview:
    app = app_request.app.state.runtime
    return await _control(preview, runtime.bindings, app.kb_study, app.kb_ingest.text_layer,
                          request, app.kb_sources)


@router.post("/compose")
async def compose_turn(request: BbCompose, runtime: BbRuntime, app_request: Request) -> dict[str, object]:
    app = app_request.app.state.runtime
    deliveries = runtime.bindings.deliveries
    delivery = deliveries.begin(request)
    composed = await _control(
        compose, runtime.bindings, app.kb_study, app.kb_ingest.text_layer, request,
        review=app.kb_bb_wiki_fixes.existing_note if request.plan_change else app.kb_bb_wiki_fixes.note,
        sources=app.kb_sources, granted=runtime._granted, delivery=delivery,
    )
    notes, counts = composed.text, composed.counts
    explore = await _control(explore_scope, runtime.bindings.kb, request.chat_id)
    # Nothing of the user's goes into an answer that installs a skill or connects an app.
    setup = not request.plan_change and explore is None and is_setup(request.input)
    study = None if setup else await _control(prepare, runtime.bindings, request)
    evidence = None
    source_chars: Counter[ContextKind] = Counter()
    parts = list(composed.additions)
    question = study.question() if study else None
    if study is not None:
        if study.revision != composed.revision:
            raise HTTPException(status_code=409, detail="BB_SCOPE_CHANGED")
        extra, evidence = await study.render(source_chars=source_chars, delivery=delivery)
        if extra:
            ids = ", ".join(study.evidence.read)
            parts.append(Addition(extra, f"Local sources: {ids}." if ids else "", name="research"))
    deferred = request.holds_profile
    personal = Personalization()
    topics = "" if explore is None or request.plan_change else await _control(
        app.kb_explore_turns.block, request, delivery)
    if topics:
        topic_id = getattr(explore, "topic_id", None)
        hint = f"Explore topic {topic_id}." if topic_id else "Read the current topics in Explore."
        parts.append(Addition(topics, hint, name="topics"))
    if request.plan_change:
        parts.append(Addition(reply_check(explore or AllSources(kind="all"))))
    if (not setup and request.available_tokens is not None
            and request.input.pinned_bytes() > request.available_tokens):
        raise HTTPException(status_code=409, detail="BB_CONTEXT_LIMIT")
    room = max(0, request.context_room(question or request.input.text) - cost(notes))
    usable = room
    if not request.plan_change:
        # Reserve addresses for both the initial excerpt and its possible replacement.
        free = max(0, room - sum(cost(part.short) for part in parts))
        reserve = sum(cost(unavailable(key)) for key in composed.opened)
        check = cost(check_hint(free - reserve))
        usable = max(0, room - check - min(reserve, max(0, free - check)))
    # Even with no room for excerpts the agent needs the addresses of open sources.
    addresses = sum(cost(part.short) for part in parts if not part.name)
    fitted = fit(parts, max(usable, addresses))
    for part, shown in zip(parts, fitted, strict=True):
        if part.text != shown:
            if part.name:
                delivery.omit(part.name)
            if part.name == "research":
                source_chars.clear()
                evidence = None
        if part.kind != "skills":
            source_chars[part.kind] += len(shown)
    text = "\n\n".join(piece for piece in (notes, *fitted) if piece)
    if not text and deferred and not request.plan_change:
        # BB drops empty text blocks. Only deferred turns need an initial slot.
        # Direct turns authenticate the complete release, including the reply check.
        text = "<context/>"
        room = max(0, room - cost(text))
    # Electron requires a non-empty release. Leave just the shortest reply hint on overflow.
    release_bytes = max(cost(check_hint(0)), room - sum(map(cost, fitted)))
    if not deferred and not request.plan_change:
        released, personal = await _control(
            render_release, runtime.bindings, request, request.input, app.kb_bb_me, delivery,
            explore or AllSources(kind="all"), release_bytes,
        )
        text = "\n\n".join(filter(None, (text, released)))
    await _control(remember_input, runtime.bindings, request, text, personal, question=question,
                   expected_revision=composed.revision,
                   opened=composed.opened, release_bytes=release_bytes, study_version=composed.study_version)
    if not request.plan_change:
        _clear_chat_refs(app_request, request.chat_id, keep_request_id=request.request_id)
    if request.request_id:
        counts.update(source_chars)
        counts["skills"] += len(text) - len(notes) - source_chars.total()
        await _control(runtime.prepare_context, request.chat_id, request.request_id, counts)
        await _control(runtime.prepare_evidence, request.chat_id, request.request_id, notes,
                       study.evidence if study and evidence else None)
        if not request.plan_change:
            deliveries.stage(request.chat_id, request.request_id, delivery)
    return {"text": text, **({"question": question} if question else {}),
            **({"evidence": evidence} if evidence else {}),
            **({"pictures": [str(path) for path in composed.pictures]} if composed.pictures else {})}


@router.post("/turn-inputs")
async def read_turn_inputs(request: BbTurnInputs, runtime: BbRuntime) -> TurnInputs:
    return await _control(turn_inputs, runtime.bindings, request)


@router.post("/cancel-turn", status_code=204)
async def cancel_queued(request: BbCheckDispatch, runtime: BbRuntime) -> Response:
    await _control(runtime.cancel_queued, request)
    return Response(status_code=204)


@router.post("/check-dispatch")
async def verify_dispatch(request: BbRelease, runtime: BbRuntime, app_request: Request) -> Response:
    if request.release_profile:
        try:
            text = await kb_call(runtime.release_profile, request, request.request_id,
                                 app_request.app.state.runtime.kb_bb_me)
        except BbSourceWithdrawn as error:
            return JSONResponse({"detail": error.code, "text": error.notice}, status_code=409,
                                headers={"Cache-Control": "no-store"})
        except BbBindingConflict as error:
            raise HTTPException(status_code=409, detail=error.code) from error
        return JSONResponse({"text": text}, headers={"Cache-Control": "no-store"})
    await _control(check_dispatch, runtime.bindings, request, request.profile_hash)
    return Response(status_code=204)


@router.post("/complete-turn", status_code=204)
async def finish_turn(request: BbComplete, runtime: BbRuntime, later: BackgroundTasks) -> Response:
    await _control(complete_turn, runtime.bindings, request)
    later.add_task(disk_call, keep_answer, runtime.bindings, request)
    return Response(status_code=204)


@router.get("/history")
async def chats_to_fill(runtime: BbRuntime,
                        skip: Annotated[int, Query(ge=0, le=999_999_999)] = 0) -> BbOpenChats:
    return await _control(open_chats, runtime.bindings, skip)


@router.post("/history", status_code=204)
async def fill_chat_history(request: BbHistory, runtime: BbRuntime) -> Response:
    await _control(fill_history, runtime.bindings, request)
    return Response(status_code=204)


@router.post("/save-answer")
async def save_answer(request: BbSaveAnswer, runtime: BbRuntime, app_request: Request) -> KbSavedAnalysis:
    return await _control(save, runtime.bindings, app_request.app.state.runtime.kb_ingest.text_layer, request)


@router.post("/save-chat")
async def save_chat(request: BbTranscript, runtime: BbRuntime, app_request: Request) -> KbSavedAnalysis:
    return await _control(save, runtime.bindings, app_request.app.state.runtime.kb_ingest.text_layer, request)


@router.post("/export")
async def export_chat(request: BbExportTranscript, runtime: BbRuntime, app_request: Request) -> BbChatExport:
    text_layer = app_request.app.state.runtime.kb_ingest.text_layer
    return await _control(export, runtime.bindings, text_layer, request)


@router.post("/activate")
async def activate(
    request: BbActivate, runtime: BbRuntime, response: Response, app_request: Request,
) -> dict[str, object]:
    response.headers["Cache-Control"] = "no-store"
    humanizer_enabled = await _control(is_enabled, runtime.bindings.kb.settings, "humanizer")
    settings = await _control(read_settings, runtime.bindings.kb.settings)
    has_browser = getattr(app_request.app.state.runtime, "kb_bb_browser", None) is not None
    has_me = getattr(app_request.app.state.runtime, "kb_bb_me", None) is not None
    has_memory = await _control(memory_enabled, runtime.bindings.kb)

    def instructions(bound: ResolvedBinding) -> str:
        library_wide = bound.sources is None
        has_history = CHAT_HISTORY in runtime._granted(bound)
        language = settings.language if settings.language_chosen else None
        kind = bound.binding.scope.kind
        if kind == "topic" or kind == "explore":
            return explore_instructions(
                "specialist" if kind == "topic" else "main", language, planner=PLANNERS[request.provider_id],
                has_me=has_me, has_history=kind == "explore" and library_wide and has_history,
                has_memory=library_wide and has_memory)
        return bb_instructions(
            language,
            allow_wiki_edits=library_wide,
            planner=PLANNERS[request.provider_id],
            has_folders=library_wide,
            has_science=runtime.has_science_tool,
            has_browser=has_browser,
            has_me=has_me,
            has_history=library_wide and has_history,
            has_memory=library_wide and has_memory,
        )

    activation = await _control(runtime.activate, request, instructions=instructions)
    return {
        "binding": activation.binding,
        "activation_id": activation.activation_id,
        "port": runtime.port,
        "url": f"http://127.0.0.1:{runtime.port}/kb/mcp/bb/{request.thread_id}",
        "expires_at_ms": activation.expires_at_ms,
        "grant": activation.grant,
        "dispatch_key": activation.dispatch_key,
        "humanizer_enabled": humanizer_enabled,
        "instructions": activation.instructions,
    }


@router.post("/revoke", status_code=204)
async def revoke(request: BbRevoke, runtime: BbRuntime) -> Response:
    await _control(runtime.revoke, request)
    return Response(status_code=204)


@router.post("/sync-chat", status_code=204)
async def sync_chat(request: BbSyncChat, runtime: BbRuntime) -> Response:
    await _control(
        runtime.bindings.sync_chat,
        request.chat_id,
        title=request.title,
        provider_id=request.provider_id,
        configure=request.configure,
        model=request.model,
        effort=request.effort,
    )
    return Response(status_code=204)
