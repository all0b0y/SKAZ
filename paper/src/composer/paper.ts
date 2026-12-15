// Display values and prompt chips from the supplied r053 data-r045.js, chat.js and data.js.
export const modes = {
  library: { word: 'library', icon: 'library', label: 'Library', short: 'All library',
    sub: 'Materials and wiki together — every answer cites its source.',
    ph: 'Ask your library · @ to reference · / for tools',
    chips: ['Что на самом деле измерял Эббингауз?', 'Проверь меня по главе 3 «Make It Stick»', 'Сравни SM-2 и FSRS таблицей'] },
  materials: { word: 'materials', icon: 'file-text', label: 'Materials', short: 'Materials only',
    sub: 'Straight from the PDFs, pages and recordings — quotes with page numbers.',
    ph: 'Ask your materials — answers quote pages and timestamps',
    chips: ['Что Cepeda называет оптимальным интервалом?', 'Найди в лекции 4 про сон', 'Какие таблицы есть у Эббингауза?'] },
  wiki: { word: 'wiki', icon: 'book-open', label: 'Wiki', short: 'Wiki only',
    sub: 'What your wiki already knows — and where its pages disagree.',
    ph: 'Ask your wiki — concepts, notes and comparisons',
    chips: ['Где страницы вики противоречат друг другу?', 'Объясни «Desirable difficulties» проще', 'Каких понятий не хватает?'] },
  agent: { word: 'agent', icon: 'sparkles', label: 'Agent', short: 'No library',
    sub: 'Just the agent and the web — nothing from your library is sent.',
    ph: 'Ask the agent — the library stays out of this chat',
    chips: ['Что нового в исследованиях памяти в 2026?', 'Составь план подготовки к экзамену', 'Объясни FSRS как пятилетнему'] },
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
