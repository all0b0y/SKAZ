import { useState } from 'react';
import { go, Icon } from '../core';
import { Face, FaceSpot } from '../shared/face/Face';
import type { KbTopic } from '../types';
import type { MenuAt } from './TopicMenu';
import { daysSince, lastTouched, splitTopics } from './topics';

function ago(topic: KbTopic) {
  const days = daysSince(lastTouched(topic));
  return days < 1 ? 'today' : days < 7 ? days + 'd' : days < 60 ? Math.floor(days / 7) + 'w' : Math.floor(days / 30) + 'mo';
}
function note(topic: KbTopic) {
  if (topic.state === 'searching') {return <span className="n">Searching</span>;}
  if (topic.state === 'paused') {return <span className="n">Paused</span>;}
  if (topic.counts.new) {return <span className="due" title={topic.counts.new + ' new'}>{topic.counts.new}</span>;}
  return <span className="n">{topic.pinned ? <Icon name="pin"/> : ago(topic)}</span>;
}

type Props = {
  topics: ReadonlyArray<KbTopic> | undefined; archived: ReadonlyArray<KbTopic>; current?: string;
  glad: ReadonlySet<string>; menu: (at: MenuAt) => void;
};
export function TopicList({ topics, archived, current, glad, menu }: Props) {
  const [query, find] = useState('');
  const words = query.trim().toLowerCase();
  const matches = (topic: KbTopic) => [topic.title, ...topic.past_titles].some(title => title.toLowerCase().includes(words));
  const [fresh, keep] = useState<ReadonlySet<string>>(() => new Set());
  const news = topics?.filter(topic => topic.counts.new && !fresh.has(topic.id)) ?? [];
  if (news.length) {keep(new Set([...fresh, ...news.map(topic => topic.id)]));}
  const { open, quiet } = splitTopics(topics ?? [], fresh);
  const row = (topic: KbTopic) => <div className="fc-own" key={topic.id} onContextMenu={event => { event.preventDefault(); menu({ topic, anchor: event.currentTarget }); }}>
    <button type="button" className="sd-row x-tr" data-topic={topic.id} aria-current={current === topic.id || undefined} onClick={() => go('explore', { t: topic.id })}>
    <Face look={topic.face} size={24} mood={topic.state === 'searching' ? 'search' : glad.has(topic.id) ? 'happy' : topic.archived ? 'sleep' : 'idle'} live={topic.state === 'searching'}/>
    <span className="t">{topic.title}</span>{note(topic)}</button>
    <FaceSpot topicId={topic.id} name={topic.title}/></div>;
  const found = words ? [...open, ...quiet].filter(matches) : open;
  const old = archived.filter(topic => !words || matches(topic));
  return <>
    {(topics?.length ?? 0) > 6 && <label className="field sd-search"><Icon name="search"/>
      <input type="search" placeholder="Find a topic" aria-label="Find a topic" maxLength={120} value={query} onChange={event => find(event.currentTarget.value)}/></label>}
    <div className="sd-group">Topics</div>
    {found.map(row)}
    {topics && !found.length && <div className="sd-foot">{words ? 'No topic by that name.' : 'A topic appears here with the first search. It keeps its papers, its dossier and its own specialist.'}</div>}
    {!words && !!quiet.length && <details className="x-fold"><summary className="sd-group">Quiet for weeks<span className="n">{quiet.length}</span></summary>{quiet.map(row)}</details>}
    {!!old.length && <details className="x-fold" open={!!words || old.some(topic => topic.id === current)}><summary className="sd-group">Archived<span className="n">{old.length}</span></summary>{old.map(row)}</details>}
  </>;
}
