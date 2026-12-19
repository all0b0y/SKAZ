"""SKAZ-owned settings and approval records exposed only to the private BB main route."""
from __future__ import annotations

import json
from base64 import b64encode
from typing import TYPE_CHECKING, Literal, cast

from fastapi import APIRouter, HTTPException, Request, Response
from pydantic import BaseModel, ConfigDict, Field, StrictBool, model_validator

from ...native_io import disk_call
from ..api.chats import After, ChatRoute, Presenter
from ..api.deps import kb_call
from ..api.schemas_chats import KbMessagePart, KbQuestionAnswer
from ..chats.model import StudyPart
from ..chats.resolve import MaterialReader
from ..permissions.questions import LATE
from ..permissions.store import GRANTABLE, PermissionRecord, QuestionRecord
from ..permissions.web_search import WebSearchRecord
from ..skills.settings import is_enabled, set_enabled
from .bb_artifacts import BbArtifactRead, read_artifact
from .bb_bindings import BbBindingConflict
from .bb_chat_actions import saved_answer_page
from .bb_me import PREVIEW_KIND, BbMeEdits
from .bb_models import BbThread, Identifier, MessageId, MessageText
from .bb_projection import project_answer
from .bb_wiki_fix import FIX_PREVIEW_KIND

if TYPE_CHECKING:
    from ...runtime import Runtime

router = APIRouter(include_in_schema=False, route_class=ChatRoute)
Decision = Literal["allow", "allow_chat", "deny"]
Effect = Literal["pending", "applied", "failed"] | None
WIKI_KINDS = frozenset({"create", "edit", "rename", "delete"})


class HumanizerSetting(BaseModel):
    model_config = ConfigDict(extra="forbid")
    enabled: StrictBool


class ProductDecision(BaseModel):
    model_config = ConfigDict(extra="forbid")
    decision: Decision


def _runtime(request: Request) -> Runtime:
    return cast("Runtime", request.app.state.runtime)


@router.get("/settings/humanizer")
async def humanizer(request: Request) -> HumanizerSetting:
    enabled = await disk_call(is_enabled, _runtime(request).kb.settings, "humanizer")
    return HumanizerSetting(enabled=enabled)


@router.post("/settings/humanizer")
async def set_humanizer(body: HumanizerSetting, request: Request) -> HumanizerSetting:
    await disk_call(set_enabled, _runtime(request).kb.settings, "humanizer", body.enabled)
    return body


async def _bound(runtime: Runtime, chat_id: str) -> None:
    binding = await kb_call(runtime.kb_bb_mcp.bindings.read, chat_id)
    library = await disk_call(runtime.kb.view)
    if library.state != "ready" or library.indexing or library.library_id != binding.library_id:
        raise HTTPException(status_code=409, detail="The library has changed.")
    if binding.archived_at_ms is not None:
        raise HTTPException(status_code=409, detail="This chat is archived.")


def _wiki_detail(record: PermissionRecord) -> str | None:
    changes = record.preview.get("changes")
    if not isinstance(changes, list):
        return None
    lines: list[str] = []
    for change in changes[:20]:
        if not isinstance(change, dict):
            continue
        label = change.get("label") or change.get("block_kind")
        if isinstance(label, str):
            lines.append(label)
        for field in ("before", "after"):
            value = change.get(field)
            if isinstance(value, str) and value:
                lines.append(f"{field.title()}\n{value[:2048]}")
    return "\n".join(lines)[:16_384] or None


def _wiki_card(record: PermissionRecord) -> dict[str, object] | None:
    """What the decision card needs to say in words: the action, the new title, who links here."""
    preview = record.preview
    if record.kind not in WIKI_KINDS or isinstance(preview.get(FIX_PREVIEW_KIND), dict):
        return None
    raw = preview.get("changes")
    found = [item for item in raw if isinstance(item, dict)] if isinstance(raw, list) else []
    changes: list[dict[str, object]] = []
    for item in found[:20]:
        before, after = (value[:2048] if isinstance(value, str) else None
                         for value in (item.get("before"), item.get("after")))
        changes.append({"op": item.get("op"), "before": before, "after": after})
    new_title = preview.get("new_title")
    linking = preview.get("linking_pages")
    return {"action": record.kind, "newTitle": new_title if isinstance(new_title, str) else None,
            "linkingPages": linking if isinstance(linking, int) else 0,
            "changes": changes, "more": max(0, len(found) - 20)}


def _wiki(record: PermissionRecord, live: bool) -> dict[str, object]:
    decisions: list[Decision] = []
    fix = record.preview.get(FIX_PREVIEW_KIND)
    if live and record.status == "pending":
        decisions = ["allow", "deny"] if isinstance(fix, dict) else (
            ["allow", "allow_chat", "deny"] if record.kind in GRANTABLE else ["allow", "deny"]
        )
    effect: Effect = None
    if record.status == "allowed":
        if record.applied:
            effect = "applied"
        elif record.reason:
            effect = "failed"
        elif live:
            effect = "pending"
    return {
        "id": record.id, "kind": "wiki_edit", "title": record.title,
        "detail": _wiki_detail(record), "effect": effect,
        "status": "cancelled" if not live and record.status == "pending" else record.status,
        "decisions": decisions, "auto": record.auto,
        "wikiFix": _fix_fields(fix), "wiki": _wiki_card(record),
        "undoable": bool(record.undo and record.applied and record.status == "allowed"),
    }


def _fix_fields(preview: object) -> dict[str, object] | None:
    if not isinstance(preview, dict):
        return None
    keys = ("before", "after", "reason")
    if all(isinstance(preview.get(key), str) for key in keys):
        return {key: preview[key] for key in keys}
    return None


def _web(record: WebSearchRecord, live: bool) -> dict[str, object]:
    effect: Effect = None
    if record.status == "allowed":
        if record.execution == "done":
            effect = "applied"
        elif record.execution in ("error", "stopped"):
            effect = "failed"
        elif record.execution == "running" and live:
            effect = "pending"
    detail = f"Send directly to the index {record.query}" if record.science else record.query
    if record.browser and record.execution == "error" and record.execution_error:
        detail = record.execution_error
    return {
        "id": record.id, "kind": "web_search",
        "title": "Search a research index" if record.science else "Search the web",
        "detail": detail,
        "webSearch": {"query": record.query, "engine": record.engine, "searcher": record.searcher,
                      "science": record.science, "browser": record.browser,
                      "links": [{"title": link.title, "url": link.url} for link in record.links]},
        "auto": record.auto,
        "status": "cancelled" if not live and record.status == "pending" else record.status,
        "effect": effect,
        "decisions": ["allow", "allow_chat", "deny"] if live and record.status == "pending" else [],
        "undoable": False,
    }


def _me(me: BbMeEdits, record: PermissionRecord, live: bool) -> dict[str, object]:
    proposal = me.preview(record) if live and record.status == "pending" else None
    status = "cancelled" if record.status == "pending" and proposal is None else record.status
    effect: Effect = None
    applied = me.effect(record)
    if applied is not None:
        status = "undone" if applied[1].undone else "allowed"
        effect = "applied"
    elif record.status == "allowed":
        effect = "failed" if record.reason else "pending" if live else None
    return {
        "id": record.id, "kind": "me_edit", "title": record.title,
        "detail": proposal, "status": status, "effect": effect,
        "decisions": ["allow", "deny"] if proposal is not None else [],
        "undoable": applied is not None and not applied[1].undone,
    }


def _is_me(record: PermissionRecord) -> bool:
    return record.kind == "mcp_call" and isinstance(record.preview.get(PREVIEW_KIND), str)


def _is_mcp_call(record: PermissionRecord) -> bool:
    return record.kind == "mcp_call" and isinstance(record.preview.get("recipient"), str)


def _mcp_call(record: PermissionRecord, live: bool) -> dict[str, object]:
    recipient = str(record.preview.get("recipient") or "")
    arguments = record.preview.get("arguments")
    parts = [recipient] if recipient else []
    if arguments is not None:
        parts.append(json.dumps(arguments, ensure_ascii=False, separators=(",", ":"))[:8000])
    effect: Effect = None
    if record.status == "allowed":
        if record.applied:
            effect = "applied"
        elif record.reason:
            effect = "failed"
        elif live:
            effect = "pending"
    return {
        "id": record.id, "kind": "mcp_call", "title": record.title,
        "detail": "\n".join(parts)[:16_384] or None,
        "status": "cancelled" if not live and record.status == "pending" else record.status,
        "effect": effect,
        "decisions": ["allow", "allow_chat", "deny"] if live and record.status == "pending" else [],
        "undoable": False,
    }


def _question(runtime: Runtime, record: QuestionRecord) -> dict[str, object]:
    late = record.status == "superseded"
    status = "pending" if late else record.status
    if status == "pending" and not late and runtime.kb_bb_mcp.product_ref(record.run_id) is None:
        status = "cancelled"
    options = [{"value": str(i), "label": option.label, "description": option.description}
               for i, option in enumerate(record.options)]
    return {
        "id": record.id, "kind": "question", "title": record.question, "detail": None,
        "status": status, "effect": None, "decisions": [], "undoable": False,
        "late": late, "answer": record.answer,
        "questions": [{"id": record.id, "prompt": record.question, "options": options,
                       "multiSelect": False, "allowFreeText": True, "required": True}],
    }


def _product_records(runtime: Runtime, chat_id: str) -> list[dict[str, object]]:
    with runtime.kb.db.read() as connection:
        rows = connection.execute(
            """
            WITH chat_records AS (
            SELECT p.id AS entry_id, 'permission' AS source, p.status, p.created_at FROM permission_requests p
            JOIN bb_chat_activations a ON a.id = p.run_id AND a.chat_id = p.chat_id
            WHERE p.chat_id = ? AND (p.kind IN ('create', 'edit', 'rename', 'delete')
                         OR (p.kind = 'mcp_call' AND (
                             json_extract(p.preview, '$.bb_me_source') IS NOT NULL
                             OR json_extract(p.preview, '$.recipient') IS NOT NULL
                         )))
            UNION ALL
            SELECT w.id, 'web' AS source, w.status, w.created_at FROM web_search_requests w
            JOIN bb_chat_activations a ON a.id = w.run_id AND a.chat_id = w.chat_id
            WHERE w.chat_id = ?
            UNION ALL
            SELECT q.id, 'question' AS source, q.status, q.created_at FROM agent_questions q
            JOIN bb_chat_activations a ON a.id = q.run_id AND a.chat_id = q.chat_id
            WHERE q.chat_id = ?
            )
            SELECT entry_id, source FROM chat_records
            ORDER BY (status IN ('pending', 'superseded')) DESC, created_at DESC, entry_id DESC LIMIT 100
            """,
            (chat_id, chat_id, chat_id),
        ).fetchall()
    result = []
    for row in rows:
        if row["source"] == "question":
            question = runtime.kb_questions.store.question(row["entry_id"])
            if question is not None and question.chat_id == chat_id:
                result.append(_question(runtime, question))
        elif row["source"] == "permission":
            permission = runtime.kb_permissions.store.permission(row["entry_id"])
            if permission is None or permission.chat_id != chat_id:
                continue
            if _is_me(permission):
                me = runtime.kb_bb_me
                if me is not None:
                    live = runtime.kb_bb_mcp.product_ref(permission.run_id) is not None
                    result.append(_me(me, permission, live))
            elif _is_mcp_call(permission):
                live = runtime.kb_bb_mcp.product_ref(permission.run_id) is not None
                result.append(_mcp_call(permission, live))
            elif permission.kind in WIKI_KINDS:
                if FIX_PREVIEW_KIND in permission.preview and permission.page_id:
                    live = runtime.kb_bb_mcp.wiki_fix_ref(permission.run_id, permission.page_id) is not None
                else:
                    live = runtime.kb_bb_mcp.wiki_ref(permission.run_id) is not None
                result.append(_wiki(permission, live))
        else:
            search = runtime.kb_web.store.get(row["entry_id"])
            if search is not None and search.chat_id == chat_id:
                result.append(_web(search, runtime.kb_bb_mcp.product_ref(search.run_id) is not None))
    return result


@router.get("/product/{chat_id}")
async def list_product(chat_id: Identifier, request: Request) -> dict[str, list[dict[str, object]]]:
    runtime = _runtime(request)
    await _bound(runtime, chat_id)
    return {"interactions": await disk_call(_product_records, runtime, chat_id)}


@router.get("/product/{chat_id}/changes")
async def product_changes(chat_id: Identifier, request: Request, after: After = 0) -> dict[str, bool | int]:
    runtime = _runtime(request)
    await _bound(runtime, chat_id)
    cursor, changed = await runtime.kb_chats.product_changes(chat_id, after)
    return {"cursor": cursor, "changed": changed}


@router.post("/product/{chat_id}/{record_id}/answer")
async def answer_product(chat_id: Identifier, record_id: Identifier, body: KbQuestionAnswer,
                         request: Request) -> dict[str, str]:
    runtime = _runtime(request)
    await _bound(runtime, chat_id)
    mcp = runtime.kb_bb_mcp
    question = await kb_call(runtime.kb_questions.get, record_id)
    if question.chat_id != chat_id or not await disk_call(mcp.owns_activation, question.run_id, chat_id):
        raise HTTPException(status_code=404, detail="This question is unavailable.")
    if question.status == "superseded":
        # The MCP call has finished. Never send via the legacy chat service or revive that grant.
        # Return the validated answer to the desktop to send through normal BB dispatch.
        try:
            await kb_call(mcp.bindings.resolve_chat, chat_id)
        except BbBindingConflict as error:
            raise HTTPException(status_code=409, detail=error.code) from error
        chosen = runtime.kb_questions.choice(question, body.option_index, body.text)
        return {"kind": "message", "text": LATE.format(answer=chosen)}
    ref = await disk_call(mcp.product_ref, question.run_id)
    if question.status != "pending" or ref is None or ref.chat_id != chat_id:
        raise HTTPException(status_code=409, detail="This question has expired.")
    await runtime.kb_questions.answer(
        record_id, option_index=body.option_index, text=body.text, live_only=True,
    )
    return {"kind": "ok"}


@router.post("/product/{chat_id}/{record_id}/decide", status_code=204)
async def decide_product(chat_id: Identifier, record_id: Identifier, body: ProductDecision,
                         request: Request) -> Response:
    runtime = _runtime(request)
    await _bound(runtime, chat_id)
    permission = await disk_call(runtime.kb_permissions.store.permission, record_id)
    if permission is not None and permission.chat_id == chat_id:
        if _is_me(permission):
            me = runtime.kb_bb_me
            if me is None or me.preview(permission) is None or body.decision == "allow_chat":
                raise HTTPException(status_code=409, detail="This Me decision is unavailable.")
            ref = await disk_call(runtime.kb_bb_mcp.product_ref, permission.run_id)
        elif _is_mcp_call(permission):
            ref = await disk_call(runtime.kb_bb_mcp.product_ref, permission.run_id)
        elif permission.kind in WIKI_KINDS:
            if FIX_PREVIEW_KIND in permission.preview and permission.page_id:
                if body.decision == "allow_chat":
                    raise HTTPException(status_code=409, detail="This Wiki fix needs its own decision.")
                ref = await disk_call(runtime.kb_bb_mcp.wiki_fix_ref, permission.run_id, permission.page_id)
            else:
                ref = await disk_call(runtime.kb_bb_mcp.wiki_ref, permission.run_id)
        else:
            raise HTTPException(status_code=404, detail="This decision is unavailable.")
        if ref is None or ref.chat_id != chat_id:
            raise HTTPException(status_code=409, detail="This request has expired.")
        await runtime.kb_permissions.decide(record_id, body.decision)
        return Response(status_code=204)
    search = await disk_call(runtime.kb_web.store.get, record_id)
    if search is None or search.chat_id != chat_id:
        raise HTTPException(status_code=404, detail="This decision is unavailable.")
    ref = await disk_call(runtime.kb_bb_mcp.product_ref, search.run_id)
    if ref is None or ref.chat_id != chat_id:
        raise HTTPException(status_code=409, detail="This request has expired.")
    await runtime.kb_web.decide(record_id, body.decision)
    return Response(status_code=204)


@router.post("/product/{chat_id}/{record_id}/undo", status_code=204)
async def undo_product(chat_id: Identifier, record_id: Identifier, request: Request) -> Response:
    runtime = _runtime(request)
    await _bound(runtime, chat_id)
    permission = await disk_call(runtime.kb_permissions.store.permission, record_id)
    if (permission is None or permission.chat_id != chat_id
            or not await disk_call(runtime.kb_bb_mcp.owns_activation, permission.run_id, chat_id)):
        raise HTTPException(status_code=404, detail="This change is unavailable.")
    if _is_me(permission) and runtime.kb_bb_me is not None:
        await runtime.kb_bb_me.undo(permission)
    elif permission.kind in WIKI_KINDS:
        await runtime.kb_wiki_edits.undo(record_id)
    else:
        raise HTTPException(status_code=404, detail="This change is unavailable.")
    return Response(status_code=204)


class DisplayAnswerInput(BaseModel):
    model_config = ConfigDict(extra="forbid")
    id: MessageId
    text: MessageText
    aliases: list[MessageId] = Field(default_factory=list, max_length=1000)


class AnswerPresentationRequest(BbThread):
    answers: list[DisplayAnswerInput] = Field(min_length=1, max_length=64)

    @model_validator(mode="after")
    def bounded(self) -> AnswerPresentationRequest:
        if sum(len(answer.text) for answer in self.answers) > 1_000_000:
            raise ValueError("The completed answer batch is too large.")
        if sum(len(answer.aliases) for answer in self.answers) > 2000:
            raise ValueError("The completed answer references exceed the batch limit.")
        if len({answer.id for answer in self.answers}) != len(self.answers):
            raise ValueError("Duplicate completed answer ID.")
        return self


class DisplayAnswer(BaseModel):
    id: str
    parts: list[KbMessagePart]
    savedPageId: str | None


def _answer_parts(runtime: Runtime, request: AnswerPresentationRequest) -> list[DisplayAnswer]:
    kb = runtime.kb
    bindings = runtime.kb_bb_mcp.bindings
    with kb.db.read() as connection:
        binding = bindings.resolve(connection, request, allow_archived=True)
    presenter = Presenter(kb, runtime.kb_study)
    reader = MaterialReader(kb, runtime.kb_ingest.text_layer)
    answers: list[DisplayAnswer] = []
    for answer in request.answers:
        parts = project_answer(reader, binding.sources, request.chat_id, answer.text)
        saved = saved_answer_page(kb, request, (answer.id, *answer.aliases))
        answers.append(DisplayAnswer(
            id=answer.id, parts=[presenter.part(part) for part in parts],
            savedPageId=saved.id if saved is not None else None,
        ))
    with kb.db.read() as connection:
        current = bindings.resolve(connection, request, allow_archived=True)
        if current.grant_revision != binding.grant_revision:
            raise BbBindingConflict("BB_SCOPE_CHANGED")
    return answers


@router.post("/project-answer-parts")
async def project_completed_answers(body: AnswerPresentationRequest,
                                    request: Request) -> dict[str, list[DisplayAnswer]]:
    try:
        return {"answers": await kb_call(_answer_parts, _runtime(request), body)}
    except BbBindingConflict as error:
        raise HTTPException(status_code=409, detail=error.code) from error


class StudyPartsRequest(BbThread):
    study_ids: list[Identifier] = Field(default_factory=list, max_length=64)
    #: A code-mode agent (OpenCode's `execute`) keeps no tool result in BB's timeline, only the call's
    #: input: such a deck or test is found by the title it was made with.
    study_titles: list[str] = Field(default_factory=list, max_length=64)

    @model_validator(mode="after")
    def _asks_something(self) -> StudyPartsRequest:
        if not self.study_ids and not self.study_titles:
            raise ValueError("Name at least one deck or test.")
        if any(not 0 < len(title) <= 300 for title in self.study_titles):
            raise ValueError("A title is 1–300 characters.")
        return self


def _study_parts(runtime: Runtime, request: StudyPartsRequest) -> list[KbMessagePart]:
    """The decks and tests this chat's agent made or showed, as the answer's Study notes. A block of
    another chat is left out: an id comes from a tool result in BB's timeline, never trusted alone."""
    with runtime.kb.db.read() as connection:
        runtime.kb_bb_mcp.bindings.resolve(connection, request, allow_archived=True)
    presenter = Presenter(runtime.kb, runtime.kb_study)
    store = runtime.kb_study.store
    blocks = [store.block(study_id) for study_id in dict.fromkeys(request.study_ids)]
    if request.study_titles:
        made = [block for block in store.blocks_of_chat(request.chat_id) if block.origin != "show"]
        for title in dict.fromkeys(title.strip() for title in request.study_titles):
            blocks.append(next((block for block in reversed(made) if block.title.strip() == title), None))
    parts: list[KbMessagePart] = []
    seen: set[str] = set()
    for block in blocks:
        if block is not None and block.chat_id == request.chat_id and block.id not in seen:
            seen.add(block.id)
            parts.append(presenter.part(StudyPart(block.id, block.kind, block.title)))
    return parts


@router.post("/study-parts")
async def study_parts(body: StudyPartsRequest, request: Request) -> dict[str, list[KbMessagePart]]:
    try:
        return {"parts": await kb_call(_study_parts, _runtime(request), body)}
    except BbBindingConflict as error:
        raise HTTPException(status_code=409, detail=error.code) from error


@router.post("/artifacts/read")
async def read_bound_artifact(body: BbArtifactRead, request: Request) -> dict[str, str | int]:
    runtime = _runtime(request)
    await _bound(runtime, body.chat_id)
    try:
        contents = await disk_call(read_artifact, runtime.kb_bb_mcp.bindings, body)
    except BbBindingConflict as error:
        raise HTTPException(status_code=409, detail=error.code) from error
    except (OSError, ValueError) as error:
        raise HTTPException(status_code=422, detail="The selected workspace file is unavailable.") from error
    return {"data": b64encode(contents).decode("ascii"), "size": len(contents)}
