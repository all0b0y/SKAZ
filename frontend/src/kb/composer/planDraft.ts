import type { AgentPlan, PlanChange, PlanStep } from '../../api/bbPlan';

export interface Step extends PlanStep {
  id: string;
  position: number;
  was?: string;
  rm?: boolean;
  moved?: boolean;
  add?: boolean;
  sent?: boolean;
}
export interface PlanDraft {
  seq: number;
  rows: Array<Step>;
  sent?: boolean;
}

export const changed = (s: Step) => !!(s.rm || s.add || s.was !== undefined || s.moved);
export const editable = (s: Step) => s.status === 'pending' && !s.rm;
export const baseSteps = (plan: AgentPlan): Array<Step> =>
  plan.steps.map((s, position) => ({ ...s, id: 's' + position, position }));

/** An agent can advance while the sheet is open. Reapply edits only to the
 * same unstarted steps. A unique matching text can survive a shifted index. */
export function projectDraft(plan: AgentPlan, draft?: PlanDraft): Array<Step> {
  const base = baseSteps(plan);
  if (!draft) { return base; }
  if (plan.sourceSeq === draft.seq) { return draft.rows; }
  if (draft.sent) { return base; }
  const matches = new Map<string, Step>();
  for (const old of draft.rows) {
    if (old.add) { continue; }
    const text = old.was ?? old.text;
    const same = base.filter((s) => s.text === text);
    const current = same.find((s) => s.position === old.position) ?? (same.length === 1 ? same[0] : undefined);
    if (current && editable(current) && ![...matches.values()].includes(current)) {
      matches.set(old.id, current);
      if (changed(old)) { Object.assign(current, { text: old.text, was: old.was, rm: old.rm, moved: old.moved }); }
    }
  }
  let next: Step | undefined;
  for (const s of [...draft.rows].reverse()) {
    const item = s.add ? s : matches.get(s.id);
    if (!item) { continue; }
    if (s.add || s.moved) {
      if (!s.add) { base.splice(base.indexOf(item), 1); }
      base.splice(next ? base.indexOf(next) : base.length, 0, item);
    }
    next = item;
  }
  return base;
}

export function moveStep(rows: Array<Step>, id: string, direction: number, before?: string): Array<Step> {
  const from = rows.findIndex((s) => s.id === id);
  const step = rows[from];
  if (!step || !editable(step) || id === before) { return rows; }
  const result = rows.slice();
  result.splice(from, 1);
  let to = before === undefined ? from + direction : result.findIndex((s) => s.id === before);
  if (before !== undefined && to < 0) { to = result.length; }
  to = Math.max(0, Math.min(result.length, to));
  if (to === from || rows.slice(Math.min(from, to), Math.max(from, to) + 1).some((s) => s.status !== 'pending')) { return rows; }
  result.splice(to, 0, step.add ? step : { ...step, moved: true });
  const existing = result.filter((s) => !s.add && !s.rm);
  if (existing.every((s, i) => !i || existing[i - 1]!.position < s.position)) {
    return result.map((s) => s.moved ? { ...s, moved: false } : s);
  }
  return result;
}

export function changesForAgent(rows: Array<Step>): Array<PlanChange> {
  const changes: Array<PlanChange> = [];
  let after: string | null = null;
  for (const s of rows) {
    const target = { step: s.position + 1, text: s.was ?? s.text };
    if (s.rm) { changes.push({ action: 'Remove', ...target }); continue; }
    if (s.was !== undefined) { changes.push({ action: 'Reword', ...target, replacement: s.text }); }
    if (s.add) { changes.push({ action: 'Add', text: s.text, after }); }
    else if (s.moved) { changes.push({ action: 'Move', step: s.position + 1, text: s.text, after }); }
    after = s.text;
  }
  return changes;
}
