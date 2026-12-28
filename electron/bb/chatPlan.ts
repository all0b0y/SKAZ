import type { AgentPlan, PlanStep } from '../../frontend/src/api/bbPlan';
import type { KbMessage } from '../../frontend/src/api/kb/types.gen';
import { count, record } from './capabilityValues';
import type { BbChatSdk, ChatSdkTimeline } from './chatSdk';
import { flattened, isPlanCall, isReservation } from './chatTimeline';

function normalize(steps: unknown, field: 'step' | 'text' = 'step'): Array<PlanStep> | undefined {
  if (!Array.isArray(steps) || !steps.length) { return undefined; }
  const result: Array<PlanStep> = [];
  for (const value of steps) {
    const item = record(value);
    const text = item?.[field];
    if (typeof text !== 'string' || !text.trim()) { return undefined; }
    const raw = item?.status;
    const status = raw === 'active' ? 'in_progress' : raw ?? 'pending';
    if (status !== 'pending' && status !== 'in_progress' && status !== 'completed' && status !== 'failed') { return undefined; }
    result.push({ text, status });
  }
  return result;
}

function toolSteps(args: unknown): Array<PlanStep> | undefined {
  const steps = record(args)?.steps;
  if (!Array.isArray(steps) || !steps.length || steps.length > 20) { return undefined; }
  const result: Array<PlanStep> = [];
  let active = false;
  for (const step of steps) {
    const item = record(step);
    const status = item?.status;
    const text = typeof item?.text === 'string' ? item.text.trim() : '';
    if (!text || Array.from(text).length > 200 || (status !== 'pending' && status !== 'in_progress' && status !== 'completed')
      || (active && status === 'in_progress')) { return undefined; }
    if (status === 'in_progress') { active = true; }
    result.push({ text, status });
  }
  return result;
}

function eventSteps(data: unknown, openCode: boolean) {
  const event = record(data);
  const item = record(event?.item);
  if (item?.type === 'planSteps') { return normalize(item.steps); }
  // OpenCode batches MCP calls under execute. Only its completion metadata
  // carries the actual inputs, including successive updates in one batch.
  if (!openCode || event?.parentToolCallId || item?.parentToolCallId || item?.type !== 'toolCall'
    || item.tool !== 'execute' || item.status !== 'completed') { return undefined; }
  const calls = record(record(item.result)?.metadata)?.toolCalls;
  if (!Array.isArray(calls)) { return undefined; }
  for (let i = calls.length - 1; i >= 0; --i) {
    const call = record(calls[i]);
    if (call?.status !== 'completed' || call.tool !== 'skaz.skaz_plan') { continue; }
    const steps = toolSteps(call.input);
    if (steps) { return steps; }
  }
  return undefined;
}

function ended(plan: AgentPlan): AgentPlan {
  return { ...plan, ended: true, steps: plan.steps.map((step) =>
    step.status === 'in_progress' ? { ...step, status: 'pending' } : step) };
}

interface PlanAnchor { id?: string; seq: number; question: boolean }

/** A user row can arrive without a turn id and before the first assistant row.
 * Its sequence is still a boundary for todos copied from an older turn. */
function anchors(rows: ReturnType<typeof flattened>, timeline: ChatSdkTimeline, threadId: string): Array<PlanAnchor> {
  const result: Array<PlanAnchor> = rows.flatMap((row) => {
    const question = row.kind === 'conversation' && row.role === 'user' && row.initiator !== 'system'
      && !(typeof row.text === 'string' && isReservation(row.text));
    if (!question && row.kind !== 'work' && !(row.kind === 'conversation' && row.role === 'assistant')
      && !(row.kind === 'system' && row.operationKind === 'reasoning')) { return []; }
    const seq = count(row.sourceSeqStart);
    if (seq === null || seq > timeline.maxSeq) { return []; }
    return [{ id: typeof row.turnId === 'string' ? row.turnId : undefined, seq, question }];
  });
  // Empty native turns have no children and are omitted by flattened().
  for (const entry of timeline.rows) {
    const row = record(entry);
    if (row?.kind !== 'turn' || row.threadId !== threadId || typeof row.turnId !== 'string'
      || (Array.isArray(row.children) && row.children.length)) { continue; }
    const seq = count(row.sourceSeqStart);
    if (seq !== null && seq <= timeline.maxSeq) { result.push({ id: row.turnId, seq, question: true }); }
  }
  return result.sort((a, b) => a.seq - b.seq);
}

function turnAt(boundaries: Array<PlanAnchor>, seq: number) {
  const previous = boundaries.filter((anchor) => anchor.seq <= seq).at(-1);
  if (previous?.id) { return previous.id; }
  const next = boundaries.find((anchor) => anchor.seq > seq);
  return next?.question ? undefined : next?.id;
}

/** ACP suppresses plan rows. Keep only the newest checked event for each visible turn. */
async function readEvents(threads: Pick<BbChatSdk['threads'], 'events'>, threadId: string, maxSeq: number,
  openCode: boolean, receive: (steps: Array<PlanStep>, createdAt: unknown, seq: number, turnId: string) => boolean,
  target?: number, after = 0) {
  let beforeSeq = (target ?? maxSeq) + 1;
  for (let page = 0; page < 10 && beforeSeq > after; ++page) {
    const events = await threads.events.list({ threadId, types: ['item/completed'], order: 'desc', limit: 100, beforeSeq,
      ...(target ? { afterSeq: target - 1 } : after && { afterSeq: after }) });
    for (const event of events) {
      if (typeof event.seq === 'number' && event.seq <= after) { return; }
      if (event.threadId !== threadId || event.scope?.kind !== 'turn' || !event.scope.turnId || event.type !== 'item/completed'
        || typeof event.seq !== 'number' || event.seq >= beforeSeq || (target && event.seq !== target)) { continue; }
      const steps = eventSteps(event.data, openCode && !event.parentToolCallId);
      if (steps && receive(steps, event.createdAt, event.seq, event.scope.turnId)) { return; }
    }
    const last = events.at(-1)?.seq;
    if (target || events.length < 100 || typeof last !== 'number' || last >= beforeSeq) { break; }
    beforeSeq = last;
  }
}

interface CheckedPlanRange { threadId: string; agent: AgentPlan['agent']; through: number; target?: number }
const checked = new WeakMap<Map<string, AgentPlan>, CheckedPlanRange>();

/** A concurrent older snapshot must never advance the newer reader's cursor. */
export function copyPlanHistory(previous?: Map<string, AgentPlan>) {
  const copy = new Map(previous);
  const range = previous && checked.get(previous);
  if (range) {checked.set(copy, range);}
  return copy;
}

export async function readChatPlan(threads: Pick<BbChatSdk['threads'], 'events'>, threadId: string,
  timeline: ChatSdkTimeline, agent: AgentPlan['agent'], active = false,
  history = new Map<string, AgentPlan>(), warn?: (message: string) => void): Promise<AgentPlan | undefined> {
  let range = checked.get(history);
  if (range && (range.threadId !== threadId || range.agent !== agent || range.through > timeline.maxSeq)) {
    history.clear();
    checked.delete(history);
    range = undefined;
  }
  const through = range?.through ?? 0;
  const outcomes = new Map<string, KbMessage['state']>();
  const rows = flattened(timeline.rows, 1500, outcomes, threadId);
  const boundaries = anchors(rows, timeline, threadId);
  const latest = boundaries.at(-1);
  const visible = new Set(boundaries.flatMap(({ id }) => id ? [id] : []));
  const plans = new Map<string, AgentPlan>();
  let anonymous: AgentPlan | undefined;
  function keep(steps: Array<PlanStep> | undefined, updated_at: unknown, sourceSeq: unknown, id: unknown) {
    if (!steps?.length || typeof updated_at !== 'number' || !Number.isFinite(updated_at)
      || typeof sourceSeq !== 'number' || !Number.isSafeInteger(sourceSeq) || sourceSeq < 0 || sourceSeq > timeline.maxSeq) { return; }
    const turnId = typeof id === 'string' ? id : turnAt(boundaries, sourceSeq);
    const existing = turnId ? plans.get(turnId) : anonymous;
    if (existing && existing.sourceSeq >= sourceSeq) { return; }
    const plan = { steps, updated_at, agent, sourceSeq, turnId };
    if (turnId) { plans.set(turnId, plan); } else { anonymous = plan; }
  }
  for (const row of rows) {
    if (row.kind === 'work' && row.workKind === 'plan-steps') {
      keep(normalize(row.steps), row.createdAt, row.sourceSeqEnd ?? row.sourceSeqStart, row.turnId);
    } else if (agent !== 'codex' && isPlanCall(row) && row.status !== 'failed' && row.status !== 'error') {
      keep(toolSteps(row.toolArgs), row.createdAt, row.sourceSeqEnd ?? row.sourceSeqStart, row.turnId);
    }
  }

  const snapshot = timeline.pendingTodos;
  const pending = normalize(snapshot?.items, 'text');
  const known = [...plans.values(), ...history.values()].find((plan) => plan.sourceSeq === snapshot?.sourceSeq);
  // BB maps failed to completed in pendingTodos. Prefer original steps from the
  // matching event, without re-reading the event log on every streaming delta.
  const needEvent = snapshot && !known && snapshot.sourceSeq > 0 && snapshot.sourceSeq <= timeline.maxSeq
    && pending?.some((step) => step.status === 'completed');
  const openCode = agent === 'opencode';
  const routed = openCode && rows.some((row) => row.kind === 'work' && row.workKind === 'tool'
    && row.toolName === 'execute' && row.status === 'completed' && typeof row.turnId === 'string'
    && (count(row.sourceSeqEnd) ?? 0) > (history.get(row.turnId)?.sourceSeq ?? 0));
  const needHistory = !snapshot && (routed || !(active && snapshot === null))
    && (agent !== 'codex' || timeline.timelinePage.olderCursor) && (!visible.size || visible.size > plans.size);
  let failed = false;
  if (timeline.maxSeq && ((needEvent && range?.target !== snapshot.sourceSeq) || (needHistory && timeline.maxSeq > through))) {
    try {
      await readEvents(threads, threadId, timeline.maxSeq, openCode, (steps, createdAt, seq, id) => {
        if (visible.has(id) || !visible.size || seq === snapshot?.sourceSeq) {
          keep(steps, createdAt, seq, id);
        }
        return snapshot ? seq <= snapshot.sourceSeq : !visible.size || plans.size >= visible.size;
      }, snapshot?.sourceSeq, snapshot ? 0 : through);
      checked.set(history, { threadId, agent, through: snapshot ? through : timeline.maxSeq, target: snapshot?.sourceSeq });
    } catch {
      failed = true;
      warn?.('BB plan read failed. Keeping the last known steps for this turn.');
    }
  }
  if (snapshot) {
    const previous = known ?? [...plans.values()].find((plan) => plan.sourceSeq === snapshot.sourceSeq);
    if (previous) { keep(previous.steps, previous.updated_at, previous.sourceSeq, previous.turnId); }
    else { keep(pending, snapshot.updatedAt, snapshot.sourceSeq, snapshot.turnId); }
  }
  for (const [id, plan] of history) {
    if ((visible.has(id) || !visible.size) && (failed || active || through > 0)) { keep(plan.steps, plan.updated_at, plan.sourceSeq, id); }
  }

  history.clear();
  let current: AgentPlan | undefined;
  for (const plan of [...plans.values(), ...(anonymous ? [anonymous] : [])]) {
    const id = plan.turnId;
    const ownsTurn = !latest || (latest.id ? latest.id === id : plan.sourceSeq >= latest.seq);
    const result = !ownsTurn || !active || (id && outcomes.has(id)) ? ended(plan) : plan;
    if (id) { history.set(id, result); }
    if (ownsTurn && (!current || current.sourceSeq < result.sourceSeq)) { current = result; }
  }
  return current;
}
