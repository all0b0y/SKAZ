import { useOptionalServices } from '../state/context';
import { stagger } from '../paper/stagger';
import { useReducedMotion } from '../ui/motionLevel';
import { useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import type { KbFinding, KbFindings, KbSearch } from '../../api/kb/types.gen';
import { freshnessFilterDates } from '../api/freshness';
import type { KbClient } from '../api/client';
import type { ExploreClient } from '../api/explore';
import { useInterval, useLoad } from '../document/useLoad';
import { Button } from '../ui';
import { exploreIssue } from './errors';
import { openDiscussion } from './discussChat';
import type { ResultCounts } from './exploreState';
import { FINDING_LABEL_TEXT } from './types';

export type ResultsFilter = 'all' | 'search' | 'chat' | 'wiki_gap';

interface Props {
  api: ExploreClient;
  reportCounts: (counts: ResultCounts | null) => void;
  filter: ResultsFilter;
  hidden: boolean;
  searches: Array<KbSearch>;
  run: (query: string, gapPageId?: string) => void;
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

// explore.js — keep the break at 1990 and compress the early years.
const W = 640, H = 230, P = 18;
const xOf = (year: number) => P + (year <= 1990 ? ((year - 1880) / 110) * .22
  : .22 + ((year - 1990) / 36) * .78) * (W - 2 * P);
const grid = Array.from({length:33}, (_,i) => Array.from({length:9}, (_,j) =>
  <circle key={i+'-'+j} cx={P+i*((W-2*P)/32)} cy={P+j*((H-2*P-6)/8)} r=".8" className="rd-grid"/>));

// blocks50.js, Animated Beam. The three highlighted neighbours are
// nearest by position on the plot. They do not imply citation links.
function Beam({ path, order, gradient }: { path: string; order: number; gradient: string }) {
  const base = useRef<SVGPathElement>(null);
  const run = useRef<SVGPathElement>(null);
  const still = useReducedMotion();
  useLayoutEffect(() => {
    const line = base.current, pulse = run.current;
    if (still || !line || !pulse || !line.animate) { return; }
    const length = line.getTotalLength?.() || 200;
    line.style.strokeDasharray = String(length);
    const draw = line.animate([{ strokeDashoffset: length }, { strokeDashoffset: 0 }],
      { duration: 420, delay: order * 70, easing: 'cubic-bezier(.2,.8,.2,1)', fill: 'backwards' });
    pulse.style.strokeDasharray = `26 ${length}`;
    const flow = pulse.animate([{ strokeDashoffset: 26 }, { strokeDashoffset: -length }],
      { duration: 1700 + order * 240, delay: 300 + order * 140, iterations: Infinity, easing: 'linear' });
    const sync = () => {
      if (document.hidden || document.documentElement.hasAttribute('data-idle')) { flow.pause(); }
      else { flow.play(); }
    };
    sync();
    const observer = new MutationObserver(sync);
    observer.observe(document.documentElement, { attributes: true, attributeFilter: ['data-idle'] });
    return () => { observer.disconnect(); draw.cancel(); flow.cancel(); line.style.strokeDasharray = ''; };
  }, [order, path, still]);
  return <>
    <path ref={base} className="b50__base" d={path}/>
    {!still && <path ref={run} className="b50__run" d={path} stroke={`url(#${gradient})`} />}
  </>;
}

interface LibraryDot { id: string; title: string; year: number | null; links: number }

async function libraryDots(client: KbClient) {
  const dots: Array<LibraryDot> = [];
  let cursor: string | null = null;
  let unknown: number;
  do {
    const page = await freshnessFilterDates(client, { dates: { unknown: 'separate' }, cursor, limit: 100 });
    // The cursor only pages dated materials. The same undated sample accompanies every page.
    for (const m of cursor === null ? [...page.materials, ...page.unknown_date] : page.materials) {
      dots.push({ id: m.material_id, title: m.title, year: m.publication.year, links: m.wiki_pages });
    }
    unknown = page.unknown_count;
    cursor = page.next_cursor;
  } while (cursor !== null);
  return { dots, unknown };
}

function ResultsChart({ rows, current, select, library, unknown }: {
  rows: Array<KbFinding>; current: string | null; select: (id: string) => void;
  library: Array<LibraryDot>; unknown: number;
}) {
  const max = library.reduce((peak, m) => Math.max(peak, m.links), 1);
  const rings = rows.filter((item): item is KbFinding & { relevance: number } => item.relevance !== null && !item.material_id);
  const undated = unknown > 0 || rings.some(f => !f.work.publication.year);
  const x = (year:number | null) => year ? Math.max(P,Math.min(W-P,xOf(year))) : P;
  const gradient = useId();
  const selected = rings.find(item => item.id === current);
  const cx = x(selected?.work.publication.year ?? null);
  const cy = H-P-(selected?.relevance ?? 0)*(H-2*P);
  // Undated items share a lane. Keep their link count on the y axis,
  // but separate coincident dots without assigning a publication year.
  const lanes = new Map<number, number>();
  const dots = library.map(m => {
    const lane = lanes.get(m.links) ?? 0;
    if (!m.year) { lanes.set(m.links, lane + 1); }
    return {
      ...m, x: m.year ? x(m.year) : P + (lane % 6) * 10,
      y: H-P-m.links/max*(H-2*P)*.78 - (m.year ? 0 : Math.floor(lane / 6) * 10),
    };
  });
  const distance = (p: typeof dots[number]) => Math.hypot(p.x - cx, (p.y - cy) * .6);
  const near = selected ? [...dots].sort((a,b) => distance(a) - distance(b)).slice(0,3) : [];
  return <section className="x-chart">
    <div className="x-chart__h"><h2>Where the results sit</h2><span className="x-legend"><i className="lg-lib"/>You have it<i className="lg-find"/>You don’t</span></div>
    <div className="x-chart__body">
      <svg className="rd-svg" viewBox="0 0 640 230" role="img" aria-label="Your library and the results by year">
        {grid}<line x1={xOf(1990)} x2={xOf(1990)} y1={P} y2={H-P} className="rd-cut"/>
        {dots.map(m => <circle key={m.id} cx={m.x} cy={m.y} r={2.4+m.links/max*2.4}
          className={near.includes(m) ? 'rd-lib b50-hit' : 'rd-lib'}>
          <title>{m.title} · {m.year ?? 'Undated'}</title></circle>)}
        {near.length > 0 && <g className="b50" pointerEvents="none" aria-hidden="true">
          <defs><linearGradient id={gradient} gradientUnits="userSpaceOnUse" x1="0" y1="0" x2="80" y2="0">
            <stop offset="0" stopColor="var(--kb-accent)" stopOpacity="0"/>
            <stop offset=".5" stopColor="var(--kb-accent)"/>
            <stop offset="1" stopColor="var(--kb-accent)" stopOpacity="0"/>
          </linearGradient></defs>
          {near.map((p,k) => <Beam key={p.id} gradient={gradient} order={k}
            path={`M${cx},${cy} Q${(cx+p.x)/2},${Math.min(cy,p.y)-26-k*8} ${p.x},${p.y}`} />)}
        </g>}
        {rings.map(item => {
          const year = item.work.publication.year;
          const cx = x(year), cy = H-P-item.relevance*(H-2*P);
          return <g key={item.id} className={'rd-find'+(item.origin.kind==='search'?' is-search':'')+(item.material_id?' is-added':'')+(current===item.id?' is-sel':'')}
            role="button" tabIndex={0} aria-label={'Locate '+item.work.title} aria-pressed={current===item.id}
            onClick={() => select(item.id)} onKeyDown={e=>{if(e.key==='Enter'||e.key===' '){e.preventDefault();select(item.id);}}}>
            <circle cx={cx} cy={cy} r="7"/><circle cx={cx} cy={cy} r="2.2" className="core"/><title>{item.work.title} · {year ?? 'Undated'}</title></g>;
        })}
        {[1885,1990,2006,2016,2026].map(year => <text key={year} x={xOf(year)} y={H-2} textAnchor="middle">{year===1885 && undated ? (unknown ? 'No year · ' + unknown : 'No year') : year}</text>)}
      </svg>
      <p className="x-chart__how">Each dot is a material in your library, placed by its year. The higher it sits, the more of your wiki it touches. Rings are papers you don’t have: a ring far from the dots is new ground, a ring among them fills in what you know. Click one to open it below.</p>
    </div>
  </section>;
}

export function ExploreResults({ api, reportCounts, hidden, searches, run, busy, filter, changed, discuss, openMaterial }: Props) {
  const { state, set, reload } = useLoad(hidden ? null : 'papers', () => api.findings({ limit: 30 }));
  useEffect(() => {
    const counts = state.value?.origin_counts;
    if (!counts || counts.all === undefined || counts.search === undefined ||
        counts.chat === undefined || counts.wiki_gap === undefined) { reportCounts(null); return; }
    reportCounts({ all: counts.all, search: counts.search, chat: counts.chat, wiki_gap: counts.wiki_gap });
  }, [state.value, reportCounts]);
  const [selection, select] = useState<string | null>(null);
  const [sending, setSending] = useState(false);
  const [error, setError] = useState('');
  const host = useRef<HTMLDivElement>(null);
  const all = state.value?.groups.flatMap((group) => group.findings) ?? [];
  const groups = new Map<string, Array<KbFinding>>();
  for (const item of all) {
    const { kind, chat_id } = item.origin;
    if (item.state === 'dismissed' || (filter !== 'all' && kind !== filter)) { continue; }
    const key = kind === 'search' ? 'search-' + item.run_id : kind === 'chat' ? 'chat-' + (chat_id ?? item.run_id) : kind;
    const group = groups.get(key);
    if (group) { group.push(item); } else { groups.set(key, [item]); }
  }
  const rows = [...groups.values()].flat();
  const names = new Map(searches.map(s => [s.id, s.query.trim() || s.name]));
  const heading = (item: KbFinding) => {
    const origin = item.origin;
    switch (origin.kind) {
      case 'search': {
        const query = names.get(item.run_id);
        return query ? <>Because you searched <b>«{query}»</b></> : 'Your search';
      }
      case 'chat': {
        const id = origin.chat_id;
        return <>Because a chat searched the web{id && origin.chat_title && <> · <button type="button"
          className="x-a" onClick={() => discuss(id)}>«{origin.chat_title}»</button></>}</>;
      }
      case 'wiki_gap': return 'Fills a gap in your wiki';
      case 'library': return 'Follows your library';
    }
  };
  const services = useOptionalServices();
  const revision = services?.library.getState().revision;
  const { state: chart, reload: reloadChart } = useLoad(hidden || !services ? null : 'library-' + revision,
    () => services ? libraryDots(services.client) : Promise.resolve(null));
  const { state: pages } = useLoad(hidden || !services ? null : 'concepts', async () =>
    services?.client.call('GET /kb/wiki/pages', {query:{kind:'concept'}}));
  const suggestions: Array<{ query: string; from: string; pageId?: string }> = (pages.value ?? [])
    .filter(p => p.kind === 'concept' && p.sources.length <= 1)
    .sort((a,b) => a.sources.length - b.sources.length).slice(0,3)
    .map(p => ({ query: p.title, pageId: p.id, from: (p.sources.length ? 'One source in «' : 'No sources in «') + p.title + '»' }));
  const recent = searches.filter(s => s.origin.kind === 'search').map(s => s.query.trim()).filter(Boolean);
  const queries = [...new Set(recent)].filter(q => !suggestions.some(s => s.query === q)).slice(0, 3-suggestions.length);
  suggestions.push(...queries.map(query=>({query,from:'Recent search'})));
  const still = useReducedMotion();
  const trials = suggestions.map(s => s.query).join('\n');
  const visible = searches.filter(s => filter === 'all' || s.origin.kind === filter);
  const paused = visible.filter(s => s.state === 'paused' && s.origin.kind !== 'search');
  const running = visible.filter(s => s.state === 'running' || s.state === 'queued');
  const wasRunning = useRef(false);
  useLayoutEffect(() => {
    if (host.current && !hidden && !still && !document.hidden) {
      stagger(host.current, '.x-try__b', 6, .06, 4, 3);
    }
  }, [hidden, still, trials]);
  useLayoutEffect(() => {
    if (running.length) { wasRunning.current = true; return; }
    if (!wasRunning.current || state.load !== 'ready' || !host.current) { return; }
    wasRunning.current = false;
    if (!hidden && !still && !document.hidden) { stagger(host.current, '.x-row', 10, .05, 10, 4); }
  }, [running.length, state.load, hidden, still]);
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
  async function update(data: KbFindings, patches: Array<KbFinding>) {
    const byId = new Map(patches.map((f) => [f.id, f]));
    const groups = data.groups.map((g) => ({ ...g, findings: g.findings.map((f) => byId.get(f.id) ?? f) }));
    set({ ...data, groups, origin_counts: null });
    const { origin_counts } = await api.findings({ limit: 1 });
    set({ ...data, groups, origin_counts });
  }
  useInterval(!hidden && pending.length > 0 && !disabled && !error, 3000, () => {
    if (document.hidden) { return; }
    void action(async (data) => {
      const patches = await Promise.all(pending.map((f) => api.finding(f.id)));
      await update(data, patches);
      if (patches.some((f) => f.material_id)) { changed(); }
    });
  });
  const focus = (id: string) => {
    select(id);
    const target = [...(host.current?.querySelectorAll<HTMLButtonElement>('[data-finding]') ?? [])]
      .find((button) => button.dataset.finding === id);
    target?.focus();
    target?.closest('.x-row')?.scrollIntoView?.({ block: 'center' });
  };
  const add = (f: KbFinding) => void action(async (data) => {
    const added = await api.add_to_materials(f.id);
    await update(data, [{ ...f, state: added.importing ? 'importing' : 'materials',
      importing: added.importing, material_id: added.material_id ?? null, imported_content: added.content }]);
    changed();
  });
  const skip = (f: KbFinding) => void action(async (data) => {
    const next = await api.dismiss(f.id);
    await update(data, [next]);
    if (selection === f.id) { select(null); }
    changed();
  });

  return <div style={{display:"contents"}} ref={host} onKeyDown={(event) => {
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
    {suggestions.length > 0 && <div className="x-try">
      <span className="x-try__k">Try</span>
      {suggestions.map(({query,from,pageId}) => <button className="x-try__b" type="button" key={pageId ?? query} disabled={busy} onClick={() => run(query, pageId)}>
        <b>{query}</b><small>{from}</small>
      </button>)}
    </div>}
    {state.load === 'error' && <p role="alert">{state.error} <Button size="sm" onClick={reload}>Try again</Button></p>}
    {error && <p role="alert">{error} <Button size="sm" onClick={() => { setError(''); reload(); }}>Reload</Button></p>}
    {chart.load === 'error' ? <section className="x-chart"><h2>Where the results sit</h2>
      <p role="alert">{chart.error} <Button onClick={reloadChart}>Try again</Button></p>
    </section> : chart.value && <ResultsChart library={chart.value.dots} unknown={chart.value.unknown}
      rows={rows} current={selection} select={focus} />}
    {state.value && <section className="x-tri" aria-label="Explore results">
      <div className="x-tri__bar">
        <h2>Results</h2>
        {rows.length > 0 && <span className="x-keys">
          <kbd>J</kbd> <kbd>K</kbd> move <kbd>A</kbd> add <kbd>X</kbd> not now
        </span>}
      </div>
      {running.map(search => <section key={search.id} className="x-grp b50-wait" role="status">
        <h3 className="x-grp__h">Searching for <b>«{search.query || search.name}»</b>…</h3>
        <span className="strip x-strip" data-fx="strip" />
      </section>)}
      {paused.map(search => <section key={search.id} className="x-grp">
        <h3 className="x-grp__h">{search.origin.kind === 'library' ? 'Follows your library' : 'Paused'} · <b>«{search.query || search.name}»</b>
          {search.checkpoint_id && search.checkpoint_revision !== null &&
            <Button size="sm" disabled={disabled} onClick={() => void action(async () => {
              if (!search.checkpoint_id || search.checkpoint_revision === null) { return; }
              await api.resume(search.id, { checkpoint_id: search.checkpoint_id, revision: search.checkpoint_revision });
              changed();
            })}>Continue</Button>}
        </h3>
      </section>)}
      {!running.length && !paused.length && !state.value.next_cursor && rows.length === 0 && <p className="kb-ex-muted">Nothing waiting. Search above, or ask a chat to look on the web. Papers you skip don’t come back.</p>}
      <div className="x-list" role="grid" aria-label="Papers to add">
      {[...groups].map(([key, list]) => <section className="x-grp" key={key}>
          <h3 className="x-grp__h">{list[0] && heading(list[0])}<span className="tnum">{list.length}</span></h3>
          {list.map((item) => {
        const { work, relevance } = item;
        const active = selection === item.id;
        const address = item.read_url || (work.doi && 'https://doi.org/' + work.doi);
        const meta = [work.authors.slice(0, 3).join(', '), work.publication.year, work.venue].filter(Boolean).join(' · ');
        return <article key={item.id} className={'x-row'+(active?' is-open':'')+(item.material_id?' is-added':'')} role="row" aria-selected={active}>

            <button type="button" data-finding={item.id} className="x-row__main" aria-expanded={active}
              onClick={() => select(active ? null : item.id)}>
              <span className="x-rel" role="img" aria-label={relevance === null ? 'Relevance unknown' : 'Relevance ' + Math.round(relevance * 5) + ' of 5'}>
                {relevance !== null && Array.from({length:5},(_,i)=><i key={i} className={i<Math.round(relevance*5)?'on':''}/>)}
              </span>
              <span className="x-row__t"><b>{work.title}</b>
              <small>{meta}</small></span><span className="x-row__why">{item.origin.kind === 'wiki_gap' ? item.origin.note : item.reason}</span>
            </button>
            <span className="x-row__acts">{item.material_id ? <Button size="sm" onClick={() => item.material_id && openMaterial(item.material_id)}>In Materials</Button>
              : item.importing || item.state === 'importing' ? <span role="status">Importing…</span> : <>
                <Button variant="fill" size="sm" disabled={disabled} onClick={() => add(item)}>Add</Button>
                <Button size="sm" variant="quiet" disabled={disabled} onClick={() => skip(item)}>Not now</Button>
              </>}</span>
          <div className="x-row__fold"><div ref={node=>{if(node){node.inert=!active;}}}><div className="x-detail">
            <p className="x-short"><span>In short</span>{item.new_line || work.abstract || FINDING_LABEL_TEXT[item.label]}</p>
            <p className="x-by">{meta}</p>
            <div className="x-detail__acts">
            {item.wiki_refs.length>0 && <span className="x-conn">Connects to</span>}
            {item.wiki_refs.map(ref=><span key={ref.page_id} className="x-link"><span className="t">{ref.title}</span></span>)}
            <span className="sp"/>
            <Button size="sm" disabled={disabled} onClick={() => void action(async () => {
              const result = await openDiscussion(api, item);
              discuss(result.chatId, result.material);
            })}>Ask about it</Button>
            {address && /^https?:\/\//i.test(address) &&
              <a className="btn line sm" href={address} rel="noreferrer noopener" target="_blank">Open original</a>}
          </div></div></div></div>
        </article>;
      })}
      </section>)}</div>
      {state.value.next_cursor && <Button size="sm" disabled={disabled} onClick={() => void action(async (data) => {
        if (data.next_cursor) { set(merge(data, await api.findings({ cursor: data.next_cursor, limit: 30 }))); }
      })}>More results</Button>}
    </section>}
  </div>;
}
