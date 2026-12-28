"""Build and serialize graph snapshots away from the event loop."""

from __future__ import annotations

import hashlib
import json
from collections.abc import Iterator
from contextlib import contextmanager
from typing import Literal, cast

from fastapi import Response

from ..errors import NotFound
from ..wiki.graph import CompactGraph, Graph
from ..wiki.service import WikiService
from .schemas_wiki2 import (
    KbCompactGraph,
    KbEdgeKind,
    KbGraph,
    KbGraphEdge,
    KbGraphMaterial,
    KbGraphName,
    KbGraphNode,
    KbNodeKind,
)


def compact_graph(graph: CompactGraph) -> KbCompactGraph:
    return KbCompactGraph(
        ids=[node.id for node in graph.nodes],
        titles=[node.title for node in graph.nodes],
        kinds=[cast(KbNodeKind, node.kind) for node in graph.nodes],
        folders=[list(node.folder_ids) for node in graph.nodes],
        hubs=[node.hub for node in graph.nodes],
        edges=graph.edges,
        lines=graph.lines,
        sources=graph.sources,
        materials=[KbGraphMaterial(id=key, title=title, topic=topic)
                   for key, title, topic in graph.materials],
        topics=[KbGraphName(id=key, name=name) for key, name in graph.topics],
        folder_names=[KbGraphName(id=key, name=name) for key, name in graph.folder_names],
    )


def full_graph(graph: Graph) -> KbGraph:
    return KbGraph(
        nodes=[
            KbGraphNode(
                id=node.id, kind=cast(KbNodeKind, node.kind), title=node.title,
                folder_ids=list(node.folder_ids), degree=node.degree, hub=node.hub,
            )
            for node in graph.nodes
        ],
        edges=[
            KbGraphEdge(
                source=edge.source, target=edge.target, kind=cast(KbEdgeKind, edge.kind),
                cross_folder=cross, page_id=edge.page_id, block_id=edge.block_id,
            )
            for edge, cross in graph.edges
        ],
    )


def _matches(header: str | None, tag: str) -> bool:
    return header is not None and any(
        value.strip().removeprefix("W/") in ("*", tag) for value in header.split(",")
    )


@contextmanager
def _index_snapshot(wiki: WikiService) -> Iterator[str | None]:
    """Read the last published index while startup scans files in the background."""
    kb = wiki.kb
    with kb.db.read():
        view = kb.view()
        stored = kb.library_state.get()
        if view.state == "ready" and stored and stored.library_id == view.library_id:
            yield view.library_id
            return
    # During a library switch the new id may already be stored while the
    # previous rows still exist. Release the database lock before waiting.
    with kb.writing(), kb.db.read():
        yield kb.view().library_id


def graph_response(
    wiki: WikiService, folder_id: str | None, page_id: str | None,
    view: Literal["full", "compact"], if_none_match: str | None,
) -> Response:
    # A library switch or index update must not pair an old tag with a new graph.
    with _index_snapshot(wiki) as library_id:
        wiki.check_graph_folder(folder_id)
        scope = (library_id, folder_id, page_id, view)
        digest = hashlib.sha256(json.dumps(scope).encode())
        if page_id is None:
            digest.update(wiki.graph.signature().encode())
            if view == "compact":
                digest.update(wiki.graph.sheet_signature())
            tag = f'"{digest.hexdigest()}"'
            if _matches(if_none_match, tag):
                return Response(status_code=304, headers={"ETag": tag})
        graph = (wiki.graph.compact(folder_id, page_id=page_id) if view == "compact"
                 else wiki.graph.graph(folder_id, page_id=page_id))

    if page_id is not None and not any(n.id == page_id for n in graph.nodes):
        raise NotFound("Page not found.")
    model = compact_graph(graph) if isinstance(graph, CompactGraph) else full_graph(graph)
    data = model.model_dump_json().encode()
    if page_id is not None:
        # signature() may hash every page on a cold index. Keep Connections local instead.
        digest.update(data)
        tag = f'"{digest.hexdigest()}"'
        if _matches(if_none_match, tag):
            return Response(status_code=304, headers={"ETag": tag})
    return Response(content=data, media_type="application/json", headers={"ETag": tag})
