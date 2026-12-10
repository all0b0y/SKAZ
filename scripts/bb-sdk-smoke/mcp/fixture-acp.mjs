// Synthetic ACP client for the real BB MCP bridge. It performs no model calls.
import { randomUUID } from "node:crypto";
import { createInterface } from "node:readline";

import { readFromStdioProxy } from "./stdio-peer.mjs";

const sessions = new Map();
const write = (message) =>
  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\n");

async function callFixture(server, materialId) {
  if (server?.type !== "http" || !Array.isArray(server.headers)) {
    throw new Error("Missing synthetic HTTP MCP contribution");
  }
  const url = new URL(server.url);
  if (url.protocol !== "http:" || url.hostname !== "127.0.0.1" || !url.port ||
      !url.pathname.startsWith("/skaz-bb-spike-transport-only/") ||
      url.username || url.password || url.search || url.hash) {
    throw new Error("Unexpected fixture URL");
  }
  const credentials = server.headers.filter(({ name }) => name === "x-skaz-spike-grant");
  if (credentials.length !== 1 || !/^[0-9a-f]{64}$/.test(credentials[0].value)) {
    throw new Error("Synthetic MCP grant is missing");
  }
  const headers = { "Content-Type": "application/json", Accept: "application/json, text/event-stream" };
  async function request(method, params, authenticated = true) {
    const response = await fetch(url, {
      method: "POST",
      redirect: "error",
      signal: AbortSignal.timeout(3000),
      headers: authenticated ? { ...headers, "x-skaz-spike-grant": credentials[0].value } : headers,
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    });
    if (!authenticated && response.status === 401) {
      return null;
    }
    if (response.status !== 200 || !authenticated) {
      throw new Error("Unexpected MCP status");
    }
    const body = await response.json();
    if (!body.result) {
      throw new Error("Synthetic MCP method failed");
    }
    return body.result;
  }
  await request("tools/list", {}, false);
  return readFragment(request, materialId);
}

async function readFragment(request, materialId) {
  await request("initialize", {
    protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "skaz-spike", version: "1" },
  });
  const list = await request("tools/list", {});
  if (list.tools?.length !== 1 || list.tools[0].name !== "skaz_get_fragment") {
    throw new Error("Unexpected synthetic tool list");
  }
  const result = await request("tools/call", {
    name: "skaz_get_fragment", arguments: { material_id: materialId, seg: 1 },
  });
  const ref = `${materialId}:seg-1`;
  const text = result.content?.[0]?.text;
  if (result.isError || typeof text !== "string" || !text.includes(ref) || !text.includes("00:00")) {
    throw new Error("Synthetic citation missing");
  }
  return ref;
}

for await (const line of createInterface({ input: process.stdin })) {
  const { id, method, params } = JSON.parse(line);
  switch (method) {
    case "initialize":
      write({ id, result: {
        protocolVersion: 1,
        agentCapabilities: { loadSession: false, mcpCapabilities: { http: process.argv[2] !== "--stdio" } },
        agentInfo: { name: "skaz-s2-fixture", version: "1.0.0" },
      } });
      break;
    case "session/new": {
      const sessionId = randomUUID();
      sessions.set(sessionId, params.mcpServers?.find(({ name }) => name === "skaz"));
      write({ id, result: { sessionId, models: {
        currentModelId: "s2-fixture",
        availableModels: [{ modelId: "s2-fixture", name: "Synthetic test" }],
      } } });
      break;
    }
    case "session/set_model":
      write({ id, result: {} });
      break;
    case "session/prompt": {
      try {
        const prompt = params.prompt.filter(({ type }) => type === "text")
          .map(({ text }) => text).join("\n");
        const materialId = /SKAZ-MCP-SPIKE (mat-[a-zA-Z0-9_-]+)/.exec(prompt)?.[1];
        if (!materialId) {
          throw new Error("Synthetic material not specified");
        }
        const server = sessions.get(params.sessionId);
        const stdio = process.argv[2] === "--stdio";
        const reference = stdio
          ? await readFromStdioProxy(server, process.argv[3], process.argv[4], (rpc) => readFragment(rpc, materialId))
          : await callFixture(server, materialId);
        const text = `SKAZ MCP ${stdio ? "STDIO" : "HTTP"} PASS ${reference}`;
        write({ method: "session/update", params: {
          sessionId: params.sessionId,
          update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text } },
        } });
        write({ id, result: { stopReason: "end_turn" } });
      } catch (error) {
        const detail = error instanceof Error ? error.message.split("\n")[0] : "";
        const message = /^(Unexpected |Missing |Synthetic |Proxy entry |MCP request |The packaged )/.test(detail)
          ? detail : "Synthetic call failed";
        write({ id, error: { code: -32_603, message } });
      }
      break;
    }
    case "session/cancel":
      if (id !== undefined) {write({ id, result: {} });}
      break;
    default:
      if (id !== undefined) {write({ id, error: { code: -32_601, message: "Unsupported fixture method" } });}
  }
}
