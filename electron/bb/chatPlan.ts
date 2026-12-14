import type { AgentPlan, PlanStep } from '../../frontend/src/api/bbPlan';
import type { BbChatSdk, ChatSdkTimeline } from './chatSdk';
import { flattened } from './chatTimeline';

function normalize(steps: unknown): Array<PlanStep> | undefined {
  if (!Array.isArray(steps) || !steps.length) { return undefined; }
  const result: Array<PlanStep> = [];
  for (const step of steps) {
    if (!step || typeof step.step !== 'string' || !step.step.trim()) { return undefined; }
    const status = step.status === 'active' ? 'in_progress' : step.status ?? 'pending';
    // BB also accepts failed items. They are neither done nor editable.
    if (status !== 'pending' && status !== 'in_progress' && status !== 'completed') { return undefined; }
    result.push({ text: step.step, status });
  }
  return result;
}

function planItem(data: unknown) {
  if (data && typeof data === 'object' && 'item' in data) {
    const item = data.item;
    if (item && typeof item === 'object' && 'type' in item && item.type === 'planSteps' && 'steps' in item) {
      return item;
    }
  }
  return undefined;
}

/** ACP suppresses plan items in the conversation. The underlying completed events
 * are still readable after the active-only pendingTodos snapshot disappears. */
export async function readChatPlan(threads: Pick<BbChatSdk['threads'], 'events'>, threadId: string,
  timeline: ChatSdkTimeline, agent: AgentPlan['agent'], active = false): Promise<AgentPlan | undefined> {
  const rows = flattened(timeline.rows, 1500, undefined, threadId);
  const latest = [...rows].reverse().find((row) => typeof row.turnId === 'string'
    && (row.kind === 'work' || (row.kind === 'conversation' && row.role === 'assistant')));
  const plan = [...rows].reverse().find((row) => row.kind === 'work' && row.workKind === 'plan-steps');
  const snapshot = timeline.pendingTodos;
  const result = (steps: Array<PlanStep> | undefined, updated_at: unknown, sourceSeq: unknown, turnId?: unknown) => {
    if (!steps?.length || typeof updated_at !== 'number' || !Number.isFinite(updated_at)
      || typeof sourceSeq !== 'number' || !Number.isSafeInteger(sourceSeq) || sourceSeq > timeline.maxSeq) { return undefined; }
    if (steps.every((step) => step.status === 'completed') && latest && latest.turnId !== turnId
      && typeof latest.sourceSeqStart === 'number' && latest.sourceSeqStart > sourceSeq) { return undefined; }
    return { steps, updated_at, agent, sourceSeq };
  };
  const seq = plan?.sourceSeqEnd ?? plan?.sourceSeqStart;
  if (plan && (!snapshot || (typeof seq === 'number' && seq >= snapshot.sourceSeq))) {
    return result(normalize(plan.steps), plan.createdAt, seq, plan.turnId);
  }
  if (snapshot && !snapshot.items.every((step) => step.status === 'completed')) {
    return result(snapshot.items.map(({ text, status }) => ({ text, status })), snapshot.updatedAt, snapshot.sourceSeq);
  }
  // On an active thread the SDK materializes the last plan, including suppressed
  // ACP updates. Do not scan the event log again on every text delta if absent.
  if (active && timeline.pendingTodos === null) { return undefined; }
  if (!timeline.maxSeq || (agent === 'codex' && !snapshot && !timeline.timelinePage.olderCursor)) { return undefined; }
  let beforeSeq = timeline.maxSeq + 1;
  for (let page = 0; page < 10; ++page) {
    const events = await threads.events.list({ threadId, types: ['item/completed'], order: 'desc', limit: 100, beforeSeq });
    for (const event of events) {
      if (event.threadId !== threadId || event.scope?.kind !== 'turn' || event.type !== 'item/completed'
        || typeof event.seq !== 'number' || event.seq >= beforeSeq) { continue; }
      const item = planItem(event.data);
      if (item) { return result(normalize(item.steps), event.createdAt, event.seq, event.scope.turnId); }
    }
    const last = events.at(-1)?.seq;
    if (events.length < 100 || typeof last !== 'number' || last >= beforeSeq) { break; }
    beforeSeq = last;
  }
  return undefined;
}
