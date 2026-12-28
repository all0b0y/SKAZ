"""``/kb/library``: where the library is, whether it can be used, and which others were opened here."""
from __future__ import annotations

from pathlib import Path

from fastapi import APIRouter

from ..library.layout import library_place
from ..service import KnowledgeService, LibraryView
from ..store.known_libraries import KnownLibrary
from .deps import KbDep, kb_call
from .schemas import KbKnownLibraries, KbKnownLibrary, KbLibrary, KbLibraryConnect

router = APIRouter(prefix="/kb/library", tags=["kb"])


def _view(kb: KnowledgeService, view: LibraryView) -> KbLibrary:
    return KbLibrary(state=view.state, root=view.root, suggested_root=view.suggested_root,
                     reason=view.reason, library_id=view.library_id, indexing=view.indexing,
                     name=library_place(Path(view.root), kb.documents_dir)[0] if view.root else None)


def _known(kb: KnowledgeService) -> KbKnownLibraries:
    def row(item: KnownLibrary) -> KbKnownLibrary:
        name, place = library_place(Path(item.root), kb.documents_dir)
        return KbKnownLibrary(library_id=item.library_id, root=item.root, name=name, place=place,
                              current=item.current, available=item.available)

    return KbKnownLibraries(libraries=[row(item) for item in kb.libraries()], working=kb.working())


@router.get("")
async def read_library(kb: KbDep) -> KbLibrary:
    return _view(kb, await kb_call(kb.view))


@router.post("")
async def connect_library(body: KbLibraryConnect, kb: KbDep) -> KbLibrary:
    """Create (or open) the library at the confirmed place. The only call that creates the root.

    409 with the reason while SKAZ records or processes in the library that is open.
    """
    return _view(kb, await kb_call(kb.connect, body.path))


@router.get("/known")
async def read_known_libraries(kb: KbDep, waiting: bool = False) -> KbKnownLibraries:
    """``waiting``: the user waits for ``working`` to end, so queued materials are not started meanwhile."""
    if waiting:
        kb.hold()
    return await kb_call(_known, kb)


@router.post("/retry")
async def retry_library(kb: KbDep) -> KbLibrary:
    """Try the connected root again after it was unavailable (disk back, permission granted)."""
    return _view(kb, await kb_call(kb.retry))
