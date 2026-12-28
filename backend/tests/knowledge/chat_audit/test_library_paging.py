# ruff: noqa: B007, B905, C416, C420, E402, E501, F811, F841, RUF059, RUF100, UP012
"""Library edits between pages, plus a fresh isolated server process."""
from __future__ import annotations

from skaz.knowledge.agents.tools import ToolRegistry
from tests.knowledge.test_graph_delta import put
from tests.knowledge.test_tools import payload


async def test_wiki_catalog_after_insertion_between_pages(ready):
    put(ready.db, "pg-b", "Beacon", "First page.")
    put(ready.db, "pg-c", "Currents", "Second page.")
    tools = ToolRegistry(ready)
    args = {"kind": "concept", "limit": 1}
    first = payload(await tools.call("skaz_wiki_index", args))
    assert first["pages"][0]["id"] == "pg-b"
    put(ready.db, "pg-a", "Archive", "Added while paging.")
    follow = await tools.call("skaz_wiki_index", {**args, "offset": first["next_offset"]})
    assert (follow.is_error and "restart" in follow.text.casefold()) or (
        payload(follow)["pages"][0]["id"] == "pg-c"
    ), f"original=pg-b, resumed={payload(follow)['pages'][0]['id']}"


async def test_wiki_neighbors_after_new_link_resolves_between_pages(ready):
    put(ready.db, "pg-root", "Root", "[[Archive]] [[Beacon]] [[Currents]]")
    put(ready.db, "pg-b", "Beacon")
    put(ready.db, "pg-c", "Currents")
    tools = ToolRegistry(ready)
    args = {"page_id": "pg-root", "limit": 1}
    first = payload(await tools.call("skaz_neighbors", args))
    assert first["pages"][0]["id"] == "pg-b"
    put(ready.db, "pg-a", "Archive")
    follow = await tools.call("skaz_neighbors", {**args, "offset": first["next_offset"]})
    assert (follow.is_error and "restart" in follow.text.casefold()) or (
        payload(follow)["pages"][0]["id"] == "pg-c"
    ), f"original=pg-b, resumed={payload(follow)['pages'][0]['id']}"


async def test_wiki_entry_cursor_after_removal_before_position(ready):
    bodies = [f"Chapter {i}. " + f"entry {i} " * 2000 for i in range(3)]
    put(ready.db, "pg-root", "Root", *bodies)
    tools = ToolRegistry(ready)
    args = {"page_id": "pg-root"}
    first = payload(await tools.call("skaz_read_page", args))
    assert first["next_from_entry"]
    assert first["entries"][0]["text"].startswith("Chapter 0.")
    put(ready.db, "pg-root", "Root", *bodies[1:])
    follow = await tools.call("skaz_read_page", {**args, "from_entry": first["next_from_entry"]})
    assert (follow.is_error and "restart" in follow.text.casefold()) or (
        payload(follow)["entries"][0]["text"].startswith("Chapter 1.")
    ), f"next_from_entry={first['next_from_entry']}, resumed={payload(follow)['entries'][0]['text'][:10]!r}"
