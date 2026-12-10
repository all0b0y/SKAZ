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
const STARTUP_MS = 20_000;
const STOP_MS = 8000;
const KILL_MS = 2000;
const run = promisify(execFile);
const INHERITED_ENV = new Set([
  'HOME', 'USER', 'LOGNAME', 'SHELL', 'PATH', 'TMPDIR', 'TMP', 'TEMP', 'LANG', 'LC_ALL', 'LC_CTYPE', 'TERM',
  'SSH_AUTH_SOCK', 'XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'XDG_STATE_HOME', 'XDG_CACHE_HOME',
  'CODEX_HOME', 'CLAUDE_CONFIG_DIR', 'HERMES_HOME', 'OPENCODE_CONFIG', 'OPENCODE_CONFIG_DIR',
]);

export interface BbRuntimeHandle {
  baseUrl: string;
  dataDir: string;
  packageRoot: string;
  token: string;
}

interface BbRuntimeOptions {
  dataDir: string;
  executable: string;
  runtimeRoot: string;
  env?: NodeJS.ProcessEnv;
}

interface Attempt {
  controller: AbortController;
  child?: ChildProcess;
  pending?: Promise<BbRuntimeHandle>;
  stopping?: Promise<void>;
  handle?: BbRuntimeHandle;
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

async function waitForProcessGroup(pid: number, maxMs: number): Promise<boolean> {
  const expires = performance.now() + maxMs;
  while (bbProcessExists(-pid)) {
    if (performance.now() >= expires) { return false; }
    await delay(50);
  }
  return true;
}

async function stopProcess(child: ChildProcess | undefined): Promise<void> {
  if (child?.pid === undefined || !bbProcessExists(-child.pid)) { return; }
  const { pid } = child;
  // Let the official launcher drain both services first. If it died before
  // forwarding the signal, the dedicated process group still owns the children.
  child.kill('SIGTERM');
  if (await waitForProcessGroup(pid, STOP_MS)) { return; }
  try { process.kill(-pid, 'SIGKILL'); } catch (error) {
    if (!hasErrorCode(error, 'ESRCH')) { throw error; }
  }
  if (!await waitForProcessGroup(pid, KILL_MS)) { throw new Error('The bb process group did not stop'); }
}

export async function assertBbPeer(socket: Socket, port: number, group: number, signal: AbortSignal): Promise<void> {
  const peer = `n${LOOPBACK}:${port}->${LOOPBACK}:${socket.localPort}`;
  const files = await run('/usr/sbin/lsof', ['-nP', '-a', `-iTCP:${port}`, '-sTCP:ESTABLISHED', '-Fpn'], {
    signal, timeout: 2000,
  });
  let pid: string | undefined;
  for (const line of files.stdout.split('\n')) {
    if (/^p\d+$/u.test(line)) { pid = line.slice(1); }
    if (line === peer && pid) {
      const members = await run('/usr/bin/pgrep', ['-g', String(group), '.*'], { signal, timeout: 1000 });
      if (members.stdout.trim().split(/\s+/u).includes(pid)) { return; }
    }
  }
  throw new Error('The private bb connection is not owned by the bundled launcher');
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

async function verifyListener(port: number, auth: Authorization, signal: AbortSignal): Promise<boolean> {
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
    && typeof host === 'object' && 'status' in host && host.status === 'connected');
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

  stop(): Promise<void> {
    return this.attempt ? this.stopAttempt(this.attempt) : Promise.resolve();
  }

  private stopAttempt(attempt: Attempt): Promise<void> {
    if (attempt.stopping) { return attempt.stopping; }
    attempt.handle = undefined;
    attempt.controller.abort();
    attempt.stopping = stopProcess(attempt.child).then(() => {
      if (this.attempt === attempt) { this.attempt = undefined; }
    });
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
    const [server, daemon] = await selectPorts();
    const signal = attempt.controller.signal;
    signal.throwIfAborted();
    const baseUrl = `http://${LOOPBACK}:${server}`;
    const env = Object.fromEntries(Object.entries(this.options.env ?? process.env).filter(([key]) => INHERITED_ENV.has(key)));
    const child = spawn(executable, [launcher, '--data-dir', dataDir,
      '--server-bind-host', LOOPBACK, '--server-port', String(server), '--host-daemon-port', String(daemon),
      '--no-in-app-updates', '--bundled'], {
      detached: true, cwd: dataDir, stdio: 'ignore',
      env: { ...env, ELECTRON_RUN_AS_NODE: '1', BB_DATA_DIR: dataDir, BB_TELEMETRY: 'false' },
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
      const marker = bbRuntimeMarker(dataDir);
      if (marker && marker.pid === child.pid) {
        if (marker.serverUrl !== baseUrl || marker.entryPath !== launcher || marker.version !== BB_VERSION) {
          throw new Error('The private bb launcher did not claim the expected address');
        }
        const tokenSecret = privateBbText(path.join(dataDir, 'local-access-token'))?.trim();
        if (tokenSecret && !/^[A-Za-z0-9_-]{32,256}$/u.test(tokenSecret)) {
          throw new Error('The private bb local token has an invalid format');
        }
        if (tokenSecret) {
          const health = await request(server, '/health', signal).catch(() => undefined);
          if (health?.status === 200) {
            const handle = { baseUrl, dataDir, packageRoot, token: `bbl_${tokenSecret}` };
            if (await verifyListener(server, { token: handle.token, group: marker.pid }, signal)) {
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
