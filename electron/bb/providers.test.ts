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
import { CODEX_VERSION, installPrivateCodex, supportsPrivateProviderInstall } from './providerNpmInstallers';

vi.mock('./signInProcess',()=>({signInProcess:vi.fn(async()=>undefined)}));
vi.mock('./hermesInstaller',()=>({installPrivateHermes:vi.fn()}));
vi.mock(import('./providerNpmInstallers'),async load=>({
  ...await load(),
  installPrivateCodex:vi.fn(),installPrivateOpenCode:vi.fn(),supportsPrivateProviderInstall:vi.fn(()=>false),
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

it.skipIf(process.platform==='win32').each([false,true])(
  'checks the private Codex wrapper and version before completing installation (stale first probe: %s)',async stale=>{
  const root=mkdtempSync(join(tmpdir(),'install-test-'));
  const bin=join(root,'bb-provider-tools','bin');
  const wrapper=join(root,'bb-provider-tools','accounts','codex');
  let installed=false;
  let args='';
  let checks=0;
  const env={HOME:root,PATH:bin};
  vi.mocked(supportsPrivateProviderInstall).mockReturnValueOnce(true);
  vi.mocked(installPrivateCodex).mockImplementationOnce(async()=>{
    mkdirSync(bin,{recursive:true});
    const cli=['#!/bin/sh', 'if [ "$1" = --version ]; then echo "codex-cli '+CODEX_VERSION+'"; exit; fi', 'printf "%s" "$*"'];
    writeFileSync(join(bin,'codex'),cli.join('\n'),{mode:0o700});
    installed=true;
  });
  const context:BbProviderContext={hostId:'test', client:{
    terminals:undefined,
    system:{providerStates:async()=>{
      let installedVersion=null;
      if (installed) {
        const version=execFileSync(wrapper,['--version'],{env,encoding:'utf8'}).trim().replace(/^codex-cli /u,'');
        checks++;
        installedVersion=stale && checks===1 ? '0.145.0' : version;
        args=execFileSync(wrapper,['app-server'],{env,encoding:'utf8'});
      }
      return {providers:[{providerId:'codex',status:installed?'ready':'not_installed',
        canInstall:!installed,installedVersion,loginCommand:null}]};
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
    },{timeout:3500});
    expect(checks).toBe(stale?2:1);
    expect(await service.dispatch({action:'statuses',providerId:'codex'}))
      .toMatchObject({providers:[{version:CODEX_VERSION,health:'ready'}]});
    expect(args).toBe('app-server -c web_search="disabled" -c features.shell_tool=false '
      + '-c features.unified_exec=false -c tools.update_plan.enabled=true');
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

function modelsFixture(){
  const models=vi.fn(async()=>({models:[{model:'m1',displayName:'M1',supportedReasoningEfforts:[],defaultReasoningEffort:'medium',isDefault:true}],
    selectedOnlyModels:[],modelLoadError:null}));
  const setEnabled=vi.fn(async()=>[]);
  const context:BbProviderContext={hostId:'test',client:{
    terminals:undefined,
    system:{providerStates:async()=>({providers:[{providerId:'codex',status:'ready',canInstall:false,installedVersion:null,loginCommand:null}]})},
    providers:{catalog:async()=>[{id:'codex',enabled:true,available:true,pluginEnabled:true}],models,setEnabled},
  }};
  let current=context;
  let time=0;
  const service=createBbProviders({getContext:()=>current,profileDirectory:'profile',terminalCwd:'test',now:()=>time});
  return {service,models,setEnabled,context,advance:(ms:number)=>{time+=ms;},swap:(next:BbProviderContext)=>{current=next;}};
}
const ask={action:'models',providerId:'codex'} as const;

it('serves repeated model catalogs from memory for ten minutes',async()=>{
  const {service,models,advance}=modelsFixture();
  try {
    const first=await service.dispatch(ask);
    expect(await service.dispatch(ask)).toEqual(first);
    expect(models).toHaveBeenCalledTimes(1);
    advance(9*60_000);
    await service.dispatch(ask);
    expect(models).toHaveBeenCalledTimes(1);
    advance(61_000);
    await service.dispatch(ask);
    expect(models).toHaveBeenCalledTimes(2);
  } finally {await service.close();}
});

it('drops cached models on setEnabled, sign-in and a new BB session',async()=>{
  const {service,models,setEnabled,context,swap}=modelsFixture();
  try {
    await service.dispatch(ask);
    await service.dispatch({action:'setEnabled',providerId:'codex',enabled:true});
    expect(setEnabled).toHaveBeenCalled();
    await service.dispatch(ask);
    expect(models).toHaveBeenCalledTimes(2);
    await service.dispatch({action:'startSignIn',providerId:'codex',account:'chatgpt',consent:true});
    await service.dispatch(ask);
    expect(models).toHaveBeenCalledTimes(3);
    swap({...context,client:{...context.client}});
    await service.dispatch(ask);
    expect(models).toHaveBeenCalledTimes(4);
  } finally {await service.close();}
});
