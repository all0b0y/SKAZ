import { randomUUID } from "node:crypto";
import { createInterface } from "node:readline";

const sessions = new Map();
const pending = new Map();
const write = (message) =>
  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\n");
const reply = (id, result) => write({ id, result });

function finish(sessionId, stopReason) {
  const turn = pending.get(sessionId);
  if (!turn) {
    return;
  }
  pending.delete(sessionId);
  clearTimeout(turn.timer);
  reply(turn.id, { stopReason });
}

for await (const line of createInterface({ input: process.stdin })) {
  const { id, method, params } = JSON.parse(line);
  switch (method) {
    case "initialize":
      reply(id, {
        protocolVersion: 1,
        agentCapabilities: { loadSession: false },
        agentInfo: { name: "skaz-s6-fixture", version: "1.0.0" },
      });
      break;
    case "session/new": {
      const sessionId = randomUUID();
      sessions.set(sessionId, params.cwd);
      reply(id, { sessionId, models: {
        currentModelId: "s6-echo",
        availableModels: [{ modelId: "s6-echo", name: "Synthetic echo" }],
      } });
      break;
    }
    case "session/set_model":
      reply(id, {});
      break;
    case "session/prompt": {
      const { sessionId } = params;
      if (!sessions.get(sessionId)?.endsWith("/Agent Workspace/Background")) {
        write({ id, error: { code: -32_602, message: "Unexpected workspace" } });
        break;
      }
      const prompt = params.prompt.filter((entry) => entry.type === "text")
        .map((entry) => entry.text).join("\n");
      const match = /SKAZ-S6 (complete|hold|fail) ([a-z0-9-]+)/.exec(prompt);
      if (match === null || match[1] === "fail") {
        write({ id, error: { code: -32_603, message: "Fixture refused this turn" } });
        break;
      }
      const marker = match[2];
      const emit = (text) => write({
        method: "session/update",
        params: { sessionId, update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text },
        } },
      });
      if (match[1] === "hold") {
        pending.set(sessionId, { id, timer: setTimeout(() => {
          emit(marker + "\nsecond line Ω\nlast line");
          finish(sessionId, "end_turn");
        }, 20_000) });
        break;
      }
      emit(marker + "\nfirst chunk Ω");
      emit("\nlast chunk 世界");
      reply(id, { stopReason: "end_turn" });
      break;
    }
    case "session/cancel":
      finish(params.sessionId, "cancelled");
      if (id !== undefined) {reply(id, {});}
      break;
    default:
      if (id !== undefined) {
        write({ id, error: { code: -32_601, message: "Unsupported fixture method" } });
      }
  }
}
