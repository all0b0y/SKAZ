// @vitest-environment node
import { randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { createBbProviders } from './providers';
import type { BbProviderContext } from './providers';
import { signInProcess } from './signInProcess';
import { installPrivateCodex, supportsPrivateProviderInstall } from './providerNpmInstallers';

vi.mock('./signInProcess',()=>({signInProcess:vi.fn(async()=>undefined)}));
vi.mock('./hermesInstaller',()=>({installPrivateHermes:vi.fn()}));
vi.mock('./providerNpmInstallers',()=>({
  installPrivateCodex:vi.fn(),installPrivateOpenCode:vi.fn(),supportsPrivateProviderInstall:vi.fn(()=>false),
  OPEN_CODE_VERSION:'test',CODEX_VERSION:'test',
}));
afterEach(()=>vi.clearAllMocks());

function fixture() {
  const context:BbProviderContext={
    hostId:'test',client:{
      terminals:undefined,
      system:{providerStates:async()=>({providers:[{providerId:'codex',status:'unauthenticated',
        canInstall:false,installedVersion:null,loginCommand:'codex login'}]})},
      providers:{catalog:async()=>[{id:'codex',enabled:true,available:true,pluginEnabled:true}],
        models:vi.fn(),setEnabled:vi.fn()},
    },
  };
  return createBbProviders({getContext:()=>context,profileDirectory:'profile',terminalCwd:'test'});
}

it.skipIf(process.platform==='win32')('wraps a new installation before BB checks it again in the same session',async()=>{
  const root=mkdtempSync(join(tmpdir(),'install-test-'));
  const bin=join(root,'bb-provider-tools','bin');
  const wrapper=join(root,'bb-provider-tools','accounts','codex');
  let installed=false;
  let args='';
  vi.mocked(supportsPrivateProviderInstall).mockReturnValueOnce(true);
  vi.mocked(installPrivateCodex).mockImplementationOnce(async()=>{
    mkdirSync(bin,{recursive:true});
    writeFileSync(join(bin,'codex'),'#!/bin/sh\nprintf "%s" "$*"',{mode:0o700});
    installed=true;
  });
  const context:BbProviderContext={hostId:'test', client:{
    terminals:undefined,
    system:{providerStates:async()=>{
      if (installed) {args=execFileSync(wrapper,['app-server'],{encoding:'utf8'});}
      return {providers:[{providerId:'codex',status:installed?'ready':'not_installed',
        canInstall:!installed,installedVersion:installed?'test':null,loginCommand:null}]};
    }},
    providers:{catalog:async()=>[{id:'codex',enabled:true,available:true,pluginEnabled:true}],
      models:vi.fn(),setEnabled:vi.fn()},
  }};
  const service=createBbProviders({getContext:()=>context,profileDirectory:root,terminalCwd:root});
  try {
    await service.dispatch({action:'install',providerId:'codex',kind:'install'});
    await vi.waitFor(async()=>{
      expect(await service.dispatch({action:'installStatus',providerId:'codex'}))
        .toMatchObject({install:{status:'completed'}});
    });
    expect(args).toBe('app-server -c web_search="disabled"');
  } finally {await service.close(); rmSync(root,{recursive:true,force:true});}
});

it('never starts a command for unconsented or mismatched requests and never forwards CLI text',async()=>{
  const service=fixture();
  const request={action:'startSignIn',providerId:'codex',account:'chatgpt',consent:true};
  try {
    expect((await service.dispatch({...request,consent:false})).ok).toBe(false);
    expect((await service.dispatch({...request,account:'copilot'})).ok).toBe(false);
    expect(signInProcess).not.toHaveBeenCalled();
    const result=await service.dispatch(request);
    if (!result.ok || result.action!=='startSignIn') {throw new Error('Setup unavailable');}
    const task=vi.mocked(signInProcess).mock.calls[0]?.[0];
    if (!task || task.manual) {throw new Error('Missing automatic sign-in');}
    const secret=randomUUID();
    task.receive(secret+'\n');
    const read={action:'signInOutput',providerId:'codex',sessionId:result.sessionId};
    expect(await service.dispatch(read)).toEqual({action:'signInOutput',ok:true,signIn:{status:'starting'}});
    task.finish(false);
    expect(await service.dispatch(read)).toEqual({action:'signInOutput',ok:true,signIn:{status:'failed'}});
    expect(signInProcess).toHaveBeenCalledTimes(1);
    await service.dispatch({...request,action:'openSignInTerminal'});
    expect(vi.mocked(signInProcess).mock.calls[1]?.[0].manual).toBe(true);
  } finally {await service.close();}
  expect(vi.mocked(signInProcess).mock.calls[1]?.[0].signal.aborted).toBe(true);
});
