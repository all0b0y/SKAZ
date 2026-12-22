import type { KbFunnelRun } from '../types';

/** What a search does, in order. The service reports finer stages. A reader needs four. */
const order = ['plan', 'collect', 'check', 'compare'] as const;
type Step = (typeof order)[number];
const step: Record<KbFunnelRun['stage'], Step> = {
  plan: 'plan', collect: 'collect', rules: 'collect', links: 'collect',
  decision: 'check', repeats: 'check', novelty: 'compare', ready: 'compare',
};
const names: Record<Step, string> = {
  plan: 'Choosing search words', collect: 'Looking through catalogues',
  check: 'Checking which papers fit', compare: 'Comparing with your wiki',
};

export type Progress = { id: Step; label: string; note?: string; state: 'done' | 'now' | 'next' };
type Run = Pick<KbFunnelRun, 'state' | 'stage' | 'counters' | 'plan'>;

function note(id: Step, { counters, plan }: Run) {
  switch (id) {
    case 'plan': return plan.flatMap(item => item.terms).slice(0, 4).join(' · ');
    case 'collect': return counters.checked ? counters.checked + ' found' : '';
    case 'check': return counters.after_rules ? counters.decided + ' of ' + counters.after_rules : '';
    default: return counters.on_topic ? counters.novelty_checked + ' of ' + counters.on_topic : '';
  }
}

export function progress(run: Run): Array<Progress> {
  const now = order.indexOf(step[run.stage]);
  return order.map((id, i) => ({
    id, label: names[id], note: note(id, run) || undefined,
    state: run.state === 'done' || i < now ? 'done' : i === now ? 'now' : 'next',
  }));
}

/** The figure beside a running search: how far the current step is. */
export function brief(run: Run) {
  const current = progress(run).find(item => item.state === 'now');
  return current && current.id !== 'plan' ? current.note : undefined;
}
