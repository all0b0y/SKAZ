import { useState } from 'react';
import { Icon, report, toast } from '../core';
import type { KbFinding, KbTopicNote, KbTopicPage } from '../types';
import { Decision, isAdded, isAside } from './decide';
import type { Decide } from './decide';
import { titleHead } from './names';
import { addNote, changeNote, changeTopic, removeNote, restoreNote } from './topics';

const sections = [
  ['known', 'What we know', 'Nothing is settled yet.'],
  ['saved', 'Saved', ''],
  ['unclear', 'Still unclear', 'No open questions.'],
] as const satisfies ReadonlyArray<readonly [KbTopicNote['kind'], string, string]>;

/** A line that turns into a field and saves itself when the user leaves it. */
function Field({ value, label, save, limit }: { value: string; label: string; save: (text: string) => Promise<void>; limit: number }) {
  const [text, edit] = useState(value);
  const [busy, wait] = useState(false);
  async function done() {
    const next = text.trim();
    if (busy || next === value) {return;}
    if (!next) {edit(value); return;}
    wait(true);
    try { await save(next); }
    catch (error) { report(error); }
    finally { wait(false); }
  }
  return <textarea className="x-edit" rows={1} aria-label={label} maxLength={limit} value={text} disabled={busy} onChange={event => edit(event.currentTarget.value)}
    onBlur={() => void done()} onKeyDown={event => {
      if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {event.preventDefault(); event.currentTarget.blur();}
      if (event.key === 'Escape') {event.preventDefault(); edit(value);}
    }}/>;
}

function Line({ topicId, note, editing, open }: { topicId: string; note: KbTopicNote; editing: boolean; open: (workId: string) => void }) {
  if (editing) {
    return <li className="x-says__e"><Field key={note.id} value={note.text} label="Line of the dossier" limit={1200} save={async text => {
      await changeNote(topicId, note, text);
      toast('Line changed', 'ok', { label: 'Undo', onClick: () => restoreNote(topicId, note.id) });
    }}/><button type="button" className="ib sm" aria-label={'Remove «' + note.text + '»'} data-tip="Remove" onClick={() => void removeNote(topicId, note).catch(report)}><Icon name="trash-2"/></button></li>;
  }
  const named = (papers: KbTopicNote['papers']) => papers.map(paper => <button type="button" className="x-name" key={paper.work_id} title={paper.title}
    onClick={() => open(paper.work_id)}><span>{titleHead(paper.title)}</span></button>);
  return <li><span>{note.text}</span>{named(note.papers)}
    {!!note.also?.length && <details className="x-also"><summary>{note.also.length} more about the same</summary>{named(note.also)}</details>}</li>;
}

function NewLine({ topicId, kind }: { topicId: string; kind: KbTopicNote['kind'] }) {
  const [text, edit] = useState('');
  const [busy, wait] = useState(false);
  return <form className="x-says__e" onSubmit={event => {
    event.preventDefault();
    if (!text.trim() || busy) {return;}
    wait(true);
    void addNote(topicId, { kind, text: text.trim() }).then(() => edit(''), report).finally(() => wait(false));
  }}><input className="x-edit" placeholder="Add a line" aria-label="Add a line" maxLength={1200} value={text} disabled={busy} onChange={event => edit(event.currentTarget.value)}/>
    <button type="submit" className="ib sm" aria-label="Add the line" disabled={busy || !text.trim()}><Icon name="plus"/></button></form>;
}

type Props = { page: KbTopicPage; papers: ReadonlyArray<KbFinding>; decide: Decide; open: (workId: string) => void; close: () => void };
/** What the topic holds without its conversation. The specialist keeps it, and the user can correct every line. */
export function DossierPane({ page, papers, decide, open, close }: Props) {
  const { topic, notes, searches } = page;
  const [editing, edit] = useState(false);
  const kept = papers.filter(item => !isAside(item));
  const aside = papers.filter(isAside);
  const sum = (count: (search: KbTopicPage['searches'][number]) => number) => searches.reduce((all, search) => all + count(search), 0);
  return <>
    <header className="tp-h"><span className="x-lbl">Dossier</span><span className="sp"/>
      <button type="button" className={'btn sm ' + (editing ? 'fill' : 'line')} aria-pressed={editing} onClick={() => edit(!editing)}>{editing ? 'Done' : 'Edit'}</button>
      <button type="button" className="ib sm" aria-label="Close the dossier" data-tip="Close" data-tip-pos="below" onClick={close}><Icon name="x"/></button></header>
    <div className="tp-scroll" tabIndex={-1}>
      {editing ? <Field value={topic.ask} label="What this topic is about" limit={1000} save={async ask => { await changeTopic(topic.id, { ask }); }}/> : <h2>{topic.ask || topic.title}</h2>}
      <p className="t-meta">Kept by the specialist of this topic. You can correct any line.</p>
      {sections.map(([kind, label, empty]) => {
        const lines = notes.filter(note => note.kind === kind);
        if (!lines.length && !editing && !empty) {return null;}
        return <section key={kind} aria-label={label}><h3>{label}</h3>
          {lines.length ? <ul className="x-says" data-open={kind === 'unclear' || undefined}>{lines.map(note => <Line key={note.id} topicId={topic.id} note={note} editing={editing} open={open}/>)}</ul>
            : !editing && <p className="t-meta">{empty}</p>}
          {editing && <NewLine topicId={topic.id} kind={kind}/>}
        </section>;
      })}
      <h3>Papers <small>{kept.length}</small></h3>
      <ul className="x-rows">{kept.map(item => <li key={item.work.id}><button type="button" onClick={() => open(item.work.id)}>
        <Icon name={isAdded(item) ? 'check' : 'file-text'}/><span className="t">{item.work.title}</span><span className="n">{item.work.publication.year ?? ''}</span></button></li>)}</ul>
      {!!aside.length && <details className="x-aside"><summary><Icon name="chevron-down"/>Set aside <small>{aside.length}</small></summary>
        <ul className="x-rows">{aside.map(item => <li key={item.work.id}><button type="button" onClick={() => open(item.work.id)}><Icon name="minus"/><span className="t">{item.work.title}</span></button>
          <Decision item={item} decide={decide}/></li>)}</ul></details>}
      <h3>Searches <small>{searches.length}</small></h3>
      <p className="t-meta">{sum(s => s.found)} found · {sum(s => s.fit)} on topic · {sum(s => s.new)} new to you</p>
    </div>
  </>;
}
