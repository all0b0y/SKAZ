// @vitest-environment node
import { expect, it, vi } from 'vitest';
import { planMessage } from '../../frontend/src/api/bbPlan';
import { createProductBbChatService } from './chatProduct';
import { createBbChatService } from './chatService';
import type { BbChatBinding } from './chatBindings';

vi.mock('./chatService', () => ({ createBbChatService: vi.fn() }));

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
