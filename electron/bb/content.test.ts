import { describe, expect, it, vi } from 'vitest';
import type { BbChatRequest, BbChatResponse } from '../../frontend/src/api/bbChat';
import type { KbMessage } from '../../frontend/src/api/kb/types.gen';
import { bbChatContent } from './content';
import { isBbChatRequest } from './chatPolicy';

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
  it('uses bounded projection keys when saving a block with opaque native fragments', async () => {
    const answer = { ...message('bb-turn:answer', 2, 'assistant', '```skaz-block\n{}\n```'), bbAssistant: {
      turnId:'answer', beforePartial:false, fragments:[{id:'sdk|one', sourceSeqStart:2,sourceSeqEnd:2,partStart:0,partEnd:1}],
    } };
    const dispatch = vi.fn(async () => page([message('sdk|question', 1, 'user', 'Question'), answer], false));
    const request = vi.fn().mockResolvedValueOnce(binding).mockResolvedValueOnce({id:'page'});
    await bbChatContent({op:'saveAnswer',chatId:'chat',messageId:'bb-turn:answer'}, dispatch,{ request },{getSession:()=>session});
    const safe = expect.stringMatching(/^[a-zA-Z0-9_.:-]{1,200}$/u);
    expect(request).toHaveBeenLastCalledWith('POST', '/kb/internal/bb/save-answer', expect.objectContaining({
      message_id:'bb-turn:answer', aliases:[safe], messages:[
        expect.objectContaining({message_id:safe}), expect.objectContaining({reply_to:safe}),
      ],
    }));
  });

  it('passes only a wiki page id and the verified answer for an existing page', async () => {
    const input = {op:'saveAnswer',chatId:'chat',messageId:'a',pageId:'pg-choice'} as const;
    expect(isBbChatRequest(input)).toBe(true);
    expect(isBbChatRequest({...input,pageId:'../page'})).toBe(false);
    expect(isBbChatRequest({...input,text:'different answer'})).toBe(false);
    const dispatch = vi.fn(async () => page([message('u',1,'user','Question'),message('a',2,'assistant','Answer')], false));
    const request = vi.fn().mockResolvedValueOnce(binding).mockResolvedValueOnce({id:'pg-choice'});
    await bbChatContent(input, dispatch, {request}, {getSession:() => session});
    expect(request).toHaveBeenLastCalledWith('POST', '/kb/internal/bb/save-answer',
      expect.objectContaining({page_id:'pg-choice',message_id:'a'}));
  });

  it('sends just the issued web passage ID back for verification on save', async () => {
    const answer = message('a', 2, 'assistant', 'A checked answer.');
    answer.parts.push({ type: 'web_cite', id: 'wp-123456abcdef', title: 'Source',
      url: 'https://example.org/', text: 'Web contents do not go into the prompt.', fetched_at: '' });
    const dispatch = vi.fn(async () => page([message('u', 1, 'user', 'Question'), answer], false));
    const request = vi.fn().mockResolvedValueOnce(binding).mockResolvedValueOnce({ id: 'page' });
    await bbChatContent({ op: 'saveAnswer', chatId: 'chat', messageId: 'a' },
      dispatch, { request }, { getSession: () => session });
    expect(request).toHaveBeenLastCalledWith('POST', '/kb/internal/bb/save-answer', expect.objectContaining({
      messages: [expect.anything(), expect.objectContaining({ text: 'A checked answer.⟦w:wp-123456abcdef⟧' })],
    }));
  });

  it('merges native answer fragments across pages and preserves a previously saved fragment ID', async () => {
    const user = message('u', 1, 'user', 'My question.');
    const answer = (id: string, seq: number, text: string, beforePartial: boolean) => ({
      ...message('bb-turn:answer', seq, 'assistant', text), bbAssistant: {
        turnId: 'answer', beforePartial, fragments: [{ id, sourceSeqStart: seq, sourceSeqEnd: seq,
          partStart: 0, partEnd: 1 }],
      },
    });
    const older = answer('native:first', 2, 'The first source ⟦m:mat-example:1⟧. ', false);
    const latest = answer('native:last', 3, 'The second source ⟦m:mat-example:2⟧.', true);
    const dispatch = vi.fn(async (r: BbChatRequest) => r.op === 'snapshot' && r.before
      ? page([user, older], false) : page([latest], true));
    const request = vi.fn().mockResolvedValueOnce(binding).mockResolvedValueOnce({ id: 'page' });
    const result = await bbChatContent({ op: 'saveAnswer', chatId: 'chat', messageId: 'native:first' },
      dispatch, { request }, { getSession: () => session });
    expect(result).toMatchObject({ kind: 'saved', page: { id: 'page' } });
    expect(request).toHaveBeenLastCalledWith('POST', '/kb/internal/bb/save-answer', expect.objectContaining({
      message_id: 'bb-turn:answer', aliases: ['native:first', 'native:last'], messages: [
        expect.objectContaining({ message_id: 'u' }),
        expect.objectContaining({ message_id: 'bb-turn:answer', reply_to: 'u',
          text: 'The first source ⟦m:mat-example:1⟧.\n\nThe second source ⟦m:mat-example:2⟧.' }),
      ],
    }));
  });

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
