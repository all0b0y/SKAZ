// @vitest-environment node
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { agentAccounts, prepareAccountTools, providerLoginEnv, stopOpenCodeService } from './bbAccountEnv';

const serviceCli = `#!/bin/sh
if [ "$1 $2 $3" = "service set port" ]; then
  printf '{"port":%s}' "$4" > "$XDG_CONFIG_HOME/opencode/service.json"
  exit 0
fi
if [ "$1 $2" = "service stop" ]; then
  touch "$HOME/stopped"
  exit 0
fi
`;

const noShell = ['-c', 'features.shell_tool=false', '-c', 'features.unified_exec=false'];
let root = '';
afterEach(() => { if (root) {rmSync(root, { force:true, recursive:true });} });

it.skipIf(process.platform === 'win32')('keeps the Codex version probe and command in the same private home', async () => {
  root = mkdtempSync(join(tmpdir(), 'skaz-cli-probe-'));
  const bin = join(root,'bb-provider-tools','bin');
  const probe = join(root,'probe');
  mkdirSync(bin,{recursive:true});
  writeFileSync(join(bin,'codex'),'#!/bin/sh\nif [ "$1" = --version ]; then exec > "'+probe+'"; fi\n'
    + 'printf "%s|%s" "$HOME" "$CODEX_HOME"',{mode:0o700});
  const wrappers=await prepareAccountTools(root,bin);
  const account=join(root,'data','codex','account');
  const expected=join(account,'home')+'|'+join(account,'profile');
  expect(readFileSync(probe,'utf8')).toBe(expected);
  expect(execFileSync(join(wrappers,'codex'),['login'],{env:{HOME:root},encoding:'utf8'})).toBe(expected);
});

it.skipIf(process.platform === 'win32')('refuses redirected provider directory trees before creating any agent files', async () => {
  root = mkdtempSync(join(tmpdir(), 'skaz-private-path-'));
  const other=join(root,'other');
  mkdirSync(other);
  symlinkSync(other,join(root,'bb-provider-tools'));
  symlinkSync(other,join(root,'data'));
  await expect(prepareAccountTools(root,root)).rejects.toThrow();
  await expect(agentAccounts(root)).rejects.toThrow();
  expect(existsSync(join(other,'accounts'))).toBe(false);
  expect(existsSync(join(other,'codex'))).toBe(false);
});

it('recognises an account replacement in place and ignores an unchanged provider refresh',async () => {
  root = mkdtempSync(join(tmpdir(), 'skaz-account-revision-'));
  const initial = await agentAccounts(root);
  const directory = join(root,'data','codex','account','key-profile');
  const version = join(root,'data','agents','accounts-revision');
  mkdirSync(join(root,'data','agents'));
  mkdirSync(directory);
  writeFileSync(join(directory,'auth.json'),'{}');
  const first = await agentAccounts(root);
  expect(first.codexHome).toBe(directory);
  expect(first.codexHome).not.toBe(initial.codexHome);
  writeFileSync(join(directory,'replacement'),'{}');
  renameSync(join(directory,'replacement'),join(directory,'auth.json'));
  const second = await agentAccounts(root);
  expect(second.codexHome).toBe(first.codexHome);
  expect(second.revision).not.toBe(first.revision);
  writeFileSync(version,'1'.repeat(32));
  const third = await agentAccounts(root);
  expect(third.revision).not.toBe(second.revision);
  expect(await agentAccounts(root)).toEqual(third);
  writeFileSync(version,'2'.repeat(32));
  expect((await agentAccounts(root)).revision).not.toBe(third.revision);
});

it.skipIf(process.platform === 'win32')('pins native web and shell tools off for BB without changing accounts or sign-in', async () => {
  root = mkdtempSync(join(tmpdir(), "web test's profile-"));
  const bin = join(root, 'bb-provider-tools', 'bin');
  mkdirSync(bin,{recursive:true});
  writeFileSync(join(bin, 'codex'), '#!/bin/sh\nprintf "%s\\n" "$@"', {mode:0o700});
  writeFileSync(join(bin, 'opencode'), serviceCli + 'printf "%s" "$OPENCODE_CONFIG_CONTENT"', {mode:0o700});
  const wrappers = await prepareAccountTools(root, bin);
  const run = (cmd:string, ...args:Array<string>) => execFileSync(join(wrappers,cmd),args,{env:{PATH:bin},encoding:'utf8'}).trim();
  expect(run('codex', 'login', '--device-auth')).toBe('login\n--device-auth');
  expect(run('codex', 'app-server', '-c', 'web_search="live"').split('\n')).toEqual([
    'app-server', '-c', 'web_search="live"', '-c', 'web_search="disabled"', ...noShell,
  ]);
  expect(run('codex', 'app-server').split('\n')).toEqual(['app-server', '-c', 'web_search="disabled"', ...noShell]);
  const file = providerLoginEnv(root, 'acp-opencode').OPENCODE_CONFIG;
  if (!file) {throw new Error('Missing accounts path');}
  const accounts = JSON.stringify({provider:{local:{name:'Local'}}});
  writeFileSync(file, accounts);
  expect(JSON.parse(run('opencode', 'acp')).permission).toEqual({
    websearch:'deny', webfetch:'deny', codesearch:'deny', browser:'deny', bash:'deny', shell:'deny',
  });
  expect(readFileSync(file,'utf8')).toBe(accounts);
});

it.skipIf(process.platform === 'win32').each([
  ['codex-cli 0.175.0', true], ['codex-cli 0.146.0', true], ['codex-cli 1.0.0', true],
  ['codex-cli 0.145.0', false], ['unknown', false],
])('gives %s a plan only when it knows the setting', async (version, plan) => {
  root = mkdtempSync(join(tmpdir(), 'codex-plan-'));
  const bin = join(root, 'bb-provider-tools', 'bin');
  mkdirSync(bin,{recursive:true});
  writeFileSync(join(bin, 'codex'), '#!/bin/sh\nif [ "$1" = --version ]; then echo "' + version + String.raw`"; else printf "%s\n" "$@"; fi`, {mode:0o700});
  const wrappers = await prepareAccountTools(root, bin);
  const run = (...args:Array<string>) => execFileSync(join(wrappers,'codex'),args,{env:{PATH:bin},encoding:'utf8'}).trim().split('\n');
  expect(run('app-server')).toEqual(['app-server', '-c', 'web_search="disabled"', ...noShell, ...plan ? ['-c', 'tools.update_plan.enabled=true'] : []]);
  expect(run('login')).toEqual(['login']);
});

it.skipIf(process.platform === 'win32')('keeps Hermes web tools disabled before account setup and preserves the managed routes', async () => {
  root = mkdtempSync(join(tmpdir(),'hermes-acp-'));
  const bin = join(root,'bb-provider-tools','bin');
  mkdirSync(bin,{recursive:true});
  writeFileSync(join(bin,'hermes'),'#!/bin/sh\nprintf "%s" "$HERMES_MANAGED_DIR"',{mode:0o700});
  const wrappers = await prepareAccountTools(root, bin);
  const run = () => execFileSync(join(wrappers,'hermes'),['acp'],{env:{PATH:bin},encoding:'utf8'});
  const file = join(run(),'config.yaml');
  expect(existsSync(file)).toBe(true);
  const policy = JSON.parse(readFileSync(file,'utf8'));
  expect(policy.platform_toolsets.acp).toEqual(['no_mcp']);
  expect(policy.agent.coding_context).toBe('off');
  expect(policy.agent.disabled_toolsets).toEqual(expect.arrayContaining(['web','search','browser','x_search']));
  expect(policy.compression).toEqual({threshold:0.8});
  // A policy from an earlier SKAZ gets the same limit and keeps the chosen model.
  const {compression:_added, ...older} = policy;
  writeFileSync(file,JSON.stringify({...older, model:{model:'example'}}));
  await prepareAccountTools(root, bin);
  expect(JSON.parse(readFileSync(file,'utf8'))).toEqual({...policy, model:{model:'example'}});
  const full = JSON.stringify({...policy, model:{model:'example'},fallback_providers:[]});
  writeFileSync(file,full);
  await prepareAccountTools(root, bin);
  expect(readFileSync(file,'utf8')).toEqual(full);
  writeFileSync(file,JSON.stringify({...policy, model:{model:'example'}, fallback_providers:[{provider:'older'}],fallback_model:'other'}));
  await prepareAccountTools(root,bin);
  expect(JSON.parse(readFileSync(file,'utf8'))).toEqual({...policy,model:{model:'example'},fallback_providers:[],fallback_model:null});
  rmSync(file);
  expect(() => run()).toThrow();
});

it.skipIf(process.platform === 'win32')('uses agent-specific SKAZ paths at execution time and keeps sign-in separate', async () => {
  root = mkdtempSync(join(tmpdir(), "paper's profile-"));
  const bin = join(root, 'bb-provider-tools', 'bin');
  mkdirSync(bin,{recursive:true});
  for (const cmd of ['opencode','codex','hermes']) {
    writeFileSync(join(bin,cmd), (cmd === 'opencode' ? serviceCli : '#!/bin/sh\n') + 'printf "%s" "$CODEX_HOME$HERMES_HOME$OPENCODE_CONFIG"', {mode:0o700});
  }
  const wrappers = await prepareAccountTools(root, bin);
  const run = (cmd:string, arg:string) => execFileSync(join(wrappers,cmd),[arg],{env:{PATH:bin},encoding:'utf8'});
  const chat = join(root,'data','codex','account','profile');
  expect(run('codex','login')).toBe(chat);
  expect(run('codex','app-server')).toBe(chat);
  const directory = join(root,'data','codex','account','key-profile');
  mkdirSync(directory,{recursive:true});
  writeFileSync(join(directory,'auth.json'),'{}');
  expect(run('codex','app-server')).toBe(directory);
  expect(run('codex','login')).toBe(chat);
  rmSync(join(directory,'auth.json'));
  symlinkSync(join(bin,'codex'),join(directory,'auth.json'));
  expect(run('codex','app-server')).toBe(chat);
  expect(run('hermes','acp')).toBe(providerLoginEnv(root,'acp-hermes-agent').HERMES_HOME);
  const config = run('opencode','acp');
  expect(config).toBe(providerLoginEnv(root,'acp-opencode').OPENCODE_CONFIG);
  writeFileSync(config,'{"provider":{}}');
  await prepareAccountTools(root, bin);
  expect(readFileSync(config,'utf8')).toBe('{"provider":{}}');
  rmSync(join(bin,'opencode'));
  await prepareAccountTools(root, bin);
  expect(existsSync(join(wrappers,'opencode'))).toBe(false);
});

it.skipIf(process.platform === 'win32')('reserves a private OpenCode port and replaces an occupied saved port', async () => {
  root = mkdtempSync(join(tmpdir(), 'skaz-opencode-'));
  const bin = join(root, 'bb-provider-tools', 'bin');
  mkdirSync(bin,{recursive:true});
  writeFileSync(join(bin, 'opencode'), serviceCli + '/bin/cat "$XDG_CONFIG_HOME/opencode/service.json"', { mode:0o700 });
  const wrappers = await prepareAccountTools(root, bin);
  const read = () => {
    const service: unknown = JSON.parse(execFileSync(join(wrappers, 'opencode'), ['acp'], {encoding:'utf8'}));
    if (!service || typeof service !== 'object' || !('port' in service) || typeof service.port !== 'number') {
      throw new Error('OpenCode service port missing');
    }
    return service.port;
  };
  const first = read();
  expect(first).toBeGreaterThan(1024);
  expect(first).not.toBe(49_374);
  await prepareAccountTools(root, bin);
  expect(read()).toBe(first);
  const occupied = createServer();
  await new Promise<void>((resolve, reject) => {
    occupied.once('error', reject);
    occupied.listen(first, '127.0.0.1', resolve);
  });
  try {
    const base = join(root, 'data', 'agents', 'opencode');
    const marker = join(base, 'state', 'opencode', 'service.json');
    // A stale PID may already belong to another listener on the old port.
    writeFileSync(marker, JSON.stringify({pid:process.pid, url:'http://127.0.0.1:' + first}));
    await stopOpenCodeService(root);
    expect(existsSync(join(base, 'home', 'stopped'))).toBe(false);
    await prepareAccountTools(root, bin, 'acp-opencode');
    expect(read()).not.toBe(first);
    expect(read()).not.toBe(49_374);
    expect(occupied.listening).toBe(true);
  } finally {
    occupied.close();
  }
});

it.skipIf(process.platform === 'win32')('does not configure OpenCode through a redirected profile directory', async () => {
  root = mkdtempSync(join(tmpdir(), 'skaz-opencode-'));
  const bin = join(root, 'bb-provider-tools', 'bin');
  const base = join(root, 'data', 'agents', 'opencode');
  const other = join(root, 'other');
  mkdirSync(bin,{recursive:true});
  mkdirSync(other);
  mkdirSync(base, { recursive:true });
  symlinkSync(other, join(base, 'data'));
  writeFileSync(join(bin, 'opencode'), serviceCli + 'echo started', {mode:0o700});
  const wrappers = await prepareAccountTools(root, bin);
  expect(existsSync(join(base, 'bb-config', 'opencode', 'service.json'))).toBe(false);
  expect(() => execFileSync(join(wrappers, 'opencode'), ['acp'])).toThrow();
  expect(existsSync(join(other, 'opencode'))).toBe(false);
});

it.skipIf(process.platform !== 'win32')('generates Windows opencode.cmd with intact JSON OPENCODE_CONFIG_CONTENT', async () => {
  root = mkdtempSync(join(tmpdir(), 'skaz win! & (test)-'));
  const bin = join(root, 'bb-provider-tools', 'bin');
  mkdirSync(bin,{recursive:true});
  const probe = join(bin, 'opencode.cmd');
  const scriptBody = [
    '@echo off',
    `if "%~1 %~2 %~3"=="service set port" ("${process.execPath}" -e "require('node:fs').writeFileSync(process.env.XDG_CONFIG_HOME + '/opencode/service.json', JSON.stringify({port: Number(process.argv[1])}))" "%~4" & exit /b 0)`,
    'if "%~1 %~2"=="service stop" exit /b 0',
    `"${process.execPath}" -e "process.stdout.write(process.env.OPENCODE_CONFIG_CONTENT || '')"`,
    '',
  ].join('\r\n');
  writeFileSync(probe, scriptBody, 'utf8');
  const wrappers = await prepareAccountTools(root, bin, 'acp-opencode');
  const wrapper = join(wrappers, 'opencode.cmd');
  const res = spawnSync(process.env.ComSpec || 'cmd.exe', ['/d', '/s', '/c', `""${wrapper}" acp"`], {
    env: { ...process.env, PATH: bin },
    encoding: 'utf8',
    windowsHide: true,
    windowsVerbatimArguments: true,
  });
  expect(res.status).toBe(0);
  const parsed: unknown = JSON.parse(res.stdout.trim());
  expect(parsed).toEqual({
    permission: { websearch: 'deny', webfetch: 'deny', codesearch: 'deny', browser: 'deny', bash: 'deny', shell: 'deny' },
  });
});
