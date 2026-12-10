import { describe, expect, it } from 'vitest';
import { mergeBbChatMessages, refreshBbChatMessages } from '../../frontend/src/kb/api/bbChatClient';
import type { BbChatMessage } from '../../frontend/src/api/bbChat';
import type { KbMessage } from '../../frontend/src/api/kb/types.gen';
import { readBbChatPage } from './chatPages';
import type { BbChatSdk } from './chatSdk';
import { projectChatRows } from './chatTimeline';

const threadId = 'thr_i2a24bg96g';
const turnId = 'da01bef35e-t1';
const nextTurn = 'da01bef35e-t2';
const original = 'I will check the recording.';
const refreshed = 'I will check the relevant recording.';
const final = 'The source begins at mat-known:seg-1.';
const base = (id: string, seq: number, turn = turnId) => ({
  id, threadId, turnId: turn, sourceSeqStart: seq, sourceSeqEnd: seq, createdAt: seq * 1000,
});
const user = (id: string, seq: number, turn = turnId) => ({
  ...base(id, seq, turn), kind: 'conversation', role: 'user', initiator: 'user', text: 'Please cite the recording.',
});
const text = (id: string, seq: number, value: string, turn = turnId) => ({
  ...base(id, seq, turn), kind: 'conversation', role: 'assistant', text: value,
});
const work = (id: string, seq: number, status: string, turn = turnId) => ({
  ...base(id, seq, turn), kind: 'work', workKind: 'tool', callId: id, status,
});
const fixtureCitation = { material_id: 'mat-known', seg: 1, available: true,
  material_title: 'Recording', start_ms: 12_000, end_ms: 14_000, page: null };
const resolveSources = async () => [fixtureCitation];

function assistant(messages: Array<BbChatMessage>, turn = turnId) {
  const answer = messages.find(({ id }) => id === `bb-turn:${turn}`);
  if (!answer) { throw new Error('The projected native turn is missing.'); }
  return answer;
}

describe('stable native assistant turns', () => {
  it('preserves the same anchor and original work order through real-shaped streaming stages', async () => {
    const question = user('u1', 20);
    const lead = text('da01bef35e-i1', 21, original);
    const discovery = work('da01bef35e-i2', 22, 'running');
    const refused = work('da01bef35e-i4', 24, 'failed');
    const allowed = work('da01bef35e-i6', 26, 'completed');
    const options = { threadId, engine: 'opencode', model: 'example', live: true, resolveSources } as const;
    const first = await projectChatRows([question, lead], options);
    const second = await projectChatRows([question, { ...lead, text: refreshed }, discovery], options);
    expect(assistant(first)).toMatchObject({ state: 'streaming', parts: [{ type: 'text', text: original }] });
    expect(assistant(second)).toMatchObject({ state: 'streaming', parts: [
      { type: 'text', text: refreshed }, { type: 'tool', call_id: 'da01bef35e-i2', status: 'running' },
    ] });

    const completed = await projectChatRows([
      question, { ...lead, text: refreshed }, { ...discovery, status: 'completed' },
      text('da01bef35e-mid', 23, 'Trying a scoped read.'), refused,
      text('da01bef35e-next', 25, 'Trying the authorized route.'), allowed, text('da01bef35e-i7', 27, final),
      { ...user('provider-echo', 28), initiator: 'system', text: 'agent-only transport scaffolding' },
    ], { ...options, live: false, turnOutcomes: new Map([[turnId, 'done']]) });
    expect(completed.map(({ id }) => id)).toEqual(['u1', `bb-turn:${turnId}`]);
    expect(assistant(completed).parts).toEqual([
      { type: 'text', text: refreshed }, expect.objectContaining({ type: 'tool', call_id: 'da01bef35e-i2', status: 'done' }),
      { type: 'text', text: 'Trying a scoped read.' }, expect.objectContaining({ type: 'tool', call_id: 'da01bef35e-i4', status: 'error' }),
      { type: 'text', text: 'Trying the authorized route.' }, expect.objectContaining({ type: 'tool', call_id: 'da01bef35e-i6', status: 'done' }),
      { type: 'text', text: 'The source begins at ' }, { type: 'cite', citation: fixtureCitation }, { type: 'text', text: '.' },
    ]);
    expect(assistant(completed).state).toBe('done');
  });

  it('keeps distinct turns separate and keeps interrupted text outside verified raw exports', async () => {
    const input = [
      user('u1', 1), text('a1', 2, 'Completed one.'),
      user('u2', 5, nextTurn), text('a2', 6, 'Partial two.', nextTurn), work('tool2', 7, 'interrupted', nextTurn),
    ];
    const opts = { threadId, engine: 'codex', model: null, live: false, resolveSources,
      turnOutcomes: new Map<string, KbMessage['state']>([[turnId, 'done'], [nextTurn, 'interrupted']]) } as const;
    const rendered = await projectChatRows(input, opts);
    expect(rendered.map(({ id, state }) => [id, state])).toEqual([
      ['u1', 'done'], [`bb-turn:${turnId}`, 'done'], ['u2', 'done'], [`bb-turn:${nextTurn}`, 'interrupted'],
    ]);
    expect(assistant(rendered, nextTurn).parts).toContainEqual({ type: 'text', text: 'Partial two.' });
    const content = await projectChatRows(input, { ...opts, completedAnswerTurns: new Set([turnId]) });
    expect(content.flatMap(({ parts }) => parts)).not.toContainEqual({ type: 'text', text: 'Partial two.' });
  });

  it('stitches the leading turn across SDK page boundaries during normal reopen', async () => {
    const calls: Array<number | string | undefined> = [];
    const timeline: BbChatSdk['threads']['timeline'] = async ({ beforeAnchorSeq }) => {
      calls.push(beforeAnchorSeq);
      if (!beforeAnchorSeq) { return { rows: [work('tool-t2', 12, 'completed'), text('tail', 15, final),
        user('next', 20, nextTurn)], maxSeq: 20, timelinePage: { olderCursor: { anchorSeq: 12, anchorId: 'tail-page' } } }; }
      if (beforeAnchorSeq === 12) { return { rows: [work('tool-t1', 8, 'completed'), text('middle', 10, 'Checked.')],
        maxSeq: 20, timelinePage: { olderCursor: { anchorSeq: 7, anchorId: 'middle-page' } } }; }
      return { rows: [user('u1', 2), text('lead', 4, original)], maxSeq: 20,
        timelinePage: { olderCursor: { anchorSeq: 1, anchorId: 'older-unrelated' } } };
    };
    const page = await readBbChatPage({ timeline }, threadId);
    expect(calls).toEqual([undefined, 12, 7]);
    expect(page.timelinePage.olderCursor).toEqual({ anchorSeq: 1, anchorId: 'older-unrelated' });
    expect(page.beforePartialTurnId).toBeUndefined();
    const rows = await projectChatRows(page.rows, { threadId, engine: 'opencode', model: null, live: false, resolveSources });
    expect(rows.map(({ id }) => id)).toEqual(['u1', `bb-turn:${turnId}`, 'next']);
    expect(assistant(rows).bbAssistant?.fragments.map(({ id }) => id)).toEqual(['lead', 'tool-t1', 'middle', 'tool-t2', 'tail']);
  });

  it('retains a mixed boundary page for earlier history and stops on a repeated cursor', async () => {
    const cursor = { anchorSeq: 7, anchorId: 'boundary' };
    const timeline: BbChatSdk['threads']['timeline'] = async ({ beforeAnchorSeq }) => beforeAnchorSeq
      ? { rows: [user('unconsumed-earlier-turn', 1, nextTurn), user('u1', 3), text('lead', 4, original)],
        maxSeq: 12, timelinePage: { olderCursor: { anchorSeq: 1, anchorId: 'older' } } }
      : { rows: [text('tail', 12, final)], maxSeq: 12, timelinePage: { olderCursor: cursor } };
    const mixed = await readBbChatPage({ timeline }, threadId);
    expect(mixed.timelinePage.olderCursor).toEqual(cursor);
    expect(mixed.beforePartialTurnId).toBeUndefined();
    expect(mixed.rows).not.toContainEqual(user('unconsumed-earlier-turn', 1, nextTurn));

    let calls = 0;
    const repeated: BbChatSdk['threads']['timeline'] = async () => {
      calls += 1;
      return { rows: [text('tail', 12, final)], maxSeq: 12, timelinePage: { olderCursor: cursor } };
    };
    const partial = await readBbChatPage({ timeline: repeated }, threadId);
    expect(calls).toBe(2);
    expect(partial.beforePartialTurnId).toBe(turnId);
    expect(partial.timelinePage.olderCursor).toEqual(cursor);
  });

  it('coalesces work rows with the same provider callId across pages', async () => {
    const opts = { threadId, engine: 'codex', model: null, live: true, resolveSources } as const;
    const older = await projectChatRows([user('u1', 1), text('lead', 2, original),
      { ...work('file-one', 3, 'running'), callId: 'single-edit' }], opts);
    const newer = await projectChatRows([{ ...work('file-two', 5, 'completed'), callId: 'single-edit' },
      text('end', 6, 'Finished.')], { ...opts, beforePartialTurnId: turnId });
    const result = assistant(mergeBbChatMessages(older, newer));
    expect(result.parts.map((part) => part.type)).toEqual(['text', 'tool', 'text']);
    expect(result.parts[1]).toMatchObject({ call_id: 'single-edit', status: 'done' });
    expect(result.bbAssistant?.fragments[1]).toMatchObject({ id: 'file-one', sourceSeqStart: 3, sourceSeqEnd: 5 });
  });

  it('replaces overlapping native rows and discards withdrawn active fragments without losing the older prefix', async () => {
    const opts = { threadId, engine: 'codex', model: null, live: true, resolveSources } as const;
    const older = await projectChatRows([user('u1', 1), text('lead', 2, original), work('tool', 3, 'running')], opts);
    const current = await projectChatRows([work('tool', 3, 'completed'), text('transient', 4, 'Draft'), text('final', 5, final)],
      { ...opts, beforePartialTurnId: turnId });
    const joined = mergeBbChatMessages(older, current);
    expect(assistant(joined).bbAssistant?.fragments.map(({ id }) => id)).toEqual(['lead', 'tool', 'transient', 'final']);
    const latest = await projectChatRows([work('tool', 3, 'completed'), text('final', 5, final)],
      { ...opts, beforePartialTurnId: turnId });
    const refreshedRows = refreshBbChatMessages(joined, latest);
    expect(assistant(refreshedRows).bbAssistant?.fragments.map(({ id }) => id)).toEqual(['lead', 'tool', 'final']);
    expect(assistant(refreshedRows).parts[1]).toMatchObject({ call_id: 'tool', status: 'done' });
  });
});
