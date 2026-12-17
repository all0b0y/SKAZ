// @vitest-environment node
import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { hasLogin } from './bb/agentLogins';
import { prepareAccountTools } from './bbAccountEnv';
import { DROPPED_ENV, copyKeys, prepareSharedAgents, sharedAgents } from './bbSharedLogins';

// A `hermes` that makes a profile as the real one does, and an `opencode` with one sign-in.
const HERMES = `#!/bin/sh
echo "$HERMES_HOME|$*" >> "$HOME/calls"
case "$*" in
  *"auth list"*) printf 'nous (1 credentials):\\n  #1  me                   oauth   id=a1 priority=0 device_code\\n';;
  *"profile create"*) mkdir -p "$HERMES_HOME/profiles/$5"
    printf 'model:\\n  default: glm-5\\n' > "$HERMES_HOME/profiles/$5/config.yaml"
    echo '# keys' > "$HERMES_HOME/profiles/$5/.env";;
esac
`;
const OPENCODE = `#!/bin/sh
echo "$OPENCODE_DB|$*" >> "$HOME/calls"
[ "$1" = --version ] && echo 2.4.5 && exit
echo '[{"id":"openai","name":"OpenAI","connections":[{"type":"credential"}]}]'
`;

let root: string;
let profile: string;
let home: string;
let bin: string;

function put(file: string, text: string, mode = 0o600) {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, text);
  chmodSync(file, mode);
}

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'shared-')));
  [profile, home, bin] = [join(root, 'SKAZ app'), join(root, 'home'), join(root, 'home', 'bin')];
  mkdirSync(join(profile, 'data'), { recursive: true, mode: 0o700 });
  put(join(bin, 'hermes'), HERMES, 0o755);
  put(join(bin, 'opencode'), OPENCODE, 0o755);
});
afterEach(() => { rmSync(root, { recursive: true, force: true }); });

const prepare = () => prepareSharedAgents(profile, bin + ':/usr/bin:/bin', home, {});

it.skipIf(process.platform === 'win32')('uses the sign-ins of the user\'s own Hermes and OpenCode', async () => {
  put(join(home, '.hermes', 'auth.json'), '{}');
  put(join(home, '.hermes', '.env'), 'OPENROUTER_API_KEY=one\nTELEGRAM_BOT_TOKEN=bot\n');
  const database = join(home, '.local', 'share', 'opencode', 'opencode.db');
  put(database, '');
  await prepare();
  const skaz = join(home, '.hermes', 'profiles', 'skaz');
  expect(sharedAgents(profile)).toEqual({
    hermes: { binary: join(bin, 'hermes'), path: skaz }, opencode: { binary: join(bin, 'opencode'), path: database } });
  expect(readFileSync(join(skaz, '.env'), 'utf8')).toBe('# keys\nOPENROUTER_API_KEY=one\n');
  expect(readFileSync(join(skaz, 'config.yaml'), 'utf8')).toContain('default: glm-5\nplatform_toolsets: {"acp":["no_mcp"]}\n');
  expect(readlinkSync(join(profile, 'data', 'agents', 'opencode', 'state', 'opencode', 'locks')))
    .toBe(join(home, '.local', 'state', 'opencode', 'locks'));

  // The next launch makes no second profile, and takes a key changed since.
  put(join(home, '.hermes', '.env'), 'OPENROUTER_API_KEY=two\n');
  await prepare();
  expect(readFileSync(join(home, 'calls'), 'utf8').match(/profile create/gu)).toHaveLength(1);
  expect(readFileSync(join(skaz, '.env'), 'utf8')).toBe('# keys\nOPENROUTER_API_KEY=two\n');

  // BB runs the user's own programs with these folders, also when SKAZ has installed a copy.
  const ours = join(profile, 'bb-provider-tools', 'bin');
  put(join(ours, 'hermes'), '#!/bin/sh\nexit 9\n', 0o755);
  const wrappers = await prepareAccountTools(profile, ours, 'acp-hermes-agent');
  const output = execFileSync(join(wrappers, 'hermes'), ['auth', 'list'], { env: { HOME: home, PATH: '/usr/bin:/bin' }, encoding: 'utf8' });
  expect(hasLogin('acp-hermes-agent', output)).toBe(true);
  expect(readFileSync(join(home, 'calls'), 'utf8')).toContain(skaz + '|auth list');
});

it.skipIf(process.platform === 'win32')('leaves an agent without sign-ins, and a profile of the user\'s, alone', async () => {
  await prepare();
  expect(sharedAgents(profile)).toEqual({});
  expect(existsSync(join(home, '.hermes'))).toBe(false);

  const theirs = join(home, '.hermes', 'profiles', 'skaz');
  put(join(theirs, 'config.yaml'), 'model: {}\n');
  put(join(home, '.hermes', 'auth.json'), '{}');
  await prepare();
  expect(sharedAgents(profile).hermes?.path).toMatch(/profiles\/skaz-[0-9a-f]{8}$/u);
  expect(readFileSync(join(theirs, 'config.yaml'), 'utf8')).toBe('model: {}\n');
});

it('tells a signed-in agent from one that is only installed', () => {
  expect(hasLogin('acp-hermes-agent', 'nous: Free tier\n')).toBe(false);
  expect(hasLogin('acp-opencode', '[]')).toBe(false);
  expect(hasLogin('acp-opencode', '[{"id":"openai","connections":[{"type":"credential"}]}]')).toBe(true);
});

it('mirrors the main Hermes keys and keeps out the keys that SKAZ removed', async () => {
  const [main, own] = [join(root, 'main'), join(root, 'own')];
  put(join(main, '.env'), 'OPENROUTER_API_KEY=sk-or-new\nOPENAI_API_KEY=sk-old\nOPENAI_BASE_URL=https://proxy\nTELEGRAM_BOT_TOKEN=bot\n');
  put(join(own, '.env'), '# keys\nOPENROUTER_API_KEY=sk-or-old\nDEEPSEEK_API_KEY=removed-in-main\n');
  put(join(own, DROPPED_ENV), '["OPENAI_API_KEY"]');
  await copyKeys(main, own);
  expect(readFileSync(join(own, '.env'), 'utf8')).toBe('# keys\nOPENROUTER_API_KEY=sk-or-new\n');
});
