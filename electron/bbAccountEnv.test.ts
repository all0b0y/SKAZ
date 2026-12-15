// @vitest-environment node
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { prepareAccountTools, providerLoginEnv } from './bbAccountEnv';

let root = '';
afterEach(() => { if (root) {rmSync(root, { force:true, recursive:true });} });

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
