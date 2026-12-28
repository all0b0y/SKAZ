import { expect, it, vi } from 'vitest';
import { availableTokens, createBbChatWatch } from '../chatWatch';
import { fake } from './fakes';

const update = (usedTokens:number, modelContextWindow:number) =>
  ({contextWindowUsage:{usedTokens,modelContextWindow,estimated:false}});

it('после configure привязывает новый замер окна к новой модели этого треда', async () => {
  const threadId = 'audit-budget-native';
  let currentModel = 'openrouter/model-a';
  let changed: ((value: unknown) => void) | undefined;
  let rows: Array<ReturnType<typeof event>> = [];
  function event(seq: number, turnId: string, type: string, data: any) {
    return { threadId, seq, createdAt: seq + 100, scope: { kind:'turn', turnId }, type, data };
  }
  const threads = {
    async get() { return { id:threadId, projectId:'project', providerId:'acp-opencode', status:'idle' }; },
    events:{
      async list({afterSeq}:{afterSeq?:number}) {
        return afterSeq === undefined ? rows.filter(row => row.type === 'turn/started').reverse()
          : rows.filter(row => row.seq > afterSeq);
      },
      async wait() { return null; },
    },
  };
  const client = {
    threads,
    subscribe({event,callback}:{event:string;callback:(value:unknown)=>void}) {
      if (event === 'thread:changed') { changed = callback; }
      return () => {};
    },
  };
  const session = { client, libraryId:'lib', projectId:'project', hostId:'host' };
  const request = vi.fn(async () => ({
    chat_id:'model-audit', library_id:'lib', project_id:'project', host_id:'host',
    thread_id:threadId, provider_id:'acp-opencode', model:currentModel, archived_at_ms:null,
  }));
  const watcher = createBbChatWatch(fake({getSession:() => session}), fake({request}), vi.fn());
  const reportWindow = () => changed?.({id:threadId,metadata:{eventTypes:['thread/contextWindowUsage/updated']}});
  const old = currentModel;
  try {
    rows = [event(1,'first','turn/started',{}),event(2,'first','thread/contextWindowUsage/updated',update(1000,128_000))];
    await watcher.watch('model-audit');
    await vi.waitFor(() => expect(availableTokens(client,threadId,'acp-opencode',old)).toBe(127_000));
    currentModel = 'openrouter/model-b';
    // Configure changes the bound model but retains this BB SDK and thread ID.
    await watcher.watch('model-audit');
    rows.push(event(3,'first','turn/completed',{}),event(4,'second','turn/started',{}),
      event(5,'second','thread/contextWindowUsage/updated',update(20_000,32_000)));
    reportWindow();
    await vi.waitFor(() => expect([
      availableTokens(client,threadId,'acp-opencode',old),
      availableTokens(client,threadId,'acp-opencode',currentModel),
    ]).toContain(12_000));
    const previousBudget = availableTokens(client,threadId,'acp-opencode',old);
    const currentBudget = availableTokens(client,threadId,'acp-opencode',currentModel);
    expect(currentBudget).toBe(12_000);
    expect(previousBudget).toBeUndefined();
  } finally { watcher.stop(); }
});
