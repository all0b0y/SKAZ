import type { KbChat } from './kb/types.gen';

export type PlanStep = { text: string; status: 'pending' | 'in_progress' | 'completed' | 'failed' };
export interface AgentPlan {
  turnId?: string;
  ended?: boolean;
  steps: Array<PlanStep>;
  updated_at: number;
  agent: KbChat['engine'];
  sourceSeq: number;
}

export type PlanChange =
  | { action: 'Remove'; step: number; text: string }
  | { action: 'Reword'; step: number; text: string; replacement: string }
  | { action: 'Add'; text: string; after: string | null }
  | { action: 'Move'; step: number; text: string; after: string | null };

const prefix = '[SKAZ plan changes]';
const end = 'Please update the plan with your planning tool and follow the revised steps.';

export function planMessage(changes: ReadonlyArray<PlanChange>): string {
  return [prefix, ...changes.map((change) => {
    const { action, text } = change;
    const step = 'step' in change ? change.step : undefined;
    const replacement = 'replacement' in change ? change.replacement : undefined;
    const after = 'after' in change ? change.after : undefined;
    const target = step ? 'step ' + step + ' ' : '';
    const to = replacement ? ' to ' + JSON.stringify(replacement) : '';
    const position = after === undefined ? '' : after === null ? ' at the start' : ' after ' + JSON.stringify(after);
    return action + ' ' + target + JSON.stringify(text) + to + position;
  }), end].join('\n');
}

interface PlanQuestion { text: string; note?: string }

/** Split only for presentation. Dispatch and receipt checks use the original bytes. */
export function planQuestion(text: string): PlanQuestion {
  if (!text.startsWith(prefix + '\n')) {return {text};}
  const boundary = text.indexOf('\n\n');
  if (boundary < 0) {return {text};}
  const note = planChangeNote(text.slice(0, boundary));
  const question = text.slice(boundary + 2);
  return note && question.trim() ? {text: question, note} : {text};
}

/** Only a structured request with the complete envelope becomes a trace step. */
export function planChangeNote(text: string): string | undefined {
  if (!text.startsWith(prefix + '\n') || !text.endsWith('\n' + end)) { return undefined; }
  const lines = text.split('\n').slice(1, -1);
  // Replace complete JSON strings before matching the grammar, so a quoted
  // instruction (even one containing a newline) cannot count as another edit.
  if (!lines.length || lines.some((line) => {
    const fields = line.replaceAll(/"(?:[^"\\]|\\.)+"/gu, '""');
    return !/^(?:Remove step [1-9]\d* ""|Reword step [1-9]\d* "" to ""|(?:Move step [1-9]\d*|Add) "" (?:after ""|at the start))$/u.test(fields);
  })) { return undefined; }
  const count = (verb: string) => lines.filter((line) => line.startsWith(verb + ' ')).length;
  const rm = count('Remove'), ed = count('Reword'), add = count('Add'), mv = count('Move');
  return [rm && 'removed ' + rm + (rm === 1 ? ' step' : ' steps'), ed && 'reworded ' + ed,
    add && 'added ' + add, mv && 'moved ' + mv].filter(Boolean).join(' · ');
}
