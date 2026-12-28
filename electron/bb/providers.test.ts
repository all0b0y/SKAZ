// @vitest-environment node
import { randomUUID } from 'node:crypto';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { prepareAccountTools } from '../bbAccountEnv';
import { createBbProviders } from './providers';
import type { BbProviderContext } from './providers';
import { signInProcess } from './signInProcess';
import { HermesInstallTimeout, installPrivateHermes } from './hermesInstaller';
import { CODEX_VERSION, installPrivateCodex, supportsPrivateProviderInstall } from './providerNpmInstallers';

vi.mock('./signInProcess',()=>({signInProcess:vi.fn(async()=>undefined)}));
vi.mock(import('./hermesInstaller'),async load=>({...await load(),installPrivateHermes:vi.fn()}));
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

it('reports the live Hermes stage across repeated clicks and reconnects without sharing command errors',async()=>{
  const providerId='acp-hermes-agent';
  const context:BbProviderContext={hostId:'test', client:{terminals:undefined,
    system:{providerStates:async()=>({providers:[]})},
    providers:{catalog:async()=>[{id:providerId,enabled:true,available:true,pluginEnabled:true}],models:vi.fn(),setEnabled:vi.fn()},
  }};
  let connected=true;
  const service=createBbProviders({getContext:()=>connected?context:undefined,profileDirectory:'fixture',terminalCwd:'fixture'});
  const install={action:'install',providerId,kind:'install'};
  const status=()=>service.dispatch({action:'installStatus',providerId});
  let release!:()=>void;
  const pending=new Promise<void>(done=>{release=done;});
  vi.mocked(supportsPrivateProviderInstall).mockReturnValueOnce(true).mockReturnValueOnce(true);
  vi.mocked(installPrivateHermes).mockImplementationOnce(async(_dir,_signal,notify)=>{
    notify?.('python-deps');
    await pending;
    throw new Error('Private file and command output '+randomUUID());
  }).mockImplementationOnce(async(_dir,_signal,notify)=>{
    notify?.('download');
    throw new HermesInstallTimeout(30);
  });
  try {
    expect(await status()).toMatchObject({install:{status:'idle'}});
    await service.dispatch(install);
    const running={status:'running',stage:'python-deps'};
    expect(await status()).toMatchObject({install:running});
    expect(await service.dispatch(install)).toMatchObject({install:running});
    expect(installPrivateHermes).toHaveBeenCalledOnce();
    connected=false;
    expect(await status()).toMatchObject({install:running});
    release();
    await vi.waitFor(async()=>expect(await status()).toEqual({ok:true,action:'installStatus',
      install:{status:'failed',stage:'python-deps'}}));
    connected=true;
    await service.dispatch(install);
    await vi.waitFor(async()=>expect(await status()).toEqual({ok:true,action:'installStatus',
      install:{status:'failed',stage:'download',timeoutSeconds:30}}));
    expect(installPrivateHermes).toHaveBeenCalledTimes(2);
  } finally {release();await service.close();}
});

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
    expect(service.busy('codex')).toBe(true);
    expect(service.busy('acp-opencode')).toBe(false);
    expect(await service.dispatch({action:'setEnabled',providerId:'codex',enabled:false})).toMatchObject({ok:false});
    const secret=randomUUID();
    task.receive(secret+'\n');
    const read={action:'signInOutput',providerId:'codex',sessionId:result.sessionId};
    expect(await service.dispatch(read)).toEqual({action:'signInOutput',ok:true,signIn:{status:'starting'}});
    task.finish(false);
    expect(await service.dispatch(read)).toEqual({action:'signInOutput',ok:true,signIn:{status:'failed'}});
    expect(service.busy('codex')).toBe(false);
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

it.skipIf(process.platform === 'win32')('requires Enable for a system program only in the chosen profile',async()=>{
  const root=mkdtempSync(join(tmpdir(),'system-agent-'));
  const one=join(root,'one');
  const two=join(root,'two');
  const bin=join(root,'bin');
  const marker=join(root,'version');
  mkdirSync(bin);
  writeFileSync(join(bin,'codex'),'#!/bin/sh\ntouch "' + marker + '"\necho ok\n',{mode:0o700});
  writeFileSync(join(bin,'hermes'),'#!/bin/sh\necho other\n',{mode:0o700});
  const sdk=modelsFixture();
  const service=createBbProviders({getContext:()=>sdk.context,profileDirectory:one,terminalCwd:one});
  try {
    const wrappers=await prepareAccountTools(one,bin);
    const others=await prepareAccountTools(two,bin);
    expect(existsSync(marker)).toBe(false);
    expect(spawnSync(join(wrappers,'codex')).status).not.toBe(0);
    const providerId='codex';
    const request={action:'statuses',providerId};
    expect(await service.dispatch(request)).toMatchObject({providers:[{enabled:false,installedCli:'blocked'}]});
    expect(await service.dispatch({action:'models',providerId})).toMatchObject({ok:false});
    expect(await service.dispatch({action:'setEnabled',providerId,enabled:true})).toMatchObject({ok:false});
    expect(existsSync(marker)).toBe(false);
    expect(await service.dispatch({action:'setEnabled',providerId,enabled:true,installedCli:true}))
      .toMatchObject({providers:[{enabled:true,installedCli:'allowed'}]});
    const grant=join(one,'data','agents','installed-cli','codex');
    expect(readFileSync(grant,'utf8')).toBe(join(bin,'codex'));
    const shadow=join(root,'alternate');
    mkdirSync(shadow);
    writeFileSync(join(shadow,'codex'),'#!/bin/sh\nexit 2\n',{mode:0o700});
    await prepareAccountTools(one,shadow+':'+bin);
    expect(spawnSync(join(wrappers,'codex')).status).toBe(0);
    expect(spawnSync(join(others,'codex')).status).not.toBe(0);
    expect(spawnSync(join(wrappers,'hermes')).status).not.toBe(0);
    await service.dispatch({action:'setEnabled',providerId,enabled:false});
    expect(existsSync(grant)).toBe(false);
    expect(spawnSync(join(wrappers,'codex')).status).not.toBe(0);
    expect(await service.dispatch(request)).toMatchObject({providers:[{enabled:false,installedCli:'blocked'}]});
  } finally {
    await service.close();
    await sdk.service.close();
    rmSync(root,{recursive:true,force:true});
  }
});

it.skipIf(process.platform==='win32')('accepts private links to a bundled vendor but never runs an external target as a private install',async()=>{
  const root=mkdtempSync(join(tmpdir(),'private-program-'));
  const tools=join(root,'bb-provider-tools');
  const bin=join(tools,'bin');
  const launcher=join(bin,'codex');
  const outside=join(root,'outside');
  const inside=join(tools,'vendor');
  const marker=join(root,'started');
  try {
    mkdirSync(bin,{recursive:true});
    writeFileSync(outside,'#!/bin/sh\ntouch "'+marker+'"\n',{mode:0o700});
    writeFileSync(inside,'#!/bin/sh\necho installed\n',{mode:0o700});
    symlinkSync(outside,launcher);
    const wrappers=await prepareAccountTools(root,bin);
    expect(spawnSync(join(wrappers,'codex')).status).not.toBe(0);
    expect(existsSync(marker)).toBe(false);
    rmSync(launcher);
    symlinkSync(inside,launcher);
    await prepareAccountTools(root,bin);
    expect(execFileSync(join(wrappers,'codex'),[],{encoding:'utf8'}).trim()).toBe('installed');
  } finally {rmSync(root,{recursive:true,force:true});}
});
