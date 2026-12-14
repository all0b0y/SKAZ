// The browser fake keeps a small history so that a grade changes the next overview.
// Real scheduling and retention are tested on the Python service.
import type { KbStudyCard, KbStudyOverview, KbStudyPart, KbStudyRetention } from '../../api/kb/types.gen';
import type { FakeWorld } from './fakeKb';

export interface FakeStudyReview {
  day: string;
  pageId: string | null;
  recalled: boolean | null; // first encounters, practice and manual marks don't measure recall
  wasNew?: boolean;
}

export function studyDay(date: Date, offset = 0): string {
  return new Date(Date.UTC(date.getFullYear(), date.getMonth(), date.getDate() + offset)).toISOString().slice(0, 10);
}

const now = (w: FakeWorld) => new Date(w.now ?? Date.now());
const folder = (w: FakeWorld, id: string | null) => w.pages.find(p => p.id === id)?.folders[0] ?? '';
const dueAt = (card: KbStudyCard) => card.due === null ? Infinity : Date.parse(card.due);
const byDue = (a: KbStudyCard, b: KbStudyCard) => dueAt(a) - dueAt(b);
export const activeDecks = (w: FakeWorld) => Object.values(w.decks ?? {}).filter(d => !w.studyShelf?.[d.page_id]?.archived_at);

/** Overview and Start use the same queue, including the folder budget and suspended cards. */
export function studyPick(w: FakeWorld, pageIds: Array<string>, mode: KbStudyPart['mode'], cardIds?: Array<string> | null) {
  const live = pageIds.flatMap(id => w.decks?.[id]?.cards ?? [])
    .filter(c => !c.suspended && (!cardIds || cardIds.includes(c.id)));
  if (mode === 'all') { return { cards: live, held_back: 0 }; }
  if (mode === 'hard') { return { cards: live.filter(c => c.group === 'hard'), held_back: 0 }; }
  const seen = live.filter(c => c.state !== 'new').sort(byDue);
  if (mode === 'quick10') { return { cards: seen.slice(0, 10), held_back: 0 }; }
  const at = now(w);
  const today = studyDay(at);
  const cards = mode === 'due' ? seen.filter(c => dueAt(c) <= at.getTime()) : [];
  const used = new Map<string, number>();
  const take = (id: string | null) => {
    const key = folder(w, id);
    const count = used.get(key) ?? 0;
    used.set(key, count + 1);
    return count < (w.studyNewPerDay ?? 20);
  };
  for (const row of w.studyReviews ?? []) {
    if (row.wasNew && row.day === today) { take(row.pageId); }
  }
  let held = 0;
  for (const card of live) {
    if (card.state !== 'new') { continue; }
    if (take(card.page_id)) { cards.push(card); } else { held++; }
  }
  return { cards, held_back: held };
}

function retention(rows: Array<FakeStudyReview>): KbStudyRetention {
  const count = rows.length;
  return { value: count ? rows.filter(r => r.recalled).length / count : null, reviews: count };
}

export function studyOverview(w: FakeWorld): KbStudyOverview {
  const at = now(w);
  const day = (offset: number) => studyDay(at, offset);
  const monday = -((at.getDay() + 6) % 7);
  const today = day(0);
  const rows = w.studyReviews ?? [];
  const first = day(-83);
  const recent = rows.filter(r => r.recalled !== null && r.day <= today && r.day >= first);
  const active = activeDecks(w);
  const { cards } = studyPick(w, active.map(d => d.page_id), 'due');
  const fresh = cards.filter(c => c.state === 'new').length;
  const forecast = Array.from({ length: 14 }, (_, i) => ({ day: day(i), count: 0 }));
  const decks = active.map(deck => {
    const live = deck.cards.filter(c => !c.suspended);
    const scheduled = live.filter(c => c.state !== 'new' && c.due !== null).sort(byDue);
    for (const card of scheduled) {
      const due = studyDay(new Date(dueAt(card)));
      const target = due <= today ? forecast[0] : forecast.find(d => d.day === due);
      if (target) { target.count++; }
    }
    const sources = new Set(deck.cards.flatMap(c => c.citations.map(cite => cite.material_id)));
    for (const id of w.pages.find(p => p.id === deck.page_id)?.sources ?? []) { sources.add(id); }
    return {
      page_id: deck.page_id, cards: live.length, due: scheduled.filter(c => dueAt(c) <= at.getTime()).length,
      retention: retention(recent.filter(r => r.pageId === deck.page_id)), next_due: scheduled[0]?.due ?? null,
      sources: w.materials.filter(m => sources.has(m.id)).map(m => ({ material_id: m.id, title: m.title })),
    };
  });
  const week = Array.from({ length: 7 }, (_, i) => {
    const date = day(monday + i);
    return { day: date, count: rows.filter(r => r.day === date).length };
  });
  return {
    ready: cards.length, due: cards.length - fresh, new: fresh, decks, forecast, week,
    estimated_minutes: Math.ceil(cards.length / 2),
    active_days: week.filter(d => d.count > 0).length,
    forecast_total: forecast.reduce((total, d) => total + d.count, 0),
    retention: retention(recent),
    weeks: Array.from({ length: 12 }, (_, i) => {
      const offset = monday + 7 * (i - 11);
      const start = day(offset);
      const end = day(offset + 7);
      return { start, ...retention(recent.filter(r => r.day >= start && r.day < end)) };
    }),
  };
}

export function recordStudyGrade(w: FakeWorld, card: KbStudyCard, mode: KbStudyPart['mode'] | 'mark',
  grade: NonNullable<KbStudyCard['graded']>) {
  const scheduled = mode === 'due' || mode === 'new';
  if (mode !== 'mark') { card.graded = grade; }
  if (!scheduled && mode !== 'mark' && grade !== 'again') { return; }
  const at = now(w);
  const wasNew = card.state === 'new';
  (w.studyReviews ??= []).push({
    day: studyDay(at), pageId: card.page_id, wasNew, recalled: scheduled && !wasNew ? grade !== 'again' : null,
  });
  // Use short fixture intervals, keeping a saved deck in sync with its open block.
  const minutes = { again: 1, hard: 6, good: 10, easy: 4320 };
  card.due = new Date(at.getTime() + minutes[grade] * 60_000).toISOString();
  card.state = grade === 'easy' ? 'review' : 'learning';
  if (mode === 'mark') { card.marked_hard = false; }
  card.group = card.marked_hard ? 'hard' : card.state === 'review' ? 'known' : 'learning';
  const saved = card.page_id && w.decks?.[card.page_id]?.cards.find(c => c.id === card.id);
  if (saved && saved !== card) { Object.assign(saved, { ...card, graded: null }); }
}
