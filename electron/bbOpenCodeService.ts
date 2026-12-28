import { execFile } from 'node:child_process';
import { lstatSync } from 'node:fs';
import { lstat, mkdir, realpath, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { record } from './bb/capabilityValues';
import { bbProcessExists, hasErrorCode, privateBbText } from './bbRuntimePolicy';
import { agentSearchPath } from './shellPath';

const run = promisify(execFile);
const host = '127.0.0.1';
const defaultPort = 49_374;

export function openCodeEnv(profile: string) {
  const root = join(profile, 'data', 'agents', 'opencode');
  // A previous version linked the refresh locks to the user's own OpenCode.
  // Use fresh state for those profiles, without following or removing the link.
  const locks = lstatSync(join(root, 'state', 'opencode', 'locks'), {throwIfNoEntry:false});
  return {
    HOME: join(root, 'home'), XDG_CONFIG_HOME: join(root, 'bb-config'),
    XDG_CACHE_HOME: join(root, 'cache'), XDG_DATA_HOME: join(root, 'data'),
    XDG_STATE_HOME: join(root, locks?.isSymbolicLink() ? 'state-private' : 'state'),
    OPENCODE_CONFIG: join(root, 'accounts.json'),
  };
}

type Environment = ReturnType<typeof openCodeEnv>;

function configPort(env: Environment) {
  const data = privateBbText(join(env.XDG_CONFIG_HOME, 'opencode', 'service.json'));
  const port = data && record(JSON.parse(data))?.port;
  return typeof port === 'number' && Number.isInteger(port) && port > 1024 && port <= 65_535 && port !== defaultPort
    ? port : undefined;
}

// The OpenCode state file can outlive the service. Check both the private working
// directory and the current listener before asking the CLI to stop a process.
async function ownsService(env: Environment, port: number) {
  const data = privateBbText(join(env.XDG_STATE_HOME, 'opencode', 'service.json'));
  if (!data) { return false; }
  const state = record(JSON.parse(data));
  const pid = state?.pid;
  if (typeof pid !== 'number' || !Number.isSafeInteger(pid) || pid <= 1 ||
      typeof state?.url !== 'string' || new URL(state.url).origin !== 'http://' + host + ':' + port) { return false; }
  if (process.platform === 'win32') {
    if (!bbProcessExists(pid)) { return false; }
    const { stdout } = await run('netstat.exe', ['-ano', '-p', 'tcp'], { timeout: 2000, windowsHide: true })
      .catch(() => ({ stdout: '' }));
    const target = `${host}:${port}`;
    const listening = stdout.split(/\r?\n/u).some((line) => {
      const m = /^\s*TCP\s+([^\s]+)\s+\S+\s+LISTENING\s+(\d+)\s*$/iu.exec(line);
      return m?.[1] === target && Number(m[2]) === pid;
    });
    if (!listening) { return false; }
    const task = await run('tasklist.exe', ['/fi', `PID eq ${pid}`, '/fo', 'csv', '/nh'], { timeout: 2000, windowsHide: true })
      .catch(() => ({ stdout: '' }));
    const image = /^"([^"]+)"/u.exec(task.stdout.trim())?.[1] ?? '';
    return image.toLowerCase().includes('opencode');
  }
  const lsof = process.platform === 'linux' ? '/usr/bin/lsof' : '/usr/sbin/lsof';
  const check = async (...args: Array<string>) => (await run(lsof, ['-nP', '-a', '-p', String(pid), '-Fn', ...args],
    {timeout: 2000})).stdout.split('\n');
  try {
    const cwd = await check('-d', 'cwd');
    return cwd.includes('n' + await realpath(env.HOME))
      && (await check('-iTCP:' + port, '-sTCP:LISTEN')).includes('n' + host + ':' + port);
  } catch (error) {
    // With no local ownership probe, keep the listener untouched and reserve a different port.
    if (hasErrorCode(error,'ENOENT') || (error instanceof Error && 'code' in error && error.code === 1)) { return false; }
    throw error;
  }
}

async function service(binary: string, env: Environment, ...args: Array<string>) {
  if (process.platform === 'win32') {
    const winEnv: NodeJS.ProcessEnv = { PATH: await agentSearchPath() };
    for (const key of ['SystemRoot', 'WINDIR', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'COMSPEC', 'PATHEXT', 'TEMP', 'TMP']) {
      if (process.env[key]) { winEnv[key] = process.env[key]; }
    }
    const opts = { cwd: env.HOME, env: { ...winEnv, ...env, OPENCODE_DISABLE_PROJECT_CONFIG: '1' }, timeout: 5000, windowsHide: true };
    if (binary.toLowerCase().endsWith('.cmd')) {
      const cmdLine = `""${binary}" ${['service', ...args].map((a) => (/[ \t&()^|<>]/u.test(a) ? `"${a}"` : a)).join(' ')}"`;
      return run(process.env.ComSpec || 'cmd.exe', ['/d', '/s', '/c', cmdLine], { ...opts, windowsVerbatimArguments: true });
    }
    return run(binary, ['service', ...args], opts);
  }
  return run(binary, ['service', ...args], {
    cwd: env.HOME, env: { PATH: await agentSearchPath(), ...env, OPENCODE_DISABLE_PROJECT_CONFIG: '1' }, timeout: 5000,
  });
}

async function directory(path: string, create: boolean) {
  if (create) {
    try { await mkdir(path, {mode: 0o700}); }
    catch (error) { if (!hasErrorCode(error, 'EEXIST')) { throw error; } }
  }
  const info = await lstat(path);
  if (!info.isDirectory() || (process.platform !== 'win32' && info.uid !== process.getuid?.())) {
    throw new Error('Unsafe OpenCode profile directory.');
  }
}

async function privateDirectories(profile: string, env: Environment, create: boolean) {
  const data = join(profile, 'data');
  const root = join(data, 'agents', 'opencode');
  for (const path of [data, join(data, 'agents'), root, env.HOME]) { await directory(path, create); }
  for (const path of [env.XDG_CONFIG_HOME, env.XDG_STATE_HOME, env.XDG_CACHE_HOME, env.XDG_DATA_HOME]) {
    await directory(path, create);
    await directory(join(path, 'opencode'), create);
  }
}

export async function prepareOpenCodeProfile(profile: string) {
  const env = openCodeEnv(profile);
  await privateDirectories(profile, env, true);
  try {
    await writeFile(env.OPENCODE_CONFIG, '{}', {mode: 0o600, flag: 'wx'});
  } catch (error) {
    if (!hasErrorCode(error, 'EEXIST') || !(await lstat(env.OPENCODE_CONFIG)).isFile()) { throw error; }
  }
  return env;
}

export async function prepareOpenCodeService(profile: string, binary: string) {
  const env = await prepareOpenCodeProfile(profile);
  let port = configPort(env);
  if (port && await ownsService(env, port)) { return; }
  // Keep the old port across launches if free. Hold the replacement while the
  // CLI writes it so simultaneous launches of different profiles cannot share it.
  for (;;) {
    const listener = createServer();
    try {
      await new Promise<void>((resolve, reject) => {
        listener.once('error', reject);
        listener.listen(port ?? 0, host, resolve);
      });
      if (port) { return; }
      const address = listener.address();
      if (!address || typeof address === 'string') { throw new Error('No local port for OpenCode.'); }
      if (address.port === defaultPort) { continue; }
      await service(binary, env, 'set', 'port', String(address.port));
      if (configPort(env) !== address.port) { throw new Error('OpenCode did not save a private port.'); }
      return;
    } catch (error) {
      if (!port || !hasErrorCode(error, 'EADDRINUSE')) { throw error; }
      process.stderr.write('[bb] OpenCode service port in use. Selecting a new one.\n');
      port = undefined;
    } finally {
      if (listener.listening) { await new Promise<void>(resolve => { listener.close(() => resolve()); }); }
    }
  }
}

export async function stopOpenCodeService(profile: string) {
  const env = openCodeEnv(profile);
  try { await privateDirectories(profile, env, false); }
  catch (error) { if (hasErrorCode(error, 'ENOENT')) { return; } throw error; }
  const port = configPort(env);
  if (!port || !await ownsService(env, port)) { return; }
  await service(join(profile, 'bb-provider-tools', 'accounts', process.platform === 'win32' ? 'opencode.cmd' : 'opencode'), env, 'stop');
}
