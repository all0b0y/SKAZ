// @vitest-environment node
import { expect, it, vi } from 'vitest';
import { planMessage } from '../../frontend/src/api/bbPlan';
import { createProductBbChatService } from './chatProduct';
import { createBbChatService } from './chatService';
import type { BbChatBinding } from './chatBindings';

vi.mock('./chatService', () => ({ createBbChatService: vi.fn() }));

const unsupported = () => { throw new Error('Unexpected native call'); };

const binding: BbChatBinding = {
  chat_id:'chat', thread_id:'thread', host_id:'host', project_id:'project', provider_id:'codex',
  scope:{kind:'all'}, scope_revision:'one', archived_at_ms:null, title:'Study', model:null, library_id:'lib',
};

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

it('reads the completed native answer with its citations for a text selection', async () => {
  const row = { kind:'conversation', role:'assistant', turnId:'first', threadId:'thread', createdAt:1 };
  const rows = [
    { ...row, id:'native|first', text:'A slide. ⟦m:mat-chart:2⟧', sourceSeqStart:2, sourceSeqEnd:2 },
    { ...row, id:'native|last', text:'A claim. ⟦p:pg-one#c-two⟧', sourceSeqStart:3, sourceSeqEnd:3 },
    { ...row, threadId:'elsewhere', turnId:'other', id:'foreign', text:'Other chat', sourceSeqStart:4, sourceSeqEnd:4 },
  ];
  const threads = {
    spawn:unsupported, send:unsupported, list:unsupported, search:unsupported, defaultExecutionOptions:unsupported,
    update:unsupported, fork:unsupported, stop:unsupported, retry:unsupported, pin:unsupported, unpin:unsupported,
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
  } finally { await service.close(); }
});
