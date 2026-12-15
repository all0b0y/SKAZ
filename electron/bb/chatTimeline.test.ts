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
      { label: 'Web search', note: 'Python releases' },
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
    const citation = { material_id: 'mat-test', seg: 7, available: true,
      material_title: 'Test transcript', start_ms: 3500, end_ms: 5200, page: null };
    const messages = await projectChatRows([
      { ...row, id: 'a', kind: 'conversation', role: 'assistant', text: 'Recorded ⟦m:mat-test:7|untrusted quotation⟧ here.' },
    ], { engine: 'hermes', model: null, live: false, async resolveSources(refs) {
      expect(refs).toEqual([{ material_id: 'mat-test', seg: 7 }]);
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
