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
const timeline = (...rows: unknown[]): ChatSdkTimeline => ({ rows, maxSeq: 120, timelinePage: { olderCursor: null } });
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
    expect(await readChatPlan({ events: source }, threadId, page, 'codex')).toEqual({
      agent: 'codex', updated_at: 4000, sourceSeq: 5,
      steps: [{ text: 'Read', status: 'completed' }, { text: 'Count', status: 'in_progress' }, { text: 'Check', status: 'pending' }],
    });
    expect(source.list).not.toHaveBeenCalled();
  });

  it('prefers a newer in-progress snapshot and does not carry a provider-specific identifier to the renderer', async () => {
    const source = events();
    const items = [{ id: 'ephemeral', text: 'Extra task', status: 'in_progress' as const }];
    const page = { ...timeline(plan), pendingTodos: { sourceSeq: 6, updatedAt: 5000, items } };
    expect(await readChatPlan({ events: source }, threadId, page, 'hermes')).toEqual({
      agent: 'hermes', updated_at: 5000, sourceSeq: 6, steps: [{ text: 'Extra task', status: 'in_progress' }],
    });
    expect(source.list).not.toHaveBeenCalled();
  });

  it('keeps a completed plan through its own answer and hides it on the next answer without a plan', async () => {
    const done = { ...plan, steps: [{ step: 'Read', status: 'completed' }] };
    const source = events();
    const read = (...rows: unknown[]) => readChatPlan({ events: source }, threadId, timeline(done, ...rows), 'codex');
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
    expect(result).toEqual({ agent: 'opencode', updated_at: 4000, sourceSeq: 14, steps: [{ text: 'Read', status: 'completed' }] });
    expect(source.list).toHaveBeenNthCalledWith(1, { threadId, order: 'desc', beforeSeq: 121, limit: 100, types: ['item/completed'] });
    expect(source.list).toHaveBeenNthCalledWith(2, expect.objectContaining({ beforeSeq: 21 }));
  });

  it('does not synthesize steps from a label or a future, empty, corrupt or failed plan', async () => {
    const source = events();
    for (const row of [
      text, { ...plan, steps: [] }, { ...plan, steps: [{ step: ' ', status: 'pending' }] },
      { ...plan, steps: [{ step: 'Failed', status: 'failed' }] }, { ...plan, sourceSeqEnd: 121 },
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
