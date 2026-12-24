import { useMemo, useState } from 'react';
import type { CSSProperties } from 'react';
import { go, Icon, useLook } from '../core';
import { Face } from '../shared/face/Face';
import { tint } from '../shared/face/looks';
import type { KbExploreOverview, KbTopic } from '../types';
import { openPaper } from './panes';
import { lastDays, yearColumns } from './stats';
import { sortTopics } from './topics';

const FEW = 6;
const DOTS = 24;
const ROWS = 10;
const plural = (n: number, one: string, many = one + 's') => n + ' ' + (n === 1 ? one : many);

/** What the searches brought, in the cards of Study. */
export function Numbers({ topics, overview }: { topics: ReadonlyArray<KbTopic>; overview: KbExploreOverview }) {
  const dark = useLook().theme === 'dark';
  const [only, filter] = useState<string>();
  const [all, showAll] = useState(false);
  const sorted = useMemo(() => sortTopics(topics), [topics]);
  const byId = new Map(topics.map(topic => [topic.id, topic]));
  const papers = overview.papers.filter(paper => byId.has(paper.topic_id));
  const news = sorted.filter(topic => topic.counts.new);
  const count = news.reduce((sum, topic) => sum + topic.counts.new, 0);
  const days = lastDays(papers);
  const total = days.reduce((sum, day) => sum + day.brought, 0);
  const added = days.reduce((sum, day) => sum + day.added, 0);
  const chosen = only && byId.has(only) ? only : undefined;
  const columns = yearColumns(papers, chosen);
  const colour = (id: string): CSSProperties & { '--c': string } => ({ '--c': tint(byId.get(id)?.face.color ?? 'ink', dark) });
  const listed = all ? sorted : sorted.slice(0, FEW);
  const rows = sorted.flatMap(topic => {
    const row = overview.funnel.find(item => item.topic_id === topic.id);
    return row?.found ? [{ topic, numbers: [row.found, row.on_topic, row.compared, row.shown] as const }] : [];
  }).slice(0, FEW);
  const most = Math.max(1, ...rows.map(row => row.numbers[0]));
  return <div className="sm-bento x-bn">
    <section className="sm-card">
      <div className="sm-card__h"><h2>Brought for you</h2></div>
      {count ? <><div className="s50-now__t"><span className="s50-now__n tnum">{count}</span>
        <div><b>{count === 1 ? 'new paper' : 'new papers'} in {plural(news.length, 'topic')}</b><small>One to start with, the rest close to it</small></div></div>
        <div className="x-new">{news.slice(0, 4).map(topic => <button type="button" key={topic.id} onClick={() => go('explore', { t: topic.id })}>
          <Face look={topic.face} size={30}/><span className="t"><b>{topic.title}</b><small>{plural(topic.counts.new, 'paper')} to look at</small></span><Icon name="arrow-right"/></button>)}</div></>
        : <p className="x-none">Nothing new since your last visit. Ask for more papers in any topic.</p>}
    </section>
    <section className="sm-card">
      <div className="sm-card__h"><h2>Last 7 days</h2><span className="t-meta">{total} brought · {added} added</span></div>
      <ol className="x-d7" aria-label="Papers by day">{days.map(day => {
        const dots = Math.min(ROWS, day.brought);
        return <li key={day.key} data-today={day.label === 'Today' || undefined} title={plural(day.brought, 'paper') + ' brought, ' + day.added + ' added'}>
          <span className="x-d7__c">{day.brought > ROWS && <small>+{day.brought - ROWS}</small>}
            {Array.from({ length: dots }, (_, i) => <i key={i} data-in={i >= dots - day.added || undefined}/>)}</span>
          {day.label}<span className="vh">{plural(day.brought, 'paper')} brought, {day.added} added</span></li>;
      })}</ol>
    </section>
    <section className="sm-card">
      <div className="sm-card__h"><h2>Papers by year</h2><span className="t-meta">Click a dot to open it</span></div>
      <div className="x-yc">{columns.map(column => {
        const grey = Math.max(0, Math.min(column.compared, DOTS - column.shown.length));
        const rest = column.compared - grey;
        return <div key={column.label}><span className="x-yc__c">{column.shown.map(paper => <button type="button" className="x-dot" key={paper.topic_id + paper.work_id} data-in={paper.state === 'added' || undefined}
          data-dim={chosen && chosen !== paper.topic_id || undefined} style={colour(paper.topic_id)} title={paper.title + ' · ' + byId.get(paper.topic_id)?.title} aria-label={paper.title}
          onClick={() => openPaper(paper.topic_id, paper.work_id)}/>)}
          {Array.from({ length: grey }, (_, i) => <i className="x-dot" data-grey key={i}/>)}</span>
          <small>{column.label}{rest > 0 && <span className="x-yc__m" title={column.compared + ' only compared'}>+{rest}</span>}</small></div>;
      })}</div>
      <div className="x-yc__l">{listed.map(topic => <button type="button" className="chip" key={topic.id} aria-pressed={chosen === topic.id} onClick={() => filter(chosen === topic.id ? undefined : topic.id)}>
        <i style={{ background: tint(topic.face.color, dark) }}/><span className="t">{topic.title}</span></button>)}
        {sorted.length > FEW && <button type="button" className="chip" aria-expanded={all} onClick={() => showAll(!all)}>{all ? 'Fewer' : sorted.length - FEW + ' more'}</button>}</div>
      <p className="x-yc__k"><span><i className="x-dot" data-in/>In Materials</span><span><i className="x-dot"/>Shown to you</span><span><i className="x-dot" data-grey/>Compared only</span></p>
    </section>
    <section className="sm-card">
      <div className="sm-card__h"><h2>From catalogues to you</h2></div>
      <table className="x-fun"><thead><tr><th><span className="vh">Topic</span></th><th>Found</th><th>On topic</th><th>Compared</th><th>Shown</th></tr></thead>
        <tbody>{rows.map(({ topic, numbers }) => <tr key={topic.id} onClick={() => go('explore', { t: topic.id })}>
          <td><button type="button" title={topic.title} aria-label={'Open «' + topic.title + '»'} onClick={event => { event.stopPropagation(); go('explore', { t: topic.id }); }}><Face look={topic.face} size={24}/></button></td>
          {numbers.map((value, i) => <td key={i}><b className="tnum">{value}</b><span className="x-fun__b"><i style={{ width: Math.round(Math.sqrt(value / most) * 100) + '%', background: i === 3 ? tint(topic.face.color, dark) : undefined }}/></span></td>)}
        </tr>)}</tbody></table>
    </section>
  </div>;
}
