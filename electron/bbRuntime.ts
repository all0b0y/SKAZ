import { signalLauncher } from './bb/developmentQuit';
import { invalidateSkazMcpGrants } from './bb/grants';
import { codexHostHome, prepareAccountTools, stopOpenCodeService } from './bbAccountEnv';
import { prepareSharedAgents } from './bbSharedLogins';
import { agentSearchPath } from './shellPath';
import { execFile, spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { readFileSync, realpathSync } from 'node:fs';
import { request as httpRequest } from 'node:http';
import { createConnection, createServer } from 'node:net';
import type { Socket } from 'node:net';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import {
  BB_PACKAGE_SUBDIR, BB_VERSION, bbProcessExists, bbRuntimeMarker, hasErrorCode, prepareBbPolicy, privateBbText,
} from './bbRuntimePolicy';

const LOOPBACK = '127.0.0.1';
const SYSTEM_PATH = '/usr/bin:/bin:/usr/sbin:/sbin';
// Resolve the system tool without consulting the caller's PATH.
const LSOF = process.platform === 'linux' ? '/usr/bin/lsof' : '/usr/sbin/lsof';
const STARTUP_MS = 20_000;
const STOP_MS = 8000;
const KILL_MS = 2000;
const run = promisify(execFile);
const INHERITED_ENV = new Set([
  'HOME', 'USER', 'LOGNAME', 'SHELL', 'PATH', 'TMPDIR', 'TMP', 'TEMP', 'LANG', 'LC_ALL', 'LC_CTYPE', 'TERM',
  'SSH_AUTH_SOCK', 'XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'XDG_STATE_HOME', 'XDG_CACHE_HOME',
  'CLAUDE_CONFIG_DIR',
]);
const WIN_INHERITED_ENV = [
  'SystemRoot', 'WINDIR', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA',
  'COMSPEC', 'PATHEXT', 'HOMEDRIVE', 'HOMEPATH', 'ProgramFiles', 'ProgramFiles(x86)',
];

export interface BbRuntimeHandle {
  baseUrl: string;
  dataDir: string;
  packageRoot: string;
  token: string;
  version: string;
  groupPid: number;
  hostId: string;
  signal: AbortSignal;
}

interface BbRuntimeOptions {
  dataDir: string;
  executable: string;
  runtimeRoot: string;
  developmentRoot?: string;
  env?: NodeJS.ProcessEnv;
  /** The user's home folder: use the sign-ins of their own Hermes and OpenCode. Unset in test profiles. */
  shareLoginsOf?: string;
  prepareGrants?: (dataDir: string, signal: AbortSignal) => Promise<void>;
}

export function bbProviderToolsPath(profileDir: string): string {
  return path.join(profileDir, 'bb-provider-tools', 'bin');
}

/** The launcher truncates its JSON file before filling it. Aborting a live
 * writer in that gap leaves the whole profile unable to pass the next startup.
 * Only the bounded post-spawn poll may wait for an unfinished write. */
export function launchingBbMarker(dataDir: string) {
  try { return bbRuntimeMarker(dataDir); }
  catch (error) {
    if (error instanceof SyntaxError) { return undefined; }
    throw error;
  }
}

interface Attempt {
  controller: AbortController;
  child?: ChildProcess;
  pending?: Promise<BbRuntimeHandle>;
  stopping?: Promise<void>;
  handle?: BbRuntimeHandle;
  ownsGrantDirectory?: boolean;
  preparingGrants?: Promise<void>;
  codexHome?: string;
}

function reservePort() {
  const listener = createServer();
  return new Promise<{ port: number; close: () => Promise<void> }>((resolve, reject) => {
    listener.once('error', reject);
    listener.listen(0, LOOPBACK, () => {
      const address = listener.address();
      if (!address || typeof address === 'string') {
        listener.close();
        reject(new Error('Could not select a private bb port'));
        return;
      }
      resolve({ port: address.port, close: () => new Promise((done) => { listener.close(() => { done(); }); }) });
    });
  });
}

async function selectPorts(): Promise<[number, number]> {
  const server = await reservePort();
  try {
    const daemon = await reservePort();
    try {
      if ([server.port, daemon.port].some((port) => port === 38_886 || port === 38_887)) {
        throw new Error('The kernel returned a reserved public bb port');
      }
      return [server.port, daemon.port];
    } finally { await daemon.close(); }
  } finally { await server.close(); }
}

async function groupMembers(pid: number, signal?: AbortSignal): Promise<Set<string>> {
  try {
    const members = await run('/usr/bin/pgrep', ['-g', String(pid), '.*'], { signal, timeout: 1000 });
    return new Set(members.stdout.trim().split(/\s+/u).filter(Boolean));
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 1) { return new Set(); }
    throw error;
  }
}

async function processGroupStillRunning(pid: number): Promise<boolean> {
  if (process.platform === 'win32') { return bbProcessExists(pid); }
  try { return bbProcessExists(-pid); } catch (error) {
    // macOS can report EPERM for a group whose last process has just exited.
    // Confirm absence independently before considering the group stopped.
    if (!hasErrorCode(error, 'EPERM')) { throw error; }
    return (await groupMembers(pid)).size > 0;
  }
}

async function waitForProcessGroup(pid: number, maxMs: number): Promise<boolean> {
  const expires = performance.now() + maxMs;
  while (await processGroupStillRunning(pid)) {
    if (performance.now() >= expires) { return false; }
    await delay(50);
  }
  return true;
}

async function stopProcess(child: ChildProcess | undefined): Promise<void> {
  if (child?.pid === undefined || !await processGroupStillRunning(child.pid)) { return; }
  const { pid } = child;
  // Let the official launcher drain both services first. If it died before
  // forwarding the signal, the dedicated process group still owns the children.
  child.kill('SIGTERM');
  if (await waitForProcessGroup(pid, STOP_MS)) { return; }
  if (process.platform === 'win32') {
    await run('taskkill.exe', ['/PID', String(pid), '/T', '/F'], { windowsHide: true }).catch(() => undefined);
    if (!await waitForProcessGroup(pid, KILL_MS)) { throw new Error('The bb process group did not stop'); }
    return;
  }
  try { process.kill(-pid, 'SIGKILL'); } catch (error) {
    if (hasErrorCode(error, 'ESRCH')) { return; }
    if (hasErrorCode(error, 'EPERM') && !await processGroupStillRunning(pid)) { return; }
    throw error;
  }
  if (!await waitForProcessGroup(pid, KILL_MS)) { throw new Error('The bb process group did not stop'); }
}

async function isWin32Descendant(listeningPid: number, rootPid: number, signal: AbortSignal): Promise<boolean> {
  if (listeningPid === rootPid) { return true; }
  const { stdout } = await run('powershell.exe', [
    '-NoProfile', '-Command',
    'Get-CimInstance Win32_Process | ForEach-Object { "$($_.ProcessId),$($_.ParentProcessId)" }',
  ], { signal, timeout: 3000, windowsHide: true });
  const parentOf = new Map<number, number>();
  for (const line of stdout.split(/\r?\n/u)) {
    const [pStr, ppStr] = line.trim().split(',');
    const p = Number(pStr);
    const pp = Number(ppStr);
    if (Number.isSafeInteger(p) && Number.isSafeInteger(pp)) { parentOf.set(p, pp); }
  }
  let cur: number | undefined = listeningPid;
  for (let hop = 0; hop < 32 && cur !== undefined; hop += 1) {
    if (cur === rootPid) { return true; }
    const next = parentOf.get(cur);
    if (next === undefined || next === cur) { break; }
    cur = next;
  }
  return false;
}

async function assertWin32BbPeer(socket: Socket, port: number, group: number, signal: AbortSignal): Promise<void> {
  if (socket.destroyed || (socket.remoteAddress !== undefined && socket.remoteAddress !== LOOPBACK)
      || (socket.remotePort !== undefined && socket.remotePort !== port)) {
    throw new Error('The private bb connection has closed');
  }
  const target = `${LOOPBACK}:${port}`;
  for (const pause of [0, 30, 60, 120, 240]) {
    if (pause) { await delay(pause, undefined, { signal }); }
    signal.throwIfAborted();
    if (socket.destroyed) { break; }
    const { stdout } = await run('netstat.exe', ['-ano', '-p', 'tcp'], { signal, timeout: 2000, windowsHide: true })
      .catch(() => ({ stdout: '' }));
    let listeningPid: number | undefined;
    for (const line of stdout.split(/\r?\n/u)) {
      const m = /^\s*TCP\s+([^\s]+)\s+\S+\s+LISTENING\s+(\d+)\s*$/iu.exec(line);
      if (m && m[1] === target) {
        listeningPid = Number(m[2]);
        break;
      }
    }
    if (listeningPid === undefined) { continue; }
    if (!await isWin32Descendant(listeningPid, group, signal)) {
      throw new Error('The private bb peer belongs to a different process group');
    }
    signal.throwIfAborted();
    if (!socket.destroyed) { return; }
    break;
  }
  throw new Error('The private bb connection could not be verified');
}

export async function assertBbPeer(socket: Socket, port: number, group: number, signal: AbortSignal): Promise<void> {
  if (process.platform === 'win32') { return assertWin32BbPeer(socket, port, group, signal); }
  const localPort = socket.localPort;
  if (socket.destroyed || localPort === undefined) { throw new Error('The private bb connection has closed'); }
  const peer = `n${LOOPBACK}:${port}->${LOOPBACK}:${localPort}`;
  const ownGroup = `g${group}`;
  const args = ['-nP', '-a', '-g', String(group), `-iTCP:${port}`, '-sTCP:ESTABLISHED', '-Fpgn'];
  // The TCP handshake can complete before bb accepts the socket. Wait briefly
  // for the server's descriptor to appear on this exact connection.
  for (const pause of [0, 30, 60, 120, 240]) {
    if (pause) { await delay(pause, undefined, { signal }); }
    signal.throwIfAborted();
    if (socket.destroyed) { break; }
    const files = await run(LSOF, args, { signal, timeout: 1000 }).catch((error: unknown) => {
      signal.throwIfAborted();
      if (error instanceof Error && 'code' in error && error.code === 1) { return undefined; }
      if (error instanceof Error && 'killed' in error && error.killed === true
          && 'signal' in error && error.signal === 'SIGTERM') { return undefined; }
      throw error;
    });
    let observedGroup: string | undefined;
    for (const line of files?.stdout.split('\n') ?? []) {
      if (/^p\d+$/u.test(line)) { observedGroup = undefined; }
      if (/^g\d+$/u.test(line)) { observedGroup = line; }
      if (line !== peer || observedGroup === undefined) { continue; }
      if (observedGroup !== ownGroup) { throw new Error('The private bb peer belongs to a different process group'); }
      signal.throwIfAborted();
      if (!socket.destroyed) { return; }
      break;
    }
  }
  throw new Error('The private bb connection could not be verified');
}

interface Authorization { token: string; group: number }

async function request(port: number, route: string, signal: AbortSignal, auth?: Authorization) {
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(3500)]);
  // Connect directly to IPv4 loopback. Authorize credentials only on the
  // exact connected socket, so an intervening listener cannot receive them.
  const socket = createConnection({ host: LOOPBACK, port, signal: deadline });
  const handleSocketError = () => { socket.destroy(); };
  socket.on('error', handleSocketError);
  try {
    await new Promise<void>((resolve, reject) => { socket.once('connect', resolve); socket.once('error', reject); });
    if (auth) { await assertBbPeer(socket, port, auth.group, deadline); }
    deadline.throwIfAborted();
    if (socket.destroyed) { throw new Error('The private bb connection closed before the request'); }
    return await new Promise<{ status: number; body: string }>((resolve, reject) => {
      const req = httpRequest({ hostname: LOOPBACK, port, path: route, signal: deadline,
        createConnection: () => socket, headers: auth ? { Authorization: `Bearer ${auth.token}` } : undefined,
      }, (response) => {
        let body = '';
        response.setEncoding('utf8');
        response.on('data', (chunk: string) => {
          body += chunk;
          if (body.length > 128_000) { response.destroy(new Error('The private bb response was too large')); }
        });
        response.once('error', reject);
        response.once('end', () => { resolve({ status: response.statusCode ?? 0, body }); });
      });
      req.once('error', reject);
      req.end();
    });
  } finally { socket.destroy(); }
}

async function verifyListener(port: number, auth: Authorization, hostId: string, signal: AbortSignal): Promise<boolean> {
  const anonymous = await request(port, '/api/v1/hosts', signal);
  if (anonymous.status !== 401) { throw new Error('The private bb listener accepted a request without sign-in'); }

  const session = await request(port, '/api/v1/access/session', signal, auth);
  if (session.status !== 200) { throw new Error('The private bb local sign-in failed'); }
  const access: unknown = JSON.parse(session.body);
  if (!access || typeof access !== 'object' || !('authenticated' in access) || access.authenticated !== true
      || !('requireSignIn' in access) || access.requireSignIn !== true || !('via' in access) || access.via !== 'local') {
    throw new Error('The private bb listener did not require sign-in');
  }
  const hosts = await request(port, '/api/v1/hosts', signal, auth);
  if (hosts.status !== 200) { throw new Error('The private bb machine catalogue was unavailable'); }
  const data: unknown = JSON.parse(hosts.body);
  return Array.isArray(data) && data.some((host: unknown) => host !== null
    && typeof host === 'object' && 'id' in host && host.id === hostId && 'status' in host && host.status === 'connected');
}

export class BbRuntime {
  private attempt: Attempt | undefined;
  private readonly options: BbRuntimeOptions;

  constructor(options: BbRuntimeOptions) { this.options = options; }

  start(): Promise<BbRuntimeHandle> {
    if (this.attempt?.pending) { return this.attempt.pending; }
    const attempt: Attempt = { controller: new AbortController() };
    this.attempt = attempt;
    const pending = this.launch(attempt).catch(async (error: unknown) => {
      await this.stopAttempt(attempt);
      throw error;
    });
    attempt.pending = pending;
    return pending;
  }

  getHandle(): BbRuntimeHandle | undefined { return this.attempt?.handle; }

  async hasCodexHomeChanged(): Promise<boolean> {
    const attempt = this.attempt;
    if (!attempt?.handle || attempt.codexHome === undefined) { return false; }
    const current = await codexHostHome(path.dirname(this.options.dataDir));
    return current !== attempt.codexHome;
  }

  async refreshCodexHomeIfChanged(): Promise<boolean> {
    if (!await this.hasCodexHomeChanged()) { return false; }
    await this.stop();
    await this.start();
    return true;
  }

  onDevelopmentExit(): void { signalLauncher(this.attempt?.child); }

  stop(): Promise<void> {
    return this.attempt ? this.stopAttempt(this.attempt) : Promise.resolve();
  }

  private stopAttempt(attempt: Attempt): Promise<void> {
    if (attempt.stopping) { return attempt.stopping; }
    attempt.handle = undefined;
    attempt.controller.abort();
    attempt.stopping = (async () => {
      await attempt.preparingGrants?.catch(() => undefined);
      try { await stopProcess(attempt.child); }
      finally {
        if (attempt.child) {
          await stopOpenCodeService(path.dirname(this.options.dataDir)).catch(() => {
            process.stderr.write('[bb] OpenCode service cleanup failed.\n');
          });
        }
        if (attempt.ownsGrantDirectory) { invalidateSkazMcpGrants(this.options.dataDir); }
      }
      if (this.attempt === attempt) { this.attempt = undefined; }
    })();
    return attempt.stopping;
  }

  private async launch(attempt: Attempt): Promise<BbRuntimeHandle> {
    const { dataDir, executable, runtimeRoot } = this.options;
    const packageRoot = realpathSync(path.join(runtimeRoot, BB_PACKAGE_SUBDIR));
    const launcher = path.join(packageRoot, 'dist/bb-app.js');
    const contract: unknown = JSON.parse(readFileSync(path.join(packageRoot, 'package.json'), 'utf8'));
    if (!contract || typeof contract !== 'object' || !('name' in contract) || contract.name !== 'bb-app'
        || !('version' in contract) || contract.version !== BB_VERSION) { throw new Error('The bundled bb version is unsupported'); }
    prepareBbPolicy(dataDir, path.join(runtimeRoot, 'bb-policy.db'));
    const signal = attempt.controller.signal;
    signal.throwIfAborted();
    attempt.ownsGrantDirectory = true;
    invalidateSkazMcpGrants(dataDir);
    attempt.preparingGrants = this.options.prepareGrants?.(dataDir, signal);
    await attempt.preparingGrants;
    signal.throwIfAborted();
    const [server, daemon] = await selectPorts();
    signal.throwIfAborted();
    const win32 = process.platform === 'win32';
    const baseUrl = `http://${LOOPBACK}:${server}`;
    const rawEnv = this.options.env ?? process.env;
    const winUpper = win32 ? new Set([...INHERITED_ENV, ...WIN_INHERITED_ENV].map((k) => k.toUpperCase())) : null;
    const env = Object.fromEntries(Object.entries(rawEnv).filter(([key]) =>
      winUpper ? winUpper.has(key.toUpperCase()) : INHERITED_ENV.has(key)));
    const profile = path.dirname(dataDir);
    // An app opened from Finder has a short PATH. Agents are found by the login shell's PATH.
    const userPath = (this.options.env ? (env.PATH ?? env.Path) : await agentSearchPath())
      || (win32 ? (process.env.PATH ?? process.env.Path ?? '') : SYSTEM_PATH);
    signal.throwIfAborted();
    if (this.options.shareLoginsOf) { await prepareSharedAgents(profile, userPath, this.options.shareLoginsOf); }
    const tools = [bbProviderToolsPath(profile), userPath].join(path.delimiter);
    const wrappers = await prepareAccountTools(profile, tools);
    const codexHome = await codexHostHome(profile);
    attempt.codexHome = codexHome;
    signal.throwIfAborted();
    // A private install can finish after startup. Only its account wrapper may expose it.
    const searchPath = [wrappers, userPath].join(path.delimiter);
    if (win32) { delete env.Path; }
    const guard = !win32 && this.options.developmentRoot
      ? path.join(this.options.developmentRoot, 'electron', 'bb', 'developmentParent.cjs') : undefined;
    const child = spawn(executable, [...(guard ? ['--require', guard] : []), launcher, '--data-dir', dataDir,
      '--server-bind-host', LOOPBACK, '--server-port', String(server), '--host-daemon-port', String(daemon),
      '--no-in-app-updates', '--bundled'], {
      detached: !win32, ...(win32 && { windowsHide: true }), cwd: dataDir,
      stdio: guard ? ['ignore', 'ignore', 'ignore', 'pipe'] : 'ignore',
      env: { ...env, PATH: searchPath, CODEX_HOME: codexHome,
        ELECTRON_RUN_AS_NODE: '1', BB_DATA_DIR: dataDir, BB_TELEMETRY: 'false' },
    });
    attempt.child = child;
    const exited = () => {
      attempt.controller.abort(new Error('The bundled bb launcher exited'));
      void this.stopAttempt(attempt).catch(() => { process.stderr.write('[bb] process cleanup failed\n'); });
    };
    child.once('error', exited);
    child.once('exit', exited);

    const expires = performance.now() + STARTUP_MS;
    while (performance.now() < expires) {
      signal.throwIfAborted();
      const marker = launchingBbMarker(dataDir);
      if (marker && marker.pid === child.pid) {
        if (marker.serverUrl !== baseUrl || marker.entryPath !== launcher || marker.version !== BB_VERSION) {
          throw new Error('The private bb launcher did not claim the expected address');
        }
        const tokenSecret = privateBbText(path.join(dataDir, 'local-access-token'))?.trim();
        if (tokenSecret && !/^[A-Za-z0-9_-]{32,256}$/u.test(tokenSecret)) {
          throw new Error('The private bb local token has an invalid format');
        }
        const hostId = privateBbText(path.join(dataDir, 'host-id'))?.trim();
        if (tokenSecret && hostId && /^host_[a-zA-Z0-9_-]{1,128}$/u.test(hostId)) {
          const health = await request(server, '/health', signal).catch(() => undefined);
          if (health?.status === 200) {
            const handle = { baseUrl, dataDir, packageRoot, token: `bbl_${tokenSecret}`, version: BB_VERSION, groupPid: marker.pid, hostId, signal };
            if (await verifyListener(server, { token: handle.token, group: marker.pid }, hostId, signal)) {
              signal.throwIfAborted();
              attempt.handle = handle;
              return handle;
            }
          }
        }
      }
      await delay(100, undefined, { signal });
    }
    throw new Error('The private bb runtime did not become ready');
  }
}
