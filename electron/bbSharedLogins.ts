import { createHash, randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { constants } from 'node:fs';
import { access, appendFile, lstat, mkdir, readFile, readlink, rename, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { delimiter, isAbsolute, join, sep } from 'node:path';
import { promisify } from 'node:util';
import { record } from './bb/capabilityValues';
import { privateBbText } from './bbRuntimePolicy';

const run = promisify(execFile);

// SKAZ uses the sign-ins of the user's own Hermes and OpenCode when they have some. The programs
// keep and refresh those sign-ins themselves.
// Hermes: a profile of SKAZ's own inside ~/.hermes. It reads the main profile's logins, and has its
//   own chats, memory and settings.
// OpenCode: the user's database (OPENCODE_DB), which holds both logins and chats. Settings, the
//   service and its port stay in SKAZ's folder.
// `path` is that profile folder or that database. The backend reads the same file (shared_logins.py).
export interface SharedAgent { binary: string; path: string }
export interface SharedAgents { hermes?: SharedAgent; opencode?: SharedAgent }

const recordFile = (profile: string) => join(profile, 'data', 'agents', 'shared-logins.json');
const OWNER = 'skaz-profile.json';

function entry(value: unknown): SharedAgent | undefined {
  const row = record(value);
  return typeof row?.binary === 'string' && isAbsolute(row.binary) && typeof row.path === 'string' && isAbsolute(row.path)
    ? { binary: row.binary, path: row.path } : undefined;
}

export function sharedAgents(profile: string): SharedAgents {
  try {
    const text = privateBbText(recordFile(profile));
    const rows = text ? record(JSON.parse(text)) : undefined;
    return { hermes: entry(rows?.hermes), opencode: entry(rows?.opencode) };
  } catch { return {}; }
}

async function replaceFile(file: string, text: string) {
  const temporary = file + '.' + randomUUID();
  await writeFile(temporary, text, { mode: 0o600, flag: 'wx' });
  await rename(temporary, file);
}

async function isFile(path: string) {
  try { return (await stat(path)).isFile(); } catch { return false; }
}

// The user's own program, never the copy SKAZ installed: another version could change their data.
async function ownProgram(profile: string, name: string, searchPath: string) {
  const win32 = process.platform === 'win32';
  const ours = join(profile, 'bb-provider-tools') + sep;
  const candidates = win32
    ? [`${name}.exe`, `${name}.cmd`, ...(name === 'opencode' ? ['opencode-cli.exe'] : []), name]
    : [name];
  for (const dir of searchPath.split(delimiter)) {
    if (!isAbsolute(dir)) { continue; }
    for (const candidate of candidates) {
      const file = join(dir, candidate);
      if (win32 ? file.toLowerCase().startsWith(ours.toLowerCase()) : file.startsWith(ours)) { continue; }
      try {
        if (!win32) { await access(file, constants.X_OK); }
        if ((await stat(file)).isFile()) { return file; }
      } catch { continue; }
    }
  }
  return undefined;
}

interface Search { profile: string; home: string; searchPath: string; environment: NodeJS.ProcessEnv }

function command(search: Search, binary: string, args: Array<string>, extra: NodeJS.ProcessEnv, timeout: number) {
  const win32 = process.platform === 'win32';
  const env: NodeJS.ProcessEnv = { HOME: search.home, PATH: search.searchPath, ...extra };
  const keys = win32
    ? ['USER', 'LOGNAME', 'SHELL', 'LANG', 'TMPDIR', 'SystemRoot', 'WINDIR', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'COMSPEC', 'PATHEXT', 'TEMP', 'TMP']
    : ['USER', 'LOGNAME', 'SHELL', 'LANG', 'TMPDIR'];
  for (const name of keys) { if (search.environment[name]) { env[name] = search.environment[name]; } }
  if (win32 && binary.toLowerCase().endsWith('.cmd')) {
    return run(search.environment.ComSpec || search.environment.COMSPEC || 'cmd.exe',
      ['/d', '/s', '/c', binary, ...args], { cwd: search.profile, env, timeout, maxBuffer: 1024 * 1024, windowsHide: true });
  }
  return run(binary, args, { cwd: search.profile, env, timeout, maxBuffer: 1024 * 1024, ...(win32 && { windowsHide: true }) });
}

async function owns(path: string, profile: string) {
  try { return record(JSON.parse(await readFile(join(path, OWNER), 'utf8')))?.profile === profile; } catch { return false; }
}

/** Hermes compacts by itself from half of a large window on. SKAZ does it at 80%, between answers. */
export const HERMES_COMPRESSION = { threshold: 0.8 };

// The managed policy already limits the tools. Repeat the limits in the profile: a gateway of the
// user's own that serves every profile does not read SKAZ's policy folder.
async function limitTools(path: string) {
  const file = join(path, 'config.yaml');
  const text = await readFile(file, 'utf8').catch(() => '');
  const limits = {
    platform_toolsets: { acp: ['no_mcp'] },
    agent: { coding_context: 'off', disabled_toolsets: ['web', 'search', 'browser', 'x_search', 'youtube'] },
    compression: HERMES_COMPRESSION,
  };
  const lines = Object.entries(limits).filter(([key]) => !new RegExp('^' + key + ':', 'mu').test(text))
    .map(([key, value]) => key + ': ' + JSON.stringify(value) + '\n');
  await appendFile(file, (text && !text.endsWith('\n') ? '\n' : '') + lines.join(''), { mode: 0o600 });
}

// Hermes shares its logins with every profile, but not the keys in its .env file: it copies those
// once, when the profile is made. SKAZ's profile mirrors them at every start, so a key added,
// changed or removed in the main Hermes is the same in SKAZ. Only model providers are listed here:
// with a copied bot token, two profiles would fight over one bot.
const PROVIDERS = ['OPENROUTER', 'OPENAI', 'ANTHROPIC', 'GEMINI', 'GOOGLE', 'LM', 'GLM', 'ZAI', 'Z_AI', 'KIMI', 'KIMI_CODING',
  'KIMI_CN', 'STEPFUN', 'ARCEEAI', 'ARCEE', 'GMI', 'ACTUAL', 'MINIMAX', 'MINIMAX_CN', 'DASHSCOPE', 'ALIBABA_CODING_PLAN',
  'DEEPSEEK', 'XAI', 'NVIDIA', 'AI_GATEWAY', 'OPENCODE_ZEN', 'OPENCODE_GO', 'KILOCODE', 'HF', 'XIAOMI', 'TOKENHUB',
  'TOKENPLAN', 'OLLAMA', 'AZURE_FOUNDRY'];
const PROVIDER_LINE = new RegExp(String.raw`^\s*(?:export\s+)?((?:` + PROVIDERS.join('|')
  + String.raw`)_(?:API_KEY|BASE_URL)|ANTHROPIC_TOKEN|CLAUDE_CODE_OAUTH_TOKEN|HF_TOKEN)\s*=\s*[^\s#]`, 'u');

const providerName = (line: string) => PROVIDER_LINE.exec(line)?.[1];

// Keys that SKAZ removed from its profile: a key saved in SKAZ replaced them, or the user removed
// them in SKAZ. The backend writes this list (hermes_delivery.py). Their address goes with them.
export const DROPPED_ENV = 'skaz-dropped-env.json';

async function droppedKeys(path: string): Promise<Set<string>> {
  const saved: unknown = JSON.parse(await readFile(join(path, DROPPED_ENV), 'utf8').catch(() => '[]'));
  const names = Array.isArray(saved) ? saved.filter((name): name is string => typeof name === 'string') : [];
  return new Set(names.flatMap((name) => [name, name.replace(/_API_KEY$/u, '_BASE_URL')]));
}

const readLines = async (source: string) => (await readFile(source, 'utf8').catch(() => '')).split(/\r?\n/u);

export async function copyKeys(root: string, path: string) {
  const file = join(path, '.env');
  const [main, own] = [await readLines(join(root, '.env')), await readLines(file)];
  const dropped = await droppedKeys(path).catch(() => new Set<string>());
  const wanted = new Map(main.flatMap((line) => {
    const name = providerName(line);
    return name && !dropped.has(name) ? [[name, line] as const] : [];
  }));
  const kept = own.filter((line) => !providerName(line));
  while (kept.at(-1) === '') { kept.pop(); }
  const text = [...kept, ...wanted.values(), ''].join('\n');
  if (text !== own.join('\n')) { await replaceFile(file, text); }
}

async function shareHermes(search: Search, before: SharedAgent | undefined): Promise<SharedAgent | undefined> {
  const binary = await ownProgram(search.profile, 'hermes', search.searchPath);
  if (!binary) { return undefined; }
  const root = join(search.home, '.hermes');
  if (before && await owns(before.path, search.profile)) {
    await copyKeys(root, before.path);
    return { binary, path: before.path };
  }
  const env = { HERMES_HOME: root };
  const model = await readFile(join(root, 'config.yaml'), 'utf8').catch(() => '');
  if (!/^model:/mu.test(model)) {
    if (!await isFile(join(root, 'auth.json')) && !await isFile(join(root, '.env'))) { return undefined; }
    const { stdout } = await command(search, binary, ['-p', 'default', 'auth', 'list'], env, 20_000);
    if (!/^ {2}#\d+ /mu.test(stdout)) { return undefined; }
  }
  // Two SKAZ data folders (a test build beside the installed app) must not share one Hermes profile.
  for (const name of ['skaz', 'skaz-' + createHash('sha256').update(search.profile).digest('hex').slice(0, 8)]) {
    const path = join(root, 'profiles', name);
    if (await owns(path, search.profile)) { await copyKeys(root, path); return { binary, path }; }
    if (await lstat(path).then(() => true, () => false)) { continue; }
    // Hermes copies the model and provider keys, leaves out bot tokens, and keeps logins shared.
    await command(search, binary, ['-p', 'default', 'profile', 'create', name, '--no-skills', '--no-alias',
      '--description', 'Used by the SKAZ app'], env, 60_000);
    if (!(await lstat(path)).isDirectory()) { return undefined; }
    await limitTools(path);
    await copyKeys(root, path);
    await writeFile(join(path, OWNER), JSON.stringify({ profile: search.profile }) + '\n', { mode: 0o600 });
    return { binary, path };
  }
  return undefined;
}

// OpenCode refreshes a login under a lock in its state folder. Both programs must use the same lock,
// or each could spend the other's one-time refresh token.
async function shareLocks(profile: string, state: string) {
  const target = join(state, 'opencode', 'locks');
  const link = join(profile, 'data', 'agents', 'opencode', 'state', 'opencode', 'locks');
  await mkdir(target, { recursive: true, mode: 0o700 });
  await mkdir(join(link, '..'), { recursive: true, mode: 0o700 });
  if (await readlink(link).catch(() => undefined) === target) { return; }
  await rm(link, { recursive: true, force: true });
  if (process.platform === 'win32') { await symlink(target, link, 'junction'); }
  else { await symlink(target, link); }
}

function connected(text: string) {
  const rows: unknown = JSON.parse(text);
  return Array.isArray(rows) && rows.some((row: unknown) => {
    const connections = record(row)?.connections;
    return Array.isArray(connections) && connections.some((item: unknown) => record(item)?.type === 'credential');
  });
}

async function shareOpenCode(search: Search, before: SharedAgent | undefined): Promise<SharedAgent | undefined> {
  const { environment, home } = search;
  const data = environment.XDG_DATA_HOME || join(home, '.local', 'share');
  const state = environment.XDG_STATE_HOME || join(home, '.local', 'state');
  const path = join(data, 'opencode', 'opencode.db');
  const binary = await ownProgram(search.profile, 'opencode', search.searchPath);
  if (!binary || !isAbsolute(path) || !await isFile(path)) { return undefined; }
  const folders = { XDG_DATA_HOME: data, XDG_STATE_HOME: state,
    XDG_CONFIG_HOME: environment.XDG_CONFIG_HOME, XDG_CACHE_HOME: environment.XDG_CACHE_HOME };
  if (before?.path !== path || before.binary !== binary) {
    // Version 1 keeps logins in another file and would not read them from this database.
    const version = await command(search, binary, ['--version'], folders, 10_000);
    if (Number(/\bv?(\d+)\.\d+\.\d+/u.exec(version.stdout)?.[1] ?? 0) < 2) { return undefined; }
    const { stdout } = await command(search, binary, ['auth', 'list', '--format', 'json', '--standalone'],
      { ...folders, OPENCODE_DISABLE_PROJECT_CONFIG: '1' }, 20_000);
    if (!connected(stdout)) { return undefined; }
  }
  await shareLocks(search.profile, state);
  return { binary, path };
}

const attemptShared = (name: string, work: Promise<SharedAgent | undefined>) => work.catch(() => {
  process.stderr.write('[bb] Could not use the ' + name + ' sign-ins of this computer.\n');
  return undefined;
});

// Runs before BB starts. Any failure leaves the agent on SKAZ's own folder, with its own sign-in.
export async function prepareSharedAgents(profile: string, searchPath: string, home: string,
  environment: NodeJS.ProcessEnv = process.env): Promise<SharedAgents> {
  const before = sharedAgents(profile);
  const search = { profile, home, searchPath, environment };
  const [hermes, opencode] = await Promise.all([
    attemptShared('Hermes', shareHermes(search, before.hermes)),
    attemptShared('OpenCode', shareOpenCode(search, before.opencode)),
  ]);
  const shared = { hermes, opencode };
  if (JSON.stringify(shared) !== JSON.stringify(before)) {
    const file = recordFile(profile);
    await mkdir(join(file, '..'), { recursive: true, mode: 0o700 });
    await replaceFile(file, JSON.stringify(shared) + '\n');
  }
  return shared;
}
