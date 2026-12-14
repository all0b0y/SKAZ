import { useState } from 'react';
import type { KbStudyShelfEntry } from '../../api/kb/types.gen';
import { plural } from '../document/text';
import { useLoad } from '../document/useLoad';
import { useLibrary, useServices, useUi } from '../state/context';
import { Button, Spinner } from '../ui';
import { PageControls } from '../ui/cursorPage';
import { studyApi } from './api';
import type { KbDeckView } from './api';
import { useStudyFromPage } from './DeckPage';
import { NewDeck } from './NewDeck';
import { useShelfSection } from './StudyShelf';

function Schedule({ deck }: { deck: KbDeckView }) {
  const [today] = useState(() => new Date());
  const days = Array.from({ length: 14 }, (_, i) => {
    const date = new Date(today.getFullYear(), today.getMonth(), today.getDate() + i);
    return { date, count: 0 };
  });
  for (const card of deck.cards) {
    if (!card.due || card.suspended) { continue; }
    const due = new Date(card.due);
    const day = days.find(d => d.date.toDateString() === due.toDateString());
    if (day) { day.count++; }
  }
  const peak = Math.max(1, ...days.map(d => d.count));
  const total = days.reduce((n, d) => n + d.count, 0);
  return (
    <div className="kb-study-schedule">
      <div><strong>What is coming</strong><span>{plural(total, 'card')} scheduled over two weeks</span></div>
      <ol>{days.map(({ date, count }, i) => (
        <li key={date.getTime()} title={date.toLocaleDateString()}>
          <span>{count}</span><i aria-hidden="true" style={{ height: 54 * count / peak }} />
          <span>{i === 0 ? 'Today' : date.toLocaleDateString(undefined, { weekday: 'narrow' })}</span>
        </li>
      ))}</ol>
    </div>
  );
}

function ReviewDeck({ id }: { id: string }) {
  const { client } = useServices();
  const study = useStudyFromPage();
  const { state, reload } = useLoad(id, () => studyApi.deck(client, id));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const deck = state.value;
  if (state.load === 'error') { return <p role="alert">{state.error} <Button onClick={reload}>Try again</Button></p>; }
  if (!deck) { return <Spinner label="Reading the deck" />; }
  const active = deck.cards.filter(card => !card.suspended);
  const start = async (short: boolean) => {
    setBusy(true);
    const result = await study(id, short || !deck.due ? 'all' : 'due', short ? active.slice(0, 5).map(card => card.id) : undefined);
    setError(result);
    setBusy(false);
  };
  return <>
    <div className="kb-study-ready">
      <span className="s50-now__pet" data-perch="auto" data-size="12" data-cell="3" data-seed="7" aria-hidden="true" />
      <div>
        <h2>{deck.title}</h2>
        <p><strong>{deck.due}</strong> {deck.due === 1 ? 'card is' : 'cards are'} ready for you</p>
        <Button variant="fill" disabled={busy || !active.length} onClick={() => void start(false)}>{deck.due ? 'Start' : 'Review all'}</Button>
        <Button disabled={busy || !active.length} onClick={() => void start(true)}>Just 5 cards</Button>
        {error && <p role="alert">{error}</p>}
      </div>
      <dl>{Object.entries(deck.groups).map(([name, count]) => <div key={name}><dt>{name}</dt><dd>{count}</dd></div>)}</dl>
    </div>
    <Schedule deck={deck} />
  </>;
}

export function StudyOverview() {
  const { client } = useServices();
  const open = useUi(s => s.openDocument);
  const root = useLibrary(s => s.library?.root) ?? '';
  const revision = useLibrary(s => s.revision);
  const [creating, setCreating] = useState(false);
  const [selection, setSelection] = useState('');
  const stamp = String(revision);
  const decks = useShelfSection('decks', root, stamp, true);
  const tests = useShelfSection('tests', root, stamp, true);
  const { state } = useLoad(JSON.stringify([root, revision]), () => client.call('GET /kb/study-library/counts'));
  const selected = decks.rows.find(entry => entry.page_id === selection) ?? decks.rows[0];
  const rows = (entries: Array<KbStudyShelfEntry>) => <ul>{entries.map(entry => (
    <li key={entry.page_id}>
      <button type="button" onClick={() => open({ type: 'page', id: entry.page_id })}>{entry.title}</button>
      {entry.kind === 'deck' && <Button variant="quiet" size="sm" aria-pressed={selected?.page_id === entry.page_id}
        onClick={() => setSelection(entry.page_id)}>Overview</Button>}
    </li>
  ))}</ul>;
  return (
    <section className="kb-center kb-section-home" aria-label="Study overview" data-pane="center">
      <div>
        <h1>Study</h1>
        <header>
          {state.value && <p>{plural(state.value.decks ?? 0, 'deck')} · {plural(state.value.tests ?? 0, 'test')}</p>}
          <Button size="sm" icon="plus" onClick={() => setCreating(true)}>New deck</Button>
        </header>
        {creating && <NewDeck onClose={() => setCreating(false)} />}
        {selected && <ReviewDeck id={selected.page_id} key={selected.page_id} />}
        {decks.loaded && !decks.rows.length && <div className="kb-study-welcome">
          <h2>Make your first deck</h2>
          <p>Choose pages or materials and preview the cards before saving them here.</p>
        </div>}
        {[decks, tests].map((page, i) => {
          const label = i === 0 ? 'Decks' : 'Tests';
          return <section className="kb-study-entries" key={label}>
            <h2>{label}</h2>
            {page.error && <p role="alert">{page.error} <Button onClick={page.reload}>Try again</Button></p>}
            {page.loading && <Spinner size="sm" label={'Reading ' + label} />}
            {page.loaded && (page.rows.length ? rows(page.rows) : <p>{i === 0
              ? 'Saved decks appear here.' : 'Ask an agent for a test from your materials, then save it to Study.'}</p>)}
            <PageControls label={label} page={page} />
          </section>;
        })}
      </div>
    </section>
  );
}
