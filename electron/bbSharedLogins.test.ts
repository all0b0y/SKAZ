// @vitest-environment node
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { allowSystemProgram } from './bb/installedCli';
import { hasLogin } from './bb/agentLogins';
import { prepareAccountTools, providerLoginEnv } from './bbAccountEnv';

let root: string;
function put(path: string, text: string, mode = 0o600) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text, {mode});
}
beforeEach(() => {root = mkdtempSync(join(tmpdir(), 'skaz-isolated-agents-'));});
afterEach(() => {rmSync(root, {recursive:true, force:true});});

it.each(['default','dev','test'])('ignores prior sharing in %s without touching the referenced folders', profileName => {
  const profile = join(root, profileName);
  const agents = join(profile, 'data', 'agents');
  const other = join(root, 'other');
  const marker = join(agents, 'shared-logins.json');
  const contents = JSON.stringify({
    hermes:{binary:join(other,'hermes'),path:join(other,'profile')},
    opencode:{binary:join(other,'opencode'),path:join(other,'opencode.db')},
  });
  put(marker,contents);
  for (let launch = 0; launch < 2; launch++) {
    expect(providerLoginEnv(profile,'acp-hermes-agent').HERMES_HOME).toBe(join(agents,'hermes-home'));
    const env = providerLoginEnv(profile,'acp-opencode');
    expect(env.OPENCODE_DB).toBeUndefined();
    expect(env.XDG_DATA_HOME).toBe(join(agents,'opencode','data'));
  }
  expect(readFileSync(marker,'utf8')).toBe(contents);
  expect(existsSync(other)).toBe(false);
});

it.skipIf(process.platform === 'win32')('keeps installed binaries but ignores an old shared database and lock symlink', async () => {
  const bin = join(root, 'bin');
  put(join(bin, 'hermes'), '#!/bin/sh\nprintf "%s" "$HERMES_HOME"\n', 0o700);
  put(join(bin, 'opencode'), `#!/bin/sh
if [ "$1 $2 $3" = "service set port" ]; then
  printf '{"port":%s}' "$4" > "$XDG_CONFIG_HOME/opencode/service.json"
  exit 0
fi
printf "%s|%s" "$OPENCODE_DB" "$XDG_STATE_HOME"
`, 0o700);
  const profile = join(root, 'SKAZ app');
  const agents = join(profile, 'data', 'agents');
  const locks = join(agents, 'opencode', 'state', 'opencode', 'locks');
  const old = join(root, 'old-locks');
  mkdirSync(dirname(locks),{recursive:true});
  symlinkSync(old, locks);
  put(join(agents,'shared-logins.json'), JSON.stringify({
    hermes:{binary:join(root,'missing','hermes'),path:join(root,'old-hermes')},
    opencode:{binary:join(root,'missing','opencode'),path:join(root,'old.db')},
  }));
  const disabled = await prepareAccountTools(profile,bin);
  for (const name of ['hermes','opencode']) {
    expect(() => execFileSync(join(disabled,name),['acp'])).toThrow();
  }
  expect(existsSync(join(agents,'opencode','bb-config'))).toBe(false);
  await allowSystemProgram(profile,'acp-hermes-agent',true);
  await allowSystemProgram(profile,'acp-opencode',true);
  for (let launch = 0; launch < 2; launch++) {
    const tools = await prepareAccountTools(profile, bin);
    const run = (name:string) => execFileSync(join(tools,name),['acp'],{
      env:{PATH:bin,OPENCODE_DB:join(root,'unrelated.db')},encoding:'utf8',
    });
    expect(run('hermes')).toBe(join(agents,'hermes-home'));
    expect(run('opencode')).toBe('|' + join(agents,'opencode','state-private'));
  }
  expect(readlinkSync(locks)).toBe(old);
  expect(existsSync(old)).toBe(false);
});

it('tells a signed-in agent from one that is only installed', () => {
  expect(hasLogin('acp-hermes-agent', 'nous: Free tier\n')).toBe(false);
  expect(hasLogin('acp-opencode', '[]')).toBe(false);
  expect(hasLogin('acp-opencode', '[{"id":"openai","connections":[{"type":"credential"}]}]')).toBe(true);
});
