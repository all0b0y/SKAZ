// @vitest-environment node

import { describe, expect, it, vi } from 'vitest';
import { planMessage } from '../../frontend/src/api/bbPlan';
import { readChatPlan } from './chatPlan';
import type { BbChatSdk, ChatSdkTimeline } from './chatSdk';
import { projectChatRows } from './chatTimeline';

const threadId = 'native-plan';
const turn = { threadId, turnId: 'answer-a' };
const plan = { ...turn, kind: 'work', workKind: 'plan-steps', id: 'update', sourceSeqStart: 4, sourceSeqEnd: 5,
  createdAt: 4000, steps: [{ step: 'Read', status: 'completed' }, { step: 'Count', status: 'active' }, { step: 'Check', status: 'pending' }] };
const text = { ...turn, kind: 'conversation', role: 'assistant', id: 'prose', sourceSeqStart: 8, sourceSeqEnd: 9,
  text: 'Here is the answer.', createdAt: 7000 };
const timeline = (...rows: Array<unknown>): ChatSdkTimeline => ({ rows, maxSeq: 120, timelinePage: { olderCursor: null } });
const events = () => ({ list: vi.fn<BbChatSdk['threads']['events']['list']>().mockResolvedValue([]) });

describe('BB chat plan', () => {
  it('selects the newest nested work row of this thread and normalizes the SDK statuses', async () => {
    const source = events();
    const page = timeline(
      { ...plan, id: 'first', sourceSeqEnd: 3, steps: [{ step: 'Old', status: 'pending' }] },
      { ...turn, kind: 'turn', id: 'container', children: [plan, text] },
      { ...plan, threadId: 'different', id: 'foreign', sourceSeqEnd: 12, steps: [{ step: 'Other', status: 'active' }] },
    );
    page.pendingTodos = { sourceSeq: 3, updatedAt: 1000, items: [{ text: 'Outdated', status: 'pending' }] };
    expect(await readChatPlan({ events: source }, threadId, page, 'codex', true)).toEqual({
      agent: 'codex', updated_at: 4000, sourceSeq: 5, turnId: turn.turnId,
      steps: [{ text: 'Read', status: 'completed' }, { text: 'Count', status: 'in_progress' }, { text: 'Check', status: 'pending' }],
    });
    expect(source.list).not.toHaveBeenCalled();
  });

  it('prefers a newer in-progress snapshot and does not carry a provider-specific identifier to the renderer', async () => {
    const source = events();
    const items = [{ id: 'ephemeral', text: 'Extra task', status: 'in_progress' as const }];
    const page = { ...timeline(plan), pendingTodos: { sourceSeq: 6, updatedAt: 5000, items } };
    expect(await readChatPlan({ events: source }, threadId, page, 'hermes', true)).toEqual({
      agent: 'hermes', updated_at: 5000, sourceSeq: 6, turnId: turn.turnId,
      steps: [{ text: 'Extra task', status: 'in_progress' }],
    });
    expect(source.list).not.toHaveBeenCalled();
  });

  it('keeps a completed plan through its own answer and hides it on the next answer without a plan', async () => {
    const done = { ...plan, steps: [{ step: 'Read', status: 'completed' }] };
    const source = events();
    const read = (...rows: Array<unknown>) => readChatPlan({ events: source }, threadId, timeline(done, ...rows), 'codex');
    expect((await read(text))?.steps).toEqual([{ text: 'Read', status: 'completed' }]);
    expect(await read(text, { ...text, id: 'next', turnId: 'answer-b', sourceSeqStart: 10 })).toBeUndefined();
    expect(source.list).not.toHaveBeenCalled();
  });

  it('recovers a suppressed ACP plan from the latest relevant item/completed across event pages', async () => {
    const source = events();
    const step = { threadId, type: 'item/completed', scope: { kind: 'turn', turnId: turn.turnId }, seq: 14,
      createdAt: 4000, data: { item: { type: 'planSteps', steps: [{ step: 'Read', status: 'completed' }] } } };
    source.list.mockResolvedValueOnce(Array.from({ length: 100 }, (_, index) => ({
      ...step, seq: 120 - index, data: { item: { type: 'agentMessage' } },
    }))).mockResolvedValueOnce([
      { ...step, seq: 19, threadId: 'foreign' },
      { ...step, seq: 18, scope: { kind: 'thread' } },
      step,
    ]);
    const result = await readChatPlan({ events: source }, threadId, timeline(text), 'opencode');
    expect(result).toEqual({ agent: 'opencode', updated_at: 4000, sourceSeq: 14, turnId: turn.turnId,
      ended: true, steps: [{ text: 'Read', status: 'completed' }] });
    expect(source.list).toHaveBeenNthCalledWith(1, { threadId, order: 'desc', beforeSeq: 121, limit: 100, types: ['item/completed'] });
    expect(source.list).toHaveBeenNthCalledWith(2, expect.objectContaining({ beforeSeq: 21 }));
  });

  it('keeps failed steps alongside completed and active steps', async () => {
    const row = { ...plan, steps: [...plan.steps, { step: 'Review', status: 'failed' }] };
    const result = await readChatPlan({ events: events() }, threadId, timeline(row), 'codex', true);
    expect(result?.steps.map((item) => item.status)).toEqual(['completed', 'in_progress', 'pending', 'failed']);
  });

  it.each(['completed', 'failed', 'cancelled', 'interrupted'])('ends open steps on a %s turn', async (status) => {
    const page = timeline({ ...turn, kind: 'turn', id: 'container', status, children: [plan, text] });
    const result = await readChatPlan({ events: events() }, threadId, page, 'codex', true);
    expect(result?.ended).toBe(true);
    expect(result?.steps.map((item) => item.status)).toEqual(['completed', 'pending', 'pending']);
  });

  it('hides an unfinished plan before any answer to a new question, even with stale todos', async () => {
    const question = { ...text, id: 'q2', role: 'user', initiator: 'user', sourceSeqStart: 11, sourceSeqEnd: 11 };
    for (const turnId of ['answer-b', null]) {
      const page = timeline(plan, text, { ...question, turnId });
      page.pendingTodos = { sourceSeq: 6, updatedAt: 11, items: [{ text: 'Still open', status: 'in_progress' }] };
      expect(await readChatPlan({ events: events() }, threadId, page, 'codex', true)).toBeUndefined();
    }
    const page = timeline(plan, text, { ...text, id: 'b', turnId: 'answer-b', sourceSeqStart: 11 });
    expect(await readChatPlan({ events: events() }, threadId, page, 'codex', true)).toBeUndefined();
  });

  it('uses the native status when ACP pendingTodos reports a failed item as completed', async () => {
    const source = events();
    const pendingTodos = { sourceSeq: 7, updatedAt: 4000, items: [
      { text: 'Review', status: 'completed' as const }, { text: 'Count', status: 'in_progress' as const },
    ] };
    source.list.mockResolvedValue([{ threadId, type: 'item/completed', scope: { kind: 'turn', turnId: turn.turnId },
      seq: 7, createdAt: 4000, data: { item: { type: 'planSteps', steps: [
        { step: 'Review', status: 'failed' }, { step: 'Count', status: 'active' },
      ] } } }]);
    const result = await readChatPlan({ events: source }, threadId, { ...timeline(text), pendingTodos }, 'hermes', true);
    expect(result?.steps.map((item) => item.status)).toEqual(['failed', 'in_progress']);
  });

  it('recognizes the next empty native turn before its conversation rows arrive', async () => {
    const next = { ...turn, turnId: 'b', kind: 'turn', id: 'container-b', status: 'pending',
      sourceSeqStart: 11, sourceSeqEnd: 11, children: [] };
    expect(await readChatPlan({ events: events() }, threadId, timeline(plan, text, next), 'codex', true)).toBeUndefined();
  });

  it('keeps a pending snapshot scoped to its own turn even if newer than the question', async () => {
    const page = timeline(text, { ...text, id: 'q2', turnId: 'b', role: 'user', initiator: 'user', sourceSeqStart: 11 });
    page.pendingTodos = { sourceSeq: 13, updatedAt: 13, turnId: 'answer-a', items: [{ text: 'Previous', status: 'pending' }] };
    expect(await readChatPlan({ events: events() }, threadId, page, 'hermes', true)).toBeUndefined();
  });

  it('does not synthesize steps from a label or a future, empty or corrupt plan', async () => {
    const source = events();
    for (const row of [
      text, { ...plan, steps: [] }, { ...plan, steps: [{ step: ' ', status: 'pending' }] },
      { ...plan, steps: [{ step: 'Unknown', status: 'invalid' }] }, { ...plan, sourceSeqEnd: 121 },
    ]) {
      expect(await readChatPlan({ events: source }, threadId, timeline(row), 'codex')).toBeUndefined();
    }
    expect(source.list).not.toHaveBeenCalled();
  });
});

describe('BB plan edits in the conversation', () => {
  const changes = planMessage([
    { action: 'Remove', step: 2, text: 'Skip "optional"' },
    { action: 'Reword', step: 3, text: 'Check', replacement: 'Check\nagain' },
    { action: 'Add', text: 'Review', after: 'Check\nagain' },
  ]);
  const user = { ...turn, kind: 'conversation', role: 'user', initiator: 'user', id: 'edit', sourceSeqStart: 6,
    sourceSeqEnd: 6, createdAt: 4600, text: changes };
  const options = { threadId, engine: 'codex' as const, model: null, live: false, resolveSources: async () => [] };

  it('projects the user edit as a single tool step with counts instead of a user bubble or raw prompt', async () => {
    const messages = await projectChatRows([plan, user, text], options);
    expect(messages).toHaveLength(1);
    expect(messages[0]).toMatchObject({ id: 'bb-turn:answer-a', role: 'assistant', input: null, parts: [
      { type: 'tool', name: 'plan-steps' },
      { type: 'tool', name: 'plan-change', label: 'You changed the plan', call_id: 'edit', status: 'done',
        note: 'removed 1 step · reworded 1 · added 1' },
      { type: 'text', text: text.text },
    ] });
    expect(JSON.stringify(messages)).not.toContain('[SKAZ plan changes]');
  });

  it('leaves incomplete user text visible, ignores system echoes, and never rewrites assistant text', async () => {
    const partial = '[SKAZ plan changes]\nRemove step 2 "Check"';
    const messages = await projectChatRows([
      { ...user, text: partial }, { ...user, id: 'echo', initiator: 'system' }, { ...text, text: changes },
    ], options);
    expect(messages.map((m) => [m.role, m.parts])).toEqual([
      ['user', [{ type: 'text', text: partial }]], ['assistant', [{ type: 'text', text: changes }]],
    ]);
  });
});

describe('SKAZ plans in the ACP timeline', () => {
  const active = { text: 'Compare', status: 'in_progress' };
  const steps = [{ text: 'Read', status: 'completed' }, active, { text: 'Check', status: 'pending' }];
  const row = { ...turn, id: 'plan-call', kind: 'work', workKind: 'tool', toolName: 'skaz.skaz_plan',
    sourceSeqStart: 6, createdAt: 4400, toolArgs: { steps } };
  const options = { threadId, engine: 'hermes' as const, model: null, live: true, resolveSources: async () => [] };
  it('takes the latest plan without adding an activity line', async () => {
    const first = { ...row, sourceSeqStart: 4, id: 'old', toolArgs: { steps: [active] } };
    const view = timeline(first, row, text);
    expect(await readChatPlan({ events: events() }, threadId, view, 'hermes', true)).toMatchObject({ steps, sourceSeq: 6 });
    expect((await projectChatRows(view.rows, options))[0]?.parts).toEqual([{ type: 'text', text: text.text }]);
  });
  it('reads the last successful SKAZ plan inside OpenCode execute while the answer is streaming', async () => {
    const source = events();
    const call = { tool: 'skaz.skaz_plan', status: 'completed', input: { steps } };
    const execute = { type: 'toolCall', tool: 'execute', status: 'completed', result: { metadata: { toolCalls: [
      { ...call, input: { steps: [active] } }, call,
      { ...call, status: 'error', input: { steps: [active] } },
      { ...call, tool: 'other.skaz_plan', input: { steps: [active] } },
    ] } } };
    const event = { threadId, type: 'item/completed', scope: { kind: 'turn', turnId: turn.turnId },
      seq: 11, createdAt: 5000, data: { item: execute } };
    source.list.mockResolvedValue([event]);
    const view = { ...timeline({ ...row, toolName: 'execute', status: 'completed', toolArgs: {},
      sourceSeqEnd: 11 }), pendingTodos: null };
    const read = (agent: 'opencode' | 'hermes' | 'codex') => readChatPlan({ events: source }, threadId, view, agent, true);
    expect(await read('hermes')).toBeUndefined();
    expect(await read('codex')).toBeUndefined();
    expect(await read('opencode')).toMatchObject({ steps, sourceSeq: 11, turnId: turn.turnId });
    source.list.mockResolvedValue([{ ...event, data: { item: { ...execute, status: 'failed' } } }]);
    expect(await read('opencode')).toBeUndefined();
  });
  it('ignores malformed steps and other servers without losing the answer', async () => {
    for (const invalid of [null, {}, 'oops', [], [active, active], [{ text: ' ' }], [{ text: 'Read' }],
      [{ ...active, status: 'active' }], [{ ...active, text: 'x'.repeat(201) }], Array(21).fill(steps[0])]) {
      const view = timeline({ ...row, toolArgs: { steps: invalid } }, text);
      expect(await readChatPlan({ events: events() }, threadId, view, 'hermes', true)).toBeUndefined();
      expect((await projectChatRows(view.rows, options))[0]?.parts).toEqual([{ type: 'text', text: text.text }]);
    }
    const other = timeline({ ...row, toolName: 'other.skaz_plan' });
    expect(await readChatPlan({ events: events() }, threadId, other, 'hermes', true)).toBeUndefined();
  });
});
