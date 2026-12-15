import { randomUUID } from 'node:crypto';
import { afterEach, expect, it, vi } from 'vitest';
import { createBbProviders } from './providers';
import type { BbProviderContext } from './providers';
import { signInProcess } from './signInProcess';

vi.mock('./signInProcess',()=>({signInProcess:vi.fn(async()=>undefined)}));
vi.mock('./hermesInstaller',()=>({installPrivateHermes:vi.fn()}));
vi.mock('./providerNpmInstallers',()=>({
  installPrivateCodex:vi.fn(),installPrivateOpenCode:vi.fn(),supportsPrivateProviderInstall:()=>false,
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
