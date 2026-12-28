// @vitest-environment node
import { expect, it, vi } from 'vitest';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { openBbChatOutbox } from './chatOutbox';
import { historicalId } from './chatContinuation';
import { planMessage } from '../../frontend/src/api/bbPlan';
import { createProductBbChatService } from './chatProduct';
import { BbBackendError } from './backend';
import { createBbChatService } from './chatService';
import type { BbChatBinding } from './chatBindings';

vi.mock(import('./chatService'), async importOriginal => ({
  ...await importOriginal(), createBbChatService: vi.fn(),
}));

const unsupported = () => { throw new Error('Unexpected native call'); };

const binding: BbChatBinding = {
  chat_id:'chat', thread_id:'thread', host_id:'host', project_id:'project', provider_id:'codex',
  scope:{kind:'all'}, scope_revision:'one', archived_at_ms:null, title:'Study', model:null, library_id:'lib',
};

it('CH-38 retires 29 accepted receipts after restarting without opening any chat or refreshing grants', async () => {
  const dir = mkdtempSync(join(tmpdir(),'skaz-busy-'));
  const journalPath = join(dir,'outbox.db');
  try {
    const bindings = Array.from({length:29},(_,i)=>({...binding,chat_id:'chat-'+i,thread_id:'thread-'+i}));
    const prior = openBbChatOutbox(journalPath);
    try {
      for (const row of bindings) {
        prior.save({chatId:row.chat_id,requestId:'receipt-'+row.thread_id,libraryId:'lib',threadId:row.thread_id,
          queuedId:'queue-'+row.thread_id,phase:'queued',fingerprint:'original'});
      }
    } finally {prior.close();}
    const events = vi.fn(async ({threadId}:{threadId:string}) => [
      {type:'turn/input/accepted',threadId,seq:5,scope:{kind:'turn',turnId:'turn'},data:{clientRequestId:'client'}},
      {type:'client/turn/requested',threadId,seq:1,data:{requestId:'client',input:[
        {type:'text',text:'Question'}, {type:'text',visibility:'agent-only',text:'SKAZ transport receipt receipt-'+threadId},
      ]}},
    ]);
    const threads = {
      spawn:unsupported, send:unsupported, list:unsupported, search:unsupported, defaultExecutionOptions:unsupported,
      update:unsupported, stop:unsupported, retry:unsupported, pin:unsupported, unpin:unsupported, timeline:unsupported,
      markRead:unsupported, interactions:{list:unsupported}, events:{list:events},
      queuedMessages:{list:async()=>[],update:unsupported,send:unsupported,delete:unsupported},
      get:async ({threadId}:{threadId:string}) => ({id:threadId,projectId:'project',providerId:'codex',status:'idle'}),
    };
    const getSession = vi.fn().mockReturnValue({client:{threads},libraryId:'lib',projectId:'project',hostId:'host'});
    const request = vi.fn().mockResolvedValue({bindings});
    const real = await vi.importActual<{createBbChatService:typeof createBbChatService}>('./chatService');
    vi.mocked(createBbChatService).mockImplementationOnce(real.createBbChatService);
    const service = createProductBbChatService({backend:{request},bootstrap:{getSession},journalPath});
    try {
      expect(await Promise.all([service.busy(),service.busy()])).toEqual([false,false]);
      expect(await service.busy()).toBe(false);
      expect(request).toHaveBeenCalledExactlyOnceWith('GET','/kb/internal/bb/bindings?include_archived=true');
      expect(events).toHaveBeenCalledTimes(29);
    } finally {await service.close();}
    const after = openBbChatOutbox(journalPath);
    try {
      expect(after.releasedCandidates()).toEqual([]);
      for (const row of bindings) {expect(after.get('receipt-'+row.thread_id)?.phase).toBe('sent');}
    } finally {after.close();}
  } finally {rmSync(dir,{recursive:true,force:true});}
});

it.each(['steer', 'auto'] as const)('marks only complete plan edits for /compose (%s)', async mode => {
  const request = vi.fn().mockResolvedValue({text:'Prepared'});
  const service = createProductBbChatService({backend:{request}, bootstrap:{getSession:()=>undefined}, journalPath:':memory:'});
  try {
    const compose = vi.mocked(createBbChatService).mock.calls.at(-1)?.[0].bindings.compose;
    if (!compose) { throw new Error('Missing product binding'); }
    const edit = planMessage([{action:'Remove',step:3,text:'Finish'}]);
    for (const text of ['Remember my choice.',edit + ' Extra',edit]) {
      await compose(binding, { op:'send', requestId:'r', chatId:'chat', mode, context:{},
        input:{text,mentions:[],quotes:[],attachments:[]} });
      const flag = expect.objectContaining({plan_change:true});
      if (text === edit) { expect(request).toHaveBeenLastCalledWith('POST','/kb/internal/bb/compose',flag); }
      else { expect(request).not.toHaveBeenLastCalledWith('POST','/kb/internal/bb/compose',flag); }
    }
  } finally { await service.close(); }
});

it('CH-07 requests a reference when composing and verifies the precise released block without sending back its text', async () => {
  const request = vi.fn().mockResolvedValue({ text: 'Notes' });
  const service = createProductBbChatService({ backend: {request}, bootstrap: {getSession: () => undefined}, journalPath: ':memory:' });
  try {
    const methods = vi.mocked(createBbChatService).mock.calls.at(-1)?.[0].bindings;
    if (!methods?.compose || !methods.releaseProfile || !methods.checkDispatch) { throw new Error('Missing bindings'); }
    const input = { text: 'Original', mentions: [], quotes: [], attachments: [] };
    const original = await methods.compose(binding, {op: 'send', requestId: 'receipt', input, context: {}});
    expect(original).toBe('Notes');
    expect(request).toHaveBeenLastCalledWith('POST', '/kb/internal/bb/compose',
      expect.objectContaining({ defer_profile: true, request_id: 'receipt' }));
    const block = '<skaz_me_turn>\nPrivate entry.\n</skaz_me_turn>';
    const memory = '<skaz_memory_turn>\nЯблоко\r\nЕсть перекус.\n</skaz_memory_turn>';
    for (const parts of [[block], [memory], [memory, block], []]) {
      request.mockResolvedValueOnce({ text: [...parts, '<reply_check>Rules</reply_check>'].join('\n\n') });
      const release = await methods.releaseProfile(binding, 'receipt');
      expect(request).toHaveBeenLastCalledWith('POST', '/kb/internal/bb/check-dispatch',
        expect.objectContaining({ release_profile: true, request_id: 'receipt' }));
      await methods.checkDispatch(binding, 'receipt', release, input.text, 'Notes');
      const question = createHash('sha256').update(input.text).digest('hex');
      const prepared = createHash('sha256').update('Notes').digest('hex');
      const value = JSON.stringify(['receipt', question, prepared, release]);
      expect(request).toHaveBeenLastCalledWith('POST', '/kb/internal/bb/check-dispatch',
        expect.objectContaining({ profile_hash: createHash('sha256').update(value).digest('hex') }));
    }
    expect(JSON.stringify(request.mock.calls)).not.toContain('Яблоко');
    expect(JSON.stringify(request.mock.calls)).not.toContain('Private entry.');
  } finally { await service.close(); }
});

it('explains how to recover a queued prompt that predates the selected account', async () => {
  const request = vi.fn().mockRejectedValue(new BbBackendError(409,'BB_ACCOUNT_CHANGED'));
  const service = createProductBbChatService({ backend: {request}, bootstrap: {getSession: () => undefined}, journalPath: ':memory:' });
  try {
    const methods = vi.mocked(createBbChatService).mock.calls.at(-1)?.[0].bindings;
    if (!methods?.releaseProfile || !methods.checkDispatch) { throw new Error('Missing bindings'); }
    const changed = {code:'BB_ACCOUNT_CHANGED', message:expect.stringMatching(/account.*queue.*send/i)};
    await expect(methods.releaseProfile(binding,'receipt')).rejects.toMatchObject(changed);
    await expect(methods.checkDispatch(binding,'receipt')).rejects.toMatchObject(changed);
  } finally { await service.close(); }
});

it('hands over the pictures the library prepared, and nothing when there are none', async () => {
  const request = vi.fn().mockResolvedValue({ text: 'Notes', pictures: ['/data/page.png'] });
  const service = createProductBbChatService({ backend: {request}, bootstrap: {getSession: () => undefined}, journalPath: ':memory:' });
  try {
    const compose = vi.mocked(createBbChatService).mock.calls.at(-1)?.[0].bindings.compose;
    if (!compose) { throw new Error('Missing binding'); }
    const input = { text: 'Look', mentions: [], quotes: [], attachments: ['file-1'] };
    expect(await compose(binding, {op: 'send', requestId: 'r', input, context: {}})).toMatchObject({text:'Notes', pictures:['/data/page.png']});
  } finally { await service.close(); }
});

it('CH-06 sends only the cancelled receipt and bound thread through the private control plane', async () => {
  const request = vi.fn().mockResolvedValue(undefined);
  const service = createProductBbChatService({backend:{request},bootstrap:{getSession:()=>undefined},journalPath:':memory:'});
  try {
    const methods = vi.mocked(createBbChatService).mock.calls.at(-1)?.[0].bindings;
    if (!methods?.cancelQueued) {throw new Error('Missing cancellation');}
    await methods.cancelQueued(binding,'cancelled-receipt');
    expect(request).toHaveBeenCalledWith('POST','/kb/internal/bb/cancel-turn',{
      chat_id:'chat',thread_id:'thread',host_id:'host',project_id:'project',provider_id:'codex',
      request_id:'cancelled-receipt',
    });
  } finally {await service.close();}
});

it('reads the completed native answer with its citations for a text selection', async () => {
  const row = { kind:'conversation', role:'assistant', turnId:'first', threadId:'thread', createdAt:1 };
  const rows = [
    { ...row, id:'native|first', text:'A slide. ⟦m:mat-chart:2⟧', sourceSeqStart:2, sourceSeqEnd:2 },
    { ...row, id:'native|last', text:'A claim. ⟦p:pg-one#c-two⟧', sourceSeqStart:3, sourceSeqEnd:3 },
    { ...row, threadId:'elsewhere', turnId:'other', id:'foreign', text:'Other chat', sourceSeqStart:4, sourceSeqEnd:4 },
  ];
  const threads = {
    spawn:unsupported, send:unsupported, list:unsupported, search:unsupported, defaultExecutionOptions:unsupported,
    update:unsupported, stop:unsupported, retry:unsupported, pin:unsupported, unpin:unsupported,
    markRead:unsupported, interactions:{list:unsupported},
    queuedMessages:{list:unsupported,update:unsupported,send:unsupported,delete:unsupported},
    get: async () => ({id:'thread', projectId:'project', providerId:'codex'}),
    timeline: async () => ({maxSeq:6, rows, timelinePage:{olderCursor:null}}),
    events:{list: async () => [{threadId:'thread', seq:5, type:'turn/completed',
      scope:{kind:'turn',turnId:'first'}, data:{status:'completed'}}]},
  };
  const request = vi.fn().mockResolvedValue({text:'Prepared'});
  const getSession = vi.fn().mockReturnValue({client:{threads}});
  const service = createProductBbChatService({backend:{request},bootstrap:{getSession},journalPath:':memory:'});
  try {
    const compose = vi.mocked(createBbChatService).mock.calls.at(-1)?.[0].bindings.compose;
    if (!compose) { throw new Error('Missing product binding'); }
    const send = (message_id: string) => compose(binding, {
      op:'send', requestId:'review', chatId:'chat', context:{}, input:{
        text:'Check this claim.', mentions:[], quotes:[], attachments:[],
        selection:{kind:'text', message_id, text:'A claim', intent:'wrong'},
      },
    });
    await send('bb-turn:first');
    expect(request).toHaveBeenCalledWith('POST','/kb/internal/bb/compose',expect.objectContaining({
      answer:{message_id:'bb-turn:first',text:'A slide. ⟦m:mat-chart:2⟧\n\nA claim. ⟦p:pg-one#c-two⟧'},
    }));
    await expect(send('bb-turn:other')).rejects.toThrow();
    expect(request).toHaveBeenCalledTimes(1);

    // An open test question is not a part of an answer. A quote beside it is still checked.
    const study = {kind:'study' as const, message_id:'made', block_id:'st-1', items:[{id:'c-1',label:'Question 1'}], intent:'ask' as const};
    const ask = (quotes: Array<{source:'chat'; id:string; message_id:string; text:string}>) => compose(binding, {
      op:'send', requestId:'hint', chatId:'chat', context:{}, input:{text:'A hint?', mentions:[], quotes, attachments:[], selection:study},
    });
    await ask([]);
    expect(request).toHaveBeenLastCalledWith('POST','/kb/internal/bb/compose',expect.objectContaining({
      answer:undefined, input:expect.objectContaining({selection:study}),
    }));
    await ask([{source:'chat',id:'chat',message_id:'bb-turn:first',text:'A claim'}]);
    expect(request).toHaveBeenLastCalledWith('POST','/kb/internal/bb/compose',expect.objectContaining({
      answer:expect.objectContaining({message_id:'bb-turn:first'}),
    }));
    request.mockRejectedValueOnce(new BbBackendError(409,'BB_SELECTION_UNAVAILABLE'));
    await expect(ask([])).rejects.toThrow('This chat can’t use this test. Start a new chat beside it. Your draft is still here.');
  } finally { await service.close(); }
});

it('CH-28 isolates @chat previews and includes an attested native answer for an own-chat quote', async () => {
  const other = {...binding,chat_id:'other',thread_id:'other-thread'};
  const request = vi.fn().mockImplementation(async (_method:string,path:string) => {
    if (path.endsWith('/bindings/chat')) {return binding;}
    if (path.endsWith('/bindings/other')) {return other;}
    if (path.endsWith('/bindings/archived')) {return {...other,chat_id:'archived',archived_at_ms:1};}
    if (path.endsWith('/bindings/foreign')) {return {...other,chat_id:'foreign',host_id:'another'};}
    return {sources:[],requires_visual:false,can_text_only:false};
  });
  const threads = {
    spawn:unsupported, send:unsupported, list:unsupported, search:unsupported, defaultExecutionOptions:unsupported,
    update:unsupported, stop:unsupported, retry:unsupported, pin:unsupported, unpin:unsupported,
    markRead:unsupported, interactions:{list:unsupported},
    queuedMessages:{list:unsupported,update:unsupported,send:unsupported,delete:unsupported},
    get:async ({threadId}:{threadId:string}) => ({id:threadId,projectId:'project',providerId:'codex'}),
    timeline:async ({threadId}:{threadId:string}) => ({maxSeq:8,timelinePage:{olderCursor:null},rows:[
      {threadId,kind:'conversation',role:'user',initiator:'system',id:'hidden',text:'secret',createdAt:1,sourceSeqStart:1,sourceSeqEnd:1},
      {threadId,kind:'conversation',role:'assistant',turnId:'t',id:'answer',text:'Public reply',createdAt:2,sourceSeqStart:4,sourceSeqEnd:5},
      {threadId,kind:'conversation',role:'assistant',turnId:'unconfirmed',id:'partial',text:'Pending',createdAt:2,sourceSeqStart:7,sourceSeqEnd:8},
    ]}),
    events:{list:async ({threadId}:{threadId:string}) => [{threadId,seq:6,type:'turn/completed',scope:{kind:'turn',turnId:'t'},data:{status:'completed'}}]},
  };
  const getSession = vi.fn().mockReturnValue({client:{threads},hostId:'host',projectId:'project',libraryId:'lib'});
  const service = createProductBbChatService({backend:{request},bootstrap:{getSession},journalPath:':memory:'});
  try {
    const preview = vi.mocked(createBbChatService).mock.calls.at(-1)?.[0].bindings.preview;
    if (!preview) {throw new Error('Missing source preview');}
    const mentions = ['other','archived','foreign'].map(id=>({id,type:'chat' as const,title:id}));
    const input = {text:'Compare',mentions,quotes:[],attachments:[]};
    await preview({op:'previewSources',scope:{kind:'all'},context:{},input});
    const chat_context = [{chat_id:'other',truncated:false,messages:[{role:'assistant',message_id:'bb-turn:t',text:'Public reply'}]}];
    expect(request).toHaveBeenLastCalledWith('POST','/kb/internal/bb/preview',expect.objectContaining({
      chat_context,scope:{kind:'all'},host_id:'host',project_id:'project',
    }));
    await preview({op:'previewSources',chatId:'chat',context:{},input:{...input,
      quotes:[{source:'chat',id:'chat',text:'reply',message_id:'bb-turn:t'}]}});
    expect(request).toHaveBeenLastCalledWith('POST','/kb/internal/bb/preview',expect.objectContaining({
      chat_context,chat_id:'chat',answer:{message_id:'bb-turn:t',text:'Public reply'},
    }));
    expect(JSON.stringify(request.mock.calls)).not.toContain('secret');
    expect(JSON.stringify(request.mock.calls)).not.toContain('Pending');
  } finally {await service.close();}
});

it.each([
  ['codex','acp-hermes-agent'], ['codex','acp-opencode'],
  ['acp-hermes-agent','codex'], ['acp-hermes-agent','acp-opencode'],
  ['acp-opencode','codex'], ['acp-opencode','acp-hermes-agent'],
] as const)('PR-01 selects the exact old answer after %s → %s even if both agents reuse a turn ID', async (from,to) => {
  const parent = { ...binding, provider_id:from,continuation_leaf_id:'leaf' };
  const leaf = { ...binding,provider_id:to,chat_id:'leaf',thread_id:'new',continuation:true,parent_chat_id:'chat',
    expected_parent_scope_revision:parent.scope_revision };
  const request = vi.fn().mockImplementation(async (_method:string,path:string) => {
    if (path.endsWith('/bindings/chat')) {return parent;}
    if (path.endsWith('/bindings/leaf')) {return leaf;}
    return {text:'Prepared',sources:[],requires_visual:false,can_text_only:false};
  });
  const threads = {
    spawn:unsupported, send:unsupported, list:unsupported, search:unsupported, defaultExecutionOptions:unsupported,
    update:unsupported, stop:unsupported, retry:unsupported, pin:unsupported, unpin:unsupported,
    markRead:unsupported, interactions:{list:unsupported},
    queuedMessages:{list:unsupported,update:unsupported,send:unsupported,delete:unsupported},
    get:async ({threadId}:{threadId:string}) => ({id:threadId,projectId:'project',providerId:threadId==='new' ? to : from}),
    timeline:async ({threadId}:{threadId:string}) => ({maxSeq:8,timelinePage:{olderCursor:null},rows:[
      {threadId,kind:'conversation',role:'assistant',turnId:'t',id:'answer',text:threadId==='new'?'Current reply':'Earlier reply',
        createdAt:2,sourceSeqStart:4,sourceSeqEnd:5},
    ]}),
    events:{list:async ({threadId}:{threadId:string}) => [{threadId,seq:6,type:'turn/completed',scope:{kind:'turn',turnId:'t'},data:{status:'completed'}}]},
  };
  const session = {client:{threads},hostId:'host',projectId:'project',libraryId:'lib'};
  const getSession = vi.fn().mockReturnValue(session);
  const service = createProductBbChatService({backend:{request},bootstrap:{getSession},journalPath:':memory:'});
  try {
    const methods = vi.mocked(createBbChatService).mock.calls.at(-1)?.[0].bindings;
    if (!methods?.preview || !methods.compose) {throw new Error('Missing binding');}
    const message_id = historicalId(parent.chat_id,'bb-turn:t');
    const input = {text:'Review',mentions:[],quotes:[],attachments:[],
      selection:{kind:'text' as const,intent:'wrong' as const,message_id,text:'Earlier reply'}};
    await methods.preview({op:'previewSources',chatId:'leaf',context:{},input});
    const answer = {message_id,text:'Earlier reply'};
    expect(request).toHaveBeenLastCalledWith('POST','/kb/internal/bb/preview',expect.objectContaining({chat_id:'leaf',answer}));
    await methods.compose(leaf,{op:'send',chatId:'leaf',requestId:'id',context:{},input});
    expect(request).toHaveBeenLastCalledWith('POST','/kb/internal/bb/compose',expect.objectContaining({chat_id:'leaf',answer}));
    parent.scope_revision='different-source-scope';
    await expect(methods.compose(leaf,{op:'send',chatId:'leaf',requestId:'id2',context:{},input})).rejects.toThrow();
  } finally { await service.close(); }
});
