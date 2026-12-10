import { describe, expect, it, vi } from 'vitest';
import type { BbChatRequest, BbChatResponse } from '../../frontend/src/api/bbChat';
import type { KbMessage } from '../../frontend/src/api/kb/types.gen';
import { bbChatContent } from './content';

const session = { libraryId: 'lib', projectId: 'project', hostId: 'host' };
const binding = { library_id: 'lib', project_id: 'project', host_id: 'host', chat_id: 'chat', thread_id: 'thread', provider_id: 'codex' };
const message = (id: string, seq: number, role: KbMessage['role'], text: string): KbMessage => ({
  id, seq, role, created_at: '2026-12-10T11:00:00Z', engine: 'codex', model: null, state: 'done',
  parts: [{ type: 'text', text }], input: null, saved_page_id: null, failure: null,
});
function page(messages: Array<KbMessage>, earlier: boolean): BbChatResponse {
  return { kind: 'snapshot', source: 'bb', archived: false, chat: {
    id: 'chat', title: 'A chat', pinned: false, engine: 'codex', model: null, effort: null,
    created_at: '', updated_at: '', last_preview: '', recording_material_id: null, folder_ids: [],
    state: 'idle', unread: false, messages, cursor: 3,
  },
    older: earlier ? { anchorSeq: 2, anchorId: 'before' } : null };
}

describe('saving an answer reads and verifies its own SDK history', () => {
  it('passes the selected answer with its genuine preceding question across overlapping pages', async () => {
    const answer = message('a', 2, 'assistant', 'A checked answer.');
    const user = message('u', 1, 'user', 'My question.');
    const next = message('z', 3, 'assistant', 'Different answer.');
    const dispatch = vi.fn(async (r: BbChatRequest) => r.op === 'snapshot' && r.before ? page([user, answer], false) : page([answer, next], true));
    const request = vi.fn().mockResolvedValueOnce(binding).mockResolvedValueOnce({ id: 'page' });
    const result = await bbChatContent({ op: 'saveAnswer', chatId: 'chat', messageId: 'a' }, dispatch, { request }, { getSession: () => session });
    expect(result).toMatchObject({ kind: 'saved', page: { id: 'page' } });
    expect(request.mock.calls[1]?.[2].messages).toEqual([
      expect.objectContaining({ message_id: 'u', text: 'My question.' }), expect.objectContaining({ message_id: 'a', reply_to: 'u' }),
    ]);
  });
  it('stops before any write if the library changes during projection', async () => {
    let active: typeof session | undefined = session;
    const request = vi.fn().mockResolvedValue(binding);
    const changed = vi.fn(async () => { active = undefined; return page([message('a', 1, 'assistant', 'answer')], false); });
    const result = await bbChatContent({ op: 'export', chatId: 'chat', format: 'markdown' }, changed, { request }, { getSession: () => active });
    expect(result.kind).toBe('error');
    expect(request).toHaveBeenCalledTimes(1);
  });
});
