// @vitest-environment node
import { expect, it, vi } from 'vitest';
import { BbBootstrap } from './bootstrap';
import { bbActivity } from './activity';
import { startBbFeatures } from './features';
import { registerBbIpc } from './ipc';
import type { BbChatRequest, BbChatResponse } from '../../frontend/src/api/bbChat';

const probes = vi.hoisted(() => ({
  chats:vi.fn<()=>Promise<boolean>>(), providers:vi.fn<()=>boolean>(),
  dispatch:vi.fn<(request:BbChatRequest,ready?:()=>Promise<void>)=>Promise<BbChatResponse>>(),
}));
vi.mock('./chatProduct',()=>({createProductBbChatService:()=>({busy:probes.chats,dispatch:probes.dispatch,close:vi.fn()})}));
vi.mock('./providers',()=>({createBbProviders:()=>({busy:probes.providers,close:vi.fn()})}));
vi.mock('./background',()=>({createProductBbBackground:()=>({start:vi.fn(),stop:vi.fn()})}));
vi.mock('./chatWatch',()=>({createBbChatWatch:()=>({stop:vi.fn()})}));
vi.mock('./ipc',()=>({registerBbIpc:vi.fn()}));
vi.mock('./productCapabilities',()=>({createProductBbCapabilities:vi.fn()}));
vi.mock('./deleteArchived',()=>({createBbArchivedDeletion:vi.fn()}));
vi.mock('./batchExport',()=>({createBbBatchExport:vi.fn()}));
vi.mock('./content',()=>({bbChatContent:vi.fn()}));

const unsupported = async (): Promise<never> => { throw new Error('Unexpected runtime operation'); };

it('routes Stop to the active submission without waiting behind an unfinished cold startup', async () => {
  const bootstrap = new BbBootstrap({startRuntime:unsupported,currentRuntime:()=>undefined,readLibrary:unsupported,
    documentsPath:'unused',pluginPath:'unused',lazyStart:true});
  let release!:()=>void;
  const cold = new Promise<void>(resolve=>{release=resolve;});
  const ready = vi.spyOn(bootstrap,'whenReady').mockImplementation(async()=>{await cold;return undefined;});
  const features = startBbFeatures({bootstrap,backend:{request:unsupported},profileDirectory:'unused',
    expectedId:()=>null,invalidate:vi.fn(),consumeTarget:unsupported});
  try {
    const chat = vi.mocked(registerBbIpc).mock.calls.at(-1)?.[1].chat;
    if (!chat) {throw new Error('Missing chat channel');}
    probes.dispatch.mockImplementationOnce(async(_input,prepare)=>{
      await prepare?.();
      return {kind:'sendCancelled'};
    }).mockResolvedValueOnce({kind:'done'});
    const send = chat({op:'send',requestId:'request',context:{},input:{text:'Question',attachments:[],mentions:[],quotes:[]}});
    const stop = chat({op:'cancelSend',requestId:'request'});
    expect(ready).toHaveBeenCalledTimes(1);
    expect(probes.dispatch).toHaveBeenCalledTimes(2);
    expect(probes.dispatch).toHaveBeenLastCalledWith({op:'cancelSend',requestId:'request'});
    expect(await stop).toEqual({kind:'done'});
    release();
    expect(await send).toEqual({kind:'sendCancelled'});
  } finally {release();await features.close();}
});

it('CH-38 awaits the outbox probe and catches provider work started during recovery', async () => {
  const bootstrap = new BbBootstrap({startRuntime:unsupported,currentRuntime:()=>undefined,readLibrary:unsupported,
    documentsPath:'unused',pluginPath:'unused',lazyStart:true});
  const features = startBbFeatures({bootstrap,backend:{request:unsupported},profileDirectory:'unused',
    expectedId:()=>null,invalidate:vi.fn(),consumeTarget:unsupported});
  try {
    probes.providers.mockReturnValue(false);
    probes.chats.mockResolvedValue(false);
    expect(await bbActivity.isBusy()).toBe(false);
    probes.chats.mockImplementationOnce(async()=>{
      probes.providers.mockReturnValue(true);
      return false;
    });
    expect(await bbActivity.isBusy()).toBe(true);
    probes.providers.mockReturnValue(false);
    probes.chats.mockResolvedValueOnce(true);
    expect(await bbActivity.isBusy()).toBe(true);
    probes.chats.mockRejectedValueOnce(new Error('Unavailable'));
    expect(await bbActivity.isBusy()).toBe(true);
  } finally {await features.close();}
  expect(await bbActivity.isBusy()).toBe(false);
});
