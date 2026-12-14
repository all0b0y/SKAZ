import { useEffect, useRef, useState } from 'react';
import type { KbFinding, KbFindings, KbSearch } from '../../api/kb/types.gen';
import type { ExploreClient } from '../api/explore';
import { useInterval, useLoad } from '../document/useLoad';
import { Button } from '../ui';
import { exploreIssue } from './errors';
import { openDiscussion } from './discussChat';
import type { ResultCounts } from './exploreState';
import { FINDING_LABEL_TEXT } from './types';

export type ResultsFilter = 'all' | 'search' | 'wiki';

interface Props {
  api: ExploreClient;
  reportCounts: (counts: ResultCounts | null) => void;
  filter: ResultsFilter;
  hidden: boolean;
  searches: Array<KbSearch>;
  run: (query: string) => void;
  busy: boolean;
  discuss: (chatId: string, material?: { id: string; title: string } | null) => void;
  changed: () => void;
  openMaterial: (id: string) => void;
}

function merge(current: KbFindings, next: KbFindings) {
  const known = new Set(current.groups.flatMap((group) => group.findings.map((f) => f.id)));
  const extra = next.groups.map((group) => ({ ...group, findings: group.findings.filter((f) => !known.has(f.id)) }));
  return { ...next, groups: [...current.groups, ...extra] };
}

/** Only draw papers with a known publication year. Height is the number of linked wiki pages. */
function ResultsChart({ rows, current, select }: {
  rows: Array<KbFinding>; current: string | null; select: (id: string) => void;
}) {
  const dated = rows.flatMap((item) => {
    const year = item.work.publication.year;
    return year ? [{ item, year }] : [];
  });
  if (!dated.length) { return null; }
  const lo = Math.min(...dated.map((point) => point.year));
  const hi = Math.max(...dated.map((point) => point.year));
  const maximum = Math.max(1, ...dated.map(({ item }) => item.wiki_refs.length));
  const counts = new Map<string, number>();
  const points = dated.map(({ item, year }) => {
    const key = year + '/' + item.wiki_refs.length;
    const rank = counts.get(key) ?? 0;
    counts.set(key, rank + 1);
    return { item, year, key, rank };
  });
  return <section className="kb-ex-chart">
    <div className="kb-ex-results__head">
      <h2>Where the results sit</h2>
      <span className="kb-ex-results__legend"><i data-kept="true" />You have it<i />You don’t</span>
    </div>
    <div className="kb-ex-chart__line">
      <div className="kb-ex-chart__plot">
        {points.map(({ item, year, key, rank }) => {
          const offset = (rank - ((counts.get(key) ?? 1) - 1) / 2) * 14;
          const x = lo === hi ? 50 : (year - lo) * 90 / (hi - lo) + 5;
          const caption = item.work.title + ' · ' + year + ' · ' + item.wiki_refs.length + ' wiki links';
          return <button type="button" key={item.id} title={caption} aria-label={'Locate ' + caption} aria-pressed={current === item.id}
            data-kept={Boolean(item.material_id)} onClick={() => select(item.id)}
            style={{ bottom: 12 + item.wiki_refs.length / maximum * 76 + '%',
              left: 'clamp(2%, calc(' + x + '% + ' + offset + 'px), 98%)' }} />;
        })}
        {Array.from({ length: Math.min(5, hi - lo + 1) }, (_, index) => {
          const year = lo + Math.round(index * (hi - lo) / Math.min(4, Math.max(1, hi - lo)));
          return <span key={year}>{year}</span>;
        })}
      </div>
      <p>Each paper is placed by its year. The higher it sits, the more of your wiki it touches. Rings are papers you haven’t added yet. Solid dots are in Materials. Click one to open it below.</p>
    </div>
  </section>;
}

export function ExploreResults({ api, reportCounts, hidden, searches, run, busy, filter, changed, discuss, openMaterial }: Props) {
  const { state, set, reload } = useLoad(hidden ? null : 'papers', () => api.findings({ limit: 30 }));
  useEffect(() => {
    if (!state.value) { reportCounts(null); return; }
    const active = state.value.groups.flatMap((group) => group.findings).filter((item) =>
      !item.material_id && item.state !== 'dismissed' && !item.importing && item.state !== 'importing');
    reportCounts({
      all: active.length, search: active.filter((item) => item.channel === 'search').length,
      wiki: active.filter((item) => item.wiki_refs.length > 0).length, more: !!state.value.next_cursor,
    });
  }, [state.value, reportCounts]);
  const [selection, select] = useState<string | null>(null);
  const [sending, setSending] = useState(false);
  const [error, setError] = useState('');
  const host = useRef<HTMLDivElement>(null);
  const all = state.value?.groups.flatMap((group) => group.findings) ?? [];
  const rows = all.filter((item) => item.state !== 'dismissed' && (filter === 'all'
    || (filter === 'search' ? item.channel === 'search' : item.wiki_refs.length > 0)));
  const queries = [...new Set(searches.map((s) => s.query.trim()).filter(Boolean))].slice(0, 3);
  const pending = all.filter((f) => f.importing || f.state === 'importing');
  const disabled = sending || state.load === 'loading';
  const completed = searches.filter((s) => s.state === 'done').map((s) => s.id).join(',');
  const previous = useRef(completed);
  useEffect(() => {
    if (!hidden && previous.current !== completed && state.load === 'ready') {
      previous.current = completed;
      reload();
    }
  }, [completed, hidden, state.load, reload]);

  async function action(work: (results: KbFindings) => Promise<void>) {
    if (disabled || !state.value) { return; }
    setSending(true);
    setError('');
    try { await work(state.value); }
    catch (error_) { setError(exploreIssue(error_).message); }
    finally { setSending(false); }
  }
  function update(data: KbFindings, patches: Array<KbFinding>) {
    const byId = new Map(patches.map((f) => [f.id, f]));
    set({ ...data, groups: data.groups.map((g) => ({ ...g, findings: g.findings.map((f) => byId.get(f.id) ?? f) })) });
  }
  useInterval(!hidden && pending.length > 0 && !disabled && !error, 3000, () => {
    if (document.hidden) { return; }
    void action(async (data) => {
      const patches = await Promise.all(pending.map((f) => api.finding(f.id)));
      update(data, patches);
      if (patches.some((f) => f.material_id)) { changed(); }
    });
  });
  const focus = (id: string) => {
    select(id);
    const target = [...(host.current?.querySelectorAll<HTMLButtonElement>('[data-finding]') ?? [])]
      .find((button) => button.dataset.finding === id);
    target?.focus();
    target?.scrollIntoView?.({ block: 'nearest' });
  };
  const add = (f: KbFinding) => void action(async (data) => {
    const added = await api.add_to_materials(f.id);
    update(data, [{ ...f, state: added.importing ? 'importing' : 'materials',
      importing: added.importing, material_id: added.material_id ?? null, imported_content: added.content }]);
    changed();
  });
  const skip = (f: KbFinding) => void action(async (data) => {
    const next = await api.dismiss(f.id);
    update(data, [next]);
    if (selection === f.id) { select(null); }
    changed();
  });

  return <div className="kb-ex-results" ref={host} onKeyDown={(event) => {
    if (event.altKey || event.ctrlKey || event.metaKey || !rows.length) { return; }
    const index = rows.findIndex((f) => f.id === selection);
    const item = rows[index];
    const key = event.key.toLowerCase();
    if (key === 'j' || key === 'k') {
      const next = rows[Math.min(rows.length - 1, Math.max(0, index + (key === 'j' ? 1 : -1)))];
      if (next) { focus(next.id); }
    } else if (item && !item.material_id && !item.importing && key === 'a') { add(item); }
    else if (item && !item.material_id && !item.importing && key === 'x') { skip(item); }
    else { return; }
    event.preventDefault();
    event.stopPropagation();
  }}>
    {queries.length > 0 && <div className="kb-ex-results__try">
      <span>Try</span>
      {queries.map((query) => <button type="button" key={query} disabled={busy} onClick={() => run(query)}>
        <strong>{query}</strong><small>Recent search</small>
      </button>)}
    </div>}
    {state.load === 'error' && <p role="alert">{state.error} <Button size="sm" onClick={reload}>Try again</Button></p>}
    {error && <p role="alert">{error} <Button size="sm" onClick={() => { setError(''); reload(); }}>Reload</Button></p>}
    <ResultsChart rows={rows} current={selection} select={focus} />
    {state.value && <section aria-label="Explore results">
      <div className="kb-ex-results__head">
        <h2>Results</h2>
        {rows.length > 0 && <span className="kb-ex-results__keys">
          <kbd>J</kbd> <kbd>K</kbd> move <kbd>A</kbd> add <kbd>X</kbd> not now
        </span>}
      </div>
      {rows.length === 0 && <p className="kb-ex-muted">No papers waiting here. Search above or pick a topic below.</p>}
      {rows.map((item) => {
        const { work } = item;
        const active = selection === item.id;
        const address = item.read_url || (work.doi && 'https://doi.org/' + work.doi);
        const meta = [work.authors.slice(0, 3).join(', '), work.publication.year, work.venue].filter(Boolean).join(' · ');
        return <article key={item.id} className="kb-ex-result" data-open={active}>
          <div className="kb-ex-result__line">
            <button type="button" data-finding={item.id} className="kb-ex-result__title" aria-expanded={active}
              onClick={() => select(active ? null : item.id)}>
              <strong>{work.title}</strong>
              <small>{meta}</small>
            </button>
            {item.material_id ? <Button size="sm" onClick={() => item.material_id && openMaterial(item.material_id)}>In Materials</Button>
              : item.importing || item.state === 'importing' ? <span role="status">Importing…</span> : <>
                <Button variant="fill" size="sm" disabled={disabled} onClick={() => add(item)}>Add</Button>
                <Button size="sm" variant="quiet" disabled={disabled} onClick={() => skip(item)}>Not now</Button>
              </>}
          </div>
          {active && <div className="kb-ex-result__detail">
            <p><b>{FINDING_LABEL_TEXT[item.label]}</b> {item.new_line || item.reason}</p>
            {work.abstract && work.abstract !== item.new_line && <p>{work.abstract}</p>}
            {item.wiki_refs.length > 0 && <p>In your wiki: {item.wiki_refs.map((ref) => ref.title).join(' · ')}</p>}
            <Button size="sm" disabled={disabled} onClick={() => void action(async () => {
              const result = await openDiscussion(api, item);
              discuss(result.chatId, result.material);
            })}>Ask about it</Button>
            {address && /^https?:\/\//i.test(address) &&
              <a className="kb-ex-link" href={address} rel="noreferrer noopener" target="_blank">Open original</a>}
          </div>}
        </article>;
      })}
      {state.value.next_cursor && <Button size="sm" disabled={disabled} onClick={() => void action(async (data) => {
        if (data.next_cursor) { set(merge(data, await api.findings({ cursor: data.next_cursor, limit: 30 }))); }
      })}>More results</Button>}
    </section>}
  </div>;
}
