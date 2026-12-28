import { createHash, randomUUID } from 'node:crypto';
import { lstat, mkdir, realpath, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { BbRuntimeHandle } from '../bbRuntime';
import { BB_VERSION, hasErrorCode, privateBbText } from '../bbRuntimePolicy';
import { createBbClient } from './client';
import type { BbClient, BbProject } from './client';
import { bbActivity } from './activity';
import type { BbActivity } from './activity';

const PROJECT_NAME = 'Agent Workspace';
const PLUGIN_ID = 'skaz';
const CODEX_PLUGIN_ID = 'provider-codex';
const RETRY_MS = 2000;
const POLL_MS = 250;
const BUSY_RECHECK_MS = 60_000;

export interface BbBootstrapStatus { phase: 'waiting' | 'starting' | 'ready' | 'failed' }
export interface BbProviderContext { client: BbClient; hostId: string; projectId?: string; workspace?: string }
export interface BbSession extends BbProviderContext {
  projectId: string;
  workspace: string;
  dataDir: string;
  libraryId: string;
}

interface BbLibrary { id: string; root: string }
export interface BbLibraryReply { state: string; root?: string | null; library_id?: string | null }
interface BootstrapOptions {
  startRuntime(): Promise<BbRuntimeHandle>;
  currentRuntime(): BbRuntimeHandle | undefined;
  readLibrary(signal: AbortSignal): Promise<BbLibraryReply | undefined>;
  documentsPath: string;
  pluginPath: string;
  onStatus?: (status: BbBootstrapStatus) => void;
  makeClient?: typeof createBbClient;
  stopRuntime?(): Promise<void>;
  activity?: BbActivity;
  /** Stop bb after this long without use. 0 or absent keeps it running. */
  idleStopMs?: number;
  /** The SKAZ window is in front of the user: bb stays ready however long it is unused. */
  onScreen?: () => boolean;
  /** Do not start bb until something asks for it. */
  lazyStart?: boolean;
  onTiming?: (items: Array<{ metric: string; ms: number }>) => void;
  now?: () => number;
  log?: (message: string) => void;
}
interface RuntimeState {
  handle: BbRuntimeHandle;
  client: BbClient;
  configured: boolean;
}
interface ActiveSession { root: string; value: BbSession }

function libraryView(value: unknown): BbLibrary | undefined {
  if (!value || typeof value !== 'object' || !('state' in value) || value.state !== 'ready') { return undefined; }
  if (!('library_id' in value) || typeof value.library_id !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/u.test(value.library_id)
      || !('root' in value) || typeof value.root !== 'string' || !path.isAbsolute(value.root)) {
    throw new Error('The connected SKAZ library has an invalid identity');
  }
  return { id: value.library_id, root: value.root };
}

function within(root: string, candidate: string): boolean {
  const relative = path.relative(root, candidate);
  return relative === '' || (!relative.startsWith(`..${path.sep}`) && relative !== '..' && !path.isAbsolute(relative));
}

export async function workspaceFor(library: BbLibrary, documentsPath: string, dataDir: string): Promise<string> {
  const [documents, libraryRoot] = await Promise.all([realpath(documentsPath), realpath(library.root)]);
  const primaryFile = path.join(dataDir, 'skaz-primary-library');
  let primary = privateBbText(primaryFile)?.trim();
  if (primary === undefined) {
    try { await writeFile(primaryFile, `${library.id}\n`, { flag: 'wx', mode: 0o600 }); }
    catch (error) { if (!hasErrorCode(error, 'EEXIST')) { throw error; } }
    primary = privateBbText(primaryFile)?.trim();
  }
  if (!primary || !/^[A-Za-z0-9_-]{1,128}$/u.test(primary)) { throw new Error('Invalid SKAZ workspace identity'); }
  const name = library.id === primary ? PROJECT_NAME
    : `${PROJECT_NAME} ${createHash('sha256').update(library.id).digest('hex').slice(0, 16)}`;
  const workspace = path.join(documents, name);
  if (within(libraryRoot, workspace) || within(workspace, libraryRoot)) {
    throw new Error('The bb workspace overlaps the connected SKAZ library');
  }
  try { await mkdir(workspace, { mode: 0o700 }); } catch (error) {
    if (!hasErrorCode(error, 'EEXIST')) { throw error; }
  }
  if (!(await lstat(workspace)).isDirectory() || await realpath(workspace) !== workspace) {
    throw new Error('The bb workspace is not a canonical directory');
  }
  return workspace;
}

async function configurePlugin(client: BbClient, pluginPath: string, dataDir: string): Promise<void> {
  const directory = await realpath(pluginPath);
  const manifest: unknown = JSON.parse(await readFile(path.join(directory, 'package.json'), 'utf8'));
  if (!manifest || typeof manifest !== 'object' || !('name' in manifest) || manifest.name !== 'bb-plugin-skaz'
      || !('version' in manifest) || typeof manifest.version !== 'string') {
    throw new Error('The bundled SKAZ plugin manifest is incompatible');
  }
  const source = `path:${directory}`;
  const ownerFile = path.join(dataDir, 'skaz-bundled-plugin-source');
  const previousSource = privateBbText(ownerFile)?.trim();
  const found = (await client.plugins.list()).plugins.filter((plugin) => plugin.id === PLUGIN_ID);
  if (found.length > 1) { throw new Error('Multiple installed plugins use the SKAZ identity'); }
  const installed = found[0];
  if (installed && installed.source !== source && installed.source !== previousSource) {
    throw new Error('Another plugin already uses the SKAZ identity');
  }
  let active = installed;
  if (!active || active.source !== source || active.version !== manifest.version) {
    active = await client.plugins.install({ source });
  } else if (active.status !== 'running') {
    active = await client.plugins.reload({ pluginId: PLUGIN_ID });
  }
  if (active.id !== PLUGIN_ID || active.source !== source || active.version !== manifest.version || active.status !== 'running') {
    throw new Error('The bundled SKAZ plugin is not running');
  }
  if (previousSource !== source) {
    const pending = `${ownerFile}.${randomUUID()}`;
    try {
      await writeFile(pending, `${source}\n`, { flag: 'wx', mode: 0o600 });
      await rename(pending, ownerFile);
    } finally { await unlink(pending).catch(() => undefined); }
  }
}

// bb ships interface and network plugins SKAZ never shows. Everything the SDK routes SKAZ calls need
// (threads, projects, providers, environments, terminals, skills, runtime) stays enabled.
const UNUSED_PLUGINS = new Set(['bb--github-star', 'bb--github-pr-status', 'bulk-reply', 'scheduled-send', 'drafts',
  'push-notifications', 'side-chat', 'inline-vis', 'pdf-preview', 'keep-awake', 'automations', 'bb-ai', 'bb-guide',
  'bb--provider-usage']);

async function disableUnusedPlugins(client: BbClient, log?: (message: string) => void): Promise<void> {
  const { plugins } = await client.plugins.list();
  log?.('[bb] plugins: ' + plugins.map(plugin => `${plugin.id}=${plugin.status}`).join(' '));
  for (const plugin of plugins) {
    if (!UNUSED_PLUGINS.has(plugin.id.replaceAll('/', '--')) || plugin.status === 'disabled') { continue; }
    try { await client.plugins.disable({ pluginId: plugin.id }); }
    catch { log?.(`[bb] plugin ${plugin.id} could not be disabled`); }
  }
}

async function disableCodexMemory(client: BbClient): Promise<void> {
  const options = { pluginId: CODEX_PLUGIN_ID };
  const current = await client.plugins.getSettings(options);
  if (current.values.memoryEnabled === false) { return; }
  await client.plugins.updateSettings({ ...options, values: { memoryEnabled: false } });
  const verified = await client.plugins.getSettings(options);
  if (verified.values.memoryEnabled !== false) { throw new Error('Codex native memory is enabled'); }
}

function isWorkspaceProject(project: BbProject, hostId: string, workspace: string): boolean {
  // A colocated project with extra roots is not an isolated SKAZ workspace.
  const [source] = project.sources;
  return project.name === PROJECT_NAME && project.sources.length === 1 && source?.type === 'local_path'
    && source.hostId === hostId && source.path === workspace;
}

async function workspaceProject(client: BbClient, hostId: string, workspace: string): Promise<string> {
  const existing = (await client.projects.list({ includePersonal: false })).filter(project =>
    project.sources.some(source => source.type === 'local_path' && source.hostId === hostId && source.path === workspace));
  if (existing.length > 1 || (existing[0] && !isWorkspaceProject(existing[0], hostId, workspace))) {
    throw new Error('An unexpected bb project claims the SKAZ workspace');
  }
  if (existing[0]) { return existing[0].id; }
  const created = await client.projects.create({ name: PROJECT_NAME, source: { type: 'local_path', hostId, path: workspace } });
  // The create response may contain just the project record; read the authoritative sources.
  const checked = await client.projects.get({ projectId: created.id });
  if (!isWorkspaceProject(checked, hostId, workspace)) { throw new Error('bb did not create the expected SKAZ workspace'); }
  return checked.id;
}

export class BbBootstrap {
  private readonly options: BootstrapOptions;
  private readonly lifetime = new AbortController();
  private phase: BbBootstrapStatus['phase'] = 'waiting';
  private runtime?: RuntimeState;
  private session?: ActiveSession;
  private pending?: Promise<void>;
  private timer?: ReturnType<typeof setInterval>;
  private revision = 0;
  private checked = false;
  private unavailable = false;
  private readonly libraryWaiters = new Set<() => void>();
  private restarting?: Promise<void>;
  private started = false;
  private readonly sessionListeners = new Set<() => void>();

  onSessionChanged(listener: () => void) {
    this.sessionListeners.add(listener);
    return () => { this.sessionListeners.delete(listener); };
  }

  private notifySession() {
    for (const listener of this.sessionListeners) { listener(); }
  }
  private suspended: boolean;
  private stopping?: Promise<void>;
  private idleTimer?: ReturnType<typeof setTimeout>;
  private coldAt?: number;
  private readonly activity: BbActivity;

  constructor(options: BootstrapOptions) {
    this.options = options;
    this.activity = options.activity ?? bbActivity;
    this.suspended = options.lazyStart === true;
  }

  start(): void {
    if (this.started || this.lifetime.signal.aborted) { return; }
    this.started = true;
    this.syncTimer();
    this.armIdle();
    void this.refresh();
  }

  /** Start bb if it is stopped or not yet connected. Resolves when that attempt settles. */
  async ensureStarted(): Promise<void> {
    if (this.lifetime.signal.aborted) { return; }
    this.activity.touch('ensureStarted');
    await this.stopping;
    if (this.lifetime.signal.aborted) {return;}
    if (this.suspended) {
      this.suspended = false;
      this.activity.markResumed();
      this.checked = false;
    }
    this.syncTimer();
    this.armIdle();
    if (this.getSession() || (this.unavailable && this.currentState())) { return; }
    await this.refresh();
  }

  /** The window came back: have bb ready before the first message. Nothing to do before the first start. */
  wake(): void {
    if (this.started && this.suspended) { void this.ensureStarted(); }
  }

  /** Wait up to budgetMs for a ready session; undefined when it did not come up in time. */
  async whenReady(budgetMs: number): Promise<BbSession | undefined> {
    this.activity.touch('whenReady');
    return this.getSession() ?? this.startUntil(budgetMs, () => this.getSession(), POLL_MS);
  }

  /** Wait up to budgetMs for the agent runtime itself. It serves agents and their models
   * before a library is open, so it can be there without a session. */
  async whenConnected(budgetMs: number): Promise<BbProviderContext | undefined> {
    // A failed start is repeated at the pace of the retry tick, not on every poll.
    return this.startUntil(budgetMs, () => this.getProviderContext(), RETRY_MS);
  }

  /** Let the start in progress settle before each look: halfway through it the workspace is still missing. */
  private async startUntil<T>(budgetMs: number, read: () => T | undefined, pauseMs: number): Promise<T | undefined> {
    const now = this.options.now ?? Date.now;
    const deadline = now() + budgetMs;
    for (;;) {
      const remaining = deadline - now();
      if (remaining <= 0 || this.lifetime.signal.aborted) { return undefined; }
      let watchdog: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([this.ensureStarted(), new Promise<void>(resolve => {
          watchdog = setTimeout(resolve, remaining);
          watchdog.unref();
        })]);
      } finally { clearTimeout(watchdog); }
      const ready = read();
      if (ready) { return ready; }
      if (!this.lifetime.signal.aborted && deadline - now() > 0) {
        const pause = this.unavailable ? deadline - now() : Math.min(pauseMs, deadline - now());
        await new Promise<void>(resolve => {
          const wake = () => {
            clearTimeout(timer);
            this.libraryWaiters.delete(wake);
            resolve();
          };
          const timer = setTimeout(wake, pause);
          timer.unref();
          this.libraryWaiters.add(wake);
        });
      }
    }
  }

  getStatus(): BbBootstrapStatus {
    return { phase: this.phase === 'ready' && !this.getSession() ? 'waiting' : this.phase };
  }

  getSession(): BbSession | undefined {
    return this.currentState() ? this.session?.value : undefined;
  }

  getProviderContext(): BbProviderContext | undefined {
    const current = this.currentState();
    if (!current) { return undefined; }
    const active = this.getSession();
    return { client: current.client, hostId: current.handle.hostId, projectId: active?.projectId, workspace: active?.workspace };
  }

  /** A successful connect/retry or a backend restart invalidates the session
   * immediately. Never issue a library request on each idle retry tick. */
  libraryChanged(): void {
    const revision = ++this.revision;
    this.unavailable = false;
    for (const wake of this.libraryWaiters) {wake();}
    this.checked = false;
    this.dropSession();
    this.setPhase('waiting');
    this.syncTimer();
    const refresh = () => { if (revision===this.revision) {void this.refresh();} };
    if (this.pending) {void this.pending.then(refresh);}
    else {refresh();}
  }

  refresh(): Promise<void> {
    if (this.lifetime.signal.aborted || this.suspended) { return Promise.resolve(); }
    if (this.pending) { return this.pending; }
    this.pending = this.reconcile().catch(() => {
      this.dropSession();
      if (!this.lifetime.signal.aborted) { this.setPhase('failed'); }
    }).finally(() => { this.pending = undefined; this.syncTimer(); });
    return this.pending;
  }

  /** The retry tick is only needed while bb is unconnected or failed. A settled session needs none. */
  private syncTimer(): void {
    const needed = this.started && !this.suspended && !this.lifetime.signal.aborted
      && (!this.checked || !this.currentState() || this.phase === 'failed');
    if (needed && !this.timer) {
      this.timer = setInterval(() => {
        if (this.suspended || (this.checked && this.currentState() && this.phase !== 'failed')) { this.syncTimer(); return; }
        void this.refresh();
      }, RETRY_MS);
      this.timer.unref();
    } else if (!needed && this.timer) {
      clearInterval(this.timer);
      this.timer = undefined;
    }
  }

  private armIdle(delayMs = this.options.idleStopMs ?? 0): void {
    clearTimeout(this.idleTimer);
    this.idleTimer = undefined;
    if (!(this.options.idleStopMs && this.options.idleStopMs > 0) || this.suspended || this.lifetime.signal.aborted) { return; }
    this.idleTimer = setTimeout(() => { void this.idleCheck(); }, delayMs);
    this.idleTimer.unref();
  }

  private async idleCheck(): Promise<void> {
    this.idleTimer = undefined;
    const idle = this.options.idleStopMs ?? 0;
    const now = this.options.now ?? Date.now;
    const remaining = this.activity.lastAt() + idle - now();
    if (remaining > 0) { this.armIdle(remaining); return; }
    if (this.suspended || this.lifetime.signal.aborted) { return; }
    if (this.options.onScreen?.()) { this.armIdle(idle); return; }
    if (this.pending || await this.activity.isBusy() || this.activity.lastAt() + idle - now() > 0) {
      this.armIdle(Math.min(idle, BUSY_RECHECK_MS));
      return;
    }
    await this.suspend();
  }

  /** Restart the bb runtime cleanly (e.g. after CODEX_HOME switches). */
  restartRuntime(): Promise<void> {
    this.restarting ??= this.restartWhenIdle().finally(() => {this.restarting = undefined;});
    return this.restarting;
  }

  private async restartWhenIdle(): Promise<void> {
    const {signal} = this.lifetime;
    if (signal.aborted) {return;}
    let timer: ReturnType<typeof setTimeout> | undefined;
    let cancel!: () => void;
    const closed = new Promise<void>(resolve => {cancel = resolve;});
    signal.addEventListener('abort', cancel, {once:true});
    const idle = async () => {
      while (!signal.aborted) {
        const observed = this.activity.lastAt();
        const busy = await this.activity.isBusy();
        if (signal.aborted || (!busy && observed === this.activity.lastAt())) {return;}
        await new Promise<void>(resolve => {timer = setTimeout(resolve, 500);});
      }
    };
    try {
      await Promise.race([idle(), closed]);
    } finally {
      clearTimeout(timer);
      signal.removeEventListener('abort', cancel);
    }
    if (signal.aborted) {return;}
    await this.suspend();
    await this.pending;
    if (signal.aborted) {return;}
    if (!this.started) { this.start(); }
    await this.ensureStarted();
  }

  /** Stop the bb processes while nothing needs them. Any later request starts them again. */
  private suspend(): Promise<void> {
    if (this.suspended || this.lifetime.signal.aborted) { return this.stopping ?? Promise.resolve(); }
    this.suspended = true;
    this.revision++;
    this.checked = false;
    this.coldAt = undefined;
    this.activity.clearResumed();
    this.dropRuntime();
    this.setPhase('waiting');
    this.syncTimer();
    const stopping = (this.options.stopRuntime?.() ?? Promise.resolve()).catch(() => undefined).finally(() => {
      if (this.stopping === stopping) { this.stopping = undefined; }
    });
    this.stopping = stopping;
    return stopping;
  }

  async stop(): Promise<void> {
    this.lifetime.abort();
    for (const wake of this.libraryWaiters) {wake();}
    if (this.timer) { clearInterval(this.timer); }
    this.timer = undefined;
    clearTimeout(this.idleTimer);
    this.idleTimer = undefined;
    this.dropRuntime();
    this.setPhase('waiting');
    await this.pending;
  }

  private currentState(): RuntimeState | undefined {
    const current = this.runtime;
    return !this.lifetime.signal.aborted && current && !current.handle.signal.aborted
      && this.options.currentRuntime() === current.handle ? current : undefined;
  }

  private setPhase(phase: BbBootstrapStatus['phase']): void {
    if (phase === this.phase) { return; }
    this.phase = phase;
    this.options.onStatus?.({ phase });
  }

  private dropSession(): void {
    const session = this.session;
    if (!session) { return; }
    this.session = undefined;
    this.notifySession();
    session.value.client.close();
  }

  private dropRuntime(): void {
    this.dropSession();
    this.runtime?.client.close();
    this.runtime = undefined;
  }

  private async reconcile(): Promise<void> {
    const signal = this.lifetime.signal;
    const makeClient = this.options.makeClient ?? createBbClient;
    let runtime = this.currentState();
    if (!runtime) {
      this.dropRuntime();
      this.coldAt ??= (this.options.now ?? Date.now)();
      const handle = await this.options.startRuntime();
      signal.throwIfAborted();
      // C1 checks the package and the live launcher marker, both against the full pin.
      // The SDK version route also contacts npm, so bootstrap does not call it.
      if (handle.version !== BB_VERSION) { throw new Error('The running bb version is unsupported'); }
      const client = await makeClient(handle, signal);
      try {
        const hosts = await client.hosts.list();
        if (!hosts.some(host => host.id === handle.hostId && host.status === 'connected')) {
          throw new Error('The local bb host is not connected');
        }
        signal.throwIfAborted();
        if (this.options.currentRuntime() !== handle) { throw new Error('The bb launcher changed during bootstrap'); }
      } catch (error) { client.close(); throw error; }
      runtime = { handle, client, configured: false };
      this.runtime = runtime;
      handle.signal.addEventListener('abort', () => { this.syncTimer(); }, { once: true });
    }

    const revision = this.revision;
    const reply = await this.options.readLibrary(signal);
    if (revision!==this.revision) {return;}
    const library = libraryView(reply);
    this.unavailable = reply?.state === 'unavailable';
    this.checked = !!reply;
    if (!library) {
      this.dropSession();
      this.setPhase('waiting');
      return;
    }
    library.root = await realpath(library.root);
    if (revision!==this.revision) {return;}
    if (this.session?.value.libraryId === library.id && this.session.root === library.root) { return; }
    this.dropSession();
    this.setPhase('starting');
    const { handle, client } = runtime;
    if (!runtime.configured) {
      await disableCodexMemory(client);
      await configurePlugin(client, this.options.pluginPath, handle.dataDir);
      await disableUnusedPlugins(client, this.options.log).catch(() => undefined);
      runtime.configured = true;
    }
    const workspace = await workspaceFor(library, this.options.documentsPath, handle.dataDir);
    const projectId = await workspaceProject(client, handle.hostId, workspace);
    const confirmed = await this.options.readLibrary(signal);
    if (revision!==this.revision) {return;}
    const current = libraryView(confirmed);
    this.unavailable = confirmed?.state === 'unavailable';
    if (current?.id !== library.id || await realpath(current.root) !== library.root) {
      this.checked = this.unavailable;
      this.setPhase('waiting');
      return;
    }
    if (this.currentState() !== runtime) { throw new Error('The bb launcher changed before the workspace was ready'); }
    const sessionClient = await makeClient(handle, signal);
    if (signal.aborted || revision!==this.revision || this.currentState() !== runtime) {
      sessionClient.close();
      return;
    }
    this.session = { root: library.root, value: {
      client: sessionClient, workspace, projectId, hostId: handle.hostId, dataDir: handle.dataDir, libraryId: library.id,
    } };
    this.setPhase('ready');
    this.notifySession();
    if (this.coldAt !== undefined) {
      this.options.onTiming?.([{ metric: 'P37', ms: (this.options.now ?? Date.now)() - this.coldAt }]);
      this.coldAt = undefined;
    }
    this.armIdle();
  }
}
