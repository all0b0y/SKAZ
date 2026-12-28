// @vitest-environment node
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { signInProcess } from './signInProcess';

vi.mock('../shellPath',()=>({agentSearchPath:async()=>'/usr/bin:/bin'}));
vi.mock('../bbRuntime',()=>({bbProviderToolsPath:(profile:string)=>join(profile,'bb-provider-tools','bin')}));

let root:string;
afterEach(()=>{if (root) {rmSync(root,{recursive:true,force:true});}});

function setup(name:string, body:string) {
  root=mkdtempSync(join(tmpdir(),'skaz-login-'));
  const bin=join(root,'bb-provider-tools','bin');
  mkdirSync(bin,{recursive:true});
  writeFileSync(join(bin,name),'#!/bin/sh\n'+body+'\n',{mode:0o700});
  const options={manual:false,account:'chatgpt' as const,signal:new AbortController().signal,receive:vi.fn(),finish:vi.fn()};
  return {options,cwd:join(root,'work')};
}

it.skipIf(process.platform==='win32').each([
  ['Logged in using ChatGPT',true],['Logged in using an API key',false],
] as const)('checks the browser home separately from the selected Codex key (%s)',async(status,success)=>{
  const {options,cwd}=setup('codex','printf "%s|%s|%s\\n" "$*" "$HOME" "$CODEX_HOME" >> calls\n'
    +'if [ "$*" = "login status" ]; then echo "'+status+'" >&2; fi');
  const account=join(root,'data','codex','account');
  mkdirSync(join(account,'key-profile'),{recursive:true});
  writeFileSync(join(account,'key-profile','auth.json'),'{}');
  await signInProcess({...options,id:'codex'},root,cwd);
  expect(options.finish).toHaveBeenCalledExactlyOnceWith(success);
  const home='|'+join(account,'home')+'|'+join(account,'profile');
  expect(readFileSync(join(cwd,'calls'),'utf8').trim().split('\n')).toEqual(['login --device-auth'+home,'login status'+home]);
});

it.skipIf(process.platform==='win32').each([
  ['codex','codex','codex/account/home'],
  ['acp-hermes-agent','hermes','agents/hermes-policy'],
  ['acp-opencode','opencode','agents/opencode/data'],
] as const)('never starts %s login through a redirected account folder',async(id,name,folder)=>{
  const {options,cwd}=setup(name,'echo started > started');
  const linked=join(root,'data',folder);
  const other=join(root,'other');
  mkdirSync(dirname(linked),{recursive:true});
  mkdirSync(other);
  symlinkSync(other,linked);
  await expect(signInProcess({...options,id},root,cwd)).rejects.toThrow();
  expect(existsSync(join(cwd,'started'))).toBe(false);
});
