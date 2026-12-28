"""Loopback MCP fixture backed by a fresh, synthetic library and SKAZ's existing MCP server."""

from __future__ import annotations

import argparse
import hashlib
import hmac
import json
import re
import secrets
import socket
import time
from collections.abc import Iterator
from contextlib import contextmanager
from dataclasses import dataclass
from os import fstat, stat_result
from pathlib import Path
from tempfile import NamedTemporaryFile, TemporaryDirectory, gettempdir
from types import SimpleNamespace

import uvicorn
from fastapi import FastAPI, Request, Response
from skaz.knowledge.agents.tools import ToolContext, ToolRegistry
from skaz.knowledge.markdown.source import FragmentInput
from skaz.knowledge.mcp import McpRunScope, McpServer
from skaz.knowledge.mcp.router import mcp_post
from skaz.knowledge.permissions.source_scope import SourceScope, refuse_args
from skaz.knowledge.service import KnowledgeService

FIXTURE_PATH = "/skaz-bb-spike-transport-only"
GRANT_HEADER = "x-skaz-spike-grant"
SIGNATURE_FORMAT = "skaz-bb-mcp-spike-v1"
TTL_SECONDS = 900
TOOL = "skaz_get_fragment"
PLUGIN_ID = "skaz-mcp-spike"
IDENTIFIER = re.compile(r"[a-zA-Z0-9_-]{1,128}")


@dataclass(frozen=True)
class Binding:
    thread_id: str
    project_id: str
    host_id: str
    provider_id: str

    def __post_init__(self) -> None:
        if not all(IDENTIFIER.fullmatch(value) for value in self.ids):
            raise ValueError("Fixture binding identifiers must be ASCII identifiers.")

    @property
    def ids(self) -> tuple[str, str, str, str]:
        return self.thread_id, self.project_id, self.host_id, self.provider_id


class Fixture:
    def __init__(self, kb: KnowledgeService, bindings: tuple[Binding, ...]) -> None:
        if not bindings or len({binding.thread_id for binding in bindings}) != len(bindings):
            raise ValueError("Fixture bindings need unique thread IDs.")
        self.bindings = {binding.thread_id: binding for binding in bindings}
        self.expires_at = int(time.time()) + TTL_SECONDS
        self.signing_key = secrets.token_bytes(32)
        self.material_ids: dict[str, str] = {}
        folder = kb.create_folder("Synthetic BB spike")
        for index, binding in enumerate(bindings, start=1):
            material = kb.create_material(folder.id, f"Synthetic input {index}", "recording", [
                FragmentInput(text=f"BB MCP synthetic citation number {index}.", start_ms=0, end_ms=2000),
            ])
            self.material_ids[binding.thread_id] = material.manifest.id

        registry = ToolRegistry(kb)
        registry.scope = self.scope
        self.mcp = McpServer(registry)
        self.run_tokens = {
            binding.thread_id: self.mcp.issue_mcp_token(McpRunScope(binding.thread_id, frozenset({TOOL})))
            for binding in bindings
        }
        self.app = FastAPI(openapi_url=None, docs_url=None, redoc_url=None)
        self.app.state.runtime = SimpleNamespace(kb_mcp=self.mcp)
        self.app.add_api_route(f"{FIXTURE_PATH}/{{thread_id}}", self.dispatch,
                               methods=["POST", "GET", "DELETE"], response_class=Response)

    async def scope(self, tool: str, args: object, context: ToolContext | None) -> tuple[str | None, None]:
        material_id = self.material_ids.get(context.run_id) if context else None
        if material_id is None:
            return "Missing fixture binding.", None
        allowed = SourceScope(only=frozenset({material_id}), excluded=frozenset())
        return refuse_args(tool, args, allowed), None

    def revoke(self, thread_id: str) -> None:
        self.run_tokens.pop(thread_id, None)
        self.mcp.revoke_run(thread_id)

    def _grant_for(self, binding: Binding) -> str:
        message = json.dumps([SIGNATURE_FORMAT, *binding.ids, self.expires_at], separators=(",", ":"))
        return hmac.new(self.signing_key, message.encode("ascii"), hashlib.sha256).hexdigest()

    async def dispatch(self, thread_id: str, request: Request) -> Response:
        binding = self.bindings.get(thread_id)
        token = self.run_tokens.get(thread_id)
        grant = request.headers.get(GRANT_HEADER, "")
        if (
            binding is None or token is None or time.time() >= self.expires_at or
            re.fullmatch(r"[0-9a-f]{64}", grant) is None or
            not hmac.compare_digest(grant, self._grant_for(binding))
        ):
            return Response(status_code=401)
        if request.method != "POST":
            return Response(status_code=405, headers={"Allow": "POST"})
        # Both the real per-run bearer and its endpoint remain inside this fixture process.
        headers = [(key, value) for key, value in request.scope["headers"]
                   if key not in {b"authorization", GRANT_HEADER.encode("ascii")}]
        headers.append((b"authorization", f"Bearer {token}".encode("ascii")))
        return await mcp_post(Request({**request.scope, "headers": headers}, request.receive))


@contextmanager
def create_fixture(directory: Path, bindings: tuple[Binding, ...]) -> Iterator[Fixture]:
    directory.mkdir(parents=True, exist_ok=True)
    with TemporaryDirectory(prefix="skaz-bb-mcp-", dir=directory) as temp:
        root = Path(temp)
        kb = KnowledgeService(root / "state", documents_dir=root / "docs", documents_sandbox=root)
        try:
            if kb.connect(None).state != "ready":
                raise RuntimeError("Fixture library could not be created.")
            yield Fixture(kb, bindings)
        finally:
            kb.close()


def write_config(directory: Path, fixture: Fixture, port: int) -> stat_result:
    directory.mkdir(parents=True, exist_ok=True, mode=0o700)
    with NamedTemporaryFile(dir=directory, mode="w", encoding="utf-8", delete=False) as pending:
        pending_path = Path(pending.name)
        try:
            json.dump({
                "port": port,
                "signingKey": fixture.signing_key.hex(),
                "expiresAt": fixture.expires_at,
                "bindings": [binding.ids for binding in fixture.bindings.values()],
            }, pending)
            identity = fstat(pending.fileno())
            pending.close()
            pending_path.replace(directory / "fixture.json")
            return identity
        finally:
            pending_path.unlink(missing_ok=True)


def remove_own_config(directory: Path, identity: stat_result) -> None:
    config = directory / "fixture.json"
    try:
        current = config.lstat()
        if (current.st_dev, current.st_ino) == (identity.st_dev, identity.st_ino):
            config.unlink()
    except FileNotFoundError:
        return


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--bb-data-dir", type=Path, required=True)
    parser.add_argument("--thread", required=True)
    parser.add_argument("--project", required=True)
    parser.add_argument("--host", required=True)
    parser.add_argument("--provider", required=True)
    args = parser.parse_args()

    data_dir = args.bb_data_dir.resolve()
    config_dir = (data_dir / "plugins" / PLUGIN_ID / "files").resolve()
    temporary_roots = {Path(gettempdir()).resolve(), Path("/tmp").resolve()}
    if not any(root in data_dir.parents for root in temporary_roots) or data_dir not in config_dir.parents:
        parser.error("Use a disposable BB data directory inside the system temporary directory.")
    binding = Binding(args.thread, args.project, args.host, args.provider)
    with create_fixture(data_dir, (binding,)) as fixture, socket.socket() as listener:
        listener.bind(("127.0.0.1", 0))
        listener.listen()
        port = listener.getsockname()[1]
        config = uvicorn.Config(app=fixture.app, host="127.0.0.1", port=port,
                               access_log=False, log_level="warning", proxy_headers=False)
        identity = write_config(config_dir, fixture, port)
        try:
            ref = f"{fixture.material_ids[binding.thread_id]}:seg-1"
            print(f"Fixture ready on 127.0.0.1:{port}; source {ref}; reload {PLUGIN_ID}.", flush=True)
            uvicorn.Server(config).run(sockets=[listener])
        finally:
            remove_own_config(config_dir, identity)


if __name__ == "__main__":
    main()
