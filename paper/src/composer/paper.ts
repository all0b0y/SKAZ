// Display values from the supplied r053 data-r045.js, chat.js and data.js.
export const modes = {
  library: { word: 'library', icon: 'library', label: 'Library', short: 'All library',
    sub: 'Materials and wiki together — every answer cites its source.',
    ph: 'Ask your library · @ to reference · / for tools' },
  materials: { word: 'materials', icon: 'file-text', label: 'Materials', short: 'Materials only',
    sub: 'Straight from the PDFs, pages and recordings — quotes with page numbers.',
    ph: 'Ask your materials — answers quote pages and timestamps' },
  wiki: { word: 'wiki', icon: 'book-open', label: 'Wiki', short: 'Wiki only',
    sub: 'What your wiki already knows — and where its pages disagree.',
    ph: 'Ask your wiki — concepts, notes and comparisons' },
  agent: { word: 'agent', icon: 'sparkles', label: 'Agent', short: 'No library',
    sub: 'Just the agent and the web — nothing from your library is sent.',
    ph: 'Ask the agent — the library stays out of this chat' },
};
export const modeOrder = ['library', 'materials', 'wiki', 'agent'] as const;
export const webModes = [['ask', 'Ask each time'], ['allow', 'Allow'], ['off', 'Off']] as const;
export const timeWindows = [['any', 'Any time'], ['5y', 'Last 5 years'], ['1y', 'Last year']] as const;
export const GO = { idle: ['arrow-up', 'Ask'], draft: ['arrow-up', 'Send'], running: ['square', 'Stop'], queue: ['list-plus', 'Queue'] } as const;
export const effortNames = { minimal: 'Minimal', low: 'Low', medium: 'Medium', high: 'High', xhigh: 'Extra high' };
export const notes = {
  minimal: 'Answers at once. For lookups and short facts.', low: 'A quick look before answering.', medium: 'Balanced. Good for most questions.',
  high: 'Thinks longer. For comparisons, plans and long sources.', xhigh: 'The slowest. For proofs and hard multi-step work.',
};

export function moveMode(event: React.KeyboardEvent<HTMLButtonElement>, value: typeof modeOrder[number], pick: (mode:typeof value)=>void) {
  const delta = ['ArrowLeft','ArrowUp'].includes(event.key) ? -1 : ['ArrowRight','ArrowDown'].includes(event.key) ? 1 : 0
  if (!delta && event.key !== 'Home' && event.key !== 'End') {return}
  const index = event.key === 'Home' ? 0 : event.key === 'End' ? modeOrder.length-1 :
    (modeOrder.indexOf(value) + delta + modeOrder.length) % modeOrder.length
  const next = modeOrder[index]
  if (!next) {return}
  event.preventDefault()
  event.currentTarget.parentElement?.querySelectorAll<HTMLButtonElement>('[role=radio]')[index]?.focus()
  if (next !== value) {pick(next)}
}
