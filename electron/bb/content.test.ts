import { describe, expect, it, vi } from 'vitest';
import type { BbChatRequest, BbChatResponse } from '../../frontend/src/api/bbChat';
import type { KbMessage } from '../../frontend/src/api/kb/types.gen';
import { bbChatContent } from './content';
import { isBbChatRequest } from './chatPolicy';
import { historicalId, historicalMessages } from './chatContinuation';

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
  it('authorizes distinct Send now canvas snapshots from the same native turn in an earlier chat', async () => {
    const answer = (id: string, seq: number, inputSeq?: number) => ({
      ...message(id, seq, 'assistant', '```skaz-canvas\n{}\n```'),
      bbAssistant: {turnId:'same', inputSeq, fragments:[{id:'row-'+seq,sourceSeqStart:seq,sourceSeqEnd:seq,partStart:0,partEnd:1}]},
    });
    const rows = historicalMessages([
      message('q',1,'user','One'), answer('bb-turn:same',2),
      message('q2',25,'user','Two'), answer('bb-input:25:same',26,25),
    ], 'parent', 1);
    const request = vi.fn().mockResolvedValueOnce(binding)
      .mockResolvedValueOnce({format:'text',content:'Answers',file_name:'chat.txt'});
    const result = await bbChatContent({op:'export',chatId:'chat',format:'text'},
      async () => page(rows,false), {request}, {getSession:()=>session});
    expect(result).toMatchObject({kind:'export',canvasTurns:[
      {chatId:'parent',turnId:'same'}, {chatId:'parent',turnId:'bb-input:25:same'},
    ]});
  });

  it('places a late question before its answer in exports and Save, resolving receipts within one segment', async () => {
    const answer = { ...message('answer', 2, 'assistant', 'Answer'), bbAssistant: { turnId: 'turn',
      requestId: 'request', fragments: [{ id: 'native', sourceSeqStart: 2, sourceSeqEnd: 2, partStart: 0, partEnd: 1 }] } };
    const rows = [
      { ...message('old', 1, 'user', 'Older segment'), bbOriginChatId: 'parent', bbRequestId: 'request' },
      answer,
      { ...message('question', 3, 'user', 'Current question'), bbRequestId: 'request' },
      { ...message('direct-answer', 4, 'assistant', 'Direct answer'), bbReplyTo: 'direct-question' },
      message('direct-question', 5, 'user', 'Direct question'),
    ];
    const dispatch = async () => page(rows, false);
    const request = vi.fn().mockResolvedValueOnce(binding).mockResolvedValueOnce({format:'text',content:'Answers',file_name:'chat.txt'})
      .mockResolvedValueOnce(binding).mockResolvedValueOnce({id:'saved'});
    await bbChatContent({op:'export',chatId:'chat',format:'text'}, dispatch, {request}, {getSession:()=>session});
    await bbChatContent({op:'saveAnswer',chatId:'chat',messageId:'direct-answer'}, dispatch, {request}, {getSession:()=>session});
    const direct = [expect.objectContaining({message_id:'direct-question'}),
      expect.objectContaining({message_id:'direct-answer',reply_to:'direct-question'})];
    expect(request.mock.calls[1]?.[2].messages).toEqual([
      expect.objectContaining({message_id:'old'}), expect.objectContaining({message_id:'question'}),
      expect.objectContaining({message_id:'answer',reply_to:'question'}), ...direct,
    ]);
    expect(request.mock.calls[3]?.[2].messages).toEqual(direct);
  });

  it('keeps a historical fragment alias from shadowing the current answer ID', async () => {
    const earlier = { ...message('old', 1, 'assistant', 'Earlier'), bbOriginChatId:'parent',
      bbAssistant: { turnId:'prior', fragments: [{id:'current',sourceSeqStart:1,sourceSeqEnd:1,partStart:0,partEnd:1}] } };
    const dispatch = async () => page([earlier, message('current', 2, 'assistant', 'Current')], false);
    for (const [messageId, expected] of [['current', 'current'], [historicalId('parent','current'), 'old']] as const) {
      const request = vi.fn().mockResolvedValueOnce(binding).mockResolvedValueOnce({id:'saved'});
      await bbChatContent({op:'saveAnswer',chatId:'chat',messageId}, dispatch, {request}, {getSession:()=>session});
      expect(request.mock.calls[1]?.[2].message_id).toBe(expected);
    }
  });

  it('preserves explicit reply ownership across two overlapping requests and absent input details', async () => {
    const rows = [
      {...message('q1',1,'user','Review the attached material.'),bbInputUnavailable:true},
      message('q2',2,'user','Second question'),
      {...message('a1',3,'assistant','First answer'),bbReplyTo:'q1'},
      {...message('a2',4,'assistant','Second answer'),bbReplyTo:'q2'},
    ];
    const request = vi.fn().mockResolvedValueOnce(binding).mockResolvedValueOnce({format:'text',content:'Answers',file_name:'chat.txt'});
    await bbChatContent({op:'export',chatId:'chat',format:'text'},async()=>page(rows,false),{request},{getSession:()=>session});
    expect(request.mock.calls[1]?.[2].messages).toEqual([
      expect.objectContaining({message_id:'q1',text:'[Message details unavailable]'}),
      expect.objectContaining({message_id:'a1',reply_to:'q1'}),
      expect.objectContaining({message_id:'q2',text:'Second question'}),
      expect.objectContaining({message_id:'a2',reply_to:'q2'}),
    ]);
  });
  it('projects only final prose and keeps a captionless question attached to its answer', async () => {
    const user = message('u', 1, 'user', '');
    user.input = {text:'', mentions:[], quotes:[], attachments:['file-id']};
    const answer = {...message('answer', 2, 'assistant', 'Working'), bbAssistant:{turnId:'a',fragments:[
      {id:'status', phase:'commentary' as const, sourceSeqStart:2,sourceSeqEnd:2,partStart:0,partEnd:1},
      {id:'result', phase:'final' as const, sourceSeqStart:3,sourceSeqEnd:3,partStart:1,partEnd:2},
    ]}};
    answer.parts.push({type:'text',text:'Final'});
    const request = vi.fn().mockResolvedValueOnce(binding).mockResolvedValueOnce({format:'text',content:'Final',file_name:'chat.txt'});
    const result = await bbChatContent({op:'export',chatId:'chat',format:'text'}, async () => page([user,answer],false),
      {request},{getSession:()=>session});
    expect(result.kind).toBe('export');
    expect(request.mock.calls[1]?.[2].messages).toEqual([
      expect.objectContaining({message_id:'u',text:'[1 attachment]'}),
      expect.objectContaining({message_id:'answer',reply_to:'u',text:'Final'}),
    ]);
  });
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
