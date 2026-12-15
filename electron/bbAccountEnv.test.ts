// @vitest-environment node
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { prepareAccountTools, providerLoginEnv } from './bbAccountEnv';

let root = '';
afterEach(() => { if (root) {rmSync(root, { force:true, recursive:true });} });

it.skipIf(process.platform === 'win32')('pins native web tools off for BB without changing accounts or sign-in', async () => {
  root = mkdtempSync(join(tmpdir(), "web test's profile-"));
  const bin = join(root, 'tools');
  mkdirSync(bin);
  writeFileSync(join(bin, 'codex'), '#!/bin/sh\nprintf "%s\\n" "$@"', {mode:0o700});
  writeFileSync(join(bin, 'opencode'), '#!/bin/sh\nprintf "%s" "$OPENCODE_CONFIG_CONTENT"', {mode:0o700});
  const wrappers = await prepareAccountTools(root, bin);
  const run = (cmd:string, ...args:Array<string>) => execFileSync(join(wrappers,cmd),args,{env:{PATH:bin},encoding:'utf8'}).trim();
  expect(run('codex', 'login', '--device-auth')).toBe('login\n--device-auth');
  expect(run('codex', 'app-server', '-c', 'web_search="live"').split('\n')).toEqual([
    'app-server', '-c', 'web_search="live"', '-c', 'web_search="disabled"',
  ]);
  expect(run('codex', 'app-server').split('\n')).toEqual(['app-server', '-c', 'web_search="disabled"']);
  const file = providerLoginEnv(root, 'acp-opencode').OPENCODE_CONFIG;
  if (!file) {throw new Error('Missing accounts path');}
  const accounts = JSON.stringify({provider:{local:{name:'Local'}}});
  writeFileSync(file, accounts);
  expect(JSON.parse(run('opencode', 'acp')).permission).toEqual({
    websearch:'deny', webfetch:'deny', codesearch:'deny', browser:'deny',
  });
  expect(readFileSync(file,'utf8')).toBe(accounts);
});

it.skipIf(process.platform === 'win32').each([
  ['codex-cli 0.175.0', true], ['codex-cli 0.146.0', true], ['codex-cli 1.0.0', true],
  ['codex-cli 0.145.0', false], ['unknown', false],
])('gives %s a plan only when it knows the setting', async (version, plan) => {
  root = mkdtempSync(join(tmpdir(), 'codex-plan-'));
  const bin = join(root, 'tools');
  mkdirSync(bin);
  writeFileSync(join(bin, 'codex'), '#!/bin/sh\nif [ "$1" = --version ]; then echo "' + version + String.raw`"; else printf "%s\n" "$@"; fi`, {mode:0o700});
  const wrappers = await prepareAccountTools(root, bin);
  const run = (...args:Array<string>) => execFileSync(join(wrappers,'codex'),args,{env:{PATH:bin},encoding:'utf8'}).trim().split('\n');
  expect(run('app-server')).toEqual(['app-server', '-c', 'web_search="disabled"', ...plan ? ['-c', 'tools.update_plan.enabled=true'] : []]);
  expect(run('login')).toEqual(['login']);
});

it.skipIf(process.platform === 'win32')('keeps Hermes web tools disabled before account setup and preserves the managed routes', async () => {
  root = mkdtempSync(join(tmpdir(),'hermes-acp-'));
  const bin = join(root,'tools');
  mkdirSync(bin);
  writeFileSync(join(bin,'hermes'),'#!/bin/sh\nprintf "%s" "$HERMES_MANAGED_DIR"',{mode:0o700});
  const wrappers = await prepareAccountTools(root, bin);
  const run = () => execFileSync(join(wrappers,'hermes'),['acp'],{env:{PATH:bin},encoding:'utf8'});
  const file = join(run(),'config.yaml');
  expect(existsSync(file)).toBe(true);
  const policy = JSON.parse(readFileSync(file,'utf8'));
  expect(policy.platform_toolsets.acp).toEqual(['no_mcp']);
  expect(policy.agent.coding_context).toBe('off');
  expect(policy.agent.disabled_toolsets).toEqual(expect.arrayContaining(['web','search','browser','x_search']));
  const full = JSON.stringify({...policy, model:{model:'example'},fallback_providers:[]});
  writeFileSync(file,full);
  await prepareAccountTools(root, bin);
  expect(readFileSync(file,'utf8')).toEqual(full);
  rmSync(file);
  expect(() => run()).toThrow();
});

it.skipIf(process.platform === 'win32')('uses agent-specific SKAZ paths at execution time and keeps sign-in separate', async () => {
  root = mkdtempSync(join(tmpdir(), "paper's profile-"));
  const bin = join(root, 'tools');
  mkdirSync(bin);
  for (const cmd of ['opencode','codex','hermes']) {
    writeFileSync(join(bin,cmd), '#!/bin/sh\nprintf "%s" "$CODEX_HOME$HERMES_HOME$OPENCODE_CONFIG"', {mode:0o700});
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
