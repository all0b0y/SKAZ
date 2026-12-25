import { useState } from 'react';
import { ReadyCanvas } from '../chats/canvas';
import { formatDate, Icon, report, toast } from '../core';
import type { KbAsidePaper, KbFinding, KbTopicNight, KbTopicNote, KbTopicPage } from '../types';
import { isAdded, isAside } from './decide';
import { titleHead } from './names';
import { addNote, changeNote, changeTopic, removeNote, restoreNote, returnPaper, undoNight } from './topics';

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

function Edited({ topicId, note, label }: { topicId: string; note: KbTopicNote; label: string }) {
  return <><Field key={note.id} value={note.text} label={label} limit={1200} save={async text => {
    await changeNote(topicId, note, text);
    toast('Line changed', 'ok', { label: 'Undo', onClick: () => restoreNote(topicId, note.id) });
  }}/><button type="button" className="ib sm" aria-label={'Remove «' + note.text + '»'} data-tip="Remove" onClick={() => void removeNote(topicId, note).catch(report)}><Icon name="trash-2"/></button></>;
}

function Line({ topicId, note, editing, open }: { topicId: string; note: KbTopicNote; editing: boolean; open: (workId: string) => void }) {
  if (editing) {return <li className="x-says__e"><Edited topicId={topicId} note={note} label="Line of the dossier"/></li>;}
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

const pageName = (url: string) => {
  const arxiv = /arxiv\.org\/abs\/(.+)$/.exec(url)?.[1];
  return arxiv ? 'arXiv ' + arxiv : 'Page of the paper';
};
/** What is left of a paper that was set aside: enough to know it again. */
function Trace({ topicId, paper }: { topicId: string; paper: KbAsidePaper }) {
  const [busy, wait] = useState(false);
  return <li data-work={paper.work_id}><div><b>{paper.title}</b> <span className="mut">{[paper.author, paper.year].filter(Boolean).join(', ')}</span>
    {paper.url && <> · <button type="button" className="x-lnk" onClick={() => window.open(paper.url ?? '', '_blank', 'noopener,noreferrer')}>{pageName(paper.url)}</button></>}
    {paper.gist && <small>{paper.gist}</small>}<small>{paper.reason ? 'Why: ' + paper.reason : 'You set it aside.'}</small></div>
    <button type="button" className="btn ghost sm" data-act="x-return" disabled={busy} onClick={() => { wait(true); void returnPaper(topicId, paper).catch(report).finally(() => wait(false)); }}>Bring back</button></li>;
}

const plural = (n: number, one: string) => n + ' ' + one + (n === 1 ? '' : 's');
function since(at: string) {
  const day = new Date(at), before = new Date();
  if (day.toDateString() === before.toDateString()) {return 'today';}
  before.setDate(before.getDate() - 1);
  return day.toDateString() === before.toDateString() ? 'yesterday' : 'on ' + formatDate(day, { month: 'short', day: 'numeric' });
}
/** What SKAZ tidied here while the user was away. It never writes a line anew, so what went is all there is to show. */
function Tidied({ topicId, night }: { topicId: string; night: KbTopicNight }) {
  const [busy, wait] = useState(false);
  const count = (did: KbTopicNight['changes'][number]['did']) => night.changes.filter(change => change.did === did).length;
  const merged = count('merged'), answered = count('answered');
  return <div className="x-tidy"><details><summary><Icon name="moon"/><span>Tidied {since(night.at)}: {[merged && plural(merged, 'repeat') + ' merged',
    answered && plural(answered, 'question') + ' answered'].filter(Boolean).join(', ')}</span><Icon name="chevron-down"/></summary>
    <ul>{night.changes.map((change, index) => <li key={index}>{change.text}<small>{change.did === 'merged' ? 'Says the same as' : 'Answered by'} «{change.by}»</small></li>)}</ul></details>
    <button type="button" className="x-lnk" aria-label="Undo the tidying" disabled={busy} onClick={() => { wait(true); void undoNight(topicId, night.id).catch(report).finally(() => wait(false)); }}>Undo</button></div>;
}

type Props = { page: KbTopicPage; papers: ReadonlyArray<KbFinding>; open: (workId: string) => void; close: () => void };
/** What the topic holds without its conversation. The specialist keeps it, and the user can correct every line. */
export function DossierPane({ page, papers, open, close }: Props) {
  const { topic, notes, searches } = page;
  const [editing, edit] = useState(false);
  const kept = papers.filter(item => !isAside(item));
  const { aside = [] } = page;
  const drawings = notes.filter(note => note.canvas);
  const sum = (count: (search: KbTopicPage['searches'][number]) => number) => searches.reduce((all, search) => all + count(search), 0);
  return <>
    <header className="tp-h"><span className="x-lbl">Dossier</span><span className="sp"/>
      <button type="button" className={'btn sm ' + (editing ? 'fill' : 'line')} aria-pressed={editing} onClick={() => edit(!editing)}>{editing ? 'Done' : 'Edit'}</button>
      <button type="button" className="ib sm" aria-label="Close the dossier" data-tip="Close" data-tip-pos="below" onClick={close}><Icon name="x"/></button></header>
    <div className="tp-scroll" tabIndex={-1}>
      {editing ? <Field value={topic.ask} label="What this topic is about" limit={1000} save={async ask => { await changeTopic(topic.id, { ask }); }}/> : <h2>{topic.ask || topic.title}</h2>}
      <p className="t-meta">Kept by the specialist of this topic. You can correct any line.</p>
      {page.nights?.map(night => <Tidied key={night.id} topicId={topic.id} night={night}/>)}
      {sections.map(([kind, label, empty]) => {
        const lines = notes.filter(note => note.kind === kind && !note.canvas);
        if (!lines.length && !editing && !empty) {return null;}
        return <section key={kind} aria-label={label}><h3>{label}</h3>
          {lines.length ? <ul className="x-says" data-open={kind === 'unclear' || undefined}>{lines.map(note => <Line key={note.id} topicId={topic.id} note={note} editing={editing} open={open}/>)}</ul>
            : !editing && <p className="t-meta">{empty}</p>}
          {editing && <NewLine topicId={topic.id} kind={kind}/>}
        </section>;
      })}
      {!!drawings.length && <section aria-label="Kept explanations"><h3>Kept explanations</h3>
        {drawings.map(note => note.canvas && <figure className="x-kept" key={note.id}>{editing ? <div className="x-says__e"><Edited topicId={topic.id} note={note} label="Name of the explanation"/></div> : <figcaption>{note.text}</figcaption>}
          <ReadyCanvas block={note.canvas}/></figure>)}</section>}
      <h3>Papers <small>{kept.length}</small></h3>
      <ul className="x-rows">{kept.map(item => <li key={item.work.id}><button type="button" onClick={() => open(item.work.id)}>
        <Icon name={isAdded(item) ? 'check' : 'file-text'}/><span className="t">{item.work.title}</span><span className="n">{item.work.publication.year ?? ''}</span></button></li>)}</ul>
      {!!aside.length && <details className="x-aside"><summary><Icon name="chevron-down"/>Set aside <small>{aside.length}</small></summary>
        <p className="t-meta">They are not offered again, not even as another version.</p>
        <ul className="x-trace">{aside.map(paper => <Trace key={paper.work_id} topicId={topic.id} paper={paper}/>)}</ul></details>}
      <h3>Searches <small>{searches.length}</small></h3>
      <p className="t-meta">{sum(s => s.found)} found · {sum(s => s.fit)} on topic · {sum(s => s.new)} new to you</p>
    </div>
  </>;
}
