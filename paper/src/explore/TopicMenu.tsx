import { useState } from 'react';
import { Dialog, go, Icon, Popover, RenameBar, report, toast } from '../core';
import { AnimalLoader } from '../shared/AnimalLoader';
import { Face } from '../shared/face/Face';
import { chooseFace } from '../shared/face/looks';
import type { KbTopic } from '../types';
import type { Allow } from './consent';
import { openBeside } from './panes';
import { archiveTopic, changeTopic, deleteTopic, mergeTopic, sortTopics } from './topics';
import { stopWatching, watched, watchTopic } from './Watch';

export type MenuAt = { topic: KbTopic; anchor: HTMLElement };
type Step = 'rename' | 'merge' | 'delete';

/** Everything that can be done with a topic. What cannot be taken back is asked about first. */
export function TopicMenu({ at, topics, current, allow, close }: { at: MenuAt; topics: ReadonlyArray<KbTopic>; current: boolean; allow: Allow; close: () => void }) {
  const { topic, anchor } = at;
  const [step, show] = useState<Step>();
  const leave = () => { if (current) {go('explore');} };
  if (step === 'rename') {
    return <RenameBar title="Rename topic" value={topic.title} maxLength={120} onClose={close} onSave={async title => { await changeTopic(topic.id, { title }); }}/>;
  }
  if (step === 'merge') {return <Merge topic={topic} others={sortTopics(topics).filter(row => row.id !== topic.id)} current={current} close={close}/>;}
  if (step === 'delete') {return <Remove topic={topic} leave={leave} close={close}/>;}
  const act = (work: () => Promise<KbTopic | void>) => { close(); void work().catch(report); };
  return <Popover anchor={anchor} onClose={close} align="end" role="menu" label="Topic actions">
    {!topic.archived && <button type="button" className="mi" role="menuitem" onClick={() => act(() => changeTopic(topic.id, { pinned: !topic.pinned }))}>
      <Icon name="pin"/><span className="t">{topic.pinned ? 'Unpin' : 'Pin'}</span></button>}
    <button type="button" className="mi" role="menuitem" onClick={() => show('rename')}><Icon name="pencil"/><span className="t">Rename</span></button>
    <button type="button" className="mi" role="menuitem" onClick={() => { close(); chooseFace(topic.id); }}><Icon name="sparkles"/><span className="t">Character</span></button>
    {!topic.archived && <button type="button" className="mi" role="menuitem" onClick={() => { close(); void (watched(topic) ? stopWatching(topic) : watchTopic(topic, allow)); }}>
      <Icon name={watched(topic) ? 'bell' : 'bell-ring'}/><span className="t">{watched(topic) ? 'Stop watching' : 'Watch for new papers'}</span></button>}
    {topic.counts.new + topic.counts.seen > 0 && <button type="button" className="mi" role="menuitem" onClick={() => { close(); openBeside(topic.id, { kind: 'sort' }); }}><Icon name="list-checks"/><span className="t">Sort papers</span></button>}
    {!topic.archived && topics.length > 1 && <button type="button" className="mi" role="menuitem" onClick={() => show('merge')}><Icon name="layers"/><span className="t">Merge into another topic</span></button>}
    <div className="hr"/>
    <button type="button" className="mi" role="menuitem" onClick={() => act(() => archiveTopic(topic, leave))}>
      <Icon name={topic.archived ? 'archive-restore' : 'archive'}/><span className="t">{topic.archived ? 'Restore' : 'Archive'}</span></button>
    <button type="button" className="mi danger" role="menuitem" onClick={() => show('delete')}><Icon name="trash-2"/><span className="t">Delete</span></button>
  </Popover>;
}

function Merge({ topic, others, current, close }: { topic: KbTopic; others: ReadonlyArray<KbTopic>; current: boolean; close: () => void }) {
  const [into, pick] = useState<string>();
  const [busy, wait] = useState(false);
  async function merge() {
    if (!into || busy) {return;}
    wait(true);
    try {
      const target = await mergeTopic(topic.id, into);
      close();
      toast('«' + topic.title + '» is now part of «' + target.title + '»', 'ok');
      if (current) {go('explore', { t: target.id });}
    } catch (error) { report(error); wait(false); }
  }
  return <Dialog title={'Merge «' + topic.title + '»'} onClose={() => { if (!busy) {close();} }}>
    <p>Its searches, papers and dossier move into the topic you choose. This can’t be undone.</p>
    <div className="x-pick" role="radiogroup" aria-label="Topic to merge into">{others.map(row => <button type="button" key={row.id} role="radio" aria-checked={into === row.id} disabled={busy} onClick={() => pick(row.id)}>
      <Face look={row.face} size={26}/><span className="t">{row.title}</span>{into === row.id && <Icon name="check"/>}</button>)}</div>
    <div className="dialog__foot"><button type="button" className="btn ghost" disabled={busy} onClick={close}>Cancel</button>
      <button type="button" className="btn fill" disabled={busy || !into} onClick={() => void merge()}>{busy && <AnimalLoader size="icon"/>}Merge</button></div>
  </Dialog>;
}

function Remove({ topic, leave, close }: { topic: KbTopic; leave: () => void; close: () => void }) {
  const [busy, wait] = useState(false);
  async function remove() {
    if (busy) {return;}
    wait(true);
    try {
      await deleteTopic(topic.id);
      close();
      leave();
      toast('«' + topic.title + '» is deleted', 'info');
    } catch (error) { report(error); wait(false); }
  }
  return <Dialog title={'Delete «' + topic.title + '»?'} onClose={() => { if (!busy) {close();} }}>
    <p>The conversation, the searches and the dossier are deleted for good. Papers you added stay in Materials.</p>
    <div className="dialog__foot"><button type="button" className="btn ghost" disabled={busy} onClick={close}>Cancel</button>
      <button type="button" className="btn danger" disabled={busy} onClick={() => void remove()}>{busy && <AnimalLoader size="icon"/>}Delete topic</button></div>
  </Dialog>;
}
