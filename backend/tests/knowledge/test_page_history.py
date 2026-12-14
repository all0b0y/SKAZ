"""[feature:wiki.history] Page and note revisions, including index rebuilds."""

from typing import Any

import httpx

from skaz.knowledge.markdown.page import Block, PageDocument, PageMeta


async def test_restore_respects_other_changes(kb_app: Any, kb_client: httpx.AsyncClient) -> None:
    await kb_client.post("/kb/library", json={})
    kb = kb_app.state.runtime.kb
    kb.create_page(PageDocument(
        meta=PageMeta(skaz_id="pg-test", kind="concept", title="Sleep", language="en"),
        parts=[Block.create("c-one", "explanation", "Wake up.")],
    ))
    url = "/kb/wiki/pages/pg-test"
    history = f"{url}/history"
    assert (await kb_client.get("/kb/wiki/pages/no-page/history")).status_code == 404
    assert (await kb_client.post(f"{history}/88/restore")).status_code == 404
    await kb_client.post(f"{url}/blocks", json={"text": "My observation."})
    await kb_client.put(f"{url}/blocks/c-one", json={"text": "Wake up early."})
    kb_app.state.runtime.kb_wiki.rescan()
    records = (await kb_client.get(history)).json()["versions"]
    assert [v["version"] for v in records] == [3, 2, 1]
    assert records[0]["removed"] == ["Wake up."]
    assert records[0]["added"] == ["Wake up early."]
    assert records[-1]["by"] == "agent"
    restored = (await kb_client.post(f"{history}/1/restore")).json()
    assert [b["text"] for b in restored["blocks"]] == ["Wake up early."]
    assert (await kb_client.get(history)).json()["versions"][0]["by"] == "user"
    await kb_client.post(f"{url}/blocks", json={"text": "Still mine."})
    restored = (await kb_client.post(f"{history}/2/restore")).json()
    assert [b["text"] for b in restored["blocks"]] == ["Wake up.", "Still mine."]
    assert (await kb_client.delete(url)).status_code == 200
    with kb.db.read() as conn:
        assert not conn.execute("SELECT 1 FROM wiki_history WHERE page_id=?", ("pg-test",)).fetchone()
