import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const PROVIDER = "acp-skaz-s6-fixture";
const TIMEOUT = 15_000;
const EVENT = "turn/completed";

export function clientFactory(BBSdk, baseUrl, authorization) {
  return (afterResponse = (response) => response) => new BBSdk({
    baseUrl: baseUrl.origin,
    fetch: (input, init) => {
      const url = new URL(typeof input === "object" && "url" in input ? input.url : String(input));
      assert.equal(url.origin, baseUrl.origin);
      const headers = new Headers(init?.headers);
      if (authorization) {
        headers.set("authorization", authorization);
      }
      const deadline = AbortSignal.timeout(30_000);
      return fetch(input, {
        ...init,
        headers,
        redirect: "error",
        signal: init?.signal ? AbortSignal.any([init.signal, deadline]) : deadline,
      }).then(afterResponse);
    },
  });
}

async function terminal(sdk, threadId, after) {
  const event = await sdk.threads.events.wait({
    threadId, type: EVENT, afterSeq: after, waitMs: TIMEOUT,
  });
  assert.ok(event, "Expected a terminal event for this turn");
  return event;
}

function expectedOutput(marker) {
  return marker + "\nfirst chunk Ω\nlast chunk 世界";
}

async function complete(sdk, threadId, marker, after) {
  const event = await terminal(sdk, threadId, after);
  assert.equal(event.data.status, "completed");
  await sdk.threads.wait({ threadId, status: "idle", timeoutMs: TIMEOUT });
  const output = await sdk.threads.output({ threadId });
  assert.equal(output.output, expectedOutput(marker));
  return event.seq;
}

export async function restore(makeClient, root) {
  const sdk = makeClient();
  const { threadId, marker } = JSON.parse(await readFile(join(root, "checkpoint.json"), "utf8"));
  assert.equal((await sdk.threads.get({ threadId })).visibility, "hidden");
  await sdk.threads.wait({ threadId, status: "idle", timeoutMs: TIMEOUT });
  assert.equal((await sdk.threads.output({ threadId })).output, expectedOutput(marker));
  return { restoredFromCheckpoint: true, threadId };
}

export async function runProbe(makeClient, root, fixtureDir) {
  const sdk = makeClient();
  const hosts = await sdk.hosts.list();
  assert.equal(hosts.length, 1, "Expected a dedicated sidecar with one host");
  await sdk.plugins.updateSettings({
    pluginId: "provider-acp",
    values: { customAgents: JSON.stringify([{
      id: "skaz-s6-fixture",
      displayName: "SKAZ S6 synthetic ACP fixture",
      command: process.execPath,
      args: [fileURLToPath(new URL("./fixture-acp.mjs", import.meta.url))],
    }]) },
  });
  const runTag = randomUUID();
  const project = await sdk.projects.create({
    name: "Background",
    source: { hostId: hosts[0].id, type: "local_path", path: fixtureDir },
  });

  const spawn = (mode, marker, client = sdk) => client.threads.spawn({
    projectId: project.id,
    providerId: PROVIDER,
    model: "s6-echo",
    environment: { type: "host", hostId: hosts[0].id, workspace: { type: "unmanaged", path: fixtureDir } },
    permissionMode: "accept-edits",
    visibility: "hidden",
    title: "S6 " + marker,
    prompt: "SKAZ-S6 " + mode + " " + marker,
  });

  const thread = await spawn("complete", runTag);
  assert.equal(thread.providerId, PROVIDER);
  assert.equal(thread.visibility, "hidden");
  const filter = { projectId: project.id };
  assert.ok(!(await sdk.threads.list(filter)).some(({ id }) => id === thread.id));
  assert.ok((await sdk.threads.list({ ...filter, includeHidden: true })).some(({ id }) => id === thread.id));
  const first = await complete(sdk, thread.id, runTag);

  const restartedClient = makeClient();
  const restored = await restartedClient.threads.get({ threadId: thread.id });
  assert.equal(restored.visibility, "hidden");
  assert.deepEqual(
    await restartedClient.threads.output({ threadId: thread.id }),
    await sdk.threads.output({ threadId: thread.id }),
  );

  const nextTag = runTag + "-next";
  const delivered = await sdk.threads.send({
    threadId: thread.id,
    mode: "start",
    permissionMode: "accept-edits",
    input: [{ type: "text", text: "SKAZ-S6 complete " + nextTag }],
  });
  await complete(sdk, thread.id, nextTag, first);

  const delayed = await Promise.all([
    spawn("hold", runTag + "-hold-a"),
    spawn("hold", runTag + "-hold-b"),
  ]);
  assert.notEqual(delayed[0].id, delayed[1].id);
  const started = await Promise.all(delayed.map(({ id: threadId }) =>
    sdk.threads.wait({ threadId, status: "active", timeoutMs: TIMEOUT })));
  assert.ok(started.every((finding) => finding.thread.status === "active"));
  const activeIds = await Promise.all(delayed.map(({ id: threadId }) => sdk.threads.get({ threadId })));
  assert.ok(activeIds.every((entry) => entry.status === "active"), "Expected two live turns in the shared folder");

  const [firstHold] = delayed;
  await assert.rejects(
    sdk.threads.wait({ threadId: firstHold.id, status: "idle", timeoutMs: 100 }),
    { name: "ThreadWaitTimeoutError" },
  );
  await assert.rejects(
    sdk.threads.wait({ threadId: firstHold.id, status: "idle", timeoutMs: TIMEOUT, signal: AbortSignal.timeout(100) }),
    { name: "TimeoutError" },
  );
  assert.equal((await sdk.threads.get({ threadId: firstHold.id })).status, "active");
  const stops = await Promise.all(delayed.map(async ({ id: threadId }) => {
    const stopped = await sdk.threads.stop({ threadId });
    const turn = await terminal(sdk, threadId);
    assert.equal(turn.data.status, "interrupted");
    assert.equal((await sdk.threads.output({ threadId })).output, null);
    return stopped.status;
  }));

  const lostReply = new Error("Synthetic transport dropped the successful spawn reply");
  const connectionLost = makeClient(async (response) => {
    assert.equal(response.status, 201, "Create was accepted before dropping its response");
    await response.body?.cancel();
    throw lostReply;
  });
  const ambiguousTag = runTag + "-ambiguous";
  await assert.rejects(spawn("complete", ambiguousTag, connectionLost), lostReply);
  const matches = (await sdk.threads.list({ ...filter, includeHidden: true }))
    .filter((entry) => entry.title === "S6 " + ambiguousTag);
  assert.equal(matches.length, 1);
  await complete(sdk, matches[0].id, ambiguousTag);

  const failed = await spawn("fail", runTag + "-fail");
  await assert.rejects(
    sdk.threads.wait({ threadId: failed.id, status: "idle", timeoutMs: TIMEOUT }),
    { name: "ThreadWaitUnreachableError", currentStatus: "error" },
  );
  assert.equal((await terminal(sdk, failed.id)).data.status, "failed");
  assert.equal((await sdk.threads.output({ threadId: failed.id })).output, null);

  await writeFile(join(root, "checkpoint.json"), JSON.stringify({ threadId: thread.id, marker: nextTag }) + "\n", {
    mode: 0o600,
  });
  return {
    provider: PROVIDER, projectId: project.id, threadId: thread.id,
    hidden: true, initialAndFollowUpOutput: true, delivery: delivered.delivery,
    freshClientRestoration: true, concurrentActive: activeIds.length,
    waitDeadline: true, waitAbortDoesNotStopTurn: true, stoppedStatuses: stops,
    ambiguousSpawnReconciled: true, providerFailure: true,
  };
}
