import { execFile } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify, stripVTControlCharacters } from 'node:util';
import { providerLoginEnv } from '../bbAccountEnv';
import { agentSearchPath } from '../shellPath';
import { record } from './capabilityValues';

const run = promisify(execFile);
// Each cold answer spawns the agent's own CLI, so repeated status reads reuse a minute-old one.
const FRESH_MS = 60_000;
// The first answer may wait this long. A slower one is ready for the next status request.
const WAIT_MS = 6000;

export type AcpAgent = 'acp-hermes-agent' | 'acp-opencode';

// BB calls these two agents ready when they are installed. Only their own list tells whether a
// model provider is connected. The lists hold names and types, never a key.
export function hasLogin(id: AcpAgent, output: string) {
  if (id === 'acp-hermes-agent') {
    return stripVTControlCharacters(output).split(/\r?\n/u)
      .some(line => /^ {2}#\d+ .+ id=\S+ priority=-?\d+/u.test(line) && !line.includes('auth failed'));
  }
  const rows: unknown = JSON.parse(output);
  return Array.isArray(rows) && rows.some((row: unknown) => {
    const connections = record(row)?.connections;
    return Array.isArray(connections) && connections.length > 0;
  });
}

export function createAgentLogins(profile: string) {
  const known = new Map<AcpAgent, { at: number; value?: boolean; pending?: Promise<boolean | undefined> }>();

  // Keys and local models added in SKAZ's own settings. A model server of the user's own needs no
  // sign-in: Hermes keeps its address in its settings.
  async function added(id: AcpAgent) {
    if (id === 'acp-hermes-agent') {
      const settings = await readFile(join(providerLoginEnv(profile, id).HERMES_HOME ?? '', 'config.yaml'), 'utf8').catch(() => '');
      if (/^model:[ \t]*\r?\n(?:[ \t]+.*\r?\n)*?[ \t]+base_url:[ \t]*['"]?http/mu.test(settings)) { return true; }
    }
    const file = id === 'acp-hermes-agent' ? join('hermes-policy', 'accounts.json') : join('opencode', 'accounts.json');
    try {
      const data = record(JSON.parse(await readFile(join(profile, 'data', 'agents', file), 'utf8')));
      return id === 'acp-hermes-agent' ? !!record(data?.model)?.provider : Object.keys(record(data?.provider) ?? {}).length > 0;
    } catch { return false; }
  }

  async function ask(id: AcpAgent) {
    const [name, ...args] = id === 'acp-hermes-agent' ? ['hermes', 'auth', 'list']
      : ['opencode', 'auth', 'list', '--format', 'json', '--standalone'];
    if (process.platform === 'win32') {
      const env: NodeJS.ProcessEnv = { PATH: await agentSearchPath() };
      for (const key of ['HOME', 'USER', 'LOGNAME', 'SHELL', 'LANG', 'TMPDIR',
        'SystemRoot', 'WINDIR', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'COMSPEC', 'PATHEXT', 'TEMP', 'TMP']) {
        if (process.env[key]) { env[key] = process.env[key]; }
      }
      const wrapper = join(profile, 'bb-provider-tools', 'accounts', `${name ?? ''}.cmd`);
      const comspec = process.env.ComSpec || 'cmd.exe';
      const { stdout } = await run(comspec, ['/d', '/s', '/c', wrapper, ...args],
        { cwd: profile, env, timeout: 20_000, maxBuffer: 1024 * 1024, windowsHide: true });
      return hasLogin(id, stdout);
    }
    const env: NodeJS.ProcessEnv = { PATH: await agentSearchPath() };
    for (const key of ['HOME', 'USER', 'LOGNAME', 'SHELL', 'LANG', 'TMPDIR']) { env[key] = process.env[key]; }
    const { stdout } = await run(join(profile, 'bb-provider-tools', 'accounts', name ?? ''), args,
      { cwd: profile, env, timeout: 20_000, maxBuffer: 1024 * 1024 });
    return hasLogin(id, stdout);
  }

  async function check(id: AcpAgent): Promise<boolean | undefined> {
    if (await added(id)) { return true; }
    const last = known.get(id);
    if (last?.value !== undefined && Date.now() - last.at < FRESH_MS) { return last.value; }
    const pending = last?.pending ?? ask(id).catch(() => undefined);
    if (!last?.pending) {
      const started = { at: Date.now(), value: last?.value, pending };
      known.set(id, started);
      void pending.then(value => { if (known.get(id) === started) { known.set(id, { at: Date.now(), value }); } });
    }
    // Show a known sign-in at once and confirm it in the background.
    return last?.value ? true : Promise.race([pending, delay(WAIT_MS, undefined, { ref: false })]);
  }

  return { check, forget: (id: AcpAgent) => { known.delete(id); } };
}
