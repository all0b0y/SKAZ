// @vitest-environment node
import { EventEmitter } from 'node:events';
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { installPrivateHermes } from './hermesInstaller';

const launch=vi.hoisted(()=>vi.fn());
vi.mock('node:child_process',()=>({spawn:launch}));
vi.mock('../bbRuntime',()=>({bbProviderToolsPath:(profile:string)=>join(profile,'bb-provider-tools','bin')}));
vi.mock('./providerNpmInstallers',async()=>{
  const {mkdir}=await import('node:fs/promises');
  return {privateDirectory:async(path:string)=>mkdir(path,{mode:0o700})};
});

afterEach(()=>{vi.unstubAllGlobals();vi.restoreAllMocks();launch.mockReset();});

it.skipIf(process.platform!=='darwin' || process.arch!=='arm64').each([30,600] as const)(
  'distinguishes the %i second Hermes timeout and cleans up only the simulated install',async seconds=>{
    const root=mkdtempSync(join(tmpdir(),'skaz-hermes-stage-'));
    const timeout = new AbortController();
    const parent = new AbortController();
    const stages:Array<string>=[];
    vi.spyOn(AbortSignal,'timeout').mockImplementation(ms=>ms===seconds*1000 ? timeout.signal : new AbortController().signal);
    const download=vi.fn(async()=>{
      timeout.abort();
      throw new Error('Simulated fetch failure');
    });
    vi.stubGlobal('fetch',download);
    launch.mockImplementation(()=>{
      const child=new EventEmitter();
      queueMicrotask(()=>{
        if (seconds===600) {timeout.abort();}
        child.emit('close',0);
      });
      return child;
    });
    try {
      await expect(installPrivateHermes(root,parent.signal,stage=>stages.push(stage))).rejects.toMatchObject({timeoutSeconds:seconds});
      expect(stages).toEqual(seconds===600?['prepare','tools']:['prepare','tools','download']);
      expect(launch).toHaveBeenCalledOnce();
      expect(download).toHaveBeenCalledTimes(seconds===600?0:1);
      expect(readdirSync(join(root,'bb-provider-tools'))).toEqual(['bin']);
    } finally {rmSync(root,{recursive:true,force:true});}
  });
