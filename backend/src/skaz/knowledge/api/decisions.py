"""``/kb/decisions``: who makes wiki decisions (off / OpenRouter / this Mac / a subscription), its model,
its state and «Check»."""
from __future__ import annotations

from typing import cast

from fastapi import APIRouter, HTTPException, Request

from ..decisions.catalog import CatalogUnavailable
from ..decisions.local import LocalUnavailable
from ..decisions.service import DecisionService, DecisionSettingsConflict, DecisionsView, TestResult
from ..decisions.subscription import DecisionAgent
from .deps import kb_call
from .schemas_decisions import (
    KbCloudDecisionModel,
    KbCloudDecisionModels,
    KbDecisionAgent,
    KbDecisionProviderUpdate,
    KbDecisions,
    KbDecisionStats,
    KbDecisionTest,
    KbLocalDecisionChoice,
    KbLocalDecisionModel,
    KbLocalDecisions,
)

router = APIRouter(prefix="/kb/decisions", tags=["kb"])


def get_decisions(request: Request) -> DecisionService:
    return cast(DecisionService, request.app.state.runtime.kb_decisions)


def view_model(view: DecisionsView) -> KbDecisions:
    local = view.local
    return KbDecisions(
        provider=view.provider, cloud_consent=view.cloud_consent, openrouter_key=view.openrouter_key,
        cloud_model=view.cloud_model,
        local=KbLocalDecisions(
            state=local.state, progress=local.progress, downloaded_bytes=local.downloaded_bytes,
            total_bytes=local.total_bytes, reason=local.reason, message=local.message,
            required_bytes=local.required_bytes, model_id=view.local_model.id,
            model_title=view.local_model.title, model_license=view.local_model.license,
            model_url=view.local_model.homepage, server_build=view.local_server.build,
            server_license=view.local_server.license,
        ),
        local_models=[
            KbLocalDecisionModel(id=choice.model.id, title=choice.model.title, summary=choice.model.summary,
                                 license=choice.model.license, url=choice.model.homepage,
                                 size_bytes=choice.model.asset.size, downloaded=choice.downloaded)
            for choice in view.local_models],
        agent=None if view.agent is None else KbDecisionAgent(
            engine=view.agent.engine, model=view.agent.model, effort=view.agent.effort),
        stats=KbDecisionStats(decided=view.stats.decided, undecided=view.stats.undecided),
    )


def result_model(result: TestResult) -> KbDecisionTest:
    return KbDecisionTest(provider=result.provider, decided=result.decided, answer=result.answer,
                          probability=result.probability, reason=result.reason, elapsed_ms=result.elapsed_ms)


@router.get("")
async def read_decisions(request: Request) -> KbDecisions:
    return view_model(await get_decisions(request).view())


@router.put("/provider")
async def set_provider(update: KbDecisionProviderUpdate, request: Request) -> KbDecisions:
    service = get_decisions(request)
    agent = update.agent
    await kb_call(service.configure, update.provider, update.cloud_consent, update.cloud_model,
                  None if agent is None else DecisionAgent(agent.engine, agent.model, agent.effort))
    return view_model(await service.view())


@router.get("/cloud-models")
async def read_cloud_models(request: Request) -> KbCloudDecisionModels:
    """OpenRouter's public list of decision models; nothing about the user or the wiki is sent."""
    try:
        models = await get_decisions(request).cloud_models()
    except CatalogUnavailable as error:
        raise HTTPException(status_code=503, detail=error.message) from error
    return KbCloudDecisionModels(models=[
        KbCloudDecisionModel(id=model.id, name=model.name, price=model.price, context=model.context)
        for model in models])


@router.put("/local/model")
async def choose_local(choice: KbLocalDecisionChoice, request: Request) -> KbDecisions:
    service = get_decisions(request)
    try:
        await service.choose_local(choice.model)
    except DecisionSettingsConflict as error:
        raise HTTPException(status_code=error.status_code, detail=error.message) from error
    return view_model(await service.view())


@router.post("/local/download", status_code=202)
async def download_local(request: Request) -> KbDecisions:
    service = get_decisions(request)
    try:
        service.manager.download()
    except LocalUnavailable as error:
        raise HTTPException(status_code=503, detail=error.message) from error
    return view_model(await service.view())


@router.post("/local/cancel")
async def cancel_local(request: Request) -> KbDecisions:
    service = get_decisions(request)
    await service.cancel_download()
    return view_model(await service.view())


@router.delete("/local")
async def delete_local(request: Request, model: str | None = None) -> KbDecisions:
    """The files of one ``model``, or everything the local layer keeps."""
    service = get_decisions(request)
    try:
        await service.remove_local(model)
    except DecisionSettingsConflict as error:
        raise HTTPException(status_code=error.status_code, detail=error.message) from error
    return view_model(await service.view())


@router.post("/test")
async def check_decisions(request: Request) -> KbDecisionTest:
    try:
        return result_model(await get_decisions(request).test())
    except DecisionSettingsConflict as error:
        raise HTTPException(status_code=error.status_code, detail=error.message) from error
