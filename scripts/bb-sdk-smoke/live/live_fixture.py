"""Temporary, real SKAZ MCP fixture with a randomly generated citation answer."""

from __future__ import annotations

import argparse
import hashlib
import json
import secrets
import socket
import sys
from pathlib import Path
from tempfile import TemporaryDirectory, gettempdir
from typing import Any

import uvicorn
from skaz.knowledge.agents.tools import ToolContext, ToolOutcome, ToolRegistry
from skaz.knowledge.markdown.source import FragmentInput
from skaz.knowledge.service import KnowledgeService

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "mcp"))
from fixture import PLUGIN_ID, TOOL, Binding, Fixture, remove_own_config, write_config


class ReceiptRegistry(ToolRegistry):
    def __init__(
        self, kb: KnowledgeService, fixture: Fixture, binding: Binding, material_id: str, seg: int, word: str,
    ) -> None:
        super().__init__(kb)
        self.scope = fixture.scope
        self.binding = binding
        self.material_id = material_id
        self.seg = seg
        self.word = word
        self.receipted = False

    async def call(self, name: str, arguments: Any, context: ToolContext | None = None) -> ToolOutcome:
        outcome = await super().call(name, arguments, context)
        ref = f"{self.material_id}:seg-{self.seg}"
        if (
            not self.receipted and name == TOOL and context is not None
            and context.run_id == self.binding.thread_id
            and isinstance(arguments, dict) and arguments.get("material_id") == self.material_id
            and arguments.get("seg") == self.seg and not outcome.is_error
            and self.word in outcome.text and ref in outcome.text
        ):
            self.receipted = True
            print(json.dumps({
                "kind": "mcp-receipt", "tool": TOOL, "bound": True,
                "sourceDigest": hashlib.sha256(ref.encode("utf-8")).hexdigest(),
            }), flush=True)
        return outcome


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--bb-data-dir", type=Path, required=True)
    parser.add_argument("--thread", required=True)
    parser.add_argument("--project", required=True)
    parser.add_argument("--host", required=True)
    parser.add_argument("--provider", required=True)
    args = parser.parse_args()
    data_dir = args.bb_data_dir.resolve(strict=True)
    fixture_dir = (data_dir / "plugins" / PLUGIN_ID / "files").resolve()
    temp_roots = {Path(gettempdir()).resolve(), Path("/tmp").resolve()}
    if not any(root in data_dir.parents for root in temp_roots) or data_dir not in fixture_dir.parents:
        parser.error("Expected disposable BB data directory")
    binding = Binding(args.thread, args.project, args.host, args.provider)
    with TemporaryDirectory(prefix="live-mcp-", dir=data_dir) as temp, socket.socket() as listener:
        root = Path(temp)
        kb = KnowledgeService(root / "state", documents_dir=root / "docs", documents_sandbox=root)
        try:
            if kb.connect(None).state != "ready":
                raise RuntimeError("Fixture library could not be created")
            fixture = Fixture(kb, (binding,))
            material_id = fixture.material_ids[binding.thread_id]
            word = f"SKAZ-RECEIPT-{secrets.token_hex(12)}"
            (fragment,) = kb.append_fragments(material_id, [
                FragmentInput(text=f"The tracking code is {word}.", start_ms=3000, end_ms=5000),
            ])
            fixture.mcp.registry = ReceiptRegistry(kb, fixture, binding, material_id, fragment.seg, word)
            listener.bind(("127.0.0.1", 0))
            listener.listen()
            port = listener.getsockname()[1]
            config = uvicorn.Config(app=fixture.app, host="127.0.0.1", port=port,
                                    access_log=False, log_level="critical", proxy_headers=False)
            identity = write_config(fixture_dir, fixture, port)
            try:
                # Parent reads this over a private pipe. The agent receives only material_id and seg.
                print(json.dumps({
                    "kind": "ready", "materialId": material_id, "seg": fragment.seg, "word": word,
                    "port": port, "grantFingerprint": hashlib.sha256(fixture.signing_key).hexdigest(),
                }), flush=True)
                uvicorn.Server(config).run(sockets=[listener])
            finally:
                remove_own_config(fixture_dir, identity)
        finally:
            kb.close()


if __name__ == "__main__":
    main()
