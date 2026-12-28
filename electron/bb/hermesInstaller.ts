import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { lstat, mkdir, mkdtemp, readFile, realpath, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import type { BbProviderInstallStage } from '../../frontend/src/api/bbProviders';
import { bbProviderToolsPath } from '../bbRuntime';
import { privateDirectory } from './providerNpmInstallers';

const COMMIT = 'a6d60eda2aa6d0bf59189a79647ca8e35600a141';
const INSTALLER = `https://api.github.com/repos/NousResearch/hermes-agent/contents/scripts/install.sh?ref=${COMMIT}`;
const INSTALLER_SHA256 = '8d965a522cc93defb2690c3928591fb0a2a8b85e8ed727efe385cf868a89068a';
const INSTALLER_SIZE = 69_661;
const INSTALL_LIMIT = 600;
const DOWNLOAD_LIMIT = 30;
export class HermesInstallTimeout extends Error {
  constructor(readonly timeoutSeconds: typeof INSTALL_LIMIT | typeof DOWNLOAD_LIMIT) {
    super('The Hermes installation timed out.');
  }
}
const DEFAULT_PATH = '/usr/bin:/bin:/usr/sbin:/sbin';
const PROFILE = `(version 1)
(allow default)
(deny file-write*)
(allow file-write* (subpath (param "SKAZ_HERMES_INSTALL")) (literal "/dev/null") (literal "/dev/tty"))
(deny file-read-data (subpath (param "SKAZ_NATIVE_HOME")))
(allow file-read-data (subpath (param "SKAZ_HERMES_INSTALL")))`;

// This vendor-supported launch mode selects the verified Python environment here
// and keeps the account, configuration and history in Hermes's native home.
const ENTRY = "import sys;sys.path.insert(0,sys.argv.pop(1));import hermes_bootstrap;from hermes_cli.main import main;sys.exit(main())";
const TEMP_HELPER = `#!/bin/sh
if [ "$#" -eq 1 ] && [ "$1" = "-d" ]; then
  exec /usr/bin/mktemp -d "${"${TMPDIR%/}"}/hermes.XXXXXXXX"
fi
exec /usr/bin/mktemp "$@"
`;

function shellLiteral(value: string): string {
  return `'${value.replaceAll("'", String.raw`'\''`)}'`;
}

async function verifiedScript(signal: AbortSignal): Promise<Buffer> {
  const response = await fetch(INSTALLER, {
    headers: { accept: 'application/vnd.github.raw+json', 'user-agent': 'SKAZ/0.4.2' },
    redirect: 'error', signal,
  });
  if (!response.ok || response.body === null) { throw new Error('The official Hermes installer is unavailable.'); }
  const reader = response.body.getReader();
  const chunks: Array<Buffer> = [];
  let total = 0;
  try {
    while (true) {
      const part: { done: boolean; value?: unknown } = await reader.read();
      if (part.done) { break; }
      if (!ArrayBuffer.isView(part.value)) { throw new Error('The Hermes installer returned invalid data.'); }
      const bytes = Buffer.from(part.value.buffer, part.value.byteOffset, part.value.byteLength);
      total += bytes.byteLength;
      if (total > INSTALLER_SIZE) { throw new Error('The Hermes installer has an unexpected size.'); }
      chunks.push(bytes);
    }
  } finally {
    await reader.cancel().catch(() => undefined);
  }
  const content = Buffer.concat(chunks);
  if (total !== INSTALLER_SIZE || createHash('sha256').update(content).digest('hex') !== INSTALLER_SHA256) {
    throw new Error('The official Hermes installer failed integrity verification.');
  }
  return content;
}

async function run(command: string, args: Array<string>, options: {
  cwd: string; env: NodeJS.ProcessEnv; signal: AbortSignal;
}) {
  options.signal.throwIfAborted();
  return await new Promise<void>((resolve, reject) => {
    const child = spawn(command, args, { cwd: options.cwd, env: options.env, detached: true, stdio: 'ignore' });
    const abort = () => {
      if (child.pid !== undefined) {
        try { process.kill(-child.pid, 'SIGKILL'); } catch { /* The installer already exited. */ }
      }
    };
    options.signal.addEventListener('abort', abort, { once: true });
    if (options.signal.aborted) { abort(); }
    child.once('error', reject);
    child.once('close', (status) => {
      options.signal.removeEventListener('abort', abort);
      if (status === 0 && !options.signal.aborted) { resolve(); }
      else { reject(new Error('The private Hermes setup command did not complete.')); }
    });
  });
}

function recordedEnvironment(value: unknown): string | undefined {
  if (!value || typeof value !== 'object' || !('packages' in value)) { return; }
  const packages = value.packages;
  if (!packages || typeof packages !== 'object' || !('venv' in packages)) { return; }
  const venv = packages.venv;
  if (!venv || typeof venv !== 'object' || !('environment' in venv) || typeof venv.environment !== 'string') { return; }
  return venv.environment;
}

export async function installPrivateHermes(profileDirectory: string, parentSignal: AbortSignal,
  progress?: (stage: BbProviderInstallStage) => void) {
  progress?.('prepare');
  if (process.platform !== 'darwin' || process.arch !== 'arm64') { throw new Error('Private Hermes install is unavailable for this platform.'); }
  const deadline = AbortSignal.timeout(INSTALL_LIMIT * 1000);
  const signal = AbortSignal.any([parentSignal, deadline]);
  const bin = bbProviderToolsPath(profileDirectory);
  const parent = dirname(bin);
  await privateDirectory(parent);
  await privateDirectory(bin);
  const directory = await realpath(await mkdtemp(join(parent, 'hermes-')));
  let published = false;
  try {
    const root = join(directory, 'runtime');
    const source = join(root, 'hermes-agent');
    const installer = join(directory, 'install.sh');
    const helperBin = join(directory, 'install-bin');
    const home = join(directory, 'install-home');
    const tools = join(root, 'tools');
    const temp = join(directory, 'tmp');
    const state = join(directory, 'launch-state');
    await Promise.all([root, helperBin, home, temp, state].map((folder) => mkdir(folder, { mode: 0o700 })));
    await writeFile(join(helperBin, 'mktemp'), TEMP_HELPER, { mode: 0o700, flag: 'wx' });
    const baseEnv = {
      HOME: home, CFFIXED_USER_HOME: home, SHELL: '/bin/sh', TMPDIR: temp,
      PATH: `${helperBin}:${DEFAULT_PATH}`,
      XDG_CACHE_HOME: join(directory, 'cache'), XDG_DATA_HOME: join(directory, 'data'),
      XDG_CONFIG_HOME: join(directory, 'config'), XDG_STATE_HOME: join(directory, 'state'),
      HERMES_TELEMETRY_DISABLE: '1', DO_NOT_TRACK: '1', GIT_CONFIG_NOSYSTEM: '1', GIT_TERMINAL_PROMPT: '0',
    };
    const scoped = ['-D', `SKAZ_HERMES_INSTALL=${directory}`, '-D', `SKAZ_NATIVE_HOME=${homedir()}`, '-p', PROFILE];
    const env = { ...baseEnv, HERMES_HOME: root, HERMES_RUNTIME_DIR: tools };
    const options = { cwd: directory, env, signal };
    // xcode-select -p is read-only; avoid the vendor's global developer tools install fallback.
    progress?.('tools');
    await run('/usr/bin/sandbox-exec', [...scoped, '/usr/bin/xcode-select', '-p'], options);
    progress?.('download');
    const download = AbortSignal.timeout(DOWNLOAD_LIMIT * 1000);
    const scriptBytes = await verifiedScript(AbortSignal.any([signal, download])).catch((error: unknown) => {
      if (download.aborted && !signal.aborted) {throw new HermesInstallTimeout(DOWNLOAD_LIMIT);}
      throw error;
    });
    await writeFile(installer, scriptBytes, { mode: 0o600, flag: 'wx' });
    for (const stage of ['repository', 'venv', 'python-deps'] as const) {
      progress?.(stage);
      await run('/usr/bin/sandbox-exec', [...scoped, '/bin/bash', installer, '--channel', 'main', '--commit', COMMIT,
        '--dir', source, '--hermes-home', root, '--non-interactive', '--skip-browser', '--skip-computer-use', '--stage', stage], options);
    }
    // This selects the source installer’s committed venv and does not install
    // Node products, shell hooks, desktop software or a login service.
    progress?.('verify');
    const installKey = createHash('sha256').update(source).digest('hex').slice(0, 16);
    const facts = join(root, 'installs', installKey);
    const environment = recordedEnvironment(JSON.parse(await readFile(join(facts, 'facts.json'), 'utf8')));
    if (!environment || !(await realpath(environment)).startsWith(join(facts, 'environments') + '/')) {
      throw new Error('The Hermes dependency environment is unavailable.');
    }
    const python = join(environment, 'bin', 'python');
    const executable = await realpath(python);
    if (!executable.startsWith(tools + '/') || !(await lstat(executable)).isFile()) {
      throw new Error('The verified Hermes interpreter is unavailable.');
    }
    const launch = join(directory, 'hermes');
    const script = `#!/bin/sh\nexport HERMES_RUNTIME_DIR=${shellLiteral(tools)} HERMES_INSTALL_STATE_DIR=${shellLiteral(state)}\n`
      + `exec ${shellLiteral(python)} -I -c ${shellLiteral(ENTRY)} ${shellLiteral(source)} "$@"\n`;
    await writeFile(launch, script, { mode: 0o700, flag: 'wx' });
    progress?.('acp');
    await run('/usr/bin/sandbox-exec', [...scoped.slice(0, -1), PROFILE + '\n(deny network*)', launch, 'acp', '--check'], {
      ...options, env: { ...baseEnv, HERMES_HOME: join(directory, 'check-home') },
    });
    progress?.('publish');
    const staged = join(directory, 'publish-hermes');
    await symlink(launch, staged);
    signal.throwIfAborted();
    await rename(staged, join(bin, 'hermes'));
    published = true;
  } catch (error) {
    if (deadline.aborted && !parentSignal.aborted) {throw new HermesInstallTimeout(INSTALL_LIMIT);}
    throw error;
  } finally {
    if (!published) { await rm(directory, { recursive: true, force: true }); }
  }
}
