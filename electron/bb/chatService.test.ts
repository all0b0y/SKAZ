// @vitest-environment node

import { randomUUID } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { BbChatScope, BbChatSend } from '../../frontend/src/api/bbChat';
import { mergeBbChatMessages } from '../../frontend/src/kb/api/bbChatClient';
import { planMessage } from '../../frontend/src/api/bbPlan';
import type { BbChatBinding, BbChatBindings } from './chatBindings';
import { openBbChatOutbox } from './chatOutbox';
import { BbChatError, createBbChatService } from './chatService';
import { readReceipt, receiptReference } from './chatReceipts';
import { bbChatContent } from './content';
import { setChatTimingSink } from './chatWatch';
import type { BbChatSdk, ChatSdkPrompt, ChatSdkQueueItem, ChatSdkThread } from './chatSdk';

let closeLedger: (() => void) | undefined;
afterEach(() => { closeLedger?.(); });

const unsupported = async (): Promise<never> => { throw new Error('Unexpected SDK call'); };

interface AdoptionFixture { row: { chatId: string; scope: BbChatScope; title: string } | null }

function barrier() {
  let resolveBarrier: (() => void) | undefined;
  const wait = new Promise<void>((resolve) => { resolveBarrier = resolve; });
  return { wait, release: () => resolveBarrier?.() };
}

function setup(onRelease?: () => Promise<void>, beforePrompt?: (providerId: BbChatBinding['provider_id'], model?: string | null) => Promise<void>) {
  const trace: Array<string> = [];
  const receipts: Array<string> = [];
  const scenarios = { grantUnavailable: false, ackUnavailable: false, bindUnavailable: false, loseRelease: false, loseBeforeRelease: false };
  const thread: ChatSdkThread = {
    id: 'hidden-native-thread', projectId: 'project', providerId: 'acp-hermes-agent', title: null,
    status: 'pending', createdAt: 1, updatedAt: 1, pinnedAt: null,
  };
  let queue: (ChatSdkQueueItem & { threadId: string }) | undefined;
  let eventData: { input: Array<ChatSdkPrompt> } | undefined;
  let binding: BbChatBinding | null = null;
  const adoption: AdoptionFixture = { row: null };
  const threads: BbChatSdk['threads'] = {
    defaultExecutionOptions: unsupported, send: unsupported,
    markRead: unsupported, pin: unsupported, retry: unsupported,
    stop: unsupported, timeline: unsupported, unpin: unsupported,
    async spawn(options) {
      trace.push('reserve');
      expect(options.sendAt).toBeGreaterThan(Date.now());
      expect(options.visibility).toBe('hidden');
      expect(options.permissionMode).toBe('accept-edits');
      queue = { id: 'row', threadId: thread.id, content: options.input, sendAt: options.sendAt, updatedAt: 1, createdAt: 1 };
      thread.title = options.title;
      return thread;
    },
    async search() {
      return { active: { results: [{ thread: { ...thread, id: 'other-library-thread', projectId: 'other-project' } }] }, archived: { results: [] } };
    },
    async list({ projectId, threadIds }) {
      return projectId === thread.projectId && (!threadIds || threadIds.includes(thread.id)) ? [thread] : [];
    },
    async get() { return thread; },
    async update() { trace.push('visible'); return thread; },
    events: { async list() { return eventData ? [{ type: 'client/turn/requested', threadId: thread.id, data: eventData }] : []; } },
    queuedMessages: {
      send: unsupported, delete: unsupported,
      async list() { return queue ? [queue] : []; },
      async update(options) {
        trace.push('release');
        await onRelease?.();
        expect(options.expectedUpdatedAt).toBe(queue?.updatedAt);
        if (scenarios.loseBeforeRelease) { throw new Error('Connection failed before write'); }
        if (scenarios.loseRelease) {
          eventData = { input: options.input };
          queue = undefined;
          throw new Error('Lost release reply');
        }
        queue = { id: options.queuedMessageId, threadId: options.threadId, content: options.input,
          sendAt: options.sendAt === undefined ? queue?.sendAt ?? null : options.sendAt, updatedAt: 2, createdAt: 1 };
        return queue;
      },
    },
  };
  const outbox = openBbChatOutbox(':memory:');
  closeLedger = outbox.close;
  const bindings: BbChatBindings = {
    async bind(input) {
      trace.push('bind');
      if (scenarios.bindUnavailable) { throw new Error('Binding unavailable'); }
      return binding = { ...input, scope_revision: '1', archived_at_ms: null, library_id: activeSession.libraryId, model: null };
    },
    async find(id) { return binding?.chat_id === id ? binding : null; },
    async list() { return binding ? [binding] : []; },
    async adoption(chatId) {
      if (adoption.row?.chatId !== chatId) { return null; }
      return { scope: adoption.row.scope, title: adoption.row.title };
    },
    async authorize() {
      trace.push('grant');
      if (scenarios.grantUnavailable) { throw new Error('Unavailable'); }
    },
    async dispatched(_binding, messageId) {
      if (scenarios.ackUnavailable) { throw new Error('Unavailable'); }
      receipts.push(messageId);
    },
    async archive() {}, async restore() {}, async resolveSources() { return []; },
  };
  let activeSession = { client: { threads }, hostId: 'host', projectId: 'project', libraryId: 'lib', workspace: '/skaz-private' };
  const warn = vi.fn();
  const service = createBbChatService({ bindings, outbox, warn, beforePrompt, getSession: () => activeSession });
  const switchLibrary = () => {
    activeSession = { ...activeSession, libraryId: 'other-lib', projectId: 'other-project' };
  };
  const request: BbChatSend = { op: 'send', requestId: randomUUID(), providerId: 'acp-hermes-agent', scope: { kind: 'all' }, context: {},
    input: { text: 'Check the material', mentions: [], quotes: [], attachments: [] } };
  const setQueue = (item: ChatSdkQueueItem & { threadId: string }) => { queue = item; };
  const reconnect = () => { activeSession = { ...activeSession, client: { threads } }; };
  return { ...service, outbox, warn, reconnect, request, trace, receipts, scenarios, adoption, switchLibrary, threads, thread, bindings, setQueue, binding: () => binding };
}

it('rechecks account delivery before releasing a prepared draft and again at Send now',async()=>{
  const check=vi.fn(async(_provider:string,_model?:string|null)=>{});
  const {dispatch,request,threads,bindings,trace,binding}=setup(undefined,check);
  const denied=new BbChatError('BB_ACCOUNT_UNAVAILABLE','Check the selected account.');
  const model='openai-codex:fixture';
  request.model=model;
  const original=bindings.authorize;
  bindings.authorize=async row=>{
    await original(row);
    check.mockRejectedValueOnce(denied);
    bindings.authorize=original;
  };
  request.accountRevision='a'.repeat(32);
  expect(await dispatch(request)).toMatchObject({kind:'error',code:denied.code});
  expect(trace).not.toContain('release');
  expect(check).toHaveBeenCalledWith('acp-hermes-agent',model,request.accountRevision);
  const stored=binding();
  if (!stored) {throw new Error('No binding');}
  stored.model=model;
  const sent=await dispatch(request);
  if (sent.kind!=='sent') {throw new Error('No message');}
  check.mockRejectedValueOnce(denied);
  const send=vi.spyOn(threads.queuedMessages,'send');
  expect(await dispatch({op:'queueSend',chatId:sent.chatId,queuedId:'row'})).toMatchObject({kind:'error',code:denied.code});
  expect(check).toHaveBeenLastCalledWith('acp-hermes-agent',model);
  expect(send).not.toHaveBeenCalled();
});

it.each(['question','plan'])('checks the queued account before Send now for a %s',async(kind)=>{
  const {dispatch,request,threads,bindings}=setup();
  if (kind==='plan') {request.input.text=planMessage([{action:'Remove',step:2,text:'Optional task'}]);}
  const sent=await dispatch(request);
  if (sent.kind!=='sent') {throw new Error('No message');}
  const blocked=new BbChatError('BB_ACCOUNT_CHANGED','Review the queued question.');
  bindings.checkDispatch=vi.fn().mockRejectedValue(blocked);
  bindings.recompose=async()=>kind==='plan' ? null : {input:request.input,context:{}};
  bindings.compose=vi.fn().mockResolvedValue('new authorization');
  const update=vi.spyOn(threads.queuedMessages,'update');
  const send=vi.spyOn(threads.queuedMessages,'send');
  const target={chatId:sent.chatId,queuedId:'row'};
  expect(await dispatch({op:'queueSend',...target})).toMatchObject({kind:'error',code:blocked.code});
  expect(bindings.compose).not.toHaveBeenCalled();
  expect(update).not.toHaveBeenCalled();
  expect(send).not.toHaveBeenCalled();
  threads.queuedMessages.delete=vi.fn().mockResolvedValue({ok:true});
  expect(await dispatch({op:'queueDelete',...target})).toMatchObject({kind:'done'});
});

describe('CH-38 idle receipt reconciliation', () => {
  const signal = new AbortController().signal;
  async function released() {
    const fixture = setup();
    const {dispatch,request,thread,threads,trace} = fixture;
    const reply = await dispatch(request);
    if (reply.kind !== 'sent' || reply.delivery !== 'queued') {throw new Error('Missing queued request');}
    thread.status = 'idle';
    const threadId = thread.id;
    const [item] = await threads.queuedMessages.list({threadId});
    if (!item) {throw new Error('Missing queued item');}
    const requested = {type:'client/turn/requested',threadId,seq:1,data:{requestId:'native',input:item.content}};
    const accepted = {type:'turn/input/accepted',threadId,seq:3,scope:{kind:'turn',turnId:'turn'},
      data:{clientRequestId:'native'}};
    trace.length=0;
    return {...fixture,requested,accepted,item,chatId:reply.chatId,signal};
  }
  it('keeps the actual queue, active threads and pending decisions busy before reading any receipt', async () => {
    const {deliveryBusy,threads,thread,signal,requested,accepted,outbox,request} = await released();
    const events = vi.fn(async () => [accepted,requested]);
    threads.events.list=events;
    expect(await deliveryBusy(signal)).toBe(true);
    threads.queuedMessages.list=async()=>[];
    thread.status='active';
    expect(await deliveryBusy(signal)).toBe(true);
    thread.status='idle';
    thread.hasPendingInteraction=true;
    expect(await deliveryBusy(signal)).toBe(true);
    expect(events).not.toHaveBeenCalled();
    expect(outbox.get(request.requestId)?.phase).toBe('queued');
  });
  it('leaves unproven deliveries untouched, including a receipt in visible text and nested or mismatched acceptances', async () => {
    const {deliveryBusy,threads,signal,requested,accepted,outbox,request,trace,receipts} = await released();
    threads.queuedMessages.list=async()=>[];
    const visible = { ...requested,data:{requestId:'native',input:[{type:'text',text:'SKAZ transport receipt '+request.requestId}]} };
    for (const page of [[], [requested], [accepted], [accepted,visible], [accepted,{...requested,threadId:'elsewhere'}],
      [requested,{...accepted,seq:0}], [accepted,{...requested,parentToolCallId:'nested'}],
      [requested,{...accepted,data:{clientRequestId:'another'}}], [requested,{...accepted,threadId:'another'}],
      [requested,{...accepted,scope:{kind:'thread'}}], [requested,{...accepted,data:{...accepted.data,parentToolCallId:'nested'}}]]) {
      threads.events.list=async()=>page;
      expect(await deliveryBusy(signal)).toBe(true);
      expect(outbox.get(request.requestId)?.phase).toBe('queued');
    }
    threads.events.list=unsupported;
    expect(await deliveryBusy(signal)).toBe(true);
    expect(trace).toEqual([]);
    expect(receipts).toEqual([]);
  });
  it('keeps the accepted ID across event pages and never resets the current turn budget', async () => {
    const {deliveryBusy,signal,threads,requested,accepted,outbox,request,trace,receipts,dispatch} = await released();
    threads.queuedMessages.list=async()=>[];
    const events = vi.fn<typeof threads.events.list>().mockResolvedValueOnce([
      ...Array.from({length:99},(_,i)=>({...accepted,seq:102-i,data:{clientRequestId:'other'}})),accepted,
    ]).mockResolvedValueOnce([requested]);
    threads.events.list=events;
    expect(await deliveryBusy(signal)).toBe(false);
    expect(events).toHaveBeenLastCalledWith(expect.objectContaining({beforeSeq:3,threadId:requested.threadId}));
    expect(outbox.get(request.requestId)?.phase).toBe('sent');
    expect(await dispatch(request)).toMatchObject({delivery:'sent'});
    expect(trace).toEqual([]);
    expect(receipts).toEqual([]);
  });
  it.each(['reconnect','switchLibrary'] as const)('discards old results after %s during event read', async change => {
    const fixture = await released();
    const {deliveryBusy,signal,threads,accepted,requested,outbox,request} = fixture;
    threads.queuedMessages.list=async()=>[];
    threads.events.list=async()=>{fixture[change]();return [accepted,requested];};
    await expect(deliveryBusy(signal)).rejects.toMatchObject({code:'BB_LIBRARY_CHANGED'});
    expect(outbox.get(request.requestId)?.phase).toBe('queued');
  });
  it('does not overwrite a concurrent cancellation and preserves its pending backend acknowledgement', async () => {
    const {deliveryBusy,signal,threads,accepted,requested,outbox,request,item,chatId} = await released();
    threads.queuedMessages.list=async()=>[];
    threads.events.list=async()=>{
      outbox.cancelQueued?.(chatId,item.id,request.requestId);
      return [accepted,requested];
    };
    expect(await deliveryBusy(signal)).toBe(false);
    expect(outbox.get(request.requestId)?.phase).toBe('cancelled');
    expect(outbox.cancelledRequests?.('lib',requested.threadId,chatId)).toEqual([{requestId:request.requestId,pending:true}]);
  });
  it('skips other libraries and refuses to examine events when the native thread no longer matches', async () => {
    const {deliveryBusy,signal,threads,thread,accepted,requested,outbox,request,switchLibrary} = await released();
    threads.queuedMessages.list=async()=>[];
    const events=vi.fn(async()=>[accepted,requested]);
    threads.events.list=events;
    thread.providerId='codex';
    expect(await deliveryBusy(signal)).toBe(true);
    switchLibrary();
    expect(await deliveryBusy(signal)).toBe(false);
    expect(events).not.toHaveBeenCalled();
    expect(outbox.get(request.requestId)?.phase).toBe('queued');
  });
});

describe('CH-38 Stop during send', () => {
  it('cancels a cold send before readiness and never releases it after startup finishes', async () => {
    const {dispatch,request,trace,outbox} = setup();
    const cold=barrier();
    const send=dispatch(request,()=>cold.wait);
    const double=dispatch(request,()=>cold.wait);
    expect(await dispatch({op:'cancelSend',requestId:request.requestId})).toEqual({kind:'done'});
    expect(await send).toEqual({kind:'sendCancelled'});
    expect(await double).toEqual({kind:'sendCancelled'});
    cold.release();
    await cold.wait;
    expect(trace).toEqual([]);
    expect(outbox.get(request.requestId)).toBeNull();
    expect(await dispatch(request)).toMatchObject({kind:'sent',delivery:'queued'});
  });
  it('removes only a verified reservation when stopped during prompt preparation', async () => {
    const {dispatch,request,threads,bindings,trace,outbox} = setup();
    const started=barrier();
    const prepared=barrier();
    bindings.compose=async()=>{started.release();await prepared.wait;return 'Prepared';};
    const remove=vi.fn<typeof threads.queuedMessages.delete>().mockResolvedValue({ok:true});
    threads.queuedMessages.delete=remove;
    const cancel=vi.fn(async()=>{});
    bindings.cancelQueued=cancel;
    const send=dispatch(request);
    await started.wait;
    expect(await dispatch({op:'cancelSend',requestId:request.requestId})).toEqual({kind:'done'});
    prepared.release();
    expect(await send).toEqual({kind:'sendCancelled'});
    expect(trace).toEqual(['reserve','bind']);
    expect(remove).toHaveBeenCalledExactlyOnceWith({threadId:'hidden-native-thread',queuedMessageId:'row'});
    expect(outbox.get(request.requestId)?.phase).toBe('cancelled');
    expect(cancel).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({thread_id:'hidden-native-thread'}),request.requestId);
  });

  it('does not issue Stop against the prior answer if its new question is still queued', async () => {
    const {dispatch,request,threads,thread,outbox}=setup();
    const reply=await dispatch(request);
    if (reply.kind !== 'sent') {throw new Error('Missing receipt');}
    thread.status='active';
    const remove=vi.fn<typeof threads.queuedMessages.delete>().mockResolvedValue({ok:true});
    threads.queuedMessages.delete=remove;
    const stop=vi.spyOn(threads,'stop');
    expect(await dispatch({op:'stop',chatId:reply.chatId,requestId:request.requestId})).toEqual({kind:'sendCancelled'});
    expect(remove).toHaveBeenCalledExactlyOnceWith({threadId:thread.id,queuedMessageId:'row'});
    expect(outbox.get(request.requestId)?.phase).toBe('cancelled');
    expect(stop).not.toHaveBeenCalled();
  });
  it.each(['prepared','released'])('preserves the draft after verified %s withdrawal with durable cleanup pending', async stage => {
    const {dispatch,request,threads,thread,bindings,binding,outbox,warn}=setup();
    const cleanup=vi.fn().mockRejectedValueOnce(new Error('PRIVATE')).mockResolvedValue(undefined);
    bindings.cancelQueued=cleanup;
    threads.queuedMessages.delete=vi.fn().mockResolvedValue({ok:true});
    if (stage==='prepared') {
      bindings.compose=async()=>{
        await dispatch({op:'cancelSend',requestId:request.requestId});
        return 'PRIVATE';
      };
    }
    const sent=await dispatch(request);
    const chatId=binding()?.chat_id;
    if (!chatId) {throw new Error('Missing binding');}
    const stopped=stage==='prepared'?sent:await dispatch({op:'stop',chatId,requestId:request.requestId});
    expect(stopped).toEqual({kind:'sendCancelled'});
    expect(outbox.cancelledRequests?.('lib',thread.id,chatId)).toEqual([{requestId:request.requestId,pending:true}]);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(warn.mock.calls)).not.toMatch(/PRIVATE|Check the material/);
    threads.queuedMessages.list=async()=>[];
    threads.timeline=async()=>({rows:[],maxSeq:0,timelinePage:{olderCursor:null}});
    expect(await dispatch({op:'snapshot',chatId})).toMatchObject({kind:'snapshot'});
    expect(outbox.cancelledRequests?.('lib',thread.id,chatId)).toEqual([]);
    expect(cleanup).toHaveBeenCalledTimes(2);
    expect(threads.queuedMessages.delete).toHaveBeenCalledTimes(1);
  });
  it('never claims a delayed cleanup without a durable acknowledgement record', async () => {
    const {dispatch,request,threads,bindings,outbox}=setup();
    const sent=await dispatch(request);
    if (sent.kind!=='sent') {throw new Error('Missing receipt');}
    bindings.cancelQueued=unsupported;
    threads.queuedMessages.delete=vi.fn().mockResolvedValue({ok:true});
    outbox.cancelledRequests=()=>[];
    expect(await dispatch({op:'stop',chatId:sent.chatId,requestId:request.requestId}))
      .toMatchObject({kind:'error',code:'BB_SYNC_PENDING'});
  });
  it('does not remove a reservation replaced by a different request while preparing', async () => {
    const {dispatch,request,threads,thread,bindings,setQueue,outbox}=setup();
    const remove=vi.spyOn(threads.queuedMessages,'delete');
    bindings.compose=async()=>{
      setQueue({id:'row',threadId:thread.id,content:[{type:'text',text:'Other message'}],
        sendAt:Date.now()+100*365*24*60*60*1000,updatedAt:2,createdAt:1});
      await dispatch({op:'cancelSend',requestId:request.requestId});
      return 'Earlier input';
    };
    expect(await dispatch(request)).toMatchObject({kind:'sent',delivery:'uncertain'});
    expect(remove).not.toHaveBeenCalled();
    expect(outbox.get(request.requestId)?.phase).not.toBe('cancelled');
  });
  it('returns the actual delivery for Stop after release and ignores cancellation of an unrelated request', async () => {
    const started=barrier();
    const sent=barrier();
    const {dispatch,request,threads}=setup(async()=>{started.release();await sent.wait;});
    const remove=vi.spyOn(threads.queuedMessages,'delete');
    const send=dispatch(request);
    await dispatch({op:'cancelSend',requestId:randomUUID()});
    await started.wait;
    await dispatch({op:'cancelSend',requestId:request.requestId});
    sent.release();
    expect(await send).toMatchObject({kind:'sent',delivery:'queued'});
    expect(remove).not.toHaveBeenCalled();
  });
  it('never applies delayed Stop to a newly connected client or an unverified request', async () => {
    const {dispatch,request,threads,thread,reconnect}=setup();
    const reply=await dispatch(request);
    if (reply.kind !== 'sent') {throw new Error('Missing receipt');}
    thread.status='starting';
    const stop=vi.spyOn(threads,'stop');
    const [item]=await threads.queuedMessages.list({threadId:thread.id});
    threads.queuedMessages.list=async()=>[];
    threads.events.list=async()=>{
      reconnect();
      return [{type:'client/turn/requested',threadId:thread.id,seq:1,data:{requestId:'native',input:item?.content}}];
    };
    const action={op:'stop' as const,chatId:reply.chatId};
    expect(await dispatch({...action,requestId:randomUUID()})).toMatchObject({kind:'error',code:'BB_STOP_UNCONFIRMED'});
    expect(await dispatch({...action,requestId:request.requestId})).toMatchObject({kind:'error',code:'BB_LIBRARY_CHANGED'});
    expect(stop).not.toHaveBeenCalled();
  });
  it('rechecks a no-op startup Stop against the same accepted turn and never stops its successor', async () => {
    const {dispatch,request,threads,thread}=setup();
    const reply=await dispatch(request);
    if (reply.kind !== 'sent') {throw new Error('Missing receipt');}
    const target={op:'stop' as const,chatId:reply.chatId,requestId:request.requestId};
    const threadId=thread.id;
    const [item]=await threads.queuedMessages.list({threadId});
    threads.queuedMessages.list=async()=>[];
    const requested={threadId,type:'client/turn/requested',seq:1,data:{requestId:'native',input:item?.content}};
    const scope={kind:'turn',turnId:'answer'};
    const accepted={threadId,type:'turn/input/accepted',seq:8,scope,data:{clientRequestId:'native'}};
    const interrupted={threadId,type:'system/thread/interrupted',seq:9,data:{reason:'manual-stop'}};
    const completed={threadId,type:'turn/completed',seq:10,scope,data:{status:'interrupted'}};
    thread.status='starting';
    const stop=vi.fn<typeof threads.stop>().mockImplementation(async()=>{
      thread.status=thread.status==='starting'?'active':'idle';
      return {ok:true,status:'idle'};
    });
    threads.stop=stop;
    threads.events.list=async()=>thread.status==='starting'?[requested]:
      thread.status==='active'?[accepted,requested]:[completed,interrupted,accepted,requested];
    expect(await dispatch(target)).toEqual({kind:'done'});
    expect(stop).toHaveBeenCalledTimes(2);
    thread.status='active';
    threads.events.list=async()=>[{...requested,seq:11,data:{requestId:'another',input:[]}},completed,interrupted,accepted,requested];
    await dispatch(target);
    expect(stop).toHaveBeenCalledTimes(2);
  });
});

it('keeps the last plan on read failure only in that session and in its own answer', async () => {
  const { dispatch, request, thread, threads, warn, reconnect } = setup();
  const sent = await dispatch(request);
  if (sent.kind !== 'sent') { throw new Error('Expected a bound chat'); }
  const threadId = thread.id;
  const answer = { threadId, turnId: 'a', kind: 'conversation', role: 'assistant', id: 'answer',
    sourceSeqStart: 10, sourceSeqEnd: 11, createdAt: 10, text: 'First answer' };
  const rows: Array<unknown> = [answer];
  threads.timeline = async () => ({ rows, maxSeq: 17, timelinePage: { olderCursor: null } });
  threads.events.list = async ({ types }) => types.includes('item/completed') ? [{
    threadId, type: 'item/completed', scope: { kind: 'turn', turnId: 'a' }, createdAt: 4, seq: 4,
    data: { item: { type: 'planSteps', steps: [{ step: 'Check', status: 'active' }] } },
  }] : [];
  const read = async () => {
    const reply = await dispatch({ op: 'snapshot', chatId: sent.chatId });
    if (reply.kind !== 'snapshot') { throw new Error('Expected a snapshot'); }
    return reply.chat;
  };
  const original = (await read()).plan;
  expect(original).toMatchObject({ turnId: 'a', ended: true, steps: [{ text: 'Check', status: 'pending' }] });
  threads.events.list = async () => { throw new Error('sensitive event details'); };
  expect((await read()).plan).toEqual(original);
  expect(warn).toHaveBeenCalledWith(expect.stringMatching(/plan/i));
  expect(JSON.stringify(warn.mock.calls)).not.toContain('sensitive event details');
  rows.push({ ...answer, id: 'second', turnId: 'b', sourceSeqStart: 14, sourceSeqEnd: 15 });
  const next = await read();
  expect(next.plan).toBeUndefined();
  expect(next.messages[0]?.bbAssistant?.plan).toEqual(original);
  expect(next.messages[1]?.bbAssistant?.plan).toBeUndefined();
  reconnect();
  expect((await read()).messages[0]?.bbAssistant?.plan).toBeUndefined();
});

it('restores an engine archive left behind by a refused deletion before restoring the binding', async () => {
  const { dispatch, request, threads, thread, binding, bindings } = setup();
  await dispatch(request);
  const row = binding();
  if (!row) { throw new Error('Expected a bound thread'); }
  Object.assign(row, { archived_at_ms: 1 });
  Object.assign(thread, { archivedAt: 2 });
  const unarchive = vi.fn().mockResolvedValue(undefined);
  Object.assign(threads, { unarchive });
  const restore = vi.spyOn(bindings, 'restore');
  expect(await dispatch({ op: 'restore', chatId: row.chat_id })).toEqual({ kind: 'done' });
  expect(unarchive).toHaveBeenCalledExactlyOnceWith({ threadId: thread.id });
  expect(unarchive).toHaveBeenCalledBefore(restore);
});

it('starts the independent snapshot reads together and keeps the active pending state', async () => {
  const { dispatch, request, threads, thread } = setup();
  const sent = await dispatch(request);
  if (sent.kind !== 'sent') { throw new Error('Expected a bound chat'); }
  thread.status = 'active';
  const reading = barrier();
  const timeline = vi.fn<BbChatSdk['threads']['timeline']>().mockResolvedValue({
    rows: [], maxSeq: 2, timelinePage: { olderCursor: null },
  });
  const settings = vi.fn<BbChatSdk['threads']['defaultExecutionOptions']>().mockRejectedValue(new Error('Unavailable'));
  threads.get = async () => { await reading.wait; return thread; };
  threads.timeline = timeline;
  threads.defaultExecutionOptions = settings;
  threads.interactions = { async list() { return [{ status: 'pending' }]; } };
  const snapshot = dispatch({ op: 'snapshot', chatId: sent.chatId });
  try {
    await vi.waitFor(() => expect(timeline).toHaveBeenCalledOnce(), { timeout: 350 });
    expect(settings).toHaveBeenCalledOnce();
  } finally { reading.release(); }
  expect(await snapshot).toMatchObject({ kind: 'snapshot', chat: { state: 'answering', waiting_for_user: true, cursor: 2 } });
});

async function activeTurn() {
  const service = setup();
  const { request, threads, dispatch, thread } = service;
  threads.queuedMessages.send = async () => ({ delivery: 'sent' });
  const first = await dispatch({ ...request, mode: 'steer' });
  if (first.kind !== 'sent') { throw new Error('Expected a running turn'); }
  thread.status = 'active';
  const change: BbChatSend = { ...request, mode: 'steer', chatId: first.chatId, requestId: randomUUID(),
    input: { ...request.input, text: planMessage([{ action: 'Remove', step: 2, text: 'Optional task' }]) } };
  return { ...service, change };
}

describe('BB plan steering', () => {
  it('sends edits directly to the active thread once, with the private receipt and no placeholder', async () => {
    const { dispatch, change, thread, threads, trace, receipts, request } = await activeTurn();
    const send = vi.fn<BbChatSdk['threads']['send']>().mockResolvedValue({ delivery: 'sent' });
    threads.send = send;
    trace.length = 0;
    expect(await dispatch(change)).toMatchObject({ kind: 'sent', delivery: 'sent', chatId: change.chatId });
    expect(await dispatch(change)).toMatchObject({ kind: 'sent', delivery: 'sent' });
    expect(send).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenCalledWith({
      threadId: thread.id, permissionMode: 'accept-edits', mode: 'steer',
      input: [{ type: 'text', text: change.input.text },
        receiptReference(change.requestId)],
    });
    expect(trace).toEqual(['grant']);
    expect(receipts).toEqual([request.requestId, change.requestId]);
  });

  it('leaves the running receipt intact for queued edits and rejects a provider mismatch', async () => {
    const { dispatch, change, threads, receipts, request } = await activeTurn();
    const send = vi.fn<BbChatSdk['threads']['send']>().mockResolvedValue({ delivery: 'queued' });
    threads.send = send;
    expect(await dispatch({ ...change, providerId: 'codex', requestId: randomUUID() }))
      .toMatchObject({ kind: 'error', code: 'BB_PROVIDER_FIXED' });
    expect(send).not.toHaveBeenCalled();
    expect(await dispatch(change)).toMatchObject({ kind: 'sent', delivery: 'queued' });
    expect(receipts).toEqual([request.requestId]);
  });

  it('keeps an idle plan edit on the ordinary held-message path', async () => {
    const { dispatch, change, threads, thread, receipts, request } = await activeTurn();
    thread.status = 'idle';
    const held: ChatSdkQueueItem & { threadId: string } = { id: 'plan-edit', threadId: thread.id, content: [], sendAt: null, updatedAt: 2, createdAt: 1 };
    const send = vi.fn<BbChatSdk['threads']['send']>(async ({ input, sendAt }) => {
      held.content = input;
      held.sendAt = sendAt ?? null;
      return { delivery: 'queued', queuedMessage: held };
    });
    threads.send = send;
    threads.queuedMessages.list = async () => [held];
    const update = vi.fn<BbChatSdk['threads']['queuedMessages']['update']>().mockResolvedValue(held);
    threads.queuedMessages.update = update;
    expect(await dispatch({ ...change, mode: 'auto' })).toMatchObject({ kind: 'sent', delivery: 'queued' });
    expect(send).toHaveBeenCalledWith(expect.objectContaining({ threadId: thread.id, mode: 'queue-if-active' }));
    expect(update).toHaveBeenCalledWith(expect.objectContaining({
      queuedMessageId: held.id, sendAt: null, input: [
        { type: 'text', text: change.input.text },
        receiptReference(change.requestId),
      ],
    }));
    expect(receipts).toEqual([request.requestId]);
  });

  it('recovers only this thread’s receipt after a lost reply, without resending the edit', async () => {
    const { dispatch, change, thread, threads, receipts, request } = await activeTurn();
    const send = vi.fn<BbChatSdk['threads']['send']>().mockRejectedValue(new Error('Lost response'));
    threads.send = send;
    expect(await dispatch(change)).toMatchObject({ kind: 'sent', delivery: 'uncertain' });
    const data = { input: send.mock.calls[0]?.[0].input };
    threads.events.list = async () => [{ type: 'client/turn/requested', threadId: 'other', data }];
    expect(await dispatch(change)).toMatchObject({ kind: 'sent', delivery: 'uncertain' });
    expect(receipts).toEqual([request.requestId]);
    threads.events.list = async () => [{ type: 'client/turn/requested', threadId: thread.id, data }];
    expect(await dispatch(change)).toMatchObject({ kind: 'sent', delivery: 'sent' });
    expect(receipts).toEqual([request.requestId, change.requestId]);
    expect(send).toHaveBeenCalledTimes(1);
  });
});

describe('C5 trusted send', () => {
  it('leaves a queued receipt pending until dispatch and reuses it for a manual Send now', async () => {
    const { dispatch, request, receipts, threads } = setup();
    const result = await dispatch(request);
    if (result.kind !== 'sent') { throw new Error('Expected a queued message.'); }
    expect(receipts).toEqual([]);
    threads.queuedMessages.send = async () => {
      expect(receipts).toEqual([]);
      return { delivery: 'sent' };
    };
    expect(await dispatch({ op: 'queueSend', chatId: result.chatId, queuedId: 'row' })).toMatchObject({ kind: 'done' });
    expect(receipts).toEqual([request.requestId]);
  });

  it('selects the steering message receipt on explicit dispatch', async () => {
    const { dispatch, request, receipts, threads } = setup();
    threads.queuedMessages.send = async () => ({ delivery: 'sent' });
    expect(await dispatch({ ...request, mode: 'steer' })).toMatchObject({ kind: 'sent' });
    expect(receipts).toEqual([request.requestId]);
  });

  it('keeps the running answer on its original receipt when Send now is queued or fails', async () => {
    const { dispatch, request, receipts, threads, thread } = setup();
    threads.queuedMessages.send = async () => ({ delivery: 'sent' });
    const first = await dispatch({ ...request, mode: 'steer' });
    if (first.kind !== 'sent') { throw new Error('Expected a running answer.'); }
    thread.status = 'active';
    const next = randomUUID();
    threads.queuedMessages.list = async () => [{ id: 'next', createdAt: 2, updatedAt: 2, sendAt: null,
      content: [{ type: 'text', text: 'Next' }, { type: 'text', text: `SKAZ transport receipt ${next}`, visibility: 'agent-only' }] }];
    const sendNow = () => dispatch({ op: 'queueSend', chatId: first.chatId, queuedId: 'next' });
    threads.queuedMessages.send = async () => ({ delivery: 'queued' });
    expect(await sendNow()).toMatchObject({ kind: 'done', delivery: 'queued' });
    expect(receipts).toEqual([request.requestId]);
    threads.queuedMessages.send = async () => { throw new Error('Disconnected'); };
    expect(await sendNow()).toMatchObject({ kind: 'error' });
    expect(receipts).toEqual([request.requestId]);
    threads.queuedMessages.send = async () => ({ delivery: 'sent' });
    expect(await sendNow()).toMatchObject({ kind: 'done', delivery: 'sent' });
    expect(receipts).toEqual([request.requestId, next]);
  });

  it('does not activate a steering receipt on a failed update or deferred send', async () => {
    const { dispatch, request, threads, receipts, scenarios } = setup();
    scenarios.loseBeforeRelease = true;
    expect(await dispatch({ ...request, mode: 'steer' })).toMatchObject({ delivery: 'uncertain' });
    expect(receipts).toEqual([]);
    scenarios.loseBeforeRelease = false;
    threads.queuedMessages.send = async () => ({ delivery: 'queued' });
    expect(await dispatch({ ...request, mode: 'steer' })).toMatchObject({ delivery: 'queued' });
    expect(receipts).toEqual([]);
  });

  it('preserves confirmed delivery even if recording the steering receipt fails', async () => {
    const { dispatch, request, threads, scenarios, trace } = setup();
    scenarios.ackUnavailable = true;
    threads.queuedMessages.send = async () => ({ delivery: 'sent' });
    const send = () => dispatch({ ...request, mode: 'steer' });
    expect(await send()).toMatchObject({ kind: 'sent', delivery: 'sent' });
    expect(await send()).toMatchObject({ kind: 'sent', delivery: 'sent' });
    expect(trace.filter((item) => item === 'release')).toHaveLength(1);
  });

  it('rejects a historical retry before dispatching the exact currently failed native request', async () => {
    const { dispatch, request, threads, thread, trace } = setup();
    const started = await dispatch(request);
    if (started.kind !== 'sent') { throw new Error('Expected chat reservation.'); }
    thread.failedTurn = { turnRequestId: 'failed-request', inputAccepted: false, retryQueued: false };
    const row = { kind: 'conversation', role: 'user', initiator: 'user', threadId: thread.id, createdAt: 1000, text: 'Question' };
    threads.timeline = async () => ({ rows: [
      { ...row, id: 'historical', sourceSeqStart: 1, sourceSeqEnd: 1 },
      { ...row, id: 'current', sourceSeqStart: 8, sourceSeqEnd: 8 },
    ], maxSeq: 10, timelinePage: { olderCursor: null } });
    threads.events.list = async () => [{ type: 'client/turn/requested', threadId: thread.id, seq: 8,
      data: { requestId: 'failed-request' } }];
    threads.retry = async (args) => {
      expect(args).toEqual({ threadId: thread.id, turnRequestId: 'failed-request' });
      trace.push('retry');
      return { ok: true, delivery: 'queued', turnRequestId: 'retry-request', attempt: 1 };
    };
    expect(await dispatch({ op: 'retry', chatId: started.chatId, messageId: 'historical' }))
      .toMatchObject({ kind: 'error', code: 'BB_RETRY_UNAVAILABLE' });
    expect(trace.filter((step) => step === 'retry')).toEqual([]);
    expect(await dispatch({ op: 'retry', chatId: started.chatId, messageId: 'current' })).toEqual({ kind: 'done', delivery: 'queued' });
    expect(trace.filter((step) => step === 'retry')).toEqual(['retry']);
  });

  it('withholds a delivery confirmation if the library changed while BB accepted the message', async () => {
    const { dispatch, next, threads, switchLibrary, reserved } = await followUp();
    reserved.release();
    const release = threads.queuedMessages.update;
    threads.queuedMessages.update = async options => {
      const result = await release(options);
      switchLibrary();
      return result;
    };
    expect(await dispatch(next)).toMatchObject({ kind: 'error', code: 'BB_LIBRARY_CHANGED', retainRequestId: true });
  });

  it('exports only assistant rows with exact completed evidence and preserves interrupted questions', async () => {
    const { dispatch, snapshotForContent, request, threads, thread } = setup();
    const started = await dispatch(request);
    expect(started.kind).toBe('sent');
    if (started.kind !== 'sent') { throw new Error('Expected chat reservation.'); }
    const row = { kind: 'conversation', threadId: thread.id, createdAt: 1000 };
    threads.timeline = async () => ({ rows: [
      { ...row, turnId: 'interrupted', id: 'u-interrupted', role: 'user', initiator: 'user', sourceSeqStart: 2,
        text: 'This question still belongs in the conversation.' },
      { ...row, turnId: 'interrupted', id: 'partial', role: 'assistant', sourceSeqStart: 3, text: 'Partial fragment.' },
      { ...row, turnId: 'completed', id: 'answer', role: 'assistant', sourceSeqStart: 6, text: 'Final answer.' },
      { ...row, turnId: 'unknown', id: 'unknown', role: 'assistant', sourceSeqStart: 9, text: 'No completion proof.' },
    ], maxSeq: 12, timelinePage: { olderCursor: null } });
    threads.events.list = async (query) => {
      expect(query).toEqual({ threadId: 'hidden-native-thread', order: 'desc', types: ['turn/completed'],
        afterSeq: 2, beforeSeq: 13, limit: 100 });
      return [
        { type: 'turn/completed', threadId: 'other-thread', seq: 12,
          scope: { kind: 'turn', turnId: 'unknown' }, data: { status: 'completed' } },
        { type: 'turn/completed', threadId: query.threadId, seq: 8,
          scope: { kind: 'turn', turnId: 'completed' }, data: { status: 'completed' } },
        { type: 'turn/completed', threadId: query.threadId, seq: 4,
          scope: { kind: 'turn', turnId: 'interrupted' }, data: { status: 'interrupted' } },
      ];
    };
    const result = await snapshotForContent({ op: 'snapshot', chatId: started.chatId });
    expect(result).toMatchObject({ kind: 'snapshot', chat: { messages: [
      { id: 'u-interrupted', role: 'user' }, { id: 'bb-turn:completed', role: 'assistant', state: 'done' },
    ] } });
  });

  it('adopts only the approved shell ID and uses its server-owned finding scope', async () => {
    const { dispatch, request, trace, adoption, binding } = setup();
    const forgedScope = { kind: 'finding', finding_id: 'fake' } as const;
    expect(await dispatch({ ...request, requestId: randomUUID(), scope: forgedScope }))
      .toMatchObject({ kind: 'error', code: 'BB_SCOPE_REQUIRED' });
    expect(trace).toEqual([]);

    const approved = { chatId: 'trusted-shell', title: 'Discussion', scope: { kind: 'finding', finding_id: 'trusted' } } as const;
    adoption.row = approved;
    expect(await dispatch({ op: 'snapshot', chatId: approved.chatId })).toEqual({ kind: 'adoptable', ...approved });
    expect(await dispatch({ ...request, chatId: approved.chatId, scope: forgedScope }))
      .toMatchObject({ kind: 'sent', chatId: approved.chatId, delivery: 'queued' });
    expect(binding()).toMatchObject({ chat_id: approved.chatId, scope: approved.scope, title: approved.title });
  });

  it('opens an Explore conversation only from its prepared shell and keeps it out of the chat list', async () => {
    for (const scope of [{ kind: 'topic', topic_id: 'topic-1' }, { kind: 'explore' }] as const) {
      const { dispatch, request, trace, adoption, binding, threads } = setup();
      threads.timeline = async () => ({ rows: [], maxSeq: 0, timelinePage: { olderCursor: null } });
      expect(await dispatch({ ...request, requestId: randomUUID(), scope }))
        .toMatchObject({ kind: 'error', code: 'BB_SCOPE_REQUIRED' });
      expect(trace).toEqual([]);

      adoption.row = { chatId: 'explore-shell', title: 'Agents', scope };
      expect(await dispatch({ ...request, chatId: 'explore-shell', scope: { kind: 'all' } }))
        .toMatchObject({ kind: 'sent', chatId: 'explore-shell' });
      expect(binding()).toMatchObject({ scope });
      // The window reads from the snapshot that this conversation belongs to Explore, and to which topic.
      expect(await dispatch({ op: 'snapshot', chatId: 'explore-shell' }))
        .toMatchObject({ kind: 'snapshot', explore: scope.kind === 'topic' ? { topicId: 'topic-1' } : {} });
      for (const search of [undefined, 'Agents']) {
        expect(await dispatch({ op: 'list', search })).toMatchObject({ kind: 'list', chats: [], boundChatIds: ['explore-shell'] });
      }
      expect(await dispatch({ op: 'list', limit: 10, offset: 0 })).toMatchObject({ chats: [], total: 0 });
    }
  });

  it('requires explicit provider selection before creating a new native chat', async () => {
    const { dispatch, request, trace } = setup();
    expect(await dispatch({ ...request, providerId: undefined }))
      .toMatchObject({ kind: 'error', code: 'BB_PROVIDER_REQUIRED' });
    expect(trace).toEqual([]);
  });

  it('never binds an interrupted native reservation to the newly active library', async () => {
    const { dispatch, request, trace, scenarios, switchLibrary, binding } = setup();
    scenarios.bindUnavailable = true;
    expect(await dispatch(request)).toMatchObject({ kind: 'error', retainRequestId: true });
    expect(trace).toEqual(['reserve', 'bind']);
    switchLibrary();
    scenarios.bindUnavailable = false;
    expect(await dispatch(request)).toMatchObject({ kind: 'error', code: 'BB_LIBRARY_CHANGED' });
    expect(binding()).toBeNull();
    expect(trace).toEqual(['reserve', 'bind']);
  });

  it('rejects competing changes to one chat while its native release is deferred', async () => {
    const started = barrier();
    const finish = barrier();
    const { dispatch, request, binding, threads } = setup(async () => {
      started.release();
      await finish.wait;
    });
    const sending = dispatch(request);
    try {
      await started.wait;
      const chatId = binding()?.chat_id;
      if (!chatId) { throw new Error('Expected the C3 binding'); }
      threads.timeline = async () => ({ rows: [], maxSeq: 0, timelinePage: { olderCursor: null } });
      expect(await dispatch({ op: 'snapshot', chatId })).toMatchObject({ kind: 'snapshot' });
      expect(await dispatch({ op: 'archive', chatId })).toMatchObject({ kind: 'error', code: 'BB_CHAT_BUSY' });
      expect(await dispatch({ op: 'restore', chatId })).toMatchObject({ kind: 'error', code: 'BB_CHAT_BUSY' });
      expect(await dispatch({ op: 'continueWith', chatId, requestId: randomUUID(), version: 'a'.repeat(64),
        includeHistory: false, providerId: 'codex' })).toMatchObject({ kind: 'error', code: 'BB_CHAT_BUSY' });
    } finally {
      finish.release();
      await sending;
    }
    expect(await sending).toMatchObject({ kind: 'sent', delivery: 'queued' });
    const chatId = binding()?.chat_id;
    if (!chatId) { throw new Error('Expected the C3 binding'); }
    expect(await dispatch({ op: 'restore', chatId })).toEqual({ kind: 'done' });
  });

  it('keeps project-owned titles discoverable when native search has no scoped matches', async () => {
    const { dispatch, request } = setup();
    const sent = await dispatch(request);
    expect(sent.kind).toBe('sent');
    if (sent.kind !== 'sent') { throw new Error('Expected a scoped chat'); }
    expect(await dispatch({ op: 'list', search: 'material' })).toMatchObject({
      kind: 'list', chats: [{ id: sent.chatId, title: request.input.text }], boundChatIds: [sent.chatId],
    });
  });

  it('shares the in-flight reservation and writes the exact prompt only after the grant', async () => {
    const { dispatch, request, trace } = setup();
    const [a, b] = await Promise.all([dispatch(request), dispatch(request)]);
    expect(a).toMatchObject({ kind: 'sent', delivery: 'queued' });
    expect(b).toEqual(a);
    expect(trace).toEqual(['reserve', 'bind', 'grant', 'visible', 'release']);
  });

  it('holds a failed grant before releasing the same reservation on explicit retry', async () => {
    const { dispatch, request, trace, scenarios } = setup();
    scenarios.grantUnavailable = true;
    expect(await dispatch(request)).toMatchObject({ kind: 'error', retainRequestId: true });
    expect(trace).toEqual(['reserve', 'bind', 'grant']);
    scenarios.grantUnavailable = false;
    expect(await dispatch(request)).toMatchObject({ kind: 'sent', delivery: 'queued' });
    expect(trace).toEqual(['reserve', 'bind', 'grant', 'grant', 'visible', 'release']);
  });

  it('recovers a consumed queue row using the exact persisted native receipt', async () => {
    const { dispatch, request, trace, scenarios, receipts } = setup();
    scenarios.loseRelease = true;
    expect(await dispatch(request)).toMatchObject({ kind: 'sent', delivery: 'uncertain' });
    expect(await dispatch(request)).toMatchObject({ kind: 'sent', delivery: 'sent' });
    expect(receipts).toEqual([]);
    expect(trace.filter((item) => item === 'release')).toHaveLength(1);
  });

  it('reuses the still-held CAS row when the release never reached BB', async () => {
    const { dispatch, request, trace, scenarios } = setup();
    scenarios.loseBeforeRelease = true;
    expect(await dispatch(request)).toMatchObject({ kind: 'sent', delivery: 'uncertain' });
    scenarios.loseBeforeRelease = false;
    expect(await dispatch(request)).toMatchObject({ kind: 'sent', delivery: 'queued' });
    expect(trace.filter((item) => item === 'reserve')).toHaveLength(1);
  });
});

async function followUp() {
  const service = setup();
  const { dispatch, request, threads, thread, trace } = service;
  const first = await dispatch(request);
  if (first.kind !== 'sent') { throw new Error('Expected the initial reservation'); }
  thread.title = 'Reading';
  trace.length = 0;
  const reserved = barrier();
  const send = vi.fn<typeof threads.send>(async options => {
    await reserved.wait;
    const queuedMessage = { id: 'next', threadId: thread.id, content: options.input, sendAt: options.sendAt ?? null, updatedAt: 1, createdAt: 1 };
    service.setQueue(queuedMessage);
    return { delivery: 'queued', queuedMessage };
  });
  threads.send = send;
  return { ...service, reserved, send, next: { ...request, chatId: first.chatId, requestId: randomUUID() } };
}

it('delivers the next message after a manual stop exactly once, even after reconnect', async () => {
  const { dispatch, next, threads, thread, reserved, reconnect } = await followUp();
  thread.status = 'active';
  let paused = false;
  threads.stop = async () => {
    paused = true;
    thread.status = 'idle';
    return { ok: true, status: 'idle' };
  };
  threads.events.list = async ({ types }) => paused && types.includes('system/thread/interrupted')
    ? [{ type: 'system/thread/interrupted', threadId: thread.id, data: { reason: 'manual-stop' } }] : [];
  const update = vi.spyOn(threads.queuedMessages, 'update');
  const send = vi.fn<typeof threads.queuedMessages.send>(async () => ({ delivery: 'sent' as const }));
  threads.queuedMessages.send = send;
  expect(await dispatch({ op: 'stop', chatId: next.chatId })).toEqual({ kind: 'done' });
  reconnect();
  reserved.release();
  const delivered = await dispatch(next);
  expect(send).toHaveBeenCalledExactlyOnceWith({ threadId: thread.id, queuedMessageId: 'next', mode: 'auto' });
  expect(update.mock.calls[0]?.[0]).not.toHaveProperty('sendAt');
  expect(delivered).toMatchObject({ delivery: 'sent' });
  expect(await dispatch(next)).toEqual(delivered);
  expect(send).toHaveBeenCalledTimes(1);
});

it.each([true, false])('only a new root turn unpauses the queue (nested %s)', async nested => {
  const { dispatch, next, threads, thread, reserved } = await followUp();
  const threadId = thread.id;
  threads.events.list = async () => [
    { threadId, type: 'turn/started', data: {}, parentToolCallId: nested ? 'parent' : undefined },
    { threadId, type: 'client/turn/requested', data: {} },
    { threadId, type: 'system/thread/interrupted', data: { reason: 'manual-stop' } },
  ];
  const send = vi.fn<typeof threads.queuedMessages.send>(async () => ({ delivery: 'sent' as const }));
  threads.queuedMessages.send = send;
  reserved.release();
  expect(await dispatch(next)).toMatchObject({ delivery: nested ? 'sent' : 'queued' });
  expect(send).toHaveBeenCalledTimes(nested ? 1 : 0);
});

describe('parallel chat preparation', () => {
  it('uses the spawn receipt, overlaps binding and queue lookup, and measures through release', async () => {
    const { dispatch, request, bindings, threads, trace } = setup();
    const queue = barrier();
    const read = threads.queuedMessages.list;
    const list = vi.fn<typeof read>(async options => { await queue.wait; return read(options); });
    threads.queuedMessages.list = list;
    const get = vi.spyOn(threads, 'get');
    const compose = vi.fn<NonNullable<BbChatBindings['compose']>>().mockResolvedValue('Scoped notes');
    bindings.compose = compose;
    const times: Array<number> = [];
    setChatTimingSink(rows => { for (const row of rows) { if (row.metric === 'P09') { times.push(row.ms); } } });
    try {
      const sending = dispatch(request);
      try {
        await vi.waitFor(() => expect(trace).toEqual(['reserve', 'bind']), { timeout: 500, interval: 5 });
        expect(list).toHaveBeenCalledTimes(1);
        expect(get).not.toHaveBeenCalled();
      } finally { queue.release(); await sending; }
      expect(await sending).toMatchObject({ kind: 'sent', delivery: 'queued' });
      expect(list).toHaveBeenCalledTimes(1);
      expect(compose).toHaveBeenCalledTimes(1);
      expect(trace).toEqual(['reserve', 'bind', 'grant', 'visible', 'release']);
      expect(times).toHaveLength(1);
      expect(times[0]).toBeLessThanOrEqual(300);
    } finally { setChatTimingSink(); }
  });

  it('prepares an existing chat during its reservation and uses the returned CAS row once', async () => {
    const { dispatch, next, threads, bindings, reserved, send, trace } = await followUp();
    const list = vi.spyOn(threads.queuedMessages, 'list');
    const update = vi.spyOn(threads.queuedMessages, 'update');
    bindings.compose = async () => { trace.push('compose'); return 'Scoped notes'; };
    const sending = dispatch(next);
    try {
      await vi.waitFor(() => expect(trace).toEqual(['compose']), { timeout: 500, interval: 5 });
      expect(send).toHaveBeenCalledTimes(1);
      expect(update).not.toHaveBeenCalled();
    } finally { reserved.release(); await sending; }
    expect(await sending).toMatchObject({ kind: 'sent', delivery: 'queued' });
    expect(list).not.toHaveBeenCalled();
    // A replay verifies that this receipt is still queued before reporting it.
    expect(await dispatch(next)).toEqual(await sending);
    expect(list).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenCalledTimes(1);
    expect(update).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      queuedMessageId: 'next', expectedUpdatedAt: 1, sendAt: null,
      input: expect.arrayContaining([{ type: 'text', text: 'Scoped notes', visibility: 'agent-only' }]),
    }));
  });

  it('joins failed context preparation with the in-flight reservation before allowing a retry', async () => {
    const { dispatch, next, bindings, reserved, send, trace } = await followUp();
    bindings.compose = async () => { throw new Error('Cannot prepare the current context'); };
    const sending = dispatch(next);
    try {
      await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(1), { timeout: 500, interval: 5 });
      expect(await dispatch({ op: 'archive', chatId: next.chatId })).toMatchObject({ code: 'BB_CHAT_BUSY' });
    } finally { reserved.release(); await sending; }
    expect(await sending).toMatchObject({ kind: 'error', retainRequestId: true });
    expect(trace).toEqual([]);
    bindings.compose = async () => 'Ready';
    expect(await dispatch(next)).toMatchObject({ kind: 'sent', delivery: 'queued' });
    expect(trace).toEqual(['grant', 'release']);
    expect(send).toHaveBeenCalledTimes(1);
  });

  it('rejects a different native project before composing context for an existing binding', async () => {
    const { dispatch, next, thread, bindings, reserved, send } = await followUp();
    reserved.release();
    thread.projectId = 'another-project';
    bindings.compose = vi.fn().mockResolvedValue('Scoped notes');
    expect(await dispatch(next)).toMatchObject({ kind: 'error', code: 'BB_CHAT_MISMATCH' });
    expect(send).not.toHaveBeenCalled();
    expect(bindings.compose).not.toHaveBeenCalled();
  });

  it('leaves a pre-existing discussion unbound until its exact reservation is confirmed', async () => {
    const { dispatch, request, adoption, threads, trace } = setup();
    adoption.row = { chatId: 'discussion', title: 'Discussion', scope: { kind: 'all' } };
    const original = threads.queuedMessages.list;
    threads.queuedMessages.list = async () => [];
    const send = { ...request, chatId: adoption.row.chatId };
    expect(await dispatch(send)).toMatchObject({ delivery: 'uncertain' });
    expect(trace).toEqual(['reserve']);
    threads.queuedMessages.list = original;
    expect(await dispatch(send)).toMatchObject({ delivery: 'queued' });
    expect(trace).toEqual(['reserve', 'bind', 'grant', 'visible', 'release']);
  });

  it('does not grant access when the library changes while preparing a prompt', async () => {
    const { dispatch, next, bindings, reserved, trace, switchLibrary } = await followUp();
    bindings.compose = async () => { switchLibrary(); return 'Original notes'; };
    reserved.release();
    expect(await dispatch(next)).toMatchObject({ code: 'BB_LIBRARY_CHANGED' });
    expect(trace).toEqual([]);
  });

  it('never releases a queue item replaced by a different request during recovery', async () => {
    const { dispatch, request, scenarios, threads, trace } = setup();
    scenarios.loseBeforeRelease = true;
    expect(await dispatch(request)).toMatchObject({ delivery: 'uncertain' });
    const old = (await threads.queuedMessages.list({ threadId: 'hidden-native-thread' }))[0];
    if (!old) { throw new Error('Expected a held reservation'); }
    threads.queuedMessages.list = async () => [{ ...old, updatedAt: 2, content: [{ type: 'text', text: 'Changed' }] }];
    scenarios.loseBeforeRelease = false;
    expect(await dispatch(request)).toMatchObject({ delivery: 'uncertain' });
    expect(trace.filter(step => step === 'release')).toHaveLength(1);
  });

  it.each(['content', 'owner', 'released'])('refuses an unproven fast-path reservation (%s)', async problem => {
    const { dispatch, next, threads, send, trace, setQueue } = await followUp();
    send.mockImplementationOnce(async ({ input, sendAt, threadId }) => {
      const queuedMessage = { id: 'other', updatedAt: 2, createdAt: 1, threadId: problem === 'owner' ? 'another' : threadId,
        sendAt: problem === 'released' ? null : sendAt ?? null,
        content: problem === 'content' ? [{ type: 'text', text: 'Different question' }] : input };
      setQueue(queuedMessage);
      return { delivery: 'queued', queuedMessage };
    });
    const update = vi.spyOn(threads.queuedMessages, 'update');
    expect(await dispatch(next)).toMatchObject({ delivery: 'uncertain' });
    expect(await dispatch(next)).toMatchObject({ delivery: 'uncertain' });
    expect(update).not.toHaveBeenCalled();
    expect(send).toHaveBeenCalledTimes(1);
    expect(trace).toEqual([]);
  });

  it('falls back to the owned queue row when BB omits the reservation payload', async () => {
    const { dispatch, next, threads, send, setQueue } = await followUp();
    send.mockImplementationOnce(async ({ input, sendAt, threadId }) => {
      setQueue({ id: 'original', threadId, content: input, sendAt: sendAt ?? null, updatedAt: 2, createdAt: 1 });
      return { delivery: 'queued' };
    });
    const update = vi.spyOn(threads.queuedMessages, 'update');
    expect(await dispatch(next)).toMatchObject({ delivery: 'queued' });
    expect(update).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ queuedMessageId: 'original', expectedUpdatedAt: 2 }));
    expect(send).toHaveBeenCalledTimes(1);
  });

  it('recovers a lost manual send reply only from this thread’s receipt, acknowledging it once', async () => {
    const { dispatch, request, thread, threads, receipts } = setup();
    const steer = { ...request, mode: 'steer' as const };
    const send = vi.fn<typeof threads.queuedMessages.send>().mockRejectedValue(new Error('Lost reply'));
    threads.queuedMessages.send = send;
    expect(await dispatch(steer)).toMatchObject({ delivery: 'uncertain' });
    const [item] = await threads.queuedMessages.list({ threadId: thread.id });
    const data = { requestId: 'native-request', input: item?.content };
    threads.queuedMessages.list = async () => [];
    threads.events.list = async () => [
      { type: 'turn/input/accepted', threadId: thread.id, data: { clientRequestId: 'native-request' } },
      { type: 'client/turn/requested', threadId: 'another', data },
    ];
    expect(await dispatch(steer)).toMatchObject({ delivery: 'uncertain' });
    expect(receipts).toEqual([]);
    threads.events.list = async () => [{ type: 'client/turn/requested', threadId: thread.id, data }];
    expect(await dispatch(steer)).toMatchObject({ delivery: 'sent' });
    expect(await dispatch(steer)).toMatchObject({ delivery: 'sent' });
    expect(receipts).toEqual([request.requestId]);
    expect(send).toHaveBeenCalledTimes(1);
  });

  it('rechecks the library between preparing a steering row and explicitly sending it', async () => {
    const { dispatch, request, threads, receipts, switchLibrary } = setup();
    const update = threads.queuedMessages.update;
    threads.queuedMessages.update = async options => {
      const item = await update(options);
      switchLibrary();
      return item;
    };
    const send = vi.fn<typeof threads.queuedMessages.send>().mockResolvedValue({ delivery: 'sent' });
    threads.queuedMessages.send = send;
    expect(await dispatch({ ...request, mode: 'steer' })).toMatchObject({ code: 'BB_LIBRARY_CHANGED', retainRequestId: true });
    expect(send).not.toHaveBeenCalled();
    expect(receipts).toEqual([]);
  });

  it('recovers a steering payload prepared in a held row before its explicit send failed', async () => {
    const { dispatch, request, threads, trace, receipts } = setup();
    threads.queuedMessages.send = vi.fn<typeof threads.queuedMessages.send>()
      .mockRejectedValueOnce(new Error('Not submitted')).mockResolvedValue({ delivery: 'sent' });
    const steering = { ...request, mode: 'steer' as const };
    expect(await dispatch(steering)).toMatchObject({ delivery: 'uncertain' });
    expect(await dispatch(steering)).toMatchObject({ delivery: 'sent' });
    expect(receipts).toEqual([request.requestId]);
    expect(trace.filter(step => step === 'reserve')).toHaveLength(1);
  });
});

it('CH-23 keeps an unconfirmed send uncertain across queue loss and reconnect, until the exact receipt arrives', async () => {
  const { dispatch, request, reconnect, scenarios, threads, thread, trace } = setup();
  scenarios.loseBeforeRelease = true;
  const initial = await dispatch(request);
  if (initial.kind !== 'sent') { throw new Error('expected send status'); }
  expect(initial.delivery).toBe('uncertain');
  threads.queuedMessages.list = async () => [];
  threads.timeline = async () => ({ rows: [], maxSeq: 1, timelinePage: { olderCursor: null } });
  await dispatch({ op: 'snapshot', chatId: initial.chatId });
  reconnect();
  expect(await dispatch(request)).toMatchObject({ delivery: 'uncertain' });
  const receipt = { type: 'text', visibility: 'agent-only', text: 'SKAZ transport receipt ' + request.requestId };
  threads.events.list = async () => [{ type: 'client/turn/requested', threadId: thread.id, data: { input: [receipt] } }];
  expect(await dispatch(request)).toMatchObject({ delivery: 'sent' });
  expect(trace.filter(step => step === 'release')).toHaveLength(1);
});

it('CH-25 retains interrupted on a flat historical answer while another turn runs', async () => {
  const { dispatch, request, thread, threads } = setup();
  const first = await dispatch(request);
  if (first.kind !== 'sent') { throw new Error('Expected send'); }
  const threadId = thread.id;
  threads.timeline = async () => ({ rows: ['a', 'b'].map((id, i) => ({
    id, threadId, kind: 'conversation', role: 'assistant', turnId: id, text: 'answer ' + id,
    createdAt: 1234 + i, sourceSeqStart: i * 3 + 1, sourceSeqEnd: i * 3 + 1,
  })), maxSeq: 5, timelinePage: { olderCursor: null } });
  threads.events.list = async ({ types }) => types.includes('turn/completed') ? [{
    type: 'turn/completed', seq: 2, threadId, scope: { kind: 'turn', turnId: 'a' }, data: { status: 'interrupted' },
  }] : [];
  for (const status of ['idle', 'active', 'idle']) {
    thread.status = status;
    const result = await dispatch({ op: 'snapshot', chatId: first.chatId });
    if (result.kind !== 'snapshot') { throw new Error('Expected snapshot'); }
    expect(result.chat.messages[0]?.state).toBe('interrupted');
  }
});

it('L02 keeps titles and searches visible answers when the native search fails', async () => {
  const { dispatch, request, thread, threads } = setup();
  await dispatch(request);
  thread.title = 'Маяк QA';
  threads.search = async () => { throw new Error('unavailable'); };
  threads.timeline = async () => ({ rows: [{ threadId: thread.id, kind: 'conversation', role: 'assistant',
    id: 'x', turnId: 'a', text: 'Проверка', sourceSeqStart: 1, sourceSeqEnd: 2, createdAt: 1234 }],
    maxSeq: 2, timelinePage: { olderCursor: null } });
  for (const search of ['Q', 'QA', 'маяк', 'проверка', 'unmatched']) {
    const result = await dispatch({ op: 'list', search });
    if (result.kind !== 'list') { throw new Error('Expected results'); }
    expect(result.chats).toHaveLength(search === 'unmatched' ? 0 : 1);
    if (search.length > 1) { expect(result.incompleteSearch).toBe(true); }
  }
});

function conversationFixture() {
  const f = setup();
  const threadId = f.thread.id;
  const root: BbChatBinding = { chat_id: 'root', thread_id: threadId, host_id: 'host', project_id: 'project',
    library_id: 'lib', provider_id: 'acp-hermes-agent', scope: { kind: 'all' }, scope_revision: 'one',
    archived_at_ms: null, title: 'A question', model: null };
  const all = new Map([[root.chat_id, root]]);
  const native = new Map([[threadId, f.thread]]);
  f.bindings.find = async id => all.get(id) ?? null;
  f.bindings.list = async () => [...all.values()];
  f.bindings.bind = async input => {
    const row = { ...root, ...input, continuation_leaf_id: null, model: input.model ?? null };
    if (input.continuation) {
      for (const parent of all.values()) { parent.continuation_leaf_id = input.chat_id; }
    }
    all.set(input.chat_id, row);
    return row;
  };
  f.threads.get = async ({ threadId }) => native.get(threadId) ?? unsupported();
  f.threads.list = async ({ threadIds }) => [...native.values()].filter(t => !threadIds || threadIds.includes(t.id));
  f.threads.update = async ({ threadId, title, visibility }) => {
    const thread = await f.threads.get({ threadId });
    if (title) { thread.title = title; }
    if (visibility) { thread.visibility = visibility; }
    return thread;
  };
  f.threads.spawn = vi.fn<typeof f.threads.spawn>(async opt => {
    const id = randomUUID();
    const thread = { ...f.thread, id, providerId: opt.providerId, title: opt.title, visibility: opt.visibility };
    native.set(id, thread);
    f.setQueue({ id: 'seed', threadId: id, content: opt.input, createdAt: 1, updatedAt: 1, sendAt: opt.sendAt });
    return thread;
  });
  const getQueue = f.threads.queuedMessages.list;
  const cleared = new Set<string>();
  f.threads.queuedMessages.list = async opt => (await getQueue(opt)).filter(item => 'threadId' in item && item.threadId === opt.threadId
    && !(item.id === 'seed' && cleared.has(opt.threadId)));
  f.threads.queuedMessages.delete = async opt => { cleared.add(opt.threadId); return { ok: true }; };
  f.threads.send = async opt => {
    const queuedMessage = { id: 'row', threadId: opt.threadId, content: opt.input, createdAt: 1, updatedAt: 1, sendAt: opt.sendAt ?? null };
    f.setQueue(queuedMessage);
    return { delivery: 'queued', queuedMessage };
  };
  const prompt = { id: 'first-question', kind: 'conversation', threadId, role: 'user', initiator: 'user', text: 'visible question',
    sourceSeqStart: 1, sourceSeqEnd: 1, createdAt: 1 };
  const reply = { id: 'first-reply', kind: 'conversation', threadId, role: 'assistant', turnId: 'first',
    text: 'visible answer', sourceSeqStart: 6, sourceSeqEnd: 7, createdAt: 8 };
  const rows: Array<unknown> = [prompt, reply];
  f.threads.timeline = async ({ threadId: id }) => ({ maxSeq: id === threadId ? 9 : 0, timelinePage: { olderCursor: null },
    rows: id === threadId ? rows : [] });
  const scope = { kind: 'turn', turnId: 'first' };
  const events = [
    { threadId, seq: 1, type: 'client/turn/requested', data: { requestId: 'native', execution: { model: 'old-model' },
      input: [{ type: 'text', visibility: 'agent-only', text: 'SKAZ transport receipt receipt1' }] } },
    { threadId, seq: 2, createdAt: 5, scope, type: 'turn/started', data: {} },
    { threadId, seq: 3, scope, type: 'turn/input/accepted', data: { clientRequestId: 'native' } },
    { threadId, seq: 9, createdAt: 15, scope, type: 'turn/completed', data: { status: 'completed' } },
  ];
  f.threads.events.list = async opt => opt.threadId === threadId
    ? events.filter(ev => opt.types.some(type => ev.type === type)).reverse() : [];
  return { ...f, root, all, native, prompt, reply, rows, events };
}

it('PR-01 shows an exact bounded preview, creates one empty linked session and follows history on return', async () => {
  const { dispatch, snapshotForContent, root, threads, all, thread, request } = conversationFixture();
  const preview = await dispatch({ op: 'previewContinuation', chatId: root.chat_id });
  if (preview.kind !== 'continuation') { throw new Error(JSON.stringify(preview)); }
  expect(preview.text).toContain('visible question');
  expect(preview.text).toContain('visible answer');
  expect(preview.text).not.toContain('receipt1');
  const action = { op: 'continueWith' as const, chatId: root.chat_id, requestId: randomUUID(), providerId: 'codex' as const,
    model: 'new-model', reasoning: 'high', includeHistory: true, version: preview.version };
  const next = await dispatch(action);
  if (next.kind !== 'forked') { throw new Error(JSON.stringify(next)); }
  expect(await dispatch(action)).toEqual(next);
  expect(threads.spawn).toHaveBeenCalledTimes(1);
  const leaf = all.get(next.chatId);
  expect(leaf).toMatchObject({ parent_chat_id: root.chat_id, continuation: true, include_history: true, model: 'new-model', effort: 'high' });
  expect(await dispatch({ op: 'snapshot', chatId: root.chat_id })).toEqual({ kind: 'redirect', chatId: next.chatId });
  expect(await dispatch({ op: 'snapshot', chatId: next.chatId })).toMatchObject({ kind: 'snapshot', chat: {
    id: next.chatId, chainIds: ['root', next.chatId], messages: [{ bbOriginChatId: 'root' }, { bbOriginChatId: 'root' }],
  } });
  expect(await snapshotForContent({ op: 'snapshot', chatId: next.chatId })).toMatchObject({ kind: 'snapshot',
    chat: { id: next.chatId, messages: [{ role: 'user' }, { role: 'assistant' }] } });
  threads.search = async ({limitPerGroup}) => { expect(limitPerGroup).toBe(50); return { active: { results: [{ thread }] }, archived: { results: [] } }; };
  expect(await dispatch({ op: 'list', search: 'question in old answer' })).toMatchObject({ kind: 'list', chats: [{ id: next.chatId }] });
  expect(await dispatch({ op: 'list', limit: 10, offset: 0 })).toMatchObject({ kind: 'list', chats: [{ id: next.chatId }] });
  expect(await dispatch({ ...request, chatId: next.chatId, providerId: 'codex' })).toMatchObject({ kind: 'sent' });
  const items = await threads.queuedMessages.list({ threadId: leaf?.thread_id ?? '' });
  expect(items[0]?.content.some(i => i.visibility === 'agent-only' && i.text?.includes(preview.text))).toBe(true);
  const again = await dispatch({ op: 'previewContinuation', chatId: next.chatId });
  expect(again).toMatchObject({ kind: 'error', code: 'BB_CHAT_BUSY' });
});

it.each(['independent','ordinary','reformulated','edited','invalid'] as const)(
  'B07 B24 controls optional history on release and Send now for a linked session (%s)',async mode=>{
    const {dispatch,request,threads,root,bindings,reply,prompt,all}=conversationFixture();
    root.title='Previous guess: 9944';
    prompt.text='I expect 9944.';
    reply.text='The prior estimate is 9944.';
    const preview=await dispatch({op:'previewContinuation',chatId:root.chat_id});
    if (preview.kind!=='continuation') {throw new Error('No approved history');}
    expect(preview.text).toContain('9944');
    const linked=await dispatch({op:'continueWith',chatId:root.chat_id,requestId:randomUUID(),
      version:preview.version,includeHistory:true,providerId:'acp-opencode'});
    if (linked.kind!=='forked') {throw new Error('No linked session');}
    const child=all.get(linked.chatId);
    if (!child) {throw new Error('Missing record');}
    if (mode==='edited') {reply.text='The prior estimate is 9944. Edited later.';}
    const timeline=vi.spyOn(threads,'timeline');
    const release=vi.spyOn(threads.queuedMessages,'update');
    const sent={...request.input,text: mode==='ordinary' ? 'Continue with the same folder.' : 'Estimate independently.'};
    const evidence='SKAZ local evidence v1 '+(mode==='invalid'?'{' : JSON.stringify({
      read:2,matched:2,failed:false,partial:false,verified:true,
      independent:mode==='independent'||mode==='edited'?true:undefined,
    }));
    bindings.compose=async()=>({text:'Survey with two sources.',evidence,
      question:mode==='reformulated'?'Analyze both sources.':undefined});
    bindings.recompose=async()=>({input:sent,context:{}});
    threads.queuedMessages.send=async()=>({delivery:'queued'});
    expect(await dispatch({...request,chatId:linked.chatId,providerId:'acp-opencode',input:sent})).toMatchObject({kind:'sent'});
    expect(await dispatch({op:'queueSend',chatId:linked.chatId,queuedId:'row'})).toMatchObject({kind:'done'});
    expect(release).toHaveBeenCalledTimes(2);
    for (const [packet] of release.mock.calls) {
      expect(packet.threadId).toBe(child.thread_id);
      expect(readReceipt(packet.input)).toBe(request.requestId);
      expect(packet.input.map(item=>item.text).join(' ').includes('9944')).toBe(mode==='ordinary');
      expect(packet.input[0]?.text).toBe(mode==='reformulated'?'Analyze both sources.':sent.text);
    }
    expect(timeline.mock.calls.some(([args])=>args.threadId===root.thread_id)).toBe(mode==='ordinary');
  },
);

it.each(['lost-marker','lost-question'] as const)(
  'B24 refuses to downgrade a prepared research request at Send now (%s)',async mode=>{
    const {dispatch,request,threads,thread,bindings}=setup();
    thread.providerId='acp-opencode';
    const evidence='SKAZ local evidence v1 {"independent":true}';
    bindings.compose=async()=>({text:'Frozen observations.',question:'Estimate by region.',evidence});
    const input={...request.input,text:'I assume 485. Estimate by region.'};
    const first=await dispatch({...request,input,providerId:'acp-opencode'});
    if (first.kind!=='sent') {throw new Error('No question');}
    const update=vi.spyOn(threads.queuedMessages,'update');
    const send=vi.spyOn(threads.queuedMessages,'send').mockResolvedValue({delivery:'sent'});
    bindings.recompose=async()=>({input,context:{}});
    bindings.compose=async()=>mode==='lost-marker'?{text:'',question:'Estimate by region.'}:{text:'',evidence};
    expect(await dispatch({op:'queueSend',chatId:first.chatId,queuedId:'row'}))
      .toMatchObject({kind:'error',code:'BB_QUEUE_ITEM_UNAVAILABLE'});
    expect(update).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
    bindings.compose=async()=>({text:'Rechecked observations.',question:'Estimate by region.',evidence});
    expect(await dispatch({op:'queueSend',chatId:first.chatId,queuedId:'row'}))
      .toMatchObject({kind:'done',delivery:'sent'});
    expect(update.mock.calls[0]?.[0].input.map(item=>item.text).join(' ')).not.toContain('485');
    expect(send).toHaveBeenCalledOnce();
  },
);

it.each(['idle','active'] as const)('B07 does not replay the previous answer in the SKAZ packet of a warm %s thread',async status=>{
  const {dispatch,request,threads,thread,root,bindings,reply,prompt}=conversationFixture();
  root.provider_id='acp-opencode';
  thread.providerId='acp-opencode';
  thread.status=status;
  thread.title=root.title='Previous guess: 850';
  prompt.text='Could 850 be correct?';
  reply.text='Yes, 850.';
  const timeline=vi.spyOn(threads,'timeline');
  const release=vi.spyOn(threads.queuedMessages,'update');
  const retire=vi.fn();
  bindings.retireGrant=retire;
  bindings.compose=async()=>({text:'Evidence from source documents',evidence:'SKAZ local evidence v1 {"independent":true}'});
  expect(await dispatch({...request,chatId:root.chat_id,providerId:'acp-opencode'})).toMatchObject({kind:'sent'});
  const packet=release.mock.calls[0]?.[0];
  expect(packet?.threadId).toBe(thread.id);
  expect(packet?.input.map(item=>item.text).join(' ')).not.toContain('850');
  expect(timeline).not.toHaveBeenCalled();
  expect(threads.spawn).not.toHaveBeenCalled();
  expect(retire).not.toHaveBeenCalled();
});

it('PR-01 rechecks activity, authorizations and the actual content version before creating a new native session', async () => {
  const { dispatch, thread, threads, reply } = conversationFixture();
  const preview = await dispatch({ op: 'previewContinuation', chatId: 'root' });
  if (preview.kind !== 'continuation') { throw new Error(JSON.stringify(preview)); }
  const action = { op: 'continueWith' as const, chatId: 'root', requestId: randomUUID(), providerId: 'codex' as const,
    includeHistory: false, version: preview.version };
  thread.status = 'active';
  expect(await dispatch(action)).toMatchObject({ code: 'BB_CHAT_BUSY' });
  thread.status = 'idle';
  thread.hasPendingInteraction = true;
  expect(await dispatch(action)).toMatchObject({ code: 'BB_CHAT_BUSY' });
  thread.hasPendingInteraction = false;
  reply.text = 'edited';
  expect(await dispatch(action)).toMatchObject({ code: 'BB_PREVIEW_CHANGED' });
  expect(threads.spawn).not.toHaveBeenCalled();
});

it('CH-09 CH-16 CH-32 binds the visible exchange to its original input, model, duration and successful receipt', async () => {
  const { dispatch, bindings, request } = conversationFixture();
  bindings.inputs = async () => ({ inputs: { receipt1: request.input }, study_ids: {} });
  bindings.completed = vi.fn().mockResolvedValue(undefined);
  expect(await dispatch({ op: 'snapshot', chatId: 'root' })).toMatchObject({ kind: 'snapshot', chat: { messages: [
    { bbRequestId: 'receipt1', input: request.input, model: 'old-model' },
    { bbAssistant: { requestId: 'receipt1', startedAt: 5, completedAt: 15 }, model: 'old-model', work_duration_ms: 10 },
  ] } });
  expect(bindings.completed).toHaveBeenCalledWith(expect.objectContaining({ chat_id: 'root' }), 'receipt1', expect.any(String), 'visible answer');
});

it('L03 creates a single stable interruption before the first delta and keeps it when the page reloads', async () => {
  const { dispatch, rows, threads, thread } = conversationFixture();
  rows.pop();
  threads.events.list = async () => [
    { type: 'system/thread/interrupted', seq: 4, threadId: thread.id, data: { reason: 'manual-stop' } },
    { type: 'client/turn/requested', seq: 1, threadId: thread.id, data: { requestId: 'native' } },
  ];
  const read = () => dispatch({ op: 'snapshot', chatId: 'root' });
  const snapshot = await read();
  expect(snapshot).toMatchObject({ kind: 'snapshot', chat: { messages: [{ role: 'user' }, { role: 'assistant', state: 'interrupted' }] } });
  expect(await read()).toEqual(snapshot);
});

it('CH-11 CH-12 retries the outstanding local sync after BB succeeded, without replaying the native write', async () => {
  const { dispatch, bindings, threads, root } = conversationFixture();
  root.model = 'local:previous';
  const update = vi.spyOn(threads,'update');
  const sync = vi.fn().mockRejectedValueOnce(new Error('offline')).mockRejectedValueOnce(new Error('offline')).mockResolvedValue(undefined);
  bindings.syncChat = sync;
  threads.defaultExecutionOptions = async () => ({ model: 'local:selected', reasoningLevel: 'high' });
  expect(await dispatch({ op: 'rename', chatId: 'root', title: 'Branch of research' })).toMatchObject({ code: 'BB_SYNC_PENDING' });
  expect(await dispatch({ op:'configure', chatId: 'root', model: 'local:selected', reasoning: 'high' })).toMatchObject({ code: 'BB_SYNC_PENDING' });
  for (let i = 0; i < 2; i++) { await dispatch({ op: 'snapshot', chatId: 'root' }); }
  expect(update).toHaveBeenCalledTimes(2);
  expect(sync).toHaveBeenCalledTimes(4);
  expect(sync).toHaveBeenCalledWith('root', { title: 'Branch of research' });
  expect(sync).toHaveBeenCalledWith('root', { configure: true, model: 'local:selected', effort: 'high', provider_id: 'acp-hermes-agent' });
});

it('restores a pending session without creating a thread or losing its saved settings', async () => {
  const { dispatch, root, thread, threads, request } = conversationFixture();
  root.model = 'saved-model';
  root.effort = 'high';
  thread.status = 'pending';
  const reserve = vi.spyOn(threads, 'send');
  const action = { ...request, chatId: root.chat_id };
  const result = await dispatch(action);
  expect(result).toMatchObject({ kind: 'sent', chatId: root.chat_id, delivery: 'queued' });
  expect(await dispatch(action)).toEqual(result);
  expect(reserve).toHaveBeenCalledTimes(1);
  expect(reserve).toHaveBeenCalledWith(expect.objectContaining({
    threadId: root.thread_id, model: 'saved-model', reasoningLevel: 'high',
  }));
  expect(threads.spawn).not.toHaveBeenCalled();
});

it.each(['running history', 'explicit choice', 'pending sync'])('CH-11 keeps a newer model selection for %s', async mode => {
  const { dispatch, thread, threads, root, bindings, request } = conversationFixture();
  root.model = 'local:inherited';
  root.effort = 'low';
  thread.status = mode === 'running history' ? 'idle' : 'pending';
  if (mode === 'pending sync') {
    bindings.syncChat = async () => { throw new Error('offline'); };
    expect(await dispatch({ op: 'configure', chatId: root.chat_id, model: 'local:newer', reasoning: 'high' }))
      .toMatchObject({ code: 'BB_SYNC_PENDING' });
  }
  const reserve = vi.spyOn(threads, 'send');
  const explicit = mode === 'explicit choice' ? { model: 'local:newer', reasoning: 'high' } : undefined;
  expect(await dispatch({ ...request, chatId: root.chat_id, ...explicit })).toMatchObject({ delivery: 'queued' });
  expect(reserve).toHaveBeenCalledWith(expect.objectContaining({
    model: explicit?.model, reasoningLevel: explicit?.reasoning,
  }));
});

it.each([
  ['codex','acp-hermes-agent'], ['codex','acp-opencode'],
  ['acp-hermes-agent','codex'], ['acp-hermes-agent','acp-opencode'],
  ['acp-opencode','codex'], ['acp-opencode','acp-hermes-agent'],
] as const)('PR-01 follows %s → %s and back without carrying earlier data across a declined transfer', async (from,to) => {
  const { dispatch, root, thread, all, threads, request } = conversationFixture();
  root.provider_id = from;
  thread.providerId = from;
  async function change(chatId: string, providerId: typeof from, includeHistory: boolean) {
    const preview = await dispatch({op:'previewContinuation',chatId});
    if (preview.kind !== 'continuation') { throw new Error(JSON.stringify(preview)); }
    if (includeHistory) { expect(preview.text).toBe(''); }
    const moved = await dispatch({op:'continueWith',chatId,providerId,version:preview.version,includeHistory,requestId:randomUUID()});
    if (moved.kind !== 'forked') { throw new Error(JSON.stringify(moved)); }
    return moved.chatId;
  }
  const next = await change('root',to,false);
  const back = await change(next,from,true);
  expect(await dispatch({op:'snapshot',chatId:'root'})).toEqual({kind:'redirect',chatId:back});
  expect(await dispatch({op:'list'})).toMatchObject({chats:[{id:back}]});
  expect(await dispatch({op:'snapshot',chatId:back})).toMatchObject({chat:{id:back,chainIds:['root',next,back],
    messages:[{role:'user'},{role:'assistant'}]}});
  expect(await dispatch({...request,chatId:back,providerId:from})).toMatchObject({kind:'sent',delivery:'queued'});
  const queue = await threads.queuedMessages.list({threadId:all.get(back)?.thread_id ?? ''});
  expect(JSON.stringify(queue)).not.toContain('visible question');
  expect(JSON.stringify(queue)).not.toContain('visible answer');
});

it('PR-01 does not send permission stamps, authentication values or prior profile instructions to a different agent', async () => {
  const {dispatch,prompt,reply} = conversationFixture();
  prompt.text = 'Authorization: Bearer private-test-credential';
  reply.text = '<skaz_me_turn>private-note</skaz_me_turn> and sk-test-private12345678901234567890';
  const preview = await dispatch({op:'previewContinuation',chatId:'root'});
  expect(preview.kind).toBe('continuation');
  expect(JSON.stringify(preview)).not.toContain('private');
});

it('L01 places the delayed queue prompt immediately before its own turn and preserves order when merging a page', async () => {
  const {dispatch, rows, reply, prompt} = conversationFixture();
  rows.splice(0,2,reply,prompt);
  const result = await dispatch({op:'snapshot',chatId:'root'});
  if (result.kind !== 'snapshot') {throw new Error('Expected history');}
  expect(result.chat.messages.map(m => m.role)).toEqual(['user','assistant']);
  expect(result.chat.messages[0]?.bbRequestId).toBe(result.chat.messages[1]?.bbAssistant?.requestId);
  expect(mergeBbChatMessages([],result.chat.messages).map(m=>m.role)).toEqual(['user','assistant']);
});

it('CH-23 verifies a queued replay after the row disappears without requiring a snapshot first', async () => {
  const {dispatch,request,threads,trace} = setup();
  expect(await dispatch(request)).toMatchObject({delivery:'queued'});
  threads.queuedMessages.list = async () => [];
  expect(await dispatch({...request,startedAt:Date.now()})).toMatchObject({delivery:'uncertain'});
  expect(trace.filter(step=>step==='release')).toHaveLength(1);
});

it('CH-06 removes backend text only after confirmed BB cancellation and retries a lost acknowledgment', async () => {
  const {dispatch, bindings, request, threads} = setup();
  const queued = await dispatch(request);
  if (queued.kind !== 'sent') {throw new Error('Missing queue');}
  const deleted: Array<string> = [];
  let failSync = true;
  bindings.cancelQueued = async (owner, receipt) => {
    expect(owner.chat_id).toBe(queued.chatId);
    deleted.push(receipt);
    if (failSync) { throw new Error('Backend disconnected'); }
  };
  const remove = () => dispatch({op:'queueDelete',chatId:queued.chatId,queuedId:'row'});
  threads.queuedMessages.delete = async () => {throw new Error('Already being delivered');};
  expect(await remove()).toMatchObject({kind:'error'});
  expect(deleted).toEqual([]);
  threads.queuedMessages.delete = vi.fn().mockResolvedValue({ok:false});
  expect(await remove()).toMatchObject({kind:'error'});
  expect(deleted).toEqual([]);
  const drop = vi.fn(async () => {
    threads.queuedMessages.list = async () => [];
    return {ok:true as const};
  });
  threads.queuedMessages.delete = drop;
  expect(await remove()).toMatchObject({kind:'error',code:'BB_SYNC_PENDING'});
  expect(deleted).toEqual([request.requestId]);
  failSync = false;
  expect(await remove()).toEqual({kind:'done'});
  expect(await remove()).toEqual({kind:'done'});
  expect(deleted).toEqual([request.requestId,request.requestId]);
  expect(drop).toHaveBeenCalledTimes(1);
  expect(await dispatch(request)).toMatchObject({kind:'error',code:'BB_QUEUE_REMOVED'});
});

it('CH-06 never cancels an accepted message even if an old queue row reappears', async () => {
  const {dispatch, bindings, request, threads} = setup();
  const queued = await dispatch(request);
  if (queued.kind !== 'sent') {throw new Error('Missing queue');}
  bindings.cancelQueued = vi.fn();
  threads.queuedMessages.send = async () => ({delivery:'sent'});
  threads.queuedMessages.delete = vi.fn().mockResolvedValue({ok:true});
  const target = {chatId:queued.chatId,queuedId:'row'};
  expect(await dispatch({op:'queueSend',...target})).toMatchObject({delivery:'sent'});
  expect(await dispatch({op:'queueDelete',...target})).toMatchObject({code:'BB_QUEUE_ITEM_UNAVAILABLE'});
  expect(threads.queuedMessages.delete).not.toHaveBeenCalled();
  expect(bindings.cancelQueued).not.toHaveBeenCalled();
});

it('CH-06 retries only local cleanup on reopen after BB removed a row', async () => {
  const {dispatch, bindings, request, threads, reconnect} = setup();
  const queued = await dispatch(request);
  if (queued.kind !== 'sent') {throw new Error('Missing queue');}
  const cleanup = vi.fn().mockRejectedValueOnce(new Error('Backend restarting')).mockResolvedValue(undefined);
  bindings.cancelQueued = cleanup;
  threads.queuedMessages.delete = vi.fn().mockResolvedValue({ok:true});
  expect(await dispatch({op:'queueDelete',chatId:queued.chatId,queuedId:'row'})).toMatchObject({code:'BB_SYNC_PENDING'});
  reconnect();
  threads.queuedMessages.list = async () => [];
  threads.timeline = async () => ({rows:[],maxSeq:0,timelinePage:{olderCursor:null}});
  for (let i=0;i<2;i++) {
    expect(await dispatch({op:'snapshot',chatId:queued.chatId})).toMatchObject({kind:'snapshot'});
  }
  expect(threads.queuedMessages.delete).toHaveBeenCalledTimes(1);
  expect(cleanup).toHaveBeenCalledTimes(2);
  expect(cleanup).toHaveBeenLastCalledWith(expect.objectContaining({chat_id:queued.chatId}),request.requestId);
});

it('CH-07 checks profile freshness before automatic release and safely recomposes on explicit retry', async () => {
  const {bindings,dispatch,request,threads} = setup();
  let fresh = false;
  const release = vi.spyOn(threads.queuedMessages,'update');
  bindings.compose = async () => fresh ? 'current profile' : 'prior profile';
  bindings.checkDispatch = async () => {
    if (!fresh) {throw new BbChatError('BB_ME_CHANGED','Review this question.');}
  };
  expect(await dispatch(request)).toMatchObject({kind:'error',code:'BB_ME_CHANGED',retainRequestId:true});
  expect(release).not.toHaveBeenCalled();
  fresh = true;
  expect(await dispatch(request)).toMatchObject({kind:'sent',delivery:'queued'});
  expect(release).toHaveBeenCalledTimes(1);
  expect(JSON.stringify(release.mock.calls)).toContain('current profile');
  expect(JSON.stringify(release.mock.calls)).not.toContain('prior profile');
});

it('CH-07 stages only a reference while a turn is active and rechecks manual send after replacing it', async () => {
  const {bindings,dispatch,request,threads,thread,receipts} = setup();
  thread.status = 'active';
  bindings.compose = async () => 'notes';
  bindings.recompose = async () => ({ input: request.input, context: request.context });
  bindings.releaseProfile = vi.fn().mockResolvedValue('current profile');
  bindings.checkDispatch = vi.fn().mockResolvedValue(undefined);
  const updates = vi.spyOn(threads.queuedMessages, 'update');
  threads.queuedMessages.send = vi.fn().mockResolvedValue({ delivery: 'sent' });
  const first = await dispatch(request);
  if (first.kind !== 'sent') { throw new Error('Missing chat'); }
  expect(first.delivery).toBe('queued');
  expect(receipts).toEqual([]);
  expect(bindings.releaseProfile).not.toHaveBeenCalled();
  expect(updates.mock.calls[0]?.[0].input.at(-1)?.text).toBe('SKAZ deferred profile');
  expect(JSON.stringify(updates.mock.calls[0])).not.toContain('current profile');
  const send = () => dispatch({ op: 'queueSend', chatId: first.chatId, queuedId: 'row' });
  bindings.checkDispatch = async () => { throw new BbChatError('BB_ME_CHANGED', 'Memory changed.'); };
  expect(await send()).toMatchObject({ kind: 'error', code: 'BB_ME_CHANGED' });
  expect(threads.queuedMessages.send).not.toHaveBeenCalled();
  bindings.checkDispatch = async () => {};
  bindings.releaseProfile = async () => 'newest profile';
  expect(await send()).toEqual({ kind: 'done', delivery: 'sent' });
  expect(JSON.stringify(updates.mock.calls.at(-1))).toContain('newest profile');
  expect(JSON.stringify(updates.mock.calls.at(-1))).not.toContain('current profile');
  expect(threads.queuedMessages.send).toHaveBeenCalledTimes(1);
  expect(receipts).toEqual([request.requestId]);
});

it('CH-07 checks the packet after the final account wait at Send now', async () => {
  let reviewing = false, withdrawn = false;
  const {bindings,dispatch,request,threads,thread} = setup(undefined, async () => {
    if (reviewing) {withdrawn = true;}
  });
  thread.status = 'active';
  bindings.compose = async () => 'Source notes';
  bindings.recompose = async () => ({ input: request.input, context: request.context });
  bindings.releaseProfile = async () => 'Profile prepared before withdrawal';
  bindings.checkDispatch = async (_binding, _id, body) => {
    if (body && withdrawn) {throw new BbChatError('BB_ME_CHANGED', 'Memory changed.');}
  };
  threads.queuedMessages.send = vi.fn().mockResolvedValue({ delivery: 'sent' });
  const first = await dispatch(request);
  if (first.kind !== 'sent') {throw new Error('Missing chat');}
  reviewing = true;
  expect(await dispatch({op:'queueSend',chatId:first.chatId,queuedId:'row'}))
    .toMatchObject({kind:'error',code:'BB_ME_CHANGED'});
  expect(threads.queuedMessages.send).not.toHaveBeenCalled();
});

it('CH-07 uses the current profile at Send now and keeps the original SKAZ receipt', async () => {
  const {bindings,dispatch,request,threads} = setup();
  const first = await dispatch(request);
  if (first.kind !== 'sent') { throw new Error('Missing chat'); }
  const release = vi.spyOn(threads.queuedMessages,'update');
  threads.queuedMessages.send = async () => ({delivery:'queued'});
  bindings.recompose = async () => ({input:request.input,context:{}});
  bindings.compose = async () => 'current profile';
  bindings.checkDispatch = vi.fn().mockResolvedValue(undefined);
  expect(await dispatch({op:'queueSend',chatId:first.chatId,queuedId:'row'})).toEqual({kind:'done',delivery:'queued'});
  expect(bindings.checkDispatch).toHaveBeenCalledWith(expect.objectContaining({chat_id:first.chatId}), request.requestId);
  expect(JSON.stringify(release.mock.calls)).toContain('current profile');
  expect(readReceipt(release.mock.calls[0]?.[0].input)).toBe(request.requestId);
});

it('PR-01 blocks pending product decisions outside the native SDK and revokes the previous grant exactly once', async () => {
  const {dispatch,bindings,threads,root} = conversationFixture();
  bindings.hasPendingDecision = async () => true;
  expect(await dispatch({op:'previewContinuation',chatId:'root'})).toMatchObject({code:'BB_CHAT_BUSY'});
  expect(threads.spawn).not.toHaveBeenCalled();
  bindings.hasPendingDecision = async () => false;
  bindings.retireGrant = vi.fn();
  const preview = await dispatch({op:'previewContinuation',chatId:'root'});
  if (preview.kind !== 'continuation') {throw new Error('Cannot preview');}
  const action = {op:'continueWith' as const,chatId:'root',providerId:'codex' as const,
    version:preview.version,requestId:randomUUID(),includeHistory:true};
  expect(await dispatch(action)).toMatchObject({kind:'forked'});
  expect(await dispatch(action)).toMatchObject({kind:'forked'});
  expect(bindings.retireGrant).toHaveBeenCalledExactlyOnceWith(root);
});

it.each([true,false])('L01 splits two accepted inputs inside one turn and preserves the first reply if present (%s)', async first => {
  const {dispatch,threads,thread,bindings,prompt,reply,events,rows} = conversationFixture();
  const threadId = thread.id;
  const scope = {kind:'turn',turnId:'first'};
  // The pinned BB indexes a steered question by its acceptance (26), not
  // the request (25). Also retain earlier ledgers that index the request.
  const seq = first ? 26 : 25;
  const second = {...prompt,id:'second-question',sourceSeqStart:seq,sourceSeqEnd:seq,createdAt:21,text:'new question'};
  const answer = {...reply,id:'second-answer',sourceSeqStart:34,sourceSeqEnd:69,createdAt:31,text:'new answer'};
  const ledger = [...events.slice(0,3),
    {threadId,seq:25,type:'client/turn/requested',data:{requestId:'other',input:[{type:'text',visibility:'agent-only',text:'SKAZ transport receipt receipt2'}]}},
    {threadId,seq:26,scope,type:'turn/input/accepted',createdAt:22,data:{clientRequestId:'other'}},
    {threadId,seq:70,scope,type:'turn/completed',createdAt:35,data:{status:'completed'}},
  ];
  threads.events.list = async ({types}) => ledger.filter(row=>types.some(t=>t===row.type)).reverse();
  if (!first) {rows.pop();}
  rows.push(second,answer);
  threads.timeline = async () => ({maxSeq:70,timelinePage:{olderCursor:null},rows});
  bindings.completed = vi.fn(async () => {});
  const result = await dispatch({op:'snapshot',chatId:'root'});
  expect(result).toMatchObject({chat:{messages:[
    {id:prompt.id},
    ...(first ? [{id:'bb-turn:first',bbReplyTo:prompt.id,state:'interrupted',parts:[{text:reply.text}],work_duration_ms:17}] : []),
    {id:second.id,bbRequestId:'receipt2',bbInputSeq:25},
    {bbReplyTo:second.id,state:'done',bbAssistant:{requestId:'receipt2',inputSeq:25},parts:[{text:answer.text}],work_duration_ms:13},
  ]}});
  expect(bindings.completed).toHaveBeenCalledWith(expect.anything(),'receipt2',expect.any(String),'new answer');
});

it.each([false,true])('L03 preserves a stop before the delayed acceptance and never confirms a late final as successful (evidence %s)', async evidence => {
  const {dispatch,thread,threads,bindings} = conversationFixture();
  const threadId = thread.id;
  const scope = {kind:'turn',turnId:'first'};
  const input = evidence ? [receiptReference('receipt1'),{type:'text',visibility:'agent-only',
    text:'SKAZ local evidence v1 {"matched":1,"read":1,"verified":true,"partial":false,"failed":false}'}]
    : [{type:'text',visibility:'agent-only',text:'SKAZ transport receipt original'}];
  const rows = [
    {threadId,seq:1,type:'client/turn/requested',data:{requestId:'native',input}},
    {threadId,seq:2,type:'system/thread/interrupted',data:{reason:'manual-stop'}},
    {threadId,seq:3,type:'turn/input/accepted',scope,data:{clientRequestId:'native'}},
    {threadId,seq:4,type:'turn/started',scope,data:{}},
    {threadId,seq:9,type:'turn/completed',scope,data:{status:'completed'}},
  ];
  threads.events.list = async ({types}) => rows.filter(row=>types.some(t=>t===row.type)).reverse();
  bindings.completed = vi.fn();
  const result = await dispatch({op:'snapshot',chatId:'root'});
  expect(result).toMatchObject({kind:'snapshot',chat:{messages:[{role:'user'},{role:'assistant',state:'interrupted'}]}});
  if (evidence && result.kind === 'snapshot') {
    expect(result.chat.messages[1]?.bbAssistant).toMatchObject({withheld:true,fragments:[]});
    expect(result.chat.messages[1]?.bbAssistant?.withheldReason).toBeUndefined();
  }
  expect(bindings.completed).not.toHaveBeenCalled();
  threads.events.list = async () => {throw new Error('temporary transport failure');};
  expect(await dispatch({op:'snapshot',chatId:'root'})).toMatchObject({
    chat:{messages:[{role:'user'},{role:'assistant',state:'interrupted'}]},
  });
});

it.each(['unreadable-ledger','unreadable-input','missing-input'] as const)(
  'CH-32 R03 R09 R10 keeps an unavailable original read-only (%s)',async problem => {
    const { dispatch, bindings, threads, prompt } = conversationFixture();
    prompt.text = problem === 'missing-input' ? 'Review my notes' : 'Review the attached material.';
    if (problem === 'unreadable-ledger') { threads.events.list = unsupported; }
    bindings.inputs = problem === 'unreadable-input' ? unsupported : async () => ({ inputs: {} });
    const page = await dispatch({op:'snapshot',chatId:'root'});
    if (page.kind !== 'snapshot') { throw new Error('Missing snapshot'); }
    expect(page.chat.messages[0]).toMatchObject({ bbInputUnavailable:true, input:null,
      parts: problem === 'missing-input' ? [{type:'text',text:'Review my notes'}] : [] });
    expect(JSON.stringify(page.chat.messages[0])).not.toContain('Review the attached material.');
  },
);

it('CH-32 R02 retains original attachment metadata for both chat and export and drops unrelated file names', async () => {
  const {dispatch,snapshotForContent,bindings,prompt} = conversationFixture();
  const input = {text:'',attachments:['material-one'],mentions:[],quotes:[]};
  const file = {id:'material-one',name:'diagram.png'};
  prompt.text = 'Review the attached material.';
  bindings.inputs = async () => ({inputs:{receipt1:input},files:{receipt1:[file,{id:'foreign',name:'another.png'}]}});
  for (const read of [dispatch,snapshotForContent]) {
    const reply = await read({op:'snapshot',chatId:'root'});
    expect(reply).toMatchObject({kind:'snapshot',chat:{messages:[
      {id:'first-question',input,bbFiles:[file],parts:[]},{bbReplyTo:'first-question',role:'assistant'},
    ]}});
    expect(JSON.stringify(reply)).not.toContain('Review the attached material.');
    expect(JSON.stringify(reply)).not.toContain('another.png');
  }
});

it.each(['revoked','ledger-error','missing-record'] as const)(
  'B27 withholds a paged late answer without its original question (%s)',async problem=>{
    const {dispatch,snapshotForContent,bindings,threads,thread,events,reply}=conversationFixture();
    const last = 8000;
    reply.text='Private result 873835';
    threads.timeline=async()=>({maxSeq:last,timelinePage:{olderCursor:null},rows:[
      {...reply,sourceSeqStart:last-2,sourceSeqEnd:last-1},
    ]});
    const lifecycle=events.map(event=>event.type==='turn/completed'?{...event,seq:last}:event);
    threads.events.list=async({afterSeq,beforeSeq,types,threadId})=>{
      if (problem==='ledger-error') {throw new Error('temporary unavailable');}
      return threadId===thread.id ? lifecycle.filter(row=>row.seq>(afterSeq??0)&&row.seq<(beforeSeq??last+1)
        &&types.some(type=>type===row.type)).reverse():[];
    };
    bindings.inputs=vi.fn(async()=>({inputs:{},withheld:problem==='revoked'?['receipt1']:[]}));
    for (const read of [dispatch,snapshotForContent]) {
      const page=await read({op:'snapshot',chatId:'root'});
      expect(JSON.stringify(page)).not.toContain('873835');
      if (problem==='ledger-error' && read===snapshotForContent) {
        // Export also requires the independent final-state check. With no
        // lifecycle available it refuses to generate a document at all.
        expect(page.kind).toBe('error');
        continue;
      }
      expect(page).toMatchObject({kind:'snapshot',chat:{messages:[{state:'interrupted',parts:[],
        bbAssistant:{withheld:true,fragments:[]}}]}});
    }
    if (problem!=='ledger-error') {expect(bindings.inputs).toHaveBeenCalledWith(expect.anything(),['receipt1']);}
  },
);

it('R04 keeps an annotation outside fragment boundaries and its plan when adjacent history pages overlap',async () => {
  const {dispatch} = conversationFixture();
  const page = await dispatch({op:'snapshot',chatId:'root'});
  if (page.kind !== 'snapshot') {throw new Error('Missing page');}
  const reply = page.chat.messages[1];
  if (!reply?.bbAssistant) {throw new Error('Missing answer');}
  const plan = {agent:'codex' as const,steps:[],sourceSeq:1,updated_at:10};
  reply.bbAssistant.plan = plan;
  reply.parts.push({type:'file',id:'report',name:'report.txt',size:14,mime_type:'text/plain'});
  const [joined] = mergeBbChatMessages([reply],[reply]);
  expect(joined?.parts).toEqual(reply.parts);
  expect(joined?.bbAssistant?.plan).toEqual(plan);
  expect(joined?.bbAssistant?.requestId).toBe('receipt1');
  expect(joined?.bbReplyTo).toBe('first-question');
});

it('CH-23 reconciles a late reappearing queue only on its own receipt', async () => {
  const {dispatch,threads,request,trace} = setup();
  const first = await dispatch(request);
  if (first.kind !== 'sent') {throw new Error('Missing send');}
  const list = threads.queuedMessages.list;
  threads.queuedMessages.list = async () => [];
  expect(await dispatch(request)).toMatchObject({delivery:'uncertain'});
  const nextId = randomUUID();
  threads.queuedMessages.list = async options => (await list(options)).map(row => ({...row,content:[
    {type:'text',visibility:'agent-only',text:'SKAZ transport receipt ' + nextId},
  ]}));
  expect(await dispatch(request)).toMatchObject({delivery:'uncertain'});
  threads.queuedMessages.list = list;
  expect(await dispatch(request)).toMatchObject({delivery:'queued'});
  expect(trace.filter(step=>step==='release')).toHaveLength(1);
});

it('CH-07 never manually releases a row that lacks a verifiable profile receipt',async () => {
  const {dispatch,threads,request,bindings} = setup();
  const first = await dispatch(request);
  if (first.kind !== 'sent') {throw new Error('Missing send');}
  const list = threads.queuedMessages.list;
  threads.queuedMessages.list = async options => (await list(options)).map(row=>({...row,content:[{type:'text',text:'unverified'}]}));
  bindings.checkDispatch = vi.fn().mockResolvedValue(undefined);
  threads.queuedMessages.send = vi.fn().mockResolvedValue({delivery:'sent'});
  expect(await dispatch({op:'queueSend',chatId:first.chatId,queuedId:'row'})).toMatchObject({kind:'error',code:'BB_QUEUE_ITEM_UNAVAILABLE'});
  expect(threads.queuedMessages.send).not.toHaveBeenCalled();
});

it('keeps the receipt outside provider text and sends only the independent research question', async () => {
  const {dispatch, request, bindings, threads} = setup();
  const release = vi.spyOn(threads.queuedMessages, 'update');
  bindings.compose = async () => ({text:'verified context',question:'Neutral task'});
  expect(await dispatch(request)).toMatchObject({kind:'sent'});
  const input = release.mock.calls[0]?.[0].input ?? [];
  expect(input[0]?.text).toBe('Neutral task');
  expect(input.map(block=>block.text).join(' ')).not.toContain(request.requestId);
  expect(input.map(block=>block.text)).toContain('verified context');
  expect(readReceipt(input)).toBe(request.requestId);
  expect(readReceipt([...input,receiptReference(randomUUID())])).toBeUndefined();
  expect(readReceipt([{...receiptReference(request.requestId),visibility:undefined}])).toBeUndefined();
});

it('puts attached pictures after the receipt and before the hidden text, which stays last', async () => {
  const {dispatch, request, bindings, threads} = setup();
  const release = vi.spyOn(threads.queuedMessages, 'update');
  bindings.compose = async () => ({text:'verified context',pictures:['/data/one.png','/data/two.png']});
  expect(await dispatch(request)).toMatchObject({kind:'sent'});
  const input = release.mock.calls[0]?.[0].input ?? [];
  const pictures = input.flatMap((block,i)=>block.type==='localImage'?[{i,path:block.path,visibility:block.visibility}]:[]);
  expect(pictures.map(row=>[row.path,row.visibility])).toEqual([['/data/one.png','agent-only'],['/data/two.png','agent-only']]);
  expect(readReceipt(input)).toBe(request.requestId);
  expect(input.findIndex(block=>block.type==='text'&&block.text.includes('receipt'))).toBeLessThan(pictures[0]?.i ?? -1);
  expect(input.at(-1)).toMatchObject({type:'text',visibility:'agent-only',text:'verified context'});
});

it('restores the original question from a durable receipt in the queue and after reconnecting',async()=>{
  const {dispatch,bindings,prompt,thread,events,threads,reconnect,setQueue,request}=conversationFixture();
  const id='receipt1';
  const note='SKAZ local evidence v1 '+JSON.stringify({matched:3,read:2,verified:true,partial:true,failed:false});
  const content:Array<ChatSdkPrompt>=[{type:'text',text:'Independent comparison'},receiptReference(id),
    {type:'text',text:note,visibility:'agent-only'}];
  prompt.text='Independent comparison';
  const original={...request.input,text:'Is the claimed value 3100?'};
  bindings.inputs=async()=>({inputs:{[id]:original}});
  setQueue({id:'pending',threadId:thread.id,updatedAt:4,createdAt:4,sendAt:null,content});
  expect(await dispatch({op:'queue',chatId:'root'})).toMatchObject({items:[{text:original.text}]});
  threads.events.list=async({types})=>events.filter(e=>types.some(type=>type===e.type)).map(e=>e.seq===1?
    {...e,data:{requestId:'native',input:content}}:e).reverse();
  reconnect();
  const page=await dispatch({op:'snapshot',chatId:'root'});
  expect(page).toMatchObject({chat:{messages:[{input:original,parts:[{text:original.text}]},
    {bbAssistant:{bbLocalEvidence:{matched:3,read:2},requestId:id}}]}});
  expect(JSON.stringify(page)).not.toContain('Independent comparison');
  expect(JSON.stringify(page)).not.toContain(note);
});

const sourceSegment=(n:number)=>'⟦m:mat-'+n+':seg-1⟧';

it.each(['changed','hidden','deleted','support','failed','switched','race','allowed','legacy','ordinary'] as const)(
  'B27 B29 rechecks aggregate inputs separately from displayed links before history, save and export (%s)',async mode=>{
    const {dispatch,snapshotForContent,root,threads,bindings,request,reply,events,switchLibrary,reconnect}=conversationFixture();
    const aggregate={verified:true,statistic:'mean',value:'420',unit:'USD',cutoff:'390',take:2,
      missing:0,objects:120,refs:[sourceSegment(1),sourceSegment(2)],ru:true,limits:[],ambiguous:false,
      sources:mode==='legacy'?undefined:Array.from({length:101},(_,i)=>sourceSegment(i+1))};
    const note={type:'text',visibility:'agent-only',text:'SKAZ local evidence v1 '+JSON.stringify({
      aggregate:mode==='ordinary'?undefined:aggregate,read:101,matched:101,partial:false,verified:true,failed:false})};
    threads.events.list=async({types})=>events.filter(e=>types.some(t=>t===e.type)).map(e=>e.seq===1?
      {...e,data:{requestId:'native',input:[receiptReference('receipt1'),note]}}:e).reverse();
    const allowed=mode==='allowed'||mode==='legacy';
    const ordinary=mode==='ordinary';
    let restored=false;
    let revoked=mode==='changed'||ordinary;
    bindings.completed=vi.fn().mockResolvedValue(undefined);
    bindings.inputs=async()=>({inputs:{receipt1:request.input},
      changed:!restored&&revoked?['receipt1']:[]});
    const calls:Array<Array<number>>=[];
    bindings.resolveSources=async(_binding,refs)=>{
      expect(_binding.chat_id).toBe(root.chat_id);
      const indices=refs.map(r=>Number(r.material_id.slice(4)));
      calls.push(indices);
      if (!restored&&mode==='switched') {switchLibrary();}
      if (!restored&&mode==='race'&&indices.includes(101)) {revoked=true;}
      if (!restored&&mode==='failed'&&indices.includes(101)) {throw new Error('Temporary error');}
      return refs.filter(r=>restored||!((mode==='hidden'&&r.material_id==='mat-1')||
        (mode==='support'&&r.material_id==='mat-101'))).map(r=>({...r,
        available:restored||mode!=='deleted'||r.material_id!=='mat-2',
        material_title:'Title '+r.material_id,start_ms:null,end_ms:null,page:null}));
    };
    reply.text=ordinary?'Ordinary response':'Средняя цена — 999 USD.';
    const page=await dispatch({op:'snapshot',chatId:'root'});
    if (mode==='switched') {
      expect(page.kind).toBe('error');
      expect(bindings.completed).not.toHaveBeenCalled();
      return;
    }
    if (page.kind!=='snapshot') {throw new Error('Missing snapshot');}
    const answer=page.chat.messages[1];
    if (!answer) {throw new Error('Missing answer');}
    if (allowed) {
      expect(JSON.stringify(answer)).toContain('420 USD');
      expect(answer.parts.filter(p=>p.type==='cite').map(p=>p.citation.material_id)).toEqual(['mat-1','mat-2']);
      expect(calls.map(batch=>batch.length)).toEqual(mode==='legacy'?[2]:[100,1]);
    } else if (ordinary) {
      expect(answer.parts).toEqual([{type:'text',text:reply.text}]);
      expect(calls).toEqual([]);
    } else {
      expect(answer).toMatchObject({state:'interrupted',parts:[],bbAssistant:{withheld:true,withheldReason:'sources',fragments:[]}});
      expect(bindings.completed).not.toHaveBeenCalled();
    }
    expect(JSON.stringify(page)).not.toContain('999 USD');
    const session={libraryId:'lib',hostId:'host',projectId:'project'};
    const projected:Array<unknown>=[];
    const backend=vi.fn().mockImplementation(async(method:string,path:string,body:unknown)=>{
      if (method==='GET') {return root;}
      projected.push(body);
      return path.endsWith('/export')?{file_name:'test.txt',format:'text',content:'ok'}:{id:'saved'};
    });
    for (const op of ['export','saveAnswer','saveChat'] as const) {
      const result=await bbChatContent({op,chatId:'root',messageId:answer.id,format:'text'},
        snapshotForContent,{request:backend},{getSession:()=>session});
      if (op==='saveAnswer'&&!allowed&&!ordinary) {expect(result.kind).toBe('error');}
    }
    expect(JSON.stringify(projected)).not.toContain('999 USD');
    expect(JSON.stringify(projected).includes('420 USD')).toBe(allowed);
    expect(JSON.stringify(projected).includes('Ordinary response')).toBe(ordinary);
    expect(JSON.stringify(projected).includes('⟦m:mat-1:1⟧')).toBe(allowed);
    expect(JSON.stringify(projected)).not.toContain('mat-101');
    if (allowed || ordinary) {expect(projected).toHaveLength(3);}
    if (!ordinary) {
      restored=true;
      reconnect();
      const again=await dispatch({op:'snapshot',chatId:'root'});
      expect(JSON.stringify(again)).toContain('420 USD');
      expect(JSON.stringify(again)).not.toContain('999 USD');
    }
  },
);

it.each(['valid','page-only','missing','unavailable','offline'] as const)(
  'B29 requires an exact wiki block even if only its header is a dependency (%s)',async mode=>{
    const {dispatch,snapshotForContent,threads,bindings,request,reply,events}=conversationFixture();
    const token='⟦p:pg-table#c-row⟧';
    const header='⟦p:pg-table#c-header⟧';
    const aggregate={verified:true,statistic:'mean',value:'520',unit:'USD',cutoff:'300',take:2,
      missing:0,objects:20,refs:[token],sources:[header,token],ru:true,limits:[],ambiguous:false};
    const note={type:'text',visibility:'agent-only',text:'SKAZ local evidence v1 '+JSON.stringify({aggregate})};
    threads.events.list=async({types})=>events.filter(e=>types.some(t=>t===e.type)).map(e=>e.seq===1?
      {...e,data:{requestId:'native',input:[receiptReference('receipt1'),note]}}:e).reverse();
    bindings.inputs=async()=>({inputs:{receipt1:request.input}});
    reply.text='Средняя цена — 999 USD.';
    if (mode!=='offline') {
      bindings.resolveAnswerParts=async(_binding,answers)=>answers.map(({id,text})=>{
        if (!text.includes(token)) {return {id,savedPageId:null,parts:[{type:'text',text}]};}
        expect(text).toContain(header);
        const page={id:'pg-table',title:'Tariffs',kind:'note' as const};
        return {id,savedPageId:null,parts:[
          {type:'page',page,block_id:'c-row',available:true},
          {type:'page',page,block_id:mode==='page-only'?null:mode==='missing'?'c-wrong':'c-header',
            available:mode!=='unavailable'},
        ]};
      });
    }
    for (const read of [dispatch,snapshotForContent]) {
      const page=await read({op:'snapshot',chatId:'root'});
      if (page.kind!=='snapshot') {throw new Error('Missing page');}
      const result=page.chat.messages[1];
      expect(JSON.stringify(result)).not.toContain('999 USD');
      if (mode==='valid') {
        expect(JSON.stringify(result)).toContain('520 USD');
        expect(result?.parts.filter(p=>p.type==='page')).toMatchObject([{block_id:'c-row'}]);
      } else {expect(result).toMatchObject({state:'interrupted',parts:[],bbAssistant:{withheld:true}});}
    }
  },
);

it.each(['revoked','late'] as const)('does not publish a background answer across %s revocation',async mode=>{
  const {dispatch,bindings,reply,request,reconnect}=conversationFixture();
  bindings.inputs=async()=>({inputs:{receipt1:request.input},withheld:mode==='revoked'?['receipt1']:[]});
  bindings.completed=vi.fn().mockRejectedValue(new BbChatError('BB_SCOPE_CHANGED','Changed'));
  reply.text='Private result 3323, deep chart details';
  reconnect();
  const response=await dispatch({op:'snapshot',chatId:'root'});
  expect(response).toMatchObject({kind:'snapshot',chat:{messages:[{input:request.input},
    {state:'interrupted',parts:[],bbAssistant:{withheldReason:'sources',fragments:[]}}]}});
  expect(JSON.stringify(response)).not.toContain('3323');
  expect(bindings.completed).toHaveBeenCalledTimes(mode==='revoked'?0:1);
});
