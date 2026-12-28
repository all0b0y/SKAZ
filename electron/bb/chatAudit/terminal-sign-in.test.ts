// @vitest-environment node
// Вход через Terminal: Cancel в SKAZ останавливает и команду, которую открыл Terminal.
import type { execFile as execFileType, spawn as spawnType } from 'node:child_process';
import { spawn } from 'node:child_process';
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';

const folders = vi.hoisted(() => ({ home: '' }));
vi.mock('node:child_process', async original => {
  const real = await original<{ execFile: typeof execFileType; spawn: typeof spawnType }>();
  const { promisify } = await import('node:util');
  const plain = promisify(real.execFile);
  // Вместо Terminal сценарий открывает обычная оболочка, отдельным процессом.
  const execFile = Object.assign(real.execFile.bind(real), {
    [promisify.custom]: async (file: string, args: Array<string>, options: any) => {
      if (file !== '/usr/bin/open') { return plain(file, args, options); }
      real.spawn('/bin/sh', [args.at(-1) ?? ''], { detached: true, stdio: 'ignore' }).unref();
      return { stdout: '', stderr: '' };
    },
  });
  return { ...real, execFile, default: { ...real, execFile } };
});
vi.mock('../../shellPath', () => ({ agentSearchPath: async () => '/usr/bin:/bin' }));
vi.mock('../../bbRuntime', () => ({ bbProviderToolsPath: (profile: string) => join(profile, 'bin') }));
vi.mock('../../bbSharedLogins', () => ({ sharedAgents: () => ({}) }));
vi.mock('../../bbAccountEnv', () => ({ providerLoginEnv: () => ({ CODEX_HOME: folders.home }) }));

import { signInProcess } from '../signInProcess';

const left: Array<number> = [];
const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };
afterEach(async () => {
  for (const pid of left.splice(0)) { if (alive(pid)) { process.kill(pid, 'SIGKILL'); } }
  await rm(folders.home, { recursive: true, force: true });
});

async function signIn(body: string) {
  const root = await mkdtemp(join(tmpdir(), "skaz sign 'in-"));
  folders.home = root;
  await mkdir(join(root, 'bin'));
  await writeFile(join(root, 'bin', 'codex'), `#!/bin/sh\necho $$ > '${root.replaceAll("'", String.raw`'\''`)}/pid'\n${body}\n`);
  await chmod(join(root, 'bin', 'codex'), 0o700);
  const stop = new AbortController();
  const finish = vi.fn();
  const running = signInProcess({ id: 'codex', account: 'chatgpt', signal: stop.signal, manual: true,
    receive: () => undefined, finish }, root, join(root, 'work')).catch(() => undefined);
  const pid = async () => Number(await readFile(join(root, 'pid'), 'utf8').catch(() => ''));
  await vi.waitFor(async () => expect(await pid()).toBeGreaterThan(0), 5000);
  left.push(await pid());
  return { stop, finish, running, pid: await pid() };
}

it.skipIf(process.platform !== 'darwin')('stops the sign-in command in Terminal when the person presses Cancel', async () => {
  const { stop, finish, running, pid } = await signIn('exec sleep 60');
  expect(alive(pid)).toBe(true);
  stop.abort();
  await running;
  await vi.waitFor(() => expect(alive(pid)).toBe(false), 4000);
  expect(finish).not.toHaveBeenCalledWith(true);
}, 15_000);

it.skipIf(process.platform !== 'darwin')('leaves other programs alone when it stops the sign-in command', async () => {
  const neighbour = spawn('/bin/sleep', ['60'], { stdio: 'ignore' });
  left.push(neighbour.pid ?? 0);
  const { stop, running, pid } = await signIn('exec sleep 60');
  stop.abort();
  await running;
  await vi.waitFor(() => expect(alive(pid)).toBe(false), 4000);
  expect(alive(neighbour.pid ?? 0)).toBe(true);
}, 15_000);
