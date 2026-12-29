// @vitest-environment node
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { prepareAccountTools } from '../bbAccountEnv';
import { allowSystemProgram } from './installedCli';
import { keepUsedPrograms } from './usedPrograms';

let root: string;
let profile: string;
let bin: string;
function put(path: string, text = '', mode = 0o600) {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  writeFileSync(path, text, { mode });
  return path;
}
const program = (name: string, folder = bin) => put(join(folder, name), '#!/bin/sh\necho "' + name + '"\n', 0o700);
const allowed = () => join(profile, 'data', 'agents', 'installed-cli');
const grant = (name: string) => readFileSync(join(allowed(), name), 'utf8');
const search = () => Promise.resolve(bin);
const record = (value: unknown) => put(join(profile, 'data', 'agents', 'shared-logins.json'), JSON.stringify(value));

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'skaz-used-programs-')));
  profile = join(root, 'profile');
  bin = join(root, 'bin');
  mkdirSync(join(profile, 'data', 'agents'), { recursive: true, mode: 0o700 });
  mkdirSync(bin);
});
afterEach(() => { rmSync(root, { recursive: true, force: true }); });

// The upgraded profile of 0.4.2: programs found by themselves, no permission files.
describe.skipIf(process.platform === 'win32')('programs an earlier SKAZ already ran in this profile', () => {
  it('stay allowed after the update, by their exact paths', async () => {
    const hermes = program('hermes', join(root, 'hermes'));
    const opencode = program('opencode', join(root, 'opencode'));
    const codex = program('codex');
    for (const name of ['hermes', 'opencode']) { program(name); }
    record({ hermes: { binary: hermes, path: join(root, 'elsewhere') }, opencode: { binary: opencode, path: join(root, 'other.db') } });
    put(join(profile, 'data', 'codex', 'account', 'profile', 'auth.json'));
    await keepUsedPrograms(profile, search);
    expect(readdirSync(allowed()).sort()).toEqual(['codex', 'hermes', 'opencode']);
    expect([grant('hermes'), grant('opencode'), grant('codex')]).toEqual([hermes, opencode, codex]);
    expect(statSync(allowed()).mode & 0o777).toBe(0o700);
    expect(statSync(join(allowed(), 'hermes')).mode & 0o777).toBe(0o600);
    // The folders of the user's own programs are neither opened nor made.
    expect(existsSync(join(root, 'elsewhere'))).toBe(false);
    const wrappers = await prepareAccountTools(profile, bin);
    expect(spawnSync(join(wrappers, 'hermes'), ['--version'], { encoding: 'utf8' }).stdout).toBe('hermes\n');
  });

  it.each([
    ['hermes', join('agents', 'hermes-home', 'auth.json')],
    ['opencode', join('agents', 'opencode', 'accounts.json')],
    ['codex', join('codex', 'account', 'key-profile', 'auth.json')],
  ])('%s is known by its own folder in the profile', async (name, file) => {
    for (const each of ['codex', 'hermes', 'opencode']) { program(each); }
    put(join(profile, 'data', file));
    await keepUsedPrograms(profile, search);
    expect(readdirSync(allowed())).toEqual([name]);
    expect(grant(name)).toBe(join(bin, name));
  });

  it('are looked for again when the recorded one is gone or is not a program path', async () => {
    const hermes = program('hermes');
    program('opencode');
    record({ hermes: { binary: join(root, 'gone', 'hermes') }, opencode: { binary: 'opencode' } });
    await keepUsedPrograms(profile, search);
    expect(grant('hermes')).toBe(hermes);
    expect(grant('opencode')).toBe(join(bin, 'opencode'));
  });

  it('never include another program named in the record', async () => {
    const shell = program('sh', join(root, 'x'));
    record({ hermes: { binary: shell }, opencode: { binary: join(root, 'x', 'a\nopencode') } });
    await keepUsedPrograms(profile, search);
    expect(readdirSync(allowed())).toEqual([]);
  });

  it('are not needed when the profile has its own installation', async () => {
    program('hermes');
    program('hermes', join(profile, 'bb-provider-tools', 'bin'));
    put(join(profile, 'data', 'agents', 'hermes-home', 'auth.json'));
    await keepUsedPrograms(profile, search);
    expect(readdirSync(allowed())).toEqual([]);
  });
});

describe.skipIf(process.platform === 'win32')('a program is never allowed by itself', () => {
  it('in a new profile, now or later, and the shell is not asked', async () => {
    for (const each of ['codex', 'hermes', 'opencode']) { program(each); }
    const path = vi.fn(search);
    await keepUsedPrograms(profile, path);
    expect(path).not.toHaveBeenCalled();
    expect(readdirSync(allowed())).toEqual([]);
    put(join(profile, 'data', 'agents', 'hermes-home', 'auth.json'));
    await keepUsedPrograms(profile, path);
    expect(readdirSync(allowed())).toEqual([]);
  });

  it('after the user stopped using it', async () => {
    program('hermes');
    put(join(profile, 'data', 'agents', 'hermes-home', 'auth.json'));
    await keepUsedPrograms(profile, search);
    await prepareAccountTools(profile, bin);
    await allowSystemProgram(profile, 'acp-hermes-agent', false);
    await keepUsedPrograms(profile, search);
    expect(readdirSync(allowed())).toEqual([]);
  });

  it('twice at once, and a profile that points elsewhere stays closed without stopping the start', async () => {
    program('hermes');
    put(join(profile, 'data', 'agents', 'hermes-home', 'auth.json'));
    await Promise.all([keepUsedPrograms(profile, search), keepUsedPrograms(profile, search)]);
    expect(readdirSync(join(profile, 'data', 'agents')).sort()).toEqual(['hermes-home', 'installed-cli']);
    const other = join(root, 'second');
    const outside = join(root, 'outside');
    put(join(outside, 'agents', 'hermes-home', 'auth.json'));
    mkdirSync(other);
    symlinkSync(outside, join(other, 'data'));
    await keepUsedPrograms(other, search);
    expect(existsSync(join(outside, 'agents', 'installed-cli'))).toBe(false);
  });
});
