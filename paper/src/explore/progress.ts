import type { KbFunnelRun, KbSearch, KbSearchRound } from '../types';

/** What a search does, in order. The service reports finer stages. A reader needs four. */
const order = ['plan', 'collect', 'check', 'compare'] as const;
type Step = (typeof order)[number];
const step: Record<KbFunnelRun['stage'], Step> = {
  plan: 'plan', collect: 'collect', rules: 'collect', links: 'collect',
  decision: 'check', repeats: 'check', novelty: 'compare', ready: 'compare',
};
const names: Record<Step, string> = {
  plan: 'Choosing search words', collect: 'Asking the catalogues',
  check: 'Keeping what is on topic', compare: 'Comparing with your wiki',
};

export type Progress = { id: Step; label: string; note?: string; state: 'done' | 'now' | 'next' };
type Run = Pick<KbFunnelRun, 'state' | 'stage' | 'counters' | 'plan' | 'rounds'> & { stop_reason?: KbFunnelRun['stop_reason'] };

/** Words that left for the catalogues, each once and in the order they were asked. */
export function searchWords({ plan, rounds }: Pick<Run, 'plan' | 'rounds'>) {
  const asked = rounds?.length ? rounds.flatMap(round => round.terms) : plan.flatMap(item => item.terms);
  return [...new Set(asked)];
}
const catalogues = { openalex: 'OpenAlex', arxiv: 'arXiv' } as const;
/** OpenAlex refused every request of the search, so its papers come from arXiv alone. */
export const arxivOnly = (rounds: ReadonlyArray<KbSearchRound> | undefined) => {
  const asked = (rounds ?? []).filter(round => round.kind === 'words' && round.done);
  return asked.length > 0 && asked.every(round => round.silent?.includes('openalex'));
};
/** What one round of a search was for, and what it brought. */
export function told(round: KbSearchRound, index: number) {
  const what = round.kind === 'citations' ? 'Citations of the closest papers' : index ? 'More words, for what was missed' : 'First words';
  return { what, note: round.done ? '+' + round.found : 'asking…', silent: round.silent?.length ? round.silent.map(name => catalogues[name]).join(' and ') + ' did not answer' : undefined };
}

function note(id: Step, { counters }: Run) {
  switch (id) {
    case 'plan': return '';
    case 'collect': return counters.checked ? counters.checked + ' found' : '';
    case 'check': return counters.after_rules ? counters.decided + ' of ' + counters.after_rules : '';
    default: return counters.on_topic ? counters.novelty_checked + ' of ' + counters.on_topic : '';
  }
}

export function progress(run: Run): Array<Progress> {
  const now = order.indexOf(step[run.stage]);
  const over = run.state === 'done' || enough(run);
  return order.map((id, i) => ({
    id, label: id === 'collect' && run.rounds?.length ? 'Asking OpenAlex and arXiv' : names[id], note: note(id, run) || undefined,
    state: over || i < now ? 'done' : i === now ? 'now' : 'next',
  }));
}

/** The figure beside a running search: how far the current step is. */
export function brief(run: Run) {
  return progress(run).find(item => item.state === 'now')?.note;
}

/** One search compares fifteen papers. After them it has ended for the user, and goes wider only when asked. */
export const enough = ({ state, stop_reason }: Pick<KbSearch, 'state'> & { stop_reason?: KbSearch['stop_reason'] }) => state === 'paused' && stop_reason === 'budget';
