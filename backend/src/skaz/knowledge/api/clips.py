"""Saved references to media, figures, slides and selections."""

from fastapi import APIRouter, Request

from ..sources import clips
from .deps import KbDep, kb_call
from .sources import get_sources

router = APIRouter(prefix="/kb/materials/{material_id}/clips", tags=["kb"])


@router.get("")
async def list_clips(kb: KbDep, material_id: str) -> clips.KbClips:
    return await kb_call(clips.clips, kb, material_id)


@router.post("", status_code=201)
async def create_clip(request: Request, material_id: str, payload: clips.KbClipCreate) -> clips.KbClip:
    sources = get_sources(request)
    clip = await kb_call(clips.prepare, sources, material_id, payload)
    still = await clips.prepare_still(sources, clip) if payload.keep_still else None
    return await kb_call(clips.save, sources, clip, still)


@router.patch("/{clip_id}")
async def patch_clip(kb: KbDep, material_id: str, clip_id: str, payload: clips.KbClipPatch) -> clips.KbClip:
    return await kb_call(clips.patch, kb, material_id, clip_id, payload)


@router.delete("/{clip_id}")
async def delete_clip(kb: KbDep, material_id: str, clip_id: str) -> clips.KbClip:
    return await kb_call(clips.delete, kb, material_id, clip_id)
