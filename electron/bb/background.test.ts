import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, vi } from "vitest";
import { BbBackgroundWorker, createProductBbBackground } from "./background";
import type { BackgroundJob, BackgroundQueue, BackgroundSession } from "./background";
import type { BbJson } from "./client";

const job: BackgroundJob = {
  id: "a".repeat(32), lease: "b".repeat(32), deadline_ms: Date.now() + 60_000,
  phase: "queued", request: { provider: "codex", prompt: "synthetic data", model: "small", effort: null },
  project_id: null, thread_id: null, message_id: null, cursor: 0, stop_reason: null,
};
const thread = { id: "thread", projectId: "project", providerId: "codex", status: "idle" };

function fixture(workspace: string): BackgroundSession {
  return {
    workspace, hostId: "host", libraryId: "test-library",
    client: {
      projects: {
        async list() { return []; },
        async create({ name, source }) { return { id: "project", name, sources: [source] }; },
      },
      threads: {
        async get() { return thread; },
        async list() { return []; },
        async spawn() { return thread; },
        async stop() { return null; },
        async output() { return { output: null }; },
        queuedMessages: {
          async list() { return [{ id: "message", updatedAt: 123 }]; },
          async update() { return null; },
          async send() { return null; },
          async delete() { return null; },
        },
        interactions: { async list() { return []; } },
        events: { async list() { return []; }, async wait() { return null; } },
      },
    },
  };
}

test("persists a reserved thread and dispatch intent before dispatch; awaits terminal then returns output", async () => {
  const workspace = await mkdtemp(join(tmpdir(), "skaz-background-test-"));
  const calls: Array<string> = [];
  const queue: BackgroundQueue = {
    async claim(libraryId) {
      assert.equal(libraryId, "test-library");
      return job;
    },
    async control(_id, lease, command) {
      assert.equal(lease, job.lease);
      calls.push(command.action);
      if (command.action === "heartbeat") { return job; }
      if (command.action === "finish") {
        assert.deepEqual(command.result, { status: "completed", output: "first second" });
      }
      return null;
    },
  };
  try {
    const session = fixture(workspace);
    const { threads } = session.client;
    threads.spawn = async (input) => {
      calls.push("spawn");
      assert.equal(input.visibility, "hidden");
      assert.notEqual(input.prompt, job.request?.prompt);
      assert.ok(input.sendAt && input.sendAt > Date.now() + 60_000);
      return thread;
    };
    threads.queuedMessages.update = async () => { calls.push("writePrompt"); return null; };
    threads.queuedMessages.send = async () => { calls.push("send"); return null; };
    threads.events.list = async ({ types }): Promise<BbJson> => {
      if (types?.[0] === "thread/tokenUsage/updated") { return []; }
      return [
        { seq: 2, type: "item/agentMessage/delta", scope: { kind: "turn", turnId: "turn" }, data: { delta: "first " } },
        { seq: 3, type: "turn/completed", scope: { kind: "turn", turnId: "turn" }, data: { status: "completed" } },
      ];
    };
    threads.output = async () => { calls.push("output"); return { output: "first second" }; };
    await new BbBackgroundWorker(queue, () => session, async () => true).runOnce();
    assert.deepEqual(calls, [
      "reserve", "spawn", "bind", "writePrompt", "dispatch",
      "send", "heartbeat", "progress", "output", "finish",
    ]);
  } finally {
    await rm(workspace, { recursive: true, force: true });
  }
});

test.each([
  ["unverified policy", "incompatible"],
  ["unusable workspace", "workspace"],
] as const)("%s settles before any provider input", async (scenario, kind) => {
  const workspace = await mkdtemp(join(tmpdir(), "skaz-background-test-"));
  const control = vi.fn<BackgroundQueue["control"]>(async () => null);
  const queue: BackgroundQueue = { async claim() { return job; }, control };
  try {
    if (scenario === "unusable workspace") { await writeFile(join(workspace, "Background"), "blocked"); }
    const session = fixture(workspace);
    const policy = vi.fn(async () => scenario === "unusable workspace");
    const spawn = vi.fn(async () => thread);
    session.client.threads.spawn = spawn;
    await new BbBackgroundWorker(queue, () => session, policy).runOnce();
    assert.equal(spawn.mock.calls.length, 0);
    assert.equal(policy.mock.calls.length, scenario === "unusable workspace" ? 0 : 1);
    assert.deepEqual(control.mock.calls, [[job.id, job.lease, {
      action: "finish", result: { status: "failed", kind, unsent: true, retry_blocked: true },
    }, undefined]]);
  } finally {
    await rm(workspace, { recursive: true, force: true });
  }
});

test("packaged background execution stays idle with no attested providers", async () => {
  const request = vi.fn(async () => { throw new Error("Disabled worker tried to claim a job."); });
  const getSession = vi.fn(() => undefined);
  const worker = createProductBbBackground({ bootstrap: { getSession }, backend: { request } });
  worker.start();
  await worker.runOnce();
  await worker.stop();
  assert.equal(getSession.mock.calls.length, 0);
  assert.equal(request.mock.calls.length, 0);
});
