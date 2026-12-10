import { mkdir, realpath } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as pause } from "node:timers/promises";
import type { BbBackend } from "./backend";
import type { BbBootstrap, BbSession } from "./bootstrap";
import { count, record } from "./capabilityValues";
import type { CapabilityObject } from "./capabilityValues";

type Client = BbSession["client"];
type ThreadArea = Client["threads"];
type BackgroundClient = {
  projects: Pick<Client["projects"], "list" | "create">;
  threads: Pick<ThreadArea, "get" | "list" | "spawn" | "output" | "stop" | "queuedMessages" | "events">
    & { interactions: Pick<ThreadArea["interactions"], "list"> };
};

export type BackgroundSession = Pick<BbSession, "hostId" | "workspace" | "libraryId"> & {
  client: BackgroundClient;
};
type Provider = "codex" | "acp-hermes-agent" | "acp-opencode";
type Reasoning = "none" | "low" | "medium" | "high" | "xhigh" | "max" | "ultra";
type FailureKind = "auth" | "context_limit" | "incompatible" | "indeterminate" | "limit" | "other" | "cancelled"
  | "workspace";
type Usage = {
  input_tokens: number | null;
  output_tokens: number | null;
  cached_input_tokens: number | null;
  cache_write_tokens: number | null;
  reasoning_tokens: number | null;
};
type CompletedResult = { status: "completed"; output: string | null; usage?: Usage };
type Result = CompletedResult | { status: "failed"; kind: FailureKind; unsent: boolean; retry_blocked: true };

export interface BackgroundJob {
  id: string;
  lease: string;
  deadline_ms: number;
  phase: "queued" | "reserving" | "bound" | "dispatching";
  request: { provider: Provider; prompt: string; model: string | null; effort: string | null } | null;
  project_id: string | null;
  thread_id: string | null;
  message_id: string | null;
  cursor: number;
  stop_reason: "cancelled" | "timeout" | "unsafe" | null;
}

type BackgroundControl =
  | { action: "reserve"; project_id: string }
  | { action: "bind"; project_id: string; thread_id: string; message_id: string }
  | { action: "progress"; cursor: number; chunks: Array<[number, string]> }
  | { action: "finish"; result: Result }
  | { action: "heartbeat" | "dispatch" | "stop_unsafe" | "cleanup" | "release" };

export interface BackgroundQueue {
  claim(libraryId: string, signal?: AbortSignal): Promise<BackgroundJob | null>;
  control(jobId: string, lease: string, command: BackgroundControl, signal?: AbortSignal): Promise<BackgroundJob | null>;
}

export type BackgroundToolPolicy = (
  session: BackgroundSession, provider: Provider, workspace: string,
) => Promise<boolean>;

const BASE_PATH = "/kb/internal/bb/background";
const RESERVED_INPUT = "Reserved SKAZ background request";
const DORMANT_UNTIL = Date.UTC(9999, 0, 1);
const MAX_ACTIVE_JOBS = 2;
const THREAD_LIST_PAGE = 100;
const EVENT_TYPES = ["item/started", "item/agentMessage/delta", "turn/completed", "provider/error", "system/error"] as const;
const REASONING_LEVELS: ReadonlyArray<Reasoning> = ["none", "low", "medium", "high", "xhigh", "max", "ultra"];

type BbThread = Awaited<ReturnType<ThreadArea["spawn"]>>;
interface BbEvent {
  type: string;
  seq: number;
  data: CapabilityObject;
}

function objects(value: unknown): Array<CapabilityObject> {
  if (!Array.isArray(value)) { throw new Error("Invalid BB result list."); }
  return value.map((row: unknown) => {
    const result = record(row);
    if (!result) { throw new Error("Invalid BB result row."); }
    return result;
  });
}

function events(value: unknown): Array<BbEvent> {
  return objects(value).map(row => {
    const data = record(row.data);
    if (typeof row.type !== "string" || typeof row.seq !== "number" ||
        !Number.isSafeInteger(row.seq) || row.seq < 1 || !data) {
      throw new Error("Invalid BB background event.");
    }
    return { type: row.type, seq: row.seq, data };
  });
}

function httpStatus(error: unknown): number | undefined {
  return typeof error === "object" && error !== null && "status" in error && typeof error.status === "number"
    ? error.status : undefined;
}

async function backgroundWorkspace(root: string): Promise<string | undefined> {
  const path = join(root, "Background");
  try {
    await mkdir(path, { recursive: true });
    const ownedPath = join(await realpath(root), "Background");
    const canonical = await realpath(path);
    return canonical === ownedPath ? canonical : undefined;
  } catch (error) {
    const code = record(error)?.code;
    if (code === "EACCES" || code === "EPERM" || code === "ENOTDIR" || code === "ENOENT" || code === "EEXIST") {
      return undefined;
    }
    throw error;
  }
}

function label(job: BackgroundJob): string {
  return "SKAZ background " + job.id;
}

function failureOf(event: BbEvent): FailureKind {
  if (event.type === "turn/completed") {
    return event.data.status === "interrupted" ? "cancelled" : "other";
  }
  if (event.type !== "provider/error") {return "other";}
  switch (record(event.data.errorInfo)?.category) {
    case "authorization": return "auth";
    case "context-window-exceeded": return "context_limit";
    case "quota-exceeded":
    case "rate-limit-exceeded": return "limit";
    default: return "other";
  }
}

export class BbBackgroundWorker {
  private readonly queue: BackgroundQueue;
  private readonly getSession: () => BackgroundSession | undefined;
  private readonly toolPolicy?: BackgroundToolPolicy;
  private controller?: AbortController;
  private loop?: Promise<void>;

  private readonly resolvingProjects = new WeakMap<BackgroundSession["client"], Map<string, Promise<string>>>();

  constructor(queue: BackgroundQueue, getSession: () => BackgroundSession | undefined, toolPolicy?: BackgroundToolPolicy) {
    this.queue = queue;
    this.getSession = getSession;
    this.toolPolicy = toolPolicy;
  }

  start(): void {
    if (!this.toolPolicy || this.loop) { return; }
    const controller = new AbortController();
    this.controller = controller;
    this.loop = Promise.all(Array.from({ length: MAX_ACTIVE_JOBS }, () => this.poll(controller.signal))).then(() => {});
  }

  async stop(): Promise<void> {
    this.controller?.abort();
    await this.loop;
    this.loop = undefined;
    this.controller = undefined;
  }

  private async poll(signal: AbortSignal): Promise<void> {
    while (!signal.aborted) {
      try {
        await this.runOnce(signal);
      } catch {
        // The durable lease expires after a transport failure or process restart.
      }
      if (!signal.aborted) {await pause(500, undefined, { signal }).catch(() => {});}
    }
  }

  async runOnce(signal?: AbortSignal): Promise<void> {
    const toolPolicy = this.toolPolicy;
    if (!toolPolicy || signal?.aborted) { return; }
    const session = this.getSession();
    if (!session) { return; }
    const job = await this.queue.claim(session.libraryId, signal);
    if (!job) { return; }
    let settled = false;
    try {
      if (job.stop_reason) {
        await this.cleanup(session, job, signal);
      } else {
        await this.execute(session, job, toolPolicy, signal);
      }
      settled = true;
    } finally {
      if (!settled) {
        await this.control(job, { action: "release" }, AbortSignal.timeout(2000)).catch(() => {});
      }
    }
  }

  private control(job: BackgroundJob, command: BackgroundControl, signal?: AbortSignal): Promise<BackgroundJob | null> {
    return this.queue.control(job.id, job.lease, command, signal);
  }

  private async fail(job: BackgroundJob, kind: FailureKind, unsent: boolean): Promise<void> {
    await this.control(job, {
      action: "finish",
      result: { status: "failed", kind, unsent, retry_blocked: true },
    });
  }

  private async project(session: BackgroundSession, workspace: string, signal?: AbortSignal): Promise<string> {
    let active = this.resolvingProjects.get(session.client);
    if (!active) {
      active = new Map();
      this.resolvingProjects.set(session.client, active);
    }
    const existing = active.get(workspace);
    if (existing) {return existing;}
    const resolution = this.findProject(session, workspace, signal);
    active.set(workspace, resolution);
    try {
      return await resolution;
    } finally {
      active.delete(workspace);
    }
  }

  private async findProject(session: BackgroundSession, workspace: string, signal?: AbortSignal): Promise<string> {
    const find = async () => (await session.client.projects.list({ signal })).filter((project) =>
      project.sources.some(({ path, hostId }) => path === workspace && hostId === session.hostId),
    );
    const existing = await find();
    const [first] = existing;
    if (existing.length === 1 && first) {return first.id;}
    if (existing.length > 1) {throw new Error("Multiple BB projects own the SKAZ background workspace.");}
    try {
      return (await session.client.projects.create({
        name: "Background",
        source: { type: "local_path", path: workspace, hostId: session.hostId },
      })).id;
    } catch (error) {
      const projects = await find();
      const [first] = projects;
      if (projects.length === 1 && first) {return first.id;}
      throw error;
    }
  }

  private async lookup(session: BackgroundSession, job: BackgroundJob, signal?: AbortSignal): Promise<BbThread | null> {
    if (!job.project_id) {return null;}
    let match: string | undefined;
    const deadline = Date.now() + 8000;
    for (let offset = 0; Date.now() < deadline; offset += THREAD_LIST_PAGE) {
      const query = { projectId: job.project_id, includeHidden: true, limit: THREAD_LIST_PAGE, offset, signal };
      const rows = objects(await session.client.threads.list(query));
      for (const entry of rows) {
        if (entry.visibility !== "hidden" || entry.title !== label(job)) {continue;}
        if (match || typeof entry.id !== "string") {throw new Error("Invalid or duplicate BB background reservation.");}
        match = entry.id;
      }
      if (rows.length < THREAD_LIST_PAGE) {
        return match ? session.client.threads.get({ threadId: match, signal }) : null;
      }
    }
    throw new Error("BB background reservation lookup timed out.");
  }

  private async execute(session: BackgroundSession, job: BackgroundJob, toolPolicy: BackgroundToolPolicy,
                        signal?: AbortSignal): Promise<void> {
    if (!job.request) { throw new Error("Background job has no input."); }
    const workspace = await backgroundWorkspace(session.workspace);
    if (!workspace || !await toolPolicy(session, job.request.provider, workspace)) {
      if (job.phase === "queued") {
        await this.fail(job, workspace ? "incompatible" : "workspace", true);
      } else {
        await this.control(job, { action: "stop_unsafe" });
        await this.cleanup(session, job, signal);
      }
      return;
    }

    const { client, hostId } = session;
    const effort = REASONING_LEVELS.find((value) => value === job.request?.effort);
    if (job.request.effort && !effort) {
      await this.fail(job, "incompatible", job.phase !== "dispatching");
      return;
    }
    const projectId = job.project_id ?? await this.project(session, workspace, signal);
    let threadId = job.thread_id;
    let messageId = job.message_id;
    if (job.phase === "queued" || job.phase === "reserving") {
      let reserved: BbThread | null;
      if (job.phase === "queued") {
        await this.control(job, { action: "reserve", project_id: projectId }, signal);
        const spawn: Parameters<ThreadArea["spawn"]>[0] = {
          projectId, providerId: job.request.provider, title: label(job), visibility: "hidden",
          environment: { type: "host", hostId, workspace: { type: "unmanaged", path: workspace } },
          permissionMode: "accept-edits", sendAt: DORMANT_UNTIL, prompt: RESERVED_INPUT,
        };
        if (job.request.model) { spawn.model = job.request.model; }
        if (effort) { spawn.reasoningLevel = effort; }
        reserved = await client.threads.spawn(spawn);
      } else {
        reserved = await this.lookup(session, job, signal);
      }
      if (!reserved) {
        await this.fail(job, "indeterminate", true);
        return;
      }
      threadId = reserved.id;
      const [queued] = await client.threads.queuedMessages.list({ threadId, signal });
      if (!queued) {
        await this.fail(job, "indeterminate", true);
        return;
      }
      messageId = queued.id;
      await this.control(job, { action: "bind", project_id: projectId, thread_id: threadId, message_id: messageId }, signal);
    }

    if (!threadId || !messageId) {throw new Error("Background reservation has no thread or queued message.");}
    if (job.phase !== "dispatching") {
      const queued = (await client.threads.queuedMessages.list({ threadId, signal })).find(row => row.id === messageId);
      if (!queued) {
        await this.fail(job, "indeterminate", true);
        return;
      }
      await client.threads.queuedMessages.update({
        threadId, queuedMessageId: messageId, expectedUpdatedAt: queued.updatedAt,
        input: [{ type: "text", text: job.request.prompt }], permissionMode: "accept-edits",
      });
      await this.control(job, { action: "dispatch" }, signal);
      await client.threads.queuedMessages.send({ threadId, queuedMessageId: messageId, mode: "auto" });
    }
    await this.observe(session, { ...job, thread_id: threadId, message_id: messageId }, signal);
  }

  private async cleanup(session: BackgroundSession, job: BackgroundJob, signal?: AbortSignal): Promise<void> {
    const threadId = job.thread_id ?? (await this.lookup(session, job, signal))?.id;
    if (threadId) {
      try {
        for (const queued of await session.client.threads.queuedMessages.list({ threadId, signal })) {
          await session.client.threads.queuedMessages.delete({ threadId, queuedMessageId: queued.id });
        }
        const stopped = await session.client.threads.stop({ threadId });
        if (record(stopped)?.status === "stopping") {throw new Error("BB background thread is still stopping.");}
      } catch (error) {
        if (httpStatus(error) !== 404) {throw error;}
      }
    }
    await this.control(job, { action: "cleanup" }, signal);
  }

  private async observe(
    session: BackgroundSession, job: BackgroundJob & { thread_id: string }, signal?: AbortSignal,
  ): Promise<void> {
    const { client } = session;
    const threadId = job.thread_id;
    let afterSeq = job.cursor;
    let heartbeatAt = 0;
    let reportedFailure: FailureKind = "other";
    while (!signal?.aborted) {
      if (Date.now() >= heartbeatAt) {
        const current = await this.control(job, { action: "heartbeat" }, signal);
        if (!current) { throw new Error("The background queue did not confirm its lease."); }
        if (current.stop_reason) {
          await this.cleanup(session, current, signal);
          return;
        }
        heartbeatAt = Date.now() + 5000;
      }
      const interactionQuery = { threadId, signal };
      const pending = objects(await client.threads.interactions.list(interactionQuery));
      const query = { threadId, afterSeq, types: EVENT_TYPES, order: "asc" as const, signal };
      const rows = events(await client.threads.events.list(query));
      const chunks: Array<[number, string]> = [];
      let terminal: BbEvent | undefined;
      const unexpectedTool = rows.some((event) => event.type === "item/started" && [
        "commandExecution", "toolCall", "fileChange", "fileRead", "search", "delegation", "imageGeneration",
      ].some(type => type === record(event.data.item)?.type));
      if (unexpectedTool || pending.some((entry) => entry.status === "pending")) {
        await this.control(job, { action: "stop_unsafe" });
        await this.cleanup(session, job, signal);
        return;
      }
      let cursor = afterSeq;
      for (const row of rows) {
        if (row.type === "turn/completed") {
          terminal = row;
          break;
        }
        cursor = row.seq;
        if (row.type === "item/agentMessage/delta" && !row.data.parentToolCallId) {
          if (typeof row.data.delta !== "string") {throw new Error("Invalid BB text delta.");}
          chunks.push([row.seq, row.data.delta]);
        }
        if (row.type === "provider/error" || row.type === "system/error") {reportedFailure = failureOf(row);}
      }
      if (cursor > afterSeq) {
        await this.control(job, { action: "progress", cursor, chunks }, signal);
        afterSeq = cursor;
      }
      if (terminal?.type === "turn/completed") {
        if (terminal.data.status !== "completed") {
          for (const queued of await client.threads.queuedMessages.list({ threadId, signal })) {
            await client.threads.queuedMessages.delete({ threadId, queuedMessageId: queued.id });
          }
          await this.fail(job, reportedFailure === "other" ? failureOf(terminal) : reportedFailure, false);
          return;
        }
        const { output } = await client.threads.output({ threadId, signal });
        const query = { threadId, types: ["thread/tokenUsage/updated"] as const, limit: 1, order: "desc" as const, signal };
        const [counters] = events(await client.threads.events.list(query));
        const usage = counters?.type === "thread/tokenUsage/updated"
          ? record(record(counters.data.tokenUsage)?.total) : undefined;
        const result: CompletedResult = { status: "completed", output };
        if (usage) {
          result.usage = {
            input_tokens: count(usage.inputTokens), output_tokens: count(usage.outputTokens),
            cached_input_tokens: count(usage.cachedInputTokens), cache_write_tokens: count(usage.cacheWriteInputTokens),
            reasoning_tokens: count(usage.reasoningOutputTokens),
          };
        }
        await this.control(job, { action: "finish", result }, signal);
        return;
      }
      if (rows.length < THREAD_LIST_PAGE) {await pause(350, undefined, { signal });}
    }
    throw signal?.reason ?? new Error("Background worker stopped.");
  }
}

/** Existing providers stay on their no-tools adapters until a project policy can be attested. */
export function createProductBbBackground({ bootstrap, backend }: {
  bootstrap: Pick<BbBootstrap, "getSession">;
  backend: BbBackend;
}): BbBackgroundWorker {
  const queue: BackgroundQueue = {
    claim: (libraryId, signal) => backend.request("POST", BASE_PATH + "/claim", { library_id: libraryId }, signal),
    control: (jobId, lease, command, signal) =>
      backend.request("POST", BASE_PATH + "/jobs/" + jobId, { ...command, lease }, signal),
  };
  return new BbBackgroundWorker(queue, () => bootstrap.getSession());
}
