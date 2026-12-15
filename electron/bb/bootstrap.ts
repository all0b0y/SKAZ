import { createHash, randomUUID } from 'node:crypto';
import { lstat, mkdir, realpath, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { BbRuntimeHandle } from '../bbRuntime';
import { BB_VERSION, hasErrorCode, privateBbText } from '../bbRuntimePolicy';
import { createBbClient } from './client';
import type { BbClient, BbProject } from './client';

const PROJECT_NAME = 'Agent Workspace';
const PLUGIN_ID = 'skaz';
const CODEX_PLUGIN_ID = 'provider-codex';
const RETRY_MS = 2000;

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

  constructor(options: BootstrapOptions) { this.options = options; }

  start(): void {
    if (this.timer || this.lifetime.signal.aborted) { return; }
    this.timer = setInterval(() => {
      if (!this.checked || !this.currentState() || this.phase==='failed') { void this.refresh(); }
    }, RETRY_MS);
    this.timer.unref();
    void this.refresh();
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
    this.checked = false;
    this.dropSession();
    this.setPhase('waiting');
    const refresh = () => { if (revision===this.revision) {void this.refresh();} };
    if (this.pending) {void this.pending.then(refresh);}
    else {refresh();}
  }

  refresh(): Promise<void> {
    if (this.lifetime.signal.aborted) { return Promise.resolve(); }
    if (this.pending) { return this.pending; }
    this.pending = this.reconcile().catch(() => {
      this.dropSession();
      if (!this.lifetime.signal.aborted) { this.setPhase('failed'); }
    }).finally(() => { this.pending = undefined; });
    return this.pending;
  }

  async stop(): Promise<void> {
    this.lifetime.abort();
    if (this.timer) { clearInterval(this.timer); }
    this.timer = undefined;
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
    this.session?.value.client.close();
    this.session = undefined;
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
    }

    const revision = this.revision;
    const reply = await this.options.readLibrary(signal);
    if (revision!==this.revision) {return;}
    const library = libraryView(reply);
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
      runtime.configured = true;
    }
    const workspace = await workspaceFor(library, this.options.documentsPath, handle.dataDir);
    const projectId = await workspaceProject(client, handle.hostId, workspace);
    const current = libraryView(await this.options.readLibrary(signal));
    if (revision!==this.revision) {return;}
    if (current?.id !== library.id || await realpath(current.root) !== library.root) {
      this.checked = false;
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
  }
}
