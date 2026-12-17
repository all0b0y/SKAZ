import path from 'node:path';
import { pathToFileURL } from 'node:url';
import type { BbRuntimeHandle } from '../bbRuntime';
import { createBbTransport } from './transport';
import type { BbProviderSdk } from './providers';
import type { BbCapabilitySdk } from './interactions';

export const BB_PROVIDERS = ['codex', 'acp-hermes-agent', 'acp-opencode'] as const;
export type BbProviderId = typeof BB_PROVIDERS[number];

export type BbJson = string | number | boolean | null | ReadonlyArray<BbJson> | BbJsonObject;
export interface BbJsonObject { [key: string]: BbJson }

export interface BbProjectSource { type: 'local_path'; hostId: string; path: string }
export interface BbProject { id: string; name: string; sources: Array<BbProjectSource> }
interface BbHost { id: string; status: string }
interface BbPlugin { id: string; source: string; version: string; status: string }
interface PluginRef { pluginId: string }
interface PluginValues { memoryEnabled?: boolean }
interface ThreadRef { threadId: string }
interface ThreadQuery extends ThreadRef { signal?: AbortSignal }
interface QueuedRef extends ThreadRef { queuedMessageId: string }
interface BbInput { type: string; text?: string }
interface BbTurnOptions { model?: string; permissionMode?: 'accept-edits' | 'auto' | 'full'; reasoningLevel?: string }
interface BbSend extends ThreadRef, BbTurnOptions { input: Array<BbInput>; mode: 'start' | 'steer'; sendAt?: number }
interface BbSpawn extends BbTurnOptions {
  projectId: string;
  providerId: BbProviderId;
  environment: { type: 'host'; hostId: string; workspace: { type: 'unmanaged'; path: string } };
  input?: Array<BbInput>;
  prompt?: string;
  title?: string;
  visibility?: 'hidden' | 'visible';
  sendAt?: number;
  origin?: 'sdk' | 'plugin';
  originPluginId?: string;
  pluginMetadata?: object;
}
interface BbThread {
  id: string;
  projectId: string;
  providerId: string;
  title?: string | null;
  status: string;
  visibility?: string;
  archivedAt?: number | null;
  deletedAt?: number | null;
  environmentId?: string | null;
}
interface BbTimelineQuery extends ThreadQuery {
  beforeAnchorSeq?: number | string;
  beforeAnchorId?: string;
  segmentLimit?: number | string;
  afterTag?: string;
}
interface BbEventSubscription {
  event: string;
  threadId?: string;
  projectId?: string;
  callback: (event: unknown) => void;
}

type CapabilityThreads = BbCapabilitySdk['threads'];
export interface BbThreads extends CapabilityThreads {
  fork(args: ThreadRef & BbTurnOptions & { sourceSeqEnd?: number; visibility?: 'hidden' | 'visible' }): Promise<BbThread>;
  get(args: ThreadQuery): Promise<BbThread>;
  list(args: { projectId?: string; limit: number; offset?: number; includeHidden?: boolean; archived?: boolean }): Promise<BbJson>;
  search(args: { query: string; projectId?: string; limitPerGroup?: number | string }): Promise<BbJson>;
  spawn(args: BbSpawn): Promise<BbThread>;
  send(args: BbSend): Promise<BbJson>;
  output(args: ThreadQuery): Promise<{ output: string | null }>;
  stop(args: ThreadRef): Promise<BbJson>;
  retry(args: ThreadRef & { turnRequestId?: string; sendAt?: number }): Promise<BbJson>;
  delete(args: ThreadRef & { childThreadsConfirmed: false }): Promise<{ ok: true; progress: 'complete' | 'in-progress' }>;
  archive(args: ThreadRef): Promise<BbJson>;
  unarchive(args: ThreadRef): Promise<BbJson>;
  pin(args: ThreadRef): Promise<BbJson>;
  unpin(args: ThreadRef): Promise<BbJson>;
  markRead(args: ThreadRef): Promise<BbJson>;
  update(args: ThreadRef & { title?: string; visibility?: 'hidden' | 'visible' }): Promise<BbThread>;
  timeline(args: BbTimelineQuery): Promise<BbJson>;
  wait(args: ThreadQuery & { status: string; timeoutMs?: number }): Promise<BbJson>;
  queuedMessages: {
    list(args: ThreadQuery): Promise<Array<{ id: string; updatedAt: number; sendAt?: number | null }>>;
    update(args: QueuedRef & BbTurnOptions & { expectedUpdatedAt: number; input?: Array<BbInput>; sendAt?: number | null }): Promise<BbJson>;
    send(args: QueuedRef & { mode?: 'auto' | 'steer' }): Promise<BbJson>;
    delete(args: QueuedRef): Promise<BbJson>;
  };
  interactions: CapabilityThreads['interactions'] & {
    respond(args: ThreadRef & { interactionId: string; response: BbJson }): Promise<BbJson>;
  };
  events: {
    list(args: ThreadQuery & { afterSeq?: number; limit?: number; order?: 'asc' | 'desc'; types?: ReadonlyArray<string> }): Promise<BbJson>;
    wait(args: ThreadQuery & { type: string; waitMs?: number; afterSeq?: number }): Promise<BbJson>;
  };
}

export interface BbSdk extends BbProviderSdk, BbCapabilitySdk {
  environments: { get(args: { environmentId: string; signal?: AbortSignal }):
    Promise<{ id: string; hostId: string; projectId: string; path: string | null }> };
  projects: BbCapabilitySdk['projects'] & {
    list(args?: { includePersonal?: boolean; signal?: AbortSignal }): Promise<Array<BbProject>>;
    get(args: { projectId: string; signal?: AbortSignal }): Promise<BbProject>;
    create(args: { name: string; source: BbProjectSource }): Promise<BbProject>;
  };
  hosts: { list(): Promise<Array<BbHost>> };
  plugins: {
    list(): Promise<{ plugins: Array<BbPlugin> }>;
    install(args: { source: string }): Promise<BbPlugin>;
    reload(args: PluginRef): Promise<BbPlugin>;
    disable(args: PluginRef): Promise<BbPlugin>;
    getSettings(args: PluginRef): Promise<{ values: PluginValues }>;
    updateSettings(args: PluginRef & { values: PluginValues }): Promise<BbJson>;
  };
  threads: BbThreads;
  subscribe(args: BbEventSubscription): () => void;
}

export interface BbClient extends BbSdk { close(): void; warmup?(): Promise<void> }

function hasPinnedExports(value: unknown): value is BbSdk {
  if (!value || typeof value !== 'object' || !('subscribe' in value) || typeof value.subscribe !== 'function') {
    return false;
  }
  return 'projects' in value && 'hosts' in value && 'system' in value && 'plugins' in value
    && 'providers' in value && 'terminals' in value && 'threads' in value && 'skills' in value && 'environments' in value;
}

/** Load only the already verified, packaged bb version. No ambient bb discovery. */
export async function createBbClient(handle: BbRuntimeHandle, library: AbortSignal): Promise<BbClient> {
  const controller = new AbortController();
  const signal = AbortSignal.any([controller.signal, handle.signal, library]);
  const moduleUrl = pathToFileURL(path.join(handle.packageRoot, 'dist', 'index.js')).href;
  const loaded: unknown = await import(/* @vite-ignore */ moduleUrl);
  signal.throwIfAborted();
  if (!loaded || typeof loaded !== 'object' || !('BBSdk' in loaded) || typeof loaded.BBSdk !== 'function') {
    throw new Error('The bundled bb SDK export is missing');
  }
  const transport = createBbTransport(handle, signal);
  const sdk: unknown = Reflect.construct(loaded.BBSdk, [transport]);
  if (!hasPinnedExports(sdk)) { throw new Error('The bundled bb SDK contract is incompatible'); }
  const active = new Set<() => void>();
  const releaseAll = () => {
    for (const release of active) { release(); }
    active.clear();
  };
  signal.addEventListener('abort', releaseAll, { once: true });
  const { projects, hosts, system, plugins, providers, terminals, threads, skills, environments } = sdk;
  let warming: Promise<void> | undefined;
  return {
    projects, hosts, system, plugins, providers, terminals, threads, skills, environments,
    warmup() {
      warming ??= transport.fetch(transport.baseUrl + '/health', { signal: AbortSignal.timeout(3500) })
        .then((response) => {
          if (!response.ok) { throw new Error('The private bb runtime is unavailable'); }
        }).finally(() => { warming = undefined; });
      return warming;
    },
    subscribe(args) {
      signal.throwIfAborted();
      const release = sdk.subscribe(args);
      active.add(release);
      return () => { if (active.delete(release)) { release(); } };
    },
    close: () => { controller.abort(); },
  };
}
