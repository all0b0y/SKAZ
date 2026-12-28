// @vitest-environment node
import { expect, it, vi } from 'vitest';
import { BbBootstrap } from './bootstrap';
import { bbActivity } from './activity';
import { startBbFeatures } from './features';
import { registerBbIpc } from './ipc';
import type { BbChatRequest, BbChatResponse } from '../../frontend/src/api/bbChat';
import type { BbChatServiceOptions } from './chatService';

const probes = vi.hoisted(() => ({
  chats:vi.fn<()=>Promise<boolean>>(), providers:vi.fn<(id?:string)=>boolean>(),
  providerDispatch:vi.fn(),
  dispatch:vi.fn<(request:BbChatRequest,ready?:()=>Promise<void>)=>Promise<BbChatResponse>>(),
  guard:undefined as BbChatServiceOptions['beforePrompt'],
}));
vi.mock('./chatProduct',()=>({createProductBbChatService:({beforePrompt}:BbChatServiceOptions)=>{
  probes.guard=beforePrompt;
  return {busy:probes.chats,dispatch:probes.dispatch,close:vi.fn()};
}}));
vi.mock('./providers',()=>({createBbProviders:()=>({busy:probes.providers,dispatch:probes.providerDispatch,route:vi.fn(),close:vi.fn()})}));
vi.mock('./background',()=>({createProductBbBackground:()=>({start:vi.fn(),stop:vi.fn()})}));
vi.mock('./chatWatch',()=>({createBbChatWatch:()=>({stop:vi.fn()})}));
vi.mock('./ipc',()=>({registerBbIpc:vi.fn()}));
vi.mock('./productCapabilities',()=>({createProductBbCapabilities:vi.fn()}));
vi.mock('./deleteArchived',()=>({createBbArchivedDeletion:vi.fn()}));
vi.mock('./batchExport',()=>({createBbBatchExport:vi.fn()}));
vi.mock('./content',()=>({bbChatContent:vi.fn()}));

const unsupported = async (): Promise<never> => { throw new Error('Unexpected runtime operation'); };

it('can read installation progress without starting a sleeping BB runtime', async () => {
  const bootstrap = new BbBootstrap({startRuntime:unsupported,currentRuntime:()=>undefined,readLibrary:unsupported,
    documentsPath:'unused',pluginPath:'unused',lazyStart:true});
  const features = startBbFeatures({bootstrap,backend:{request:unsupported},profileDirectory:'unused',
    expectedId:()=>null,invalidate:vi.fn(),consumeTarget:unsupported});
  try {
    const start = vi.spyOn(bootstrap,'ensureStarted').mockResolvedValue(undefined);
    const provider = vi.mocked(registerBbIpc).mock.calls.at(-1)?.[1].provider;
    if (!provider) {throw new Error('Missing provider channel');}
    const state = {ok:true,action:'installStatus',install:{status:'running',stage:'python-deps'}};
    probes.providerDispatch.mockResolvedValueOnce(state);
    expect(await provider({action:'installStatus',providerId:'acp-hermes-agent'})).toEqual(state);
    expect(start).not.toHaveBeenCalled();
    probes.providerDispatch.mockResolvedValueOnce({ok:true,action:'install',install:{status:'running'}});
    await provider({action:'install',providerId:'acp-hermes-agent',kind:'install'});
    expect(start).toHaveBeenCalledOnce();
  } finally {await features.close();}
});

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

it('holds new prompts and manual queue actions until the changed accounts have been applied', async () => {
  const bootstrap = new BbBootstrap({startRuntime:unsupported,currentRuntime:()=>undefined,readLibrary:unsupported,
    documentsPath:'unused',pluginPath:'unused',lazyStart:true});
  vi.spyOn(bootstrap,'whenReady').mockResolvedValue(undefined);
  let changed = true;
  let resume!:()=>void;
  const restart = vi.spyOn(bootstrap,'restartRuntime').mockReturnValue(new Promise<void>(done=>{resume=done;}));
  const features = startBbFeatures({bootstrap,backend:{request:unsupported},profileDirectory:'unused',
    accountsChanged:async()=>changed,expectedId:()=>null,invalidate:vi.fn(),consumeTarget:unsupported});
  try {
    const chat = vi.mocked(registerBbIpc).mock.calls.at(-1)?.[1].chat;
    if (!chat) {throw new Error('Missing chat channel');}
    const delivered = vi.fn();
    probes.dispatch.mockImplementation(async (input,prepare)=>{
      // Mirror the real chat service's cold-start guard. A Stop must still reach it.
      try {await prepare?.();} catch (error) {
        if (!(error instanceof Error) || !('code' in error)) {throw error;}
        return {kind:'error',code:String(error.code),message:error.message};
      }
      delivered(input.op);
      return {kind:'done'};
    });
    const send = {op:'send', requestId:'request',context:{},input:{text:'Question',attachments:[],mentions:[],quotes:[]}} as const;
    const request = () => chat({...send,input:{...send.input,attachments:[],mentions:[],quotes:[]}});
    expect(await request()).toMatchObject({kind:'error',code:'BB_CHAT_BUSY'});
    expect(restart).toHaveBeenCalledOnce();
    changed = false;
    for (const action of [
      {op:'queueSend',chatId:'chat',queuedId:'one'},
      {op:'continueWith',chatId:'chat',requestId:'two',providerId:'codex',version:'v',includeHistory:false},
      {op:'retry',chatId:'chat',messageId:'three'},
      {op:'compact',chatId:'chat'},
    ] as const) {
      expect(await chat(action)).toMatchObject({kind:'error',code:'BB_CHAT_BUSY'});
    }
    expect(delivered).not.toHaveBeenCalled();
    expect(await chat({op:'cancelSend',requestId:'request'})).toEqual({kind:'done'});
    expect(delivered).toHaveBeenCalledWith('cancelSend');
    expect(await chat({op:'queueDelete',chatId:'chat',queuedId:'one'})).toEqual({kind:'done'});
    expect(delivered).toHaveBeenCalledWith('queueDelete');
    resume();
    await new Promise<void>(done=>{setImmediate(done);});
    expect(await request()).toMatchObject({kind:'done'});
    expect(delivered).toHaveBeenCalledWith('send');
    expect(restart).toHaveBeenCalledOnce();
  } finally {resume();await features.close();}
});

it('rejects changed, refused or unconfirmed accounts before delivery, including across an idle restart', async()=>{
  const bootstrap = new BbBootstrap({startRuntime:unsupported,currentRuntime:()=>undefined,readLibrary:unsupported,
    documentsPath:'unused',pluginPath:'unused',lazyStart:true});
  const revision='a'.repeat(32);
  const verified={ready:true,revision,problem:null};
  const request=vi.fn().mockResolvedValue(verified);
  const features=startBbFeatures({bootstrap,backend:{request},profileDirectory:'unused',
    accountsChanged:async()=>false,expectedId:()=>null,invalidate:vi.fn(),consumeTarget:unsupported});
  try {
    const check=probes.guard;
    if (!check) {throw new Error('No account check registered');}
    await expect(check('acp-opencode','openai/model',revision)).resolves.toBeUndefined();
    expect(request).toHaveBeenCalledWith('GET','/kb/accounts/route/opencode?provider=openai');
    for (const expected of [null,'b'.repeat(32)]) {
      await expect(check('codex','model',expected)).rejects.toMatchObject({code:'BB_ACCOUNT_CHANGED'});
    }
    request.mockResolvedValueOnce({...verified,ready:false,problem:'Login needed.'})
      .mockResolvedValueOnce({...verified,problem:'Unknown account.'}).mockRejectedValueOnce(new Error('offline'));
    for (let failure=0;failure<3;failure++) {
      await expect(check('acp-hermes-agent','openai-codex:model',revision)).rejects.toMatchObject({code:'BB_ACCOUNT_UNAVAILABLE'});
    }
    await expect(check('acp-hermes-agent','ollama:local',revision)).resolves.toBeUndefined();
    request.mockResolvedValueOnce({ready:true,problem:null});
    await expect(check('acp-hermes-agent','ollama:local')).rejects.toMatchObject({code:'BB_ACCOUNT_UNAVAILABLE'});
    probes.providers.mockImplementation(id=>id==='codex');
    await expect(check('codex','model',revision)).rejects.toMatchObject({code:'BB_CHAT_BUSY'});
    await expect(check('acp-hermes-agent','ollama:local',revision)).resolves.toBeUndefined();
  } finally {probes.providers.mockReset();await features.close();}
});

const context = (projectId?:string) => ({client:Object.create(null),hostId:'host',projectId});
// Reads of the window: the agent list and the models of one agent.
function reads(options:{accountsChanged?:()=>Promise<boolean>} = {}) {
  const bootstrap = new BbBootstrap({startRuntime:unsupported,currentRuntime:()=>undefined,readLibrary:unsupported,
    documentsPath:'unused',pluginPath:'unused',lazyStart:true});
  const connected = vi.spyOn(bootstrap,'whenConnected');
  const current = vi.spyOn(bootstrap,'getProviderContext');
  const restart = vi.spyOn(bootstrap,'restartRuntime').mockResolvedValue(undefined);
  probes.providerDispatch.mockReset();
  const features = startBbFeatures({bootstrap,backend:{request:unsupported},profileDirectory:'unused',
    expectedId:()=>null,invalidate:vi.fn(),consumeTarget:unsupported,...options});
  const provider = vi.mocked(registerBbIpc).mock.calls.at(-1)?.[1].provider;
  if (!provider) {throw new Error('Missing providers');}
  return {connected,current,features,provider,restart};
}

it.each(['statuses','models'] as const)('holds %s while the agent service starts instead of failing at once', async action => {
  const {connected,current,features,provider} = reads();
  try {
    const ready = context('project');
    let started!:()=>void;
    connected.mockImplementation(()=>new Promise(resolve=>{started=()=>resolve(ready);}));
    current.mockReturnValue(ready);
    probes.providerDispatch.mockResolvedValue({ok:true,action,models:[],providers:[]});
    let settled = false;
    const reply = provider({action,providerId:'codex'}).finally(()=>{settled=true;});
    await new Promise(resolve=>{setImmediate(resolve);});
    expect(settled).toBe(false);
    expect(probes.providerDispatch).not.toHaveBeenCalled();
    started();
    expect(await reply).toMatchObject({ok:true,action});
  } finally {await features.close();}
});

it('says the agent service did not start only after the wait is over', async () => {
  const {connected,features,provider} = reads();
  try {
    connected.mockResolvedValue(undefined);
    const reply = await provider({action:'statuses'});
    expect(reply).toEqual({ok:false,error:'The agent service did not start.'});
    expect(connected.mock.calls[0]?.[0]).toBeGreaterThan(20_000);
    expect(probes.providerDispatch).not.toHaveBeenCalled();
  } finally {await features.close();}
});

it('reads the models again when the workspace opened during the first read', async () => {
  const {connected,current,features,provider} = reads();
  try {
    const early = context();
    const opened = {...early,projectId:'project'};
    connected.mockResolvedValueOnce(early).mockResolvedValue(opened);
    current.mockReturnValue(opened);
    probes.providerDispatch.mockResolvedValueOnce({ok:false,error:'The provider could not list its models.'})
      .mockResolvedValueOnce({ok:true,action:'models',models:[]});
    expect(await provider({action:'models',providerId:'codex'})).toEqual({ok:true,action:'models',models:[]});
    // A refusal in a settled workspace is the agent's own answer.
    probes.providerDispatch.mockResolvedValueOnce({ok:false,error:'The provider could not list its models.'});
    expect(await provider({action:'models',providerId:'codex'})).toMatchObject({ok:false});
    expect(probes.providerDispatch).toHaveBeenCalledTimes(3);
  } finally {await features.close();}
});

it.each(['statuses','models'] as const)('discards stale %s after an account change and reads them from the restarted service', async action => {
  let changed=false;
  const {connected,current,features,provider,restart}=reads({accountsChanged:async()=>changed});
  try {
    const ready=context('project');
    connected.mockResolvedValue(ready);
    current.mockReturnValue(ready);
    restart.mockImplementation(async()=>{changed=false;});
    probes.providerDispatch.mockImplementationOnce(async()=>{
      changed=true;
      return {ok:true,action,models:[{id:'stale'}],providers:[{id:'stale'}]};
    }).mockResolvedValueOnce({ok:true,action,models:[],providers:[]});
    expect(await provider({action,providerId:'codex'})).toEqual({ok:true,action,models:[],providers:[]});
    expect(restart).toHaveBeenCalledOnce();
  } finally {await features.close();}
});

it.each(['statuses','models'] as const)('never returns stale %s while an account change cannot be applied', async action => {
  let changed=false;
  const {connected,current,features,provider,restart}=reads({accountsChanged:async()=>changed});
  try {
    const ready=context('project');
    connected.mockResolvedValue(ready);
    current.mockReturnValue(ready);
    probes.providerDispatch.mockImplementation(async()=>{
      changed=true;
      return {ok:true,action,models:[{id:'stale'}],providers:[{id:'stale'}]};
    });
    expect(await provider({action,providerId:'codex'})).toMatchObject({ok:false});
    expect(probes.providerDispatch).toHaveBeenCalledOnce();
    expect(restart.mock.calls.length).toBeLessThanOrEqual(2);
  } finally {await features.close();}
});
