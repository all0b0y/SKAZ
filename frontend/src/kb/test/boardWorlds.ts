// Fixture worlds and fixture data of the dev-only design board (kb/board, layers 3–4). Built on the
// worlds of fixtures.ts (never edited for the board) and in the generated contract's shapes, so the
// real components show them exactly as they would show the backend's answers. Pure — no test-runner
// imports, no React.

import type { KbMessage } from '../../api/kb/types.gen';
import type { Attachment } from '../composer/Attach';
import type { KbPermissionPart, KbQuestionPart } from '../api/permissions';
import { block, chatMessage } from './fakeKb';
import type { FakeWorld } from './fakeKb';
import { studyDay } from './fakeStudyOverview';
import { agentControlsWorld, ago, chatWorld, docWorld, page, permissionPart, questionPart, studyCard, unconfiguredWorld } from './fixtures';

/** Use the chat library's actual fragments so a card opens its source in the reader. */
function chatWithStudy(): FakeWorld {
  const w = chatWorld();
  const today = new Date();
  w.publicationYears = { m1: 2025, m2: 1998, m3: 2017, m4: 2020, m6: 2014 };
  w.contextParts = { c1: [
    { kind: 'materials', characters: 42_880 }, { kind: 'wiki', characters: 12_160 },
    { kind: 'web', characters: 11_200 }, { kind: 'skills', characters: 8960 },
  ] };
  w.studyExamDate = studyDay(today, 37);
  type Prompt = [material: string, segment: number, daysUntilDue: number | null, question: string, answer: string];
  function deck(id: string, title: string, prompts: Array<Prompt>) {
    const cards = prompts.map(([source, seg, days, question, answer], index) => {
      const material = w.materials.find(m => m.id === source);
      const fragment = material?.fragments.find(f => f.seg === seg);
      if (!material || !fragment) { throw new Error(`Missing Study source ${source}:${seg}`); }
      const { start_ms, end_ms, page: number, text } = fragment;
      return studyCard(`${id}-${index}`, question, answer, {
        page_id: id,
        citations: [{ material_id: source, material_title: material.title, seg, available: true, start_ms, end_ms, page: number, quote: text }],
        state: days === null ? 'new' : 'review', group: days === null ? 'new' : 'known',
        due: days === null ? null : new Date(`${studyDay(today, days)}T00:00:00`).toISOString(),
      });
    });
    const folders = w.folders.filter(f => w.materials.some(m => m.folder_id === f.id && prompts.some(([source]) => source === m.id)));
    const blocks = cards.map(c => block(c.id, 'from_source', 'Cards', `${c.question}::${c.answer}`, c.citations));
    w.pages.push(page(id, 'deck', title, folders, blocks));
    const fresh = cards.filter(c => c.state === 'new').length;
    (w.decks ??= {})[id] = {
      page_id: id, title, cards, due: prompts.filter(([, , days]) => days !== null && days <= 0).length,
      groups: { new: fresh, learning: 0, known: cards.length - fresh, hard: 0 },
    };
  }
  deck('board-entropy', 'Statistical mechanics', [
    ['m1', 1, -2, 'How did Boltzmann write entropy?', 'S = k·ln W'],
    ['m1', 2, 0, 'Why does the formula use a logarithm?', 'So the entropies of independent systems add up.'],
    ['m1', 1, 1, 'Which constant multiplies the logarithm?', 'The Boltzmann constant, k.'],
    ['m1', 1, 4, 'Which variable represents entropy?', 'S'],
    ['m1', 2, 4, 'What is the entropy of two independent systems together?', 'The sum of their individual entropies.'],
    ['m1', 1, 7, 'What is the entropy when W equals one?', 'Zero, because ln 1 = 0.'],
    ['m1', 1, 10, 'Which logarithm appears in the formula?', 'The natural logarithm.'],
    ['m1', 1, null, 'What happens to S if W doubles?', 'It increases by k·ln 2.'],
  ]);
  deck('board-classifiers', 'Classifiers and loss', [
    ['m5', 1, -1, 'What does the classifier in Lecture 5 output?', 'Probabilities.'],
    ['m5', 2, 0, 'Which mistakes does cross-entropy punish most?', 'Confident mistakes.'],
    ['m4', 1, 2, 'How many distributions does this loss compare?', 'Two.'],
    ['m4', 2, 2, 'What is the prediction compared with?', 'The true distribution.'],
    ['m5', 3, 5, 'Which form of entropy does the lecturer connect to prediction error?', 'Shannon entropy.'],
    ['m4', 3, 6, 'What does a smaller loss suggest?', 'The two distributions are closer.'],
    ['m5', 2, 8, 'Which loss penalizes a confident wrong prediction?', 'Cross-entropy.'],
    ['m4', 2, 12, 'Which of the two distributions comes from the model?', 'The predicted distribution.'],
    ['m5', 3, null, 'What is Shannon entropy applied to in the lecture?', 'The model’s error.'],
  ]);
  deck('board-information', 'Information theory', [
    ['m2', 9, 1, 'What does entropy measure in information theory?', 'The average uncertainty of a random variable.'],
    ['m2', 9, 3, 'What quantity describes the average uncertainty of a random variable?', 'Entropy.'],
    ['m2', 9, 9, 'Does entropy describe one outcome or an average?', 'An average across possible outcomes.'],
    ['m5', 3, 11, 'Whose definition of entropy appears in Lecture 5?', 'Shannon’s.'],
    ['m1', 1, 13, 'Whose formula connects entropy to ln W?', 'Boltzmann’s.'],
  ]);
  const lecture = w.decks?.['board-entropy'];
  if (lecture) {
    w.pages.push(page('board-check', 'test', 'Lecture 8 check', w.folders.filter(f => f.id === 'phys'),
      lecture.cards.slice(0, 3).map(c => block(`check-${c.id}`, 'from_source', null, `${c.question}::${c.answer}`, c.citations))));
  }
  // A few sessions per week, on the user's calendar, with some failed recalls.
  const ids = Object.keys(w.decks ?? {});
  w.studyReviews = Array.from({ length: 84 }, (_, i) => {
    if (i % 7 !== 0 && i % 7 !== 1 && i % 7 !== 4) { return []; }
    return Array.from({ length: 4 + i % 5 }, (_, j) => ({
      day: studyDay(today, -i), pageId: ids[(i + j) % ids.length] ?? null, recalled: (i * 5 + j) % 8 !== 0,
    }));
  }).flat();
  return w;
}

/** The worlds a board pattern or screen can start from (each call gives a fresh copy). */
export const BOARD_WORLDS = {
  /** Chats with an answer, the notification feed with decisions, settings with one problem. */
  chat: chatWithStudy,
  /** `chat` plus chats where the agent waits for you (a permission, a question) and decided requests. */
  agentControls: agentControlsWorld,
  /** The library: wiki pages, materials of every kind and state (processing, ready, failed), the graph. */
  doc: docWorld,
  /** First launch: no library yet. */
  firstLaunch: unconfiguredWorld,
} satisfies Record<string, () => FakeWorld>;

export type BoardWorldId = keyof typeof BOARD_WORLDS;

export function boardWorld(id: BoardWorldId): FakeWorld {
  return BOARD_WORLDS[id]();
}

/** The chat whose answer has citation marks, a page chip and a connection block (chatWorld «c1»). */
export const ANSWER_CHAT = 'c1';

/** The messages of the chat exchange pattern: the states one answer can be in. */
interface ExchangeMessages {
  question: KbMessage; answer: KbMessage; thinking: KbMessage; interrupted: KbMessage; stopped: KbMessage;
}

export function exchangeMessages(world: FakeWorld = chatWorld()): ExchangeMessages {
  const chat = world.chats.find((c) => c.id === ANSWER_CHAT);
  const [question, answer] = chat?.messages ?? [];
  if (!question || !answer) {
    throw new Error('chatWorld lost the answered chat c1');
  }
  return {
    question,
    answer,
    // The agent is working and has written nothing yet: «Writing an answer…» with the indicator.
    thinking: chatMessage('board-think', 3, 'assistant', ago(1), [], { state: 'streaming' }),
    interrupted: chatMessage('board-limit', 4, 'assistant', ago(1), [
      { type: 'text', text: 'Cross-entropy compares the distribution the model predicts with the true one, and ' },
    ], {
      state: 'interrupted',
      failure: { kind: 'limit', message: 'Claude Code reached the limit of your subscription.', retry_at: null, code: null },
    }),
    stopped: chatMessage('board-stop', 5, 'assistant', ago(1), [
      { type: 'text', text: 'In short: the logarithm turns products of probabilities into sums' },
    ], { state: 'cancelled' }),
  };
}

/** The agent's requests of the permission pattern, in every status a card has. */
export function permissionStates(): Array<{ label: string; chatId: string; part: KbPermissionPart }> {
  return [
    { label: 'Edit · waiting for you', chatId: 'c8', part: permissionPart('board-perm-edit') },
    {
      label: 'Delete · waiting for you', chatId: 'c11', part: permissionPart('board-perm-del', {
        kind: 'delete', title: 'Spike', page_id: 'p-spike', summary: { added: 0, changed: 0, removed: 3, user_notes_untouched: true },
        changes: [{ op: 'remove', block_id: null, label: 'Whole page', block_kind: 'page', before: '“Spike” — 3 blocks, made by the agent', after: null }],
      }),
    },
    { label: 'Allowed in this chat', chatId: 'c10', part: permissionPart('board-perm-auto', { status: 'allowed', auto: true, title: 'Cross-entropy', page_id: 'p-xent' }) },
    { label: 'Denied with a reason', chatId: 'c10', part: permissionPart('board-perm-denied', { status: 'denied', reason: 'Only from the lecture, no comparisons' }) },
    { label: 'Cancelled', chatId: 'c10', part: permissionPart('board-perm-cancel', { kind: 'create', status: 'cancelled', title: 'Microstate', page_id: null }) },
  ];
}

/** The agent's questions of the question pattern, in every status a block has. */
export function questionStates(): Array<{ label: string; chatId: string; part: KbQuestionPart }> {
  return [
    { label: 'Waiting for an answer', chatId: 'c9', part: questionPart('board-q-wait') },
    { label: 'Answered with an option', chatId: 'c9', part: questionPart('board-q-done', { status: 'answered', answer: 'Hard cards first' }) },
    { label: 'Answered in your own words', chatId: 'c9', part: questionPart('board-q-own', { status: 'answered', answer: 'Only the formulas, please' }) },
    { label: 'You wrote your own message', chatId: 'c9', part: questionPart('board-q-super', { status: 'superseded' }) },
    { label: 'Cancelled', chatId: 'c9', part: questionPart('board-q-cancel', { status: 'cancelled' }) },
  ];
}

/** Attachments of the composer pattern (the composer's own draft shape): one ready, one saving, one failed. */
export function composerAttachments(): Array<Attachment> {
  const base = { source: 'file' as const, error: null, inWiki: true, materialReady: true };
  return [
    { ...base, key: 'board-att-1', name: 'Information theory ch2.pdf', state: 'ready', materialId: 'm2' },
    { ...base, key: 'board-att-2', name: 'lecture-9.m4a', state: 'adding', materialId: null, inWiki: false, materialReady: false },
    { ...base, key: 'board-att-3', name: 'slides.key', state: 'failed', materialId: null, error: 'This file type can’t be read.' },
  ];
}

/** The text typed into the composer in the «with text» state. */
export const COMPOSER_TEXT = 'How is Boltzmann’s entropy related to the cross-entropy loss?';
