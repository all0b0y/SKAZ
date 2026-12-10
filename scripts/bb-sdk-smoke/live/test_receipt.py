import hashlib
import json

import httpx
import pytest
from live_fixture import Binding, Fixture, ReceiptRegistry
from skaz.knowledge.markdown.source import FragmentInput
from skaz.knowledge.service import KnowledgeService


@pytest.mark.asyncio
async def test_receipt_requires_bound_successful_mcp_read(tmp_path, capsys):
    binding = Binding("test-thread", "test-project", "local-host", "codex")
    kb = KnowledgeService(tmp_path / "state", documents_dir=tmp_path / "docs", documents_sandbox=tmp_path)
    try:
        assert kb.connect(None).state == "ready"
        fixture = Fixture(kb, (binding,))
        material_id = fixture.material_ids[binding.thread_id]
        word = "SKAZ-RECEIPT-test-only"
        fragment, = kb.append_fragments(material_id, [
            FragmentInput(text=word, start_ms=3000, end_ms=5000),
        ])
        fixture.mcp.registry = ReceiptRegistry(kb, fixture, binding, material_id, fragment.seg, word)
        async with httpx.AsyncClient(transport=httpx.ASGITransport(app=fixture.app),
                                     base_url="http://127.0.0.1") as http:
            route = fixture.app.url_path_for("dispatch", thread_id=binding.thread_id)

            async def call(token, seg):
                return await http.post(route, headers={"x-skaz-spike-grant": token}, json={
                    "jsonrpc": "2.0", "id": 1, "method": "tools/call", "params": {
                        "name": "skaz_get_fragment", "arguments": {"material_id": material_id, "seg": seg},
                    },
                })

            token = fixture._grant_for(binding)
            assert (await call("ab" * 32, fragment.seg)).status_code == 401
            assert (await call(token, 1)).status_code == 200
            assert capsys.readouterr().out == ""
            response = await call(token, fragment.seg)
            assert response.status_code == 200
            receipt = json.loads(capsys.readouterr().out)
            assert receipt == {
                "bound": True, "kind": "mcp-receipt", "tool": "skaz_get_fragment",
                "sourceDigest": hashlib.sha256(f"{material_id}:seg-{fragment.seg}".encode()).hexdigest(),
            }
    finally:
        kb.close()
