import { describe, expect, it, vi } from 'vitest';
import { projectChatRows } from './chatTimeline';

const row = { turnId: 'turn-1', sourceSeqStart: 2, sourceSeqEnd: 3, createdAt: 1000 };

it.each([true, false])('retries a projection once without logging answer data (recovered %s)', async recovered => {
  const warn = vi.fn();
  const text = 'private example';
  const project = vi.fn().mockRejectedValueOnce(new Error(text));
  if (recovered) { project.mockResolvedValueOnce([{ id: 'a', parts: [{type:'knowledge'}], savedPageId: null }]); }
  else { project.mockRejectedValueOnce(new Error(text)); }
  const messages = await projectChatRows([{...row, id:'a', kind:'conversation', role:'assistant', text}],
    { engine:'codex', model:null, live:false, resolveSources:async () => [], resolveAnswerParts: project, warn });
  expect(project).toHaveBeenCalledTimes(2);
  expect(project.mock.calls[1]).toEqual(project.mock.calls[0]);
  expect(warn).toHaveBeenCalledTimes(recovered ? 1 : 2);
  expect(JSON.stringify(warn.mock.calls)).not.toContain(text);
  expect(messages[0]?.parts).toEqual(recovered ? [{type:'knowledge'}] : [{type:'text',text}]);
});

describe('BB timeline', () => {
  it.each([['completed','done'],['failed','error'],['cancelled','stopped']] as const)(
    'UX-04 a %s tool no longer waits for a stale approval flag', async (status, expected) => {
      const [answer] = await projectChatRows([
        {...row,id:'activity',kind:'work',workKind:'tool',toolName:'skaz_search',callId:'lookup',
          startedAt:1000,completedAt:1500,approvalStatus:'waiting_for_approval',status},
      ],{engine:'codex',model:null,live:true,resolveSources:async()=>[]})
      expect(answer?.parts[0]).toMatchObject({type:'tool',status:expected})
      expect(answer?.bbAssistant?.fragments[0]).toMatchObject({startedAt:1000,completedAt:1500})
    })

  it('L01 keeps a late tool completion with its caller when a later request reuses its ID', async () => {
    const call = {...row,kind:'work',workKind:'tool',toolName:'skaz_web_search',callId:'web-1'};
    const answers = await projectChatRows([
      {...call,id:'start',sourceSeqStart:22,status:'running'},
      {...call,id:'end',sourceSeqStart:31,status:'completed'},
      {...call,id:'again',sourceSeqStart:33,status:'running'},
      {...call,id:'done',sourceSeqStart:35,status:'completed'},
    ],{engine:'codex',model:null,live:false,resolveSources:async()=>[],
      inputBoundaries:new Map([['turn-1',[{accepted:26,inputSeq:25}]]])});
    expect(answers.map(a=>a.bbAssistant?.fragments)).toMatchObject([
      [{id:'start',sourceSeqStart:22,sourceSeqEnd:31}],[{id:'again',sourceSeqStart:33,sourceSeqEnd:35}],
    ]);
  });
  it('retains the whole web invocation, including permission time, after a separate completion row',async()=>{
    const call = {...row,kind:'work',workKind:'tool',toolName:'skaz_web_search',callId:'web-1'};
    const [answer] = await projectChatRows([
      {...call,id:'opening',sourceSeqStart:22,sourceSeqEnd:22,status:'running',createdAt:1_797_795_716_887},
      {...call,id:'finished',sourceSeqStart:31,sourceSeqEnd:31,status:'completed',createdAt:1_797_795_854_715,
        durationMs:11_668},
    ],{engine:'codex',model:null,live:false,resolveSources:async()=>[]});
    expect(answer?.bbAssistant?.fragments).toMatchObject([{callId:'web-1',sourceSeqStart:22,sourceSeqEnd:31,
      startedAt:1_797_795_716_887,completedAt:1_797_795_854_715}]);
    expect(answer?.parts).toMatchObject([{type:'tool',name:'skaz_web_search',status:'done',duration_ms:11_668}]);
  });

  it('distinguishes a native web request from the SKAZ permission flow, exposing only the queries', async () => {
    const messages = await projectChatRows([
      { ...row, id: 'outside', kind: 'work', workKind: 'web-search', queries: ['latest Python', 0, 'PEP releases'],
        resultText: 'untrusted result', status: 'completed' },
      { ...row, id: 'read', kind: 'work', workKind: 'web-fetch', prompt: 'private prompt', status: 'completed' },
      { ...row, id: 'inside', kind: 'work', workKind: 'tool', toolName: 'skaz_web_search',
        toolArgs: { query: 'Python releases', extra: 'untrusted argument' }, status: 'completed' },
    ], { engine: 'codex', model: null, live: false, resolveSources: async () => [] });
    expect(messages.flatMap(message => message.parts)).toMatchObject([
      { label: 'Searched the web outside SKAZ', note: 'latest Python · PEP releases' },
      { label: 'Read a web page outside SKAZ' },
      { label: 'Searched the web', note: 'Python releases' },
    ]);
    expect(JSON.stringify(messages)).not.toMatch(/untrusted|private prompt/);
  });

  it('shows a safe activity notice for the pinned Hermes fresh-session warning', async () => {
    const system = { ...row, kind: 'system', systemKind: 'operation', operationKind: 'warning', status: 'completed' };
    const messages = await projectChatRows([
      { ...system, id: 'known-reset',
        title: 'hermes acp could not restore the previous session; continuing in a fresh session without in-agent history.',
        detail: 'Private runtime diagnostic' },
      { ...system, id: 'unrelated', title: 'Some other provider warning', detail: 'Private runtime diagnostic' },
    ], { engine: 'hermes', model: null, live: false, resolveSources: async () => [] });
    expect(messages.map(({ id, role, parts }) => ({ id, role, parts }))).toEqual([{
      id: 'known-reset', role: 'system',
      parts: [{ type: 'text', text: 'Hermes reopened without the earlier chat context. Send your request again to continue.' }],
    }]);
  });


  it('keeps existing SKAZ message roles and stable IDs and resolves source citations', async () => {
    const rows = [
      { ...row, id: 'u', kind: 'conversation', role: 'user', initiator: 'user', sourceSeqStart: 1, text: 'Question' },
      { ...row, id: 'a', kind: 'conversation', role: 'assistant', text: 'Answer from mat-test:seg-3 and mat-missing:seg-1.' },
    ];
    const citation = { material_id: 'mat-test', seg: 3, available: true,
      material_title: 'Test transcript', start_ms: 1000, end_ms: 1800, page: null };
    const messages = await projectChatRows(rows, {
      engine: 'hermes', model: 'example', live: false,
      async resolveSources(refs) {
        expect(refs).toEqual([{ material_id: 'mat-test', seg: 3 }, { material_id: 'mat-missing', seg: 1 }]);
        return [citation];
      },
    });
    expect(messages.map(({ id, role }) => [id, role])).toEqual([['u', 'user'], ['bb-turn:turn-1', 'assistant']]);
    expect(messages[1]?.parts).toContainEqual({ type: 'cite', citation });
    expect(messages[1]?.parts.filter(({ type }) => type === 'cite')).toHaveLength(1);
  });

  it('replaces canonical citations inline using verified SKAZ passage bounds', async () => {
    const citation = { material_id: 'mat-test', seg: 7, available: true, lookup_index:0, quote_status: 'mismatch' as const,
      material_title: 'Test transcript', start_ms: 3500, end_ms: 5200, page: null };
    const messages = await projectChatRows([
      { ...row, id: 'a', kind: 'conversation', role: 'assistant', text: 'Recorded ⟦m:mat-test:7|untrusted quotation⟧ here.' },
    ], { engine: 'hermes', model: null, live: false, async resolveSources(refs) {
      expect(refs).toEqual([{ material_id: 'mat-test', seg: 7, quote: 'untrusted quotation' }]);
      return [citation];
    } });
    expect(messages[0]?.parts).toEqual([{ type: 'text', text: 'Recorded ' }, { type: 'cite', citation }, { type: 'text', text: ' here.' }]);
  });

  it('keeps reservations and provider prompt echoes out of viewer and export rows', async () => {
    const rows = [
      { ...row, id: 'internal', kind: 'conversation', role: 'user', initiator: 'user',
        text: '[SKAZ reserved request: 7cca4432-02ec-4639-a96f-ae1da657c98e]' },
      { ...row, id: 'provider-echo', kind: 'conversation', role: 'user', initiator: 'system',
        text: 'Private compiled SKAZ context and receipt' },
      { ...row, id: 'test-thread:assistant:legacy:3', kind: 'conversation', role: 'assistant', text: 'Private manager message' },
      { ...row, id: 'u', kind: 'conversation', role: 'user', initiator: 'user', text: 'Original question' },
      { ...row, id: 'tool', kind: 'unknown', secret: 'private' },
    ];
    for (const completedAnswerTurns of [undefined, new Set([row.turnId])]) {
      const messages = await projectChatRows(rows, { engine: 'hermes', model: null, live: false,
        resolveSources: async () => [], completedAnswerTurns });
      expect(messages.map(({ id }) => id)).toEqual(['u']);
      expect(messages[0]?.parts).toEqual([{ type: 'text', text: 'Original question' }]);
    }
  });
});

it('projects opaque SDK fragment keys through the bounded message id contract, preserving native identities', async () => {
  const native = ['sdk|text:one', 'sdk|text:two', 'x'.repeat(201)];
  const messages = await projectChatRows(native.map((id, i) => ({
    ...row, id, kind:'conversation', role:'assistant', text:'Example ' + i,
  })), {
    engine:'codex', model:null, live:false, resolveSources:async () => [],
    async resolveAnswerParts(answers) {
      if (answers.some(a => !/^[a-zA-Z0-9_.:-]{1,200}$/u.test(a.id))) { throw new Error('422'); }
      return answers.map((a, i) => ({ id:a.id, parts:[{type:'text' as const, text:'Processed ' + i}],
        savedPageId:a.aliases?.includes('bb-turn:turn-1') ? 'pg-example' : null })).reverse();
    },
  });
  expect(messages[0]?.parts).toEqual(native.map((_, i) => ({type:'text',text:'Processed ' + i})));
  expect(messages[0]?.saved_page_id).toBe('pg-example');
  expect(messages[0]?.bbAssistant?.fragments.map(f => f.id)).toEqual(native);
});

it('projects only completed SDK assistant text and restores its saved page', async () => {
  const text = 'A result with a structured block.';
  const messages = await projectChatRows([
    { ...row, id: 'user', kind: 'conversation', role: 'user', initiator: 'user', text: 'Question' },
    { ...row, id: 'answer', kind: 'conversation', role: 'assistant', text },
    { ...row, turnId: 'current', id: 'streaming', kind: 'conversation', role: 'assistant', text: 'Live response' },
  ], {
    engine: 'hermes', model: null, live: true, resolveSources: async () => [],
    async resolveAnswerParts(answers) {
      expect(answers).toEqual([{ id: 'answer', text, aliases: ['bb-turn:turn-1'] }]);
      return [
        { id: 'user', savedPageId: 'pg-wrong', parts: [{ type: 'text', text: 'Unexpected projection' }] },
        { id: 'answer', savedPageId: 'pg-analysis', parts: [{ type: 'knowledge' }] },
      ];
    },
  });
  expect(messages[0]?.saved_page_id).toBeNull();
  expect(messages[1]?.saved_page_id).toBe('pg-analysis');
  expect(messages[1]?.parts).toEqual([{ type: 'knowledge' }]);
  expect(messages[2]?.parts).toEqual([{ type: 'text', text: 'Live response' }]);
});

it('keeps public commentary separate, measures timestamps and does not rewrite history with current model', async () => {
  const [answer] = await projectChatRows([{kind:'turn',id:'t',turnId:row.turnId,status:'completed',
    startedAt:1000, completedAt:23_000, children:[
      {...row, id:'first', kind:'conversation', role:'assistant',text:'Looking.'},
      {...row, sourceSeqStart:4, id:'step', kind:'work', workKind:'tool', toolName:'execute', status:'cancelled',
        toolArgs:{code:'// skaz_me_edit'}, startedAt:3000, completedAt:11_000},
      {...row, sourceSeqStart:6, id:'last', kind:'conversation',role:'assistant', text:'Done.'},
    ]}], {engine:'codex',model:'model-now',live:false,resolveSources: async () => []})
  expect(answer?.model).toBeNull()
  expect(answer?.work_duration_ms).toBe(22_000)
  expect(answer?.bbAssistant?.fragments.map(f=>f.phase)).toEqual(['commentary',undefined,'final'])
  expect(answer?.parts[1]).toMatchObject({type:'tool',name:'tool',status:'stopped',duration_ms:8000})
  expect(JSON.stringify(answer)).not.toMatch(/memory|me_edit|model-now/i)
})

it('uses observed boundaries for a 22s flat exchange with an 8s call', async () => {
  const call = {...row,kind:'work',workKind:'tool',callId:'c',toolName:'skaz_search'}
  const [,reply] = await projectChatRows([
    {...row,id:'u',kind:'conversation',role:'user',initiator:'user',text:'Question',sourceSeqStart:1},
    {...call,id:'start',createdAt:4000,status:'running'},
    {...call,id:'end',createdAt:12_000,sourceSeqStart:4,status:'completed'},
    {...row,id:'a',kind:'conversation',role:'assistant',text:'Answer',createdAt:23_000,sourceSeqStart:5},
  ],{engine:'codex',model:null,live:false,resolveSources:async()=>[]})
  expect(reply?.work_duration_ms).toBe(22_000)
  expect(reply?.parts[0]).toMatchObject({duration_ms:8000,status:'done'})
})

it('does not claim completion until a web call or visual preparation succeeds',async()=>{
  const [answer] = await projectChatRows([
    {...row,id:'a',kind:'work',workKind:'web-search',status:'pending'},
    {...row,id:'b',kind:'work',workKind:'tool',toolName:'skaz_answer_blocks',status:'failed'},
    {...row,id:'c',kind:'work',workKind:'tool',toolName:'skaz_mcp_call',approvalStatus:'denied',status:'completed'},
  ],{engine:'codex',model:null,live:true,resolveSources:async()=>[]})
  expect(answer?.parts).toMatchObject([{status:'running',label:'Searching the web outside SKAZ'},
    {status:'error',label:'Preparing visual layout'},{status:'stopped',denied:true}])
})

it('moves public text before a tool to updates immediately but restores it when it is the only final prose',async()=>{
  for(const live of [false,true]) {
    const [answer] = await projectChatRows([{kind:'turn',id:'t',turnId:row.turnId,status:live?'running':'completed',children:[
      {...row,id:'first',kind:'conversation',role:'assistant',text:'Checking.'},
      {...row,id:'step',sourceSeqStart:4,kind:'work',workKind:'tool',toolName:'skaz_search',status:live?'running':'completed'},
    ]}],{engine:'codex',model:null,live,resolveSources:async()=>[]})
    expect(answer?.bbAssistant?.fragments[0]?.phase).toBe(live?'commentary':undefined)
  }
})

it('labels isolated programs without leaking their source or checks as commands',async()=>{
  for(const status of ['running','completed','failed'] as const) {
    const [a]=await projectChatRows([{...row,id:'calc',kind:'work',workKind:'tool',toolName:'skaz_calculate',
      toolArgs:{code:"print('sensitive')",checks:["'private check' != ''"]},status}],{engine:'codex',model:null,live:status==='running',resolveSources:async()=>[]})
    expect(a?.parts[0]).toMatchObject({name:'skaz_calculate',label:status==='completed'?'Ran Python code':'Running Python code'})
    expect(JSON.stringify(a)).not.toContain('sensitive')
    expect(JSON.stringify(a)).not.toContain('private check')
  }
})

it('keeps interruption separate from user cancellation in parallel work',async()=>{
  const [answer] = await projectChatRows(['cancelled','interrupted','completed','unclassified'].map((status,i)=>({
    ...row,id:'op-'+i,sourceSeqStart:3+i,kind:'work',workKind:'tool',toolName:'skaz_web_read',status,
  })),{engine:'opencode',model:null,live:false,resolveSources:async()=>[]})
  expect(answer?.parts).toMatchObject([{status:'stopped',termination:'cancelled'},
    {status:'stopped',termination:'interrupted'},{status:'done'},{status:'unknown'}])
})

it.each([47,48,49,99,100,101])('resolves all %s unique passages in bounded batches', async (n) => {
  const result = await projectChatRows([
    {...row,id:'a',kind:'conversation',role:'assistant',text:Array.from({length:n},(_,i)=>'mat-test:seg-'+(i+1)).join(' ')},
  ], {engine:'opencode',model:null,live:false,async resolveSources(refs) {
    expect(refs.length).toBeLessThanOrEqual(100);
    return refs.map(ref=>({...ref,available:true,material_title:'Source',start_ms:null,end_ms:null,page:ref.seg}));
  }});
  expect(result[0]?.parts.filter(part=>part.type==='cite')).toHaveLength(n);
});
