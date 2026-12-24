import { describe, expect, it, vi } from 'vitest';
import { bbActivity } from './activity';
import type { BbJson } from './client';
import { availableTokens, createBbChatWatch, createTimedAssistantText, releasingChatInput, setChatTimingSink } from './chatWatch';

describe('chat invalidations', () => {
  it('coalesces SDK changes and drops events after switching libraries', async () => {
    vi.useFakeTimers();
    try {
      let receive = vi.fn<() => void>();
      const unsubscribe = vi.fn();
      const session = { libraryId: 'lib', hostId: 'host', projectId: 'project',
        client: {
          subscribe: ({ event, callback }: { event: string; callback: (event: unknown) => void }) => {
            if (event === 'thread:changed') { receive = vi.fn(() => callback({})); return unsubscribe; }
            return () => {};
          },
          threads: { async get() { return { id: 'thread', projectId: 'project', providerId: 'codex', status: 'idle' }; },
            events: { async list() { return []; }, async wait() { return null; } } },
        },
      };
      let active: typeof session | undefined = session;
      const notify = vi.fn();
      const request = vi.fn().mockResolvedValue({ library_id: 'lib', chat_id: 'chat', project_id: 'project',
        host_id: 'host', thread_id: 'thread', provider_id: 'codex', archived_at_ms: null });
      const watch = createBbChatWatch({ getSession: () => active }, { request }, notify);
      await watch.watch('chat');
      receive();
      receive();
      await vi.advanceTimersByTimeAsync(100);
      expect(notify.mock.calls).toEqual([['chat']]);
      receive();
      active = undefined;
      await vi.advanceTimersByTimeAsync(500);
      expect(notify).toHaveBeenCalledTimes(1);
      watch.stop();
      expect(unsubscribe).toHaveBeenCalledOnce();
    } finally { vi.useRealTimers(); }
  });
});

it('emits the leading step and coalesces a 30-step, 20-second turn at the snapshot boundary', async () => {
  vi.useFakeTimers();
  let change: (value: unknown) => void = vi.fn();
  const session = { libraryId: 'lib', hostId: 'host', projectId: 'project', client: {
    subscribe({ event, callback }: { event: string; callback: (value: unknown) => void }) {
      if (event === 'thread:changed') { change = callback; }
      return () => {};
    },
    threads: { async get() { return { id: 'thread', projectId: 'project', providerId: 'codex', status: 'active' }; },
      events: { async list() { return []; }, async wait() { return null; } } },
  } };
  const request = vi.fn().mockResolvedValue({ library_id: 'lib', chat_id: 'chat', project_id: 'project',
    host_id: 'host', thread_id: 'thread', provider_id: 'codex', archived_at_ms: null });
  const notices = vi.fn(() => Date.now());
  const watch = createBbChatWatch({ getSession: () => session }, { request }, notices);
  function send(...types: Array<string>) { change({ id: 'thread', metadata: { eventTypes: types } }); }
  try {
    await watch.watch('chat');
    const start = Date.now();
    for (let tick = 0; tick < 200; tick++) {
      // Thirty starts, intermediate progress, and duplicated metadata within a single turn.
      send(Math.floor(tick * 30 / 200) === Math.floor((tick - 1) * 30 / 200) ? 'item/toolCall/progress' : 'item/started');
      if (!tick) { expect(notices).toHaveBeenCalledWith('chat', undefined, ['steps']); }
      send('item/agentMessage/delta');
      await vi.advanceTimersByTimeAsync(100);
    }
    // A trailing flush at 20 s belongs to the following window.
    const at = notices.mock.results.map(r => Number(r.value) - start).filter(time => time < 20_000);
    expect(at.length).toBeLessThanOrEqual(40);
    expect(at.length).toBeGreaterThan(1);
    expect(at.slice(1).every((time, i) => time - at[i]! >= 500)).toBe(true);
    notices.mockClear();
    send('turn/plan/updated');
    send('item/started');
    expect(notices).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(500);
    expect(notices).toHaveBeenCalledWith('chat', undefined, ['plan', 'steps']);
    send('system/interaction/lifecycle');
    expect(notices).toHaveBeenLastCalledWith('chat', undefined, ['interactions']);
    change({ id: 'thread', metadata: { hasPendingInteraction: true } });
    expect(notices).toHaveBeenLastCalledWith('chat', undefined, expect.arrayContaining(['interactions', 'state']));
    for (const type of ['turn/completed', 'provider/error', 'system/error']) {
      notices.mockClear();
      send(type);
      expect(notices).toHaveBeenCalledWith('chat', undefined, ['state']);
    }
    notices.mockClear();
    change({ id: 'thread', metadata: { statusChange: { status: 'idle' } } });
    expect(notices).toHaveBeenCalledWith('chat', undefined, ['state']);
    send('item/toolCall/progress');
    watch.stop();
    await vi.advanceTimersByTimeAsync(500);
    expect(notices).toHaveBeenCalledTimes(1);
  } finally { watch.stop(); vi.useRealTimers(); }
});

it('watches only the foreground turn for SKAZ product decisions and never relays their contents', async () => {
  let send: (value: unknown) => void = vi.fn();
  const session = { libraryId: 'lib', hostId: 'host', projectId: 'project', client: {
    subscribe({ event, callback }: { event: string; callback: (value: unknown) => void }) {
      if (event === 'thread:changed') { send = callback; }
      return () => {};
    },
    threads: { async get() { return { id: 'thread', projectId: 'project', providerId: 'codex', status: 'idle' }; },
      events: { async list() { return []; }, async wait() { return null; } } },
  } };
  const polls: Array<{ path: string; signal: AbortSignal; respond: (value: unknown) => void }> = [];
  const request = vi.fn().mockImplementation((_method: string, path: string, _body: unknown, signal: AbortSignal) => {
    if (path.includes('/bindings/')) {
      return Promise.resolve({ library_id: 'lib', chat_id: path.split('/').at(-1), project_id: 'project',
        host_id: 'host', thread_id: 'thread', provider_id: 'codex', archived_at_ms: null });
    }
    return new Promise(resolve => { polls.push({ path, signal, respond: resolve }); });
  });
  const notice = vi.fn();
  const watch = createBbChatWatch({ getSession: () => session }, { request }, notice);
  const change = (type: string) => send({ id: 'thread', metadata: { eventTypes: [type] } });
  try {
    await watch.watch('chat');
    expect(polls).toHaveLength(0);
    change('turn/started');
    change('turn/started');
    notice.mockClear();
    expect(polls.map(p => p.path)).toEqual(['/kb/internal/bb/product/chat/changes?after=0']);
    polls[0]!.respond({ cursor: 42, changed: false });
    await vi.waitFor(() => expect(polls).toHaveLength(2));
    expect(notice).not.toHaveBeenCalled();
    expect(polls[1]!.path).toBe('/kb/internal/bb/product/chat/changes?after=42');
    polls[1]!.respond({ cursor: 43, changed: true, extra: 'must stay in main' });
    await vi.waitFor(() => expect(polls).toHaveLength(3));
    expect(notice.mock.calls).toEqual([['chat', undefined, ['product']]]);
    change('turn/completed');
    expect(polls[2]!.signal.aborted).toBe(true);
    change('turn/started');
    await watch.watch('other');
    expect(polls[3]!.signal.aborted).toBe(true);
    notice.mockClear();
    polls[3]!.respond({ cursor: 44, changed: true });
    await Promise.resolve();
    expect(notice).not.toHaveBeenCalled();
    change('turn/started');
    await watch.watch(null);
    expect(polls[4]!.signal.aborted).toBe(true);
  } finally { watch.stop(); }
});

it('reopens an already-running turn from its lifecycle boundary and streams only new cursor rows', async () => {
  const threadId = 'thread';
  let changed: ((value: unknown) => void) | undefined;
  const stored = (type: string, seq: number, data: { itemId?: string; delta?: string; item?: { id: string; type: string } } = {}) =>
    ({ type, threadId, seq, createdAt: 3000 + seq, scope: { kind: 'turn', turnId: 'live' }, data });
  let tail = [stored('item/started', 50, { item: { type: 'agentMessage', id: 'prose' } }),
    ...Array.from({ length: 99 }, (_, i) => stored('item/agentMessage/delta', 51 + i, { itemId: 'prose', delta: 'a' })),
    stored('item/agentMessage/delta', 150, { itemId: 'prose', delta: 'b' })];
  const list = vi.fn(async ({ order, afterSeq, limit }: { order?: 'asc' | 'desc'; afterSeq?: number; limit?: number }) =>
    order === 'desc' ? [stored('turn/started', 49)] : tail.filter(({ seq }) => seq > (afterSeq ?? 0)).slice(0, limit));
  const request = vi.fn().mockResolvedValue({ library_id: 'lib', chat_id: 'chat', project_id: 'project',
    host_id: 'host', thread_id: threadId, provider_id: 'codex', archived_at_ms: null });
  const received = vi.fn();
  const session = { libraryId: 'lib', hostId: 'host', projectId: 'project', client: {
    subscribe({ event, callback }: { event: string; callback: (value: unknown) => void }) {
      if (event === 'thread:changed') { changed = callback; }
      return () => {};
    },
    threads: { async get() { return { id: threadId, projectId: 'project', providerId: 'codex', status: 'running' }; },
      events: { list, async wait() { return null; } } },
  } };
  const watch = createBbChatWatch({ getSession: () => session }, { request }, received);
  try {
    await watch.watch('chat');
    await vi.waitFor(() => expect(received).toHaveBeenCalledTimes(2));
    expect(list).toHaveBeenNthCalledWith(1, expect.objectContaining({ types: ['turn/started', 'turn/completed'], limit: 10 }));
    expect(list).toHaveBeenNthCalledWith(2, expect.objectContaining({ order: 'asc', afterSeq: 49 }));
    expect(list).toHaveBeenNthCalledWith(3, expect.objectContaining({ order: 'asc', afterSeq: 149 }));
    expect(received).toHaveBeenLastCalledWith('chat', expect.objectContaining({ items: [expect.objectContaining({ text: 'a'.repeat(99) + 'b' })] }));
    tail = [...tail, stored('item/agentMessage/delta', 151, { itemId: 'prose', delta: 'c' })];
    changed?.({ id: threadId, metadata: { eventTypes: ['item/agentMessage/delta'] } });
    await vi.waitFor(() => expect(received).toHaveBeenCalledTimes(3));
    expect(received).toHaveBeenLastCalledWith('chat', expect.objectContaining({ items: [expect.objectContaining({ text: 'a'.repeat(99) + 'bc' })] }));
  } finally { watch.stop(); }
});

it('CH-24 resubscribes two foreground observers on session change and ignores late old-client events', async () => {
  const observers = new Set<() => void>();
  const old = new Map<string,(event: unknown) => void>();
  const next = new Map<string,(event: unknown) => void>();
  const make = (target: typeof old) => ({ libraryId: 'lib', hostId: 'host', projectId: 'proj', client: {
    subscribe({event,threadId,callback}: {event:string;threadId?:string;callback:(e:unknown)=>void}) {
      if (event === 'thread:changed' && threadId) { target.set(threadId,callback); }
      return () => {};
    },
    threads: { get: async ({threadId}:{threadId:string}) => ({id:threadId,projectId:'proj',providerId:'codex',status:'idle'}),
      events:{list:async()=>[],wait:async()=>null} },
  } });
  let session: ReturnType<typeof make> | undefined = make(old);
  const bootstrap = { getSession: () => session, onSessionChanged: (fn: () => void) => {
    observers.add(fn);
    return () => observers.delete(fn);
  } };
  const backend = { request: vi.fn().mockImplementation(async (_method:string,path:string) => ({
    library_id: 'lib', host_id:'host', project_id:'proj', archived_at_ms:null, provider_id:'codex',
    thread_id:path.split('/').at(-1), chat_id:path.split('/').at(-1),
  })) };
  const notify = vi.fn();
  const chats = ['a','b'].map(() => createBbChatWatch(bootstrap, backend, notify));
  await Promise.all(chats.map((chat,i) => chat.watch(i ? 'b' : 'a')));
  session = undefined;
  for (const fn of observers) {fn();}
  session = make(next);
  for (const fn of observers) {fn();}
  await vi.waitFor(() => expect(next.size).toBe(2));
  notify.mockClear();
  for (const receive of old.values()) {receive({metadata:{eventTypes:['turn/completed']}});}
  expect(notify).not.toHaveBeenCalled();
  for (const receive of next.values()) {receive({metadata:{eventTypes:['turn/completed']}});}
  expect(notify).toHaveBeenCalledTimes(2);
  expect(notify).toHaveBeenCalledWith('a', undefined, ['state']);
  expect(notify).toHaveBeenCalledWith('b', undefined, ['state']);
  for (const chat of chats) {chat.stop();}
  expect(observers.size).toBe(0);
});

it('CH-38 records 7360 ms from gesture and 360 ms after release, with numeric usage only', () => {
  vi.useFakeTimers();
  const sink: Array<{metric:string;ms:number}> = [];
  const usage: Array<{metric:string;count:number}> = [];
  setChatTimingSink(batch => sink.push(...batch), batch => usage.push(...batch));
  const client = {threads:{get: async () => ({id:'thread'})}};
  const clock = createTimedAssistantText(client,'thread','codex');
  try {
    bbActivity.markResumed();
    releasingChatInput(client,'thread',performance.now(),true,Date.now()-7000);
    const at = Date.now()+360;
    const base = {threadId:'thread',createdAt:at,scope:{kind:'turn',turnId:'turn'}};
    clock.accept({...base,seq:1,type:'turn/started', data:{}});
    clock.accept({...base,seq:2,type:'item/completed',data:{item:{id:'tool',type:'toolCall',tool:'skaz_answer_blocks',status:'completed',
      result:{content:[{type:'text',text:'private'.repeat(100)}]}}}});
    clock.accept({...base,seq:3,type:'item/completed',data:{item:{id:'skill',type:'toolCall',tool:'skaz_skill_read',status:'completed',
      result:{content:[{type:'text',text:'private'.repeat(50)}]}}}});
    clock.accept({...base,seq:4,type:'thread/tokenUsage/updated',data:{tokenUsage:{last:{inputTokens:105,cachedInputTokens:75}}}});
    clock.accept({...base,seq:5,type:'thread/contextWindowUsage/updated',data:{contextWindowUsage:{usedTokens:125,modelContextWindow:1000,estimated:false}}});
    expect(availableTokens(client,'thread','codex')).toBe(875);
    expect(availableTokens(client,'thread','codex','another-model')).toBeUndefined();
    expect(availableTokens(client,'other','codex')).toBeUndefined();
    clock.accept({...base,seq:6,type:'item/started',data:{item:{id:'a',type:'agentMessage'}}});
    clock.accept({...base,seq:7,type:'item/agentMessage/delta',data:{itemId:'a',delta:'private'}});
    expect(clock.snapshot()?.actionAt).toBe(at-7360);
    const stages = Object.fromEntries(sink.map(s => [s.metric,s.ms]));
    expect(stages).toMatchObject({'P10.codex':360,'P38.codex':7360,'P38.codex.cold':7360});
    expect(Object.fromEntries(usage.map(s => [s.metric,s.count]))).toMatchObject({
      'Q02.codex.blocks':700,'Q02.codex.skills':350,'Q02.codex.input':105,'Q02.codex.cached':75,'Q02.codex.left':875});
    expect(JSON.stringify(sink)).not.toContain('private');
  } finally {setChatTimingSink();vi.useRealTimers();}
});

it.each(['allowed','revoked','aggregate','stopped','switched','steered'] as const)(
  'checks authority before a native live packet (%s)',async mode=>{
    const threadId='thread';
    const marker={type:'text',visibility:'agent-only',text:'SKAZ transport receipt native-receipt'};
    const metadata={type:'text',visibility:'agent-only',text:'SKAZ local evidence v1 {"aggregate":{"verified":false}}'};
    const scope={kind:'turn',turnId:'turn'};
    const started={threadId,createdAt:3,seq:2,scope,type:'turn/started',data:{clientRequestId:'q'}};
    const requested={threadId,createdAt:2,seq:1,type:'client/turn/requested',data:{requestId:'q',
      input:mode==='aggregate'?[marker,metadata]:[marker]}};
    const stopped={threadId,createdAt:5,seq:5,type:'system/thread/interrupted',data:{reason:'manual-stop'}};
    const event={threadId,scope,createdAt:4};
    const list=vi.fn(async({types,order}:{types?:ReadonlyArray<string>;order?:string}):Promise<BbJson>=>{
      if (mode==='steered' && types?.includes('client/turn/requested')) {
        return [{...started,type:'turn/input/accepted',seq:3},{...requested,seq:2},
          {...started,seq:1,data:{clientRequestId:'prior'}}];
      }
      if (types?.includes('client/turn/requested')) {return mode==='stopped'?[stopped,started,requested]:[started,requested];}
      if (order==='desc') {return [started];}
      return [{...event,type:'item/started',seq:3,data:{item:{type:'agentMessage',id:'text'}}},
        {...event,type:'item/agentMessage/delta',seq:4,data:{itemId:'text',delta:'UNVERIFIED_DRAFT'}}];
    });
    const received=vi.fn();
    const session={libraryId:'lib',hostId:'host',projectId:'project',client:{
      subscribe(){return ()=>{};},
      threads:{get:async()=>({id:threadId,projectId:'project',providerId:'codex',status:'running'}),
        events:{list,wait:async()=>null}},
    }};
    let open=true;
    const request=vi.fn().mockImplementation(async (_method:string,path:string)=>{
      if (path.endsWith('turn-inputs')) {
        if (mode==='switched') {open=false;}
        return {inputs:{},withheld:mode==='revoked'?['native-receipt']:[]};
      }
      return {library_id:'lib',chat_id:'chat',project_id:'project',host_id:'host',thread_id:threadId,
        provider_id:'codex',archived_at_ms:null,scope_revision:'a'.repeat(64)};
    });
    const watch=createBbChatWatch({getSession:()=>open?session:undefined},{request},received);
    try {
      await watch.watch('chat');
      await vi.waitFor(()=>expect(list.mock.calls.length).toBeGreaterThanOrEqual(3));
      await new Promise(resolve=>{setTimeout(resolve,0);});
      const packets=JSON.stringify(received.mock.calls);
      expect(packets.includes('UNVERIFIED_DRAFT')).toBe(mode==='allowed');
      if (mode==='allowed'||mode==='revoked') {
        expect(request).toHaveBeenCalledWith('POST','/kb/internal/bb/turn-inputs',
          expect.objectContaining({request_ids:['native-receipt'],check_only:true}),expect.anything());
      }
    } finally {watch.stop();}
  });
