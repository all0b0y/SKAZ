import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import net from 'node:net';
import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import path from 'node:path';
import type { BackendStatus } from '../frontend/src/api/bridge';
import { AppLog } from './logFile';
import { startBrowserBridge } from './browserBridge';
import type { BrowserBridge, BrowserDriver } from './browserBridge';
import { keepUsedPrograms } from './bb/usedPrograms';
import { agentSearchPath, readLoginShellPath } from './shellPath';
import { app } from 'electron';

// Owns the lifecycle of the Python backend subprocess: pick a free loopback
// port, mint a per-run bearer token, spawn the process, poll GET /health until
// it answers, and tear it down on quit. No fake readiness — the app only
// reports "ready" after a real successful health check.

const HEALTH_TIMEOUT_MS = 30_000;
const HEALTH_INTERVAL_MS = 300;
/**
 * SIGTERM → SIGKILL. The backend stops agent and llama-server processes at once and closes the
 * knowledge services within 2.5 s (backend/src/skaz/knowledge/shutdown.py DEADLINE_S), leaving the
 * rest of its shutdown ≥ 1 s; backend/tests/knowledge/test_shutdown.py checks the two stay in step.
 */
const SHUTDOWN_GRACE_MS = 4000;
const KILL_WAIT_MS = 1000;
/** Added to start failures in development only, where the backend runs from the repo. */
const DEV_START_HINT = 'Development build: make sure the Python backend is installed (uv sync in backend/).';

export interface BackendHandle {
  port: number;
  token: string;
}

type StatusListener = (status: BackendStatus) => void;
interface BackendLaunch { command: string; args: Array<string> }

/** What the backend may see of this process's environment (L3); everything else stays here. */
const SYSTEM_ENV = ['PATH', 'HOME', 'USER', 'LOGNAME', 'SHELL', 'TMPDIR', 'TMP', 'TEMP', 'LANG', 'LANGUAGE', 'TZ',
  '__CF_USER_TEXT_ENCODING'];
/** Windows-only system keys required by Python, subprocesses, and sockets on Win32. */
const WIN_SYSTEM_ENV = ['SystemRoot', 'WINDIR', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA',
  'COMSPEC', 'PATHEXT', 'HOMEDRIVE', 'HOMEPATH', 'ProgramFiles', 'ProgramFiles(x86)'];
/** A proxy and its certificates: downloads and providers must keep working behind one. */
const NETWORK_ENV = ['HTTP_PROXY', 'HTTPS_PROXY', 'NO_PROXY', 'ALL_PROXY', 'http_proxy', 'https_proxy', 'no_proxy',
  'all_proxy', 'SSL_CERT_FILE', 'SSL_CERT_DIR', 'REQUESTS_CA_BUNDLE', 'CURL_CA_BUNDLE'];
/** Settings the backend reads on purpose (model caches, media tools, builds). */
const BACKEND_ENV = ['HF_HOME', 'HF_HUB_CACHE', 'SKAZ_MODEL_CACHE', 'SKAZ_ALLOW_MODEL_DOWNLOAD', 'SKAZ_MEDIA_TOOLS_DIR',
  'SKAZ_BUILD', 'TESSDATA_PREFIX'];
/** Development only: uv's own settings, a virtualenv, and SKAZ_* switches of smoke and dev runs. */
const DEV_PREFIXES = ['UV_', 'XDG_', 'SKAZ_'];
const DEV_ENV = ['VIRTUAL_ENV'];
/** The opt-in environment key fallback of development/CI (backend/src/skaz/secrets.py). */
const ENV_KEY_NAMES = new Set(['OPENROUTER_API_KEY', 'OPEN_ROUTER_KEY', 'OPENAI_API_KEY', 'ANTHROPIC_API_KEY', 'SONIOX_API_KEY']);

/**
 * The backend's environment (L3): an allow-list, not all of `process.env`. A launch from Terminal
 * used to hand the backend — and the ffmpeg/yt-dlp it runs on untrusted links — every variable of
 * the user's shell, API keys included. The installed app passes only system, network and the
 * backend's own settings; a development run also passes uv/SKAZ_* switches and, when
 * SKAZ_ALLOW_ENV_KEYS is on, the provider keys of the documented fallback.
 */
export function backendEnvironment(
  source: NodeJS.ProcessEnv,
  packaged: boolean,
  platform: NodeJS.Platform = process.platform,
): NodeJS.ProcessEnv {
  const out: Record<string, string> = {};
  const allowed = new Set([
    ...SYSTEM_ENV,
    ...(platform === 'win32' ? WIN_SYSTEM_ENV : []),
    ...NETWORK_ENV,
    ...BACKEND_ENV,
    ...(packaged ? [] : DEV_ENV),
  ]);
  // Windows environment variable names are case-insensitive (e.g. Path, ComSpec, SystemRoot).
  const allowedUpper = platform === 'win32' ? new Set([...allowed].map((key) => key.toUpperCase())) : null;
  const envKeys = !packaged && /^(1|true|yes|on)$/i.test(source.SKAZ_ALLOW_ENV_KEYS?.trim() ?? '');
  for (const [name, value] of Object.entries(source)) {
    if (value === undefined || name.toUpperCase() === 'SKAZ_BROWSER_BRIDGE') { continue; }
    const allowVar = allowedUpper ? allowedUpper.has(name.toUpperCase()) : allowed.has(name);
    if (allowVar || name.startsWith('LC_')
      || (!packaged && DEV_PREFIXES.some((prefix) => name.startsWith(prefix)))
      || (envKeys && ENV_KEY_NAMES.has(name))) {
      out[name] = value;
    }
  }
  return out;
}

function findFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const address = srv.address();
      if (address && typeof address === 'object') {
        const { port } = address;
        srv.close(() => resolve(port));
      } else {
        srv.close(() => reject(new Error('Could not determine a free port')));
      }
    });
  });
}

const delay = (ms: number): Promise<void> => new Promise((r) => { setTimeout(r, ms); });

export interface BackendManagerOptions {
  repoRoot: string;
  dataDir: string;
  onStatus?: StatusListener;
  createBrowserDriver?: () => BrowserDriver;
}

export class BackendManager {
  private child: ChildProcess | null = null;
  private handle: BackendHandle | null = null;
  private status: BackendStatus = { phase: 'stopped' };
  private readonly repoRoot: string;
  private readonly dataDir: string;
  private readonly onStatus?: StatusListener;
  private readonly log: AppLog;
  private readonly createBrowserDriver?: () => BrowserDriver;
  private bridge: BrowserBridge | undefined;
  /** The login shell's PATH, read once per app run; null if it could not be read. */
  private userPath: Promise<string | null> | null = null;
  /** Set while restart() waits for a stale process to exit. */
  private restarting = false;
  /** Coalesces concurrent start() callers while startup is in progress. */
  private starting: Promise<BackendHandle> | null = null;

  constructor(options: BackendManagerOptions) {
    this.repoRoot = options.repoRoot;
    this.dataDir = options.dataDir;
    this.createBrowserDriver = options.createBrowserDriver;
    this.onStatus = options.onStatus;
    this.log = new AppLog(options.dataDir);
  }

  /** Exposed so IPC can read the same file this manager writes. */
  getLog(): AppLog {
    return this.log;
  }

  /** Exposed so IPC native intake can refuse files inside SKAZ's own data directory. */
  getDataDir(): string {
    return this.dataDir;
  }

  getStatus(): BackendStatus {
    return this.status;
  }

  getHandle(): BackendHandle | null {
    return this.handle;
  }

  private setStatus(status: BackendStatus): void {
    // The install hint is about starting; a backend that ran and then died was installed fine (QA E16).
    this.status = status.phase === 'error' && !status.stopped && !app.isPackaged
      ? { ...status, hint: DEV_START_HINT } : status;
    // Lifecycle transitions are the most useful diagnostic in the log: they
    // explain a stuck splash screen without exposing any session content.
    this.log.write(
      status.phase === 'error' ? 'ERROR' : 'INFO',
      'app',
      `backend ${status.phase}${status.detail ? `: ${status.detail}` : ''}`,
    );
    this.onStatus?.(this.status);
  }

  private resolveSpawn(port: number): BackendLaunch {
    const win32 = process.platform === 'win32';
    // Packaged app: the backend is a frozen binary inside the bundle's
    // Resources, because an installed .app has neither the repo nor uv.
    const bundled = path.join(process.resourcesPath ?? '', 'backend', win32 ? 'skaz-backend.exe' : 'skaz-backend');
    if (app.isPackaged && existsSync(bundled)) {
      return { command: bundled, args: ['--port', String(port)] };
    }
    // Development: prefer an existing backend virtualenv; fall back to `uv run`
    // per docs/API.md. Both run `python -m skaz --port N` from repo root.
    const venvPython = path.join(
      this.repoRoot,
      'backend',
      '.venv',
      ...(win32 ? ['Scripts', 'python.exe'] : ['bin', 'python']),
    );
    if (existsSync(venvPython)) {
      return { command: venvPython, args: ['-m', 'skaz', '--port', String(port)] };
    }
    return {
      command: 'uv',
      args: ['run', '--project', 'backend', 'python', '-m', 'skaz', '--port', String(port)],
    };
  }

  private async waitForHealth(handle: BackendHandle, signal: AbortSignal): Promise<void> {
    const deadline = Date.now() + HEALTH_TIMEOUT_MS;
    let lastError = 'no response';
    while (Date.now() < deadline) {
      if (signal.aborted) { throw new Error('startup aborted'); }
      try {
        const res = await fetch(`http://127.0.0.1:${handle.port}/health`, {
          headers: { Authorization: `Bearer ${handle.token}` },
          signal: AbortSignal.timeout(HEALTH_INTERVAL_MS * 2),
        });
        if (res.ok) {
          const body: unknown = await res.json();
          if (body && typeof body === 'object' && 'status' in body && body.status === 'ok') { return; }
          lastError = `unexpected /health body: ${JSON.stringify(body)}`;
        } else {
          lastError = `HTTP ${res.status}`;
        }
      } catch (error) {
        lastError = error instanceof Error ? error.message : String(error);
      }
      // Avoid adding a full 300 ms to the common warm launch path.
      const elapsed = Date.now() - (deadline - HEALTH_TIMEOUT_MS);
      await delay(elapsed >= 600 && elapsed < 2400 ? 55 : HEALTH_INTERVAL_MS);
    }
    throw new Error(`backend did not become healthy within ${HEALTH_TIMEOUT_MS}ms (${lastError})`);
  }

  start(): Promise<BackendHandle> {
    if (this.handle && this.status.phase === 'ready') { return Promise.resolve(this.handle); }
    if (this.starting) { return this.starting; }
    const attempt = this.runStart().finally(() => {
      if (this.starting === attempt) { this.starting = null; }
    });
    this.starting = attempt;
    return attempt;
  }

  private async runStart(): Promise<BackendHandle> {
    this.setStatus({ phase: 'starting' });

    this.userPath ??= readLoginShellPath();
    const port = await findFreePort();
    const token = randomBytes(32).toString('hex');
    const handle: BackendHandle = { port, token };

    const { command, args } = this.resolveSpawn(port);
    const userPath = await this.userPath;
    // The server connects the agents again right after an update, so their programs must be known by then.
    await keepUsedPrograms(path.dirname(this.dataDir), agentSearchPath);
    this.log.write('INFO', 'app', userPath ? 'login shell PATH read' : 'login shell PATH unavailable; standard folders only');
    // In a packaged app `repoRoot` points inside app.asar, which is a virtual
    // archive rather than a real directory: spawning with it as cwd fails
    // before the child ever runs. The frozen backend resolves everything from
    // env vars, so the user's home is a safe, always-present working directory.
    const cwd = app.isPackaged ? app.getPath('home') : this.repoRoot;
    const env: NodeJS.ProcessEnv = {
      ...backendEnvironment(process.env, app.isPackaged),
      SKAZ_TOKEN: token,
      SKAZ_DATA_DIR: this.dataDir,
      SKAZ_AGENT_RUNTIME: 'bb',
      SKAZ_ME_GRAPH_ISOLATED: !app.isPackaged && process.env.SKAZ_OPTIN_SMOKE_USER_DATA
        ? process.env.SKAZ_ME_GRAPH_ISOLATED ?? '' : '',
      // Settings → About shows the app's version, not the backend package's (QA A21).
      SKAZ_APP_VERSION: app.getVersion(),
      SKAZ_DOCUMENTS_DIR: app.getPath('documents'),
      // Development cannot connect the installed app's document library.
      SKAZ_DOCUMENTS_SANDBOX: app.isPackaged ? '' : (
        process.env.SKAZ_OPTIN_SMOKE_USER_DATA ? app.getPath('userData') : app.getPath('documents')
      ),
      // The backend exits on its own if this process dies without stopping it
      // (crash / force quit), so it never keeps the database and queue locks.
      SKAZ_PARENT_PID: String(process.pid),
      PYTHONUNBUFFERED: '1',
    };
    // Resolve the editable development backend from this checkout.
    if (!app.isPackaged) { env.PYTHONPATH = path.join(this.repoRoot, 'backend', 'src'); }
    // Where the user's own tools (Codex, Node) live; see electron/shellPath.ts.
    if (userPath) { env.SKAZ_USER_PATH = userPath; }
    let bridge: BrowserBridge | undefined;
    if (this.createBrowserDriver) {
      try {
        bridge = await startBrowserBridge(this.createBrowserDriver());
        Object.assign(env, bridge.env);
      } catch {
        // Keep the library available. A desktop browser outage must never enable provider search.
        env.SKAZ_BROWSER_BRIDGE = 'unavailable';
        this.log.write('ERROR', 'app', 'background browser unavailable');
      }
    }
    if (this.status.phase !== 'starting') {
      bridge?.close();
      throw new Error('startup aborted');
    }
    let child: ChildProcess;
    try {
      child = spawn(command, args, { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (error) {
      bridge?.close();
      throw error;
    }
    this.child = child;
    this.bridge = bridge;
    const closeBridge = (): void => {
      if (this.bridge === bridge) { this.bridge = undefined; }
      bridge?.close();
    };

    child.stdout?.on('data', (d: Buffer) => {
      process.stdout.write(`[backend] ${d}`);
      this.log.writeBackendChunk(d.toString('utf8'), 'stdout');
    });
    child.stderr?.on('data', (d: Buffer) => {
      process.stderr.write(`[backend] ${d}`);
      this.log.writeBackendChunk(d.toString('utf8'), 'stderr');
    });

    const abort = new AbortController();
    let exited = false;
    child.on('exit', (code, signalName) => {
      closeBridge();
      exited = true;
      abort.abort();
      // A process that restart() already replaced must not report over its successor.
      if (this.child !== child) { return; }
      this.child = null;
      this.handle = null;
      if (this.status.phase !== 'stopped' && this.status.phase !== 'quitting') {
        const status: BackendStatus = {
          phase: 'error',
          detail: `backend exited (code ${code ?? 'null'}, signal ${signalName ?? 'none'})`,
        };
        if (this.status.phase === 'ready') { status.stopped = true; }
        this.setStatus(status);
      }
    });
    child.on('error', (err) => {
      closeBridge();
      exited = true;
      abort.abort();
      if (this.child !== child) { return; }
      this.setStatus({
        phase: 'error',
        detail:
          command === 'uv'
            ? `failed to launch backend via uv: ${err.message}. Is uv installed and backend/ present?`
            : `failed to launch backend: ${err.message}`,
      });
    });

    try {
      await this.waitForHealth(handle, abort.signal);
    } catch (error) {
      closeBridge();
      if (!exited) { this.setStatus({ phase: 'error', detail: error instanceof Error ? error.message : String(error) }); }
      throw error;
    }

    this.handle = handle;
    this.setStatus({ phase: 'ready', detail: `127.0.0.1:${port}` });
    return handle;
  }

  /**
   * Start again after a failed start (the startup screen's Try again). Resolves
   * false when the last start did not fail; progress arrives as status events.
   */
  async restart(): Promise<boolean> {
    if (this.status.phase !== 'error' || this.restarting) { return false; }
    this.restarting = true;
    try {
      // A start that timed out can leave its process running; it must release its locks first.
      const stale = this.child;
      this.child = null;
      this.handle = null;
      this.bridge?.close();
      this.bridge = undefined;
      await this.terminate(stale);
    } finally {
      this.restarting = false;
    }
    // The app may have started quitting while the stale process was exiting.
    if (this.getStatus().phase === 'stopped' || this.getStatus().phase === 'quitting') { return false; }
    void this.start().catch(() => undefined);
    return true;
  }

  /**
   * Stop on purpose (the app is quitting). The window hears `quitting` — a short wait, never the
   * "service stopped" error — and the phase stays there: the window closes once this resolves.
   */
  async stop(): Promise<void> {
    this.setStatus({ phase: 'quitting' });
    const child = this.child;
    this.child = null;
    this.handle = null;
    this.bridge?.close();
    this.bridge = undefined;
    await this.terminate(child);
  }

  private terminate(child: ChildProcess | null): Promise<void> {
    if (!child || child.exitCode !== null) { return Promise.resolve(); }
    return new Promise<void>((resolve) => {
      let last: ReturnType<typeof setTimeout> | undefined;
      const timer = setTimeout(() => {
        child.kill('SIGKILL');
        // Wait for the kill to land too: a relaunch may start a new backend only once this one is gone and
        // its database and queue locks are free. The extra second is a last resort, never the normal path.
        last = setTimeout(resolve, KILL_WAIT_MS);
      }, SHUTDOWN_GRACE_MS);
      child.once('exit', () => {
        clearTimeout(timer);
        clearTimeout(last);
        resolve();
      });
      child.kill('SIGTERM');
    });
  }
}
