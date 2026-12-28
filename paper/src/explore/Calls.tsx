import { useState } from 'react';
import { askHere } from '../chats/beside';
import type { Card, PaperLinks } from '../chats/beside';
import { go, Icon, report } from '../core';
import { Face } from '../shared/face/Face';
import type { Mood } from '../shared/face/looks';
import type { KbCallAnswer, KbExploreCall, KbFunnelRun, KbSearch, KbTopic, KbTopicHandoff, KbTopicPaperRef } from '../types';
import { changeCall, correctNote, goWithNote } from './callData';
import type { Allow } from './consent';
import { running } from './data';
import { paperNames, titleHead } from './names';
import { openPaper } from './panes';
import { brief, enough, progress } from './progress';
import { languageOf, question } from './questions';
import { useFollowedRun } from './SearchCard';
import { Watching } from './Watch';

/** `here`: the searches of the topic when the step stands in its own conversation. There the topic is not named. */
type Props = { call: KbExploreCall; topics: ReadonlyArray<KbTopic>; allow: Allow; here?: ReadonlyArray<KbSearch>
  /** The last step of this kind about the topic. Only this one shows how things stand now. */
  last?: boolean };
/** From this question in a row to one topic it is easier to go there. */
const OFTEN = 3;

function Undo({ call }: { call: KbExploreCall }) {
  const [busy, wait] = useState(false);
  return <button type="button" className="btn ghost sm" data-act="x-undo" disabled={busy}
    onClick={() => { wait(true); void changeCall(call, 'undo').finally(() => wait(false)); }}>Undo</button>;
}
function PaperChip({ paper, topicId }: { paper: KbTopicPaperRef; topicId: string | null }) {
  const name = <span>{titleHead(paper.title)}</span>;
  return topicId ? <button type="button" className="x-name" title={paper.title} onClick={() => openPaper(topicId, paper.work_id)}>{name}</button>
    : <span className="x-name" title={paper.title}>{name}</span>;
}

const read = (answer: KbCallAnswer, part: boolean) => (answer.read ?? [])
  .filter(item => !item.full_text && !!item.part === part).map(item => '«' + item.paper.title + '»').join(', ');
/** The answer of the copy as it gave it: what the papers say, apart from what it concludes. */
function Said({ answer, topicId }: { answer: KbCallAnswer; topicId: string | null }) {
  const abstracts = read(answer, false);
  const partial = read(answer, true);
  return <div className="x-said">
    {!!answer.from_papers.length && <section aria-label="From the papers"><span className="x-lbl">{new Set(answer.from_papers.map(item => item.paper.work_id)).size === 1 ? 'From the paper' : 'From the papers'}</span>
      {answer.from_papers.map(item => <p key={item.text}>{item.text} <PaperChip paper={item.paper} topicId={topicId}/>
        {!item.checked && <small className="x-said__n">SKAZ did not find this passage in the text. Check it in the paper.</small>}</p>)}</section>}
    {answer.conclusion && <section className="x-infer" aria-label="SKAZ’s inference"><span className="x-lbl">SKAZ’s inference</span><p>{answer.conclusion}</p></section>}
    {answer.missing && <p className="x-said__n">Not in the papers: {answer.missing}</p>}
    {partial && <p className="x-said__n">Read only in part, the beginning and the end: {partial}</p>}
    {abstracts && <p className="x-said__n">Read only as an abstract: {abstracts}</p>}
  </div>;
}

function Asked({ call, topics }: Props) {
  const [busy, wait] = useState(false);
  const topic = topics.find(item => item.id === call.topic_id);
  const name = <b>{call.topic_title}</b>;
  const row = call.in_a_row ?? 0;
  const often = row >= OFTEN;
  const words = call.text ?? '';
  return <div className="x-call" data-kind="ask" data-state={call.state}>
    <div className="x-ghost" role={call.state === 'running' ? 'status' : undefined}>{topic && <Face look={topic.face} size={34} mood={call.state === 'running' ? 'search' : 'idle'}/>}
      <span>{call.state === 'running' ? <>A copy of {name} is reading the papers of the topic…</>
        : call.state === 'failed' ? <>The copy of {name} did not answer. The topic didn’t change.</>
          : <>Answered by a copy of {name}. The copy is gone, the topic didn’t change.</>}</span></div>
    {call.answer && <><Said answer={call.answer} topicId={topic ? call.topic_id : null}/>
      {topic && <div className="x-btns">
        {call.saved ? <span className="x-act"><Icon name="check"/>In the dossier<Undo call={call}/></span>
          : <button type="button" className="btn line sm" data-act="x-save" disabled={busy} onClick={() => { wait(true); void changeCall(call, 'save').finally(() => wait(false)); }}><Icon name="bookmark-plus"/>Save to the topic</button>}
        <button type="button" className={'btn sm ' + (often ? 'fill' : 'ghost')} data-act="x-discuss" onClick={() => void goWithNote(call.chat_id, topic.id, question('asked', languageOf(words), words))}>
          {often ? 'Question ' + row + ' in a row · go to the topic' : 'Go to the topic'}</button></div>}</>}
  </div>;
}

function Opened({ call, topics }: Props) {
  const known = topics.find(item => item.id === call.topic_id);
  if (call.go) {return <div className="x-act"><Icon name="arrow-right"/><span>Moved to the topic {known ? <button type="button" className="x-lnk" onClick={() => go('explore', { t: known.id })}>{call.topic_title}</button> : call.topic_title}</span></div>;}
  if (!known) {return <></>;}
  const others = (call.others ?? []).flatMap(id => topics.find(item => item.id === id) ?? []);
  return <div className="x-btns x-btns--way">
    <button type="button" className="btn line sm" data-act="x-discuss" onClick={() => void goWithNote(call.chat_id, known.id, call.text ?? '')}><Face look={known.face} size={20}/>Go to «{known.title}»</button>
    {others.map(topic => <button type="button" className="btn ghost sm" key={topic.id} onClick={() => go('explore', { t: topic.id })}><Face look={topic.face} size={20}/>{topic.title}</button>)}
  </div>;
}

/** A search an agent started. With the main agent it is a card that leads to the topic. In the topic it is one line: the search stands there itself. */
function Started({ call, topics, allow, here }: Props) {
  const run = useFollowedRun(call.state === 'done' && !here ? call.run_id ?? undefined : undefined);
  const topic = topics.find(item => item.id === call.topic_id);
  const next = call.act === 'next';
  const what = !next ? '«' + call.text + '»' : here ? 'more papers' : 'more papers on «' + call.topic_title + '»';
  const corrected = call.act === 'correct' && (here ? here.find(search => search.id === call.run_id) : run);
  // A search that is over has nothing left to change.
  const open = corrected && (running(corrected) || (corrected.state === 'paused' && !enough(corrected)));
  if (call.act === 'correct') {return <div className={'x-act' + (call.state === 'undone' ? ' x-act--off' : '')}><Icon name={call.state === 'undone' ? 'undo-2' : 'pencil'}/>
    <span>Corrected the search{!here && ' in «' + call.topic_title + '»'}: {call.text}{call.state === 'undone' && ' · undone'}</span>{call.can_undo && open && <Undo call={call}/>}</div>;}
  if (call.state === 'waiting') {return <div className="x-act"><Icon name="search"/><span>To search for {what}, SKAZ has to ask the paper catalogues.</span>
    <button type="button" className="btn line sm" data-act="x-allow" onClick={() => void allow('Search for ' + what).then(yes => yes ? changeCall(call, 'run') : undefined).catch(report)}>Allow</button></div>;}
  if (call.state === 'failed') {return <div className="x-act"><Icon name="x"/><span>The search for {what} did not start.</span></div>;}
  if (call.state === 'undone') {return <div className="x-act x-act--off"><Icon name="undo-2"/><span>Search for {what} · undone</span></div>;}
  if (here) {return <div className="x-act" role={call.state === 'running' ? 'status' : undefined}><Icon name="search"/>
    <span>{call.state === 'running' ? 'Starting the search for ' : next ? 'Asked for ' : 'Started a search for '}{what}</span>{call.can_undo && <Undo call={call}/>}</div>;}
  const active = run && running(run);
  const mood: Mood = active ? 'search' : run?.counters.new ? 'happy' : 'idle';
  return <div className="x-call" data-kind="search">
    <div className="x-act"><Icon name={call.new_topic ? 'plus' : 'search'}/><span>{call.new_topic ? <>Created the topic «{call.topic_title}» and gave the task to its specialist</> : next ? <>Asked for {what}</> : <>Gave the task to the specialist of «{call.topic_title}»</>}</span>
      {call.can_undo && <Undo call={call}/>}</div>
    {topic && <div className="x-runc">
      <Face look={topic.face} size={44} mood={mood}/>
      <div className="x-runc__b"><b>{topic.title}</b><small role="status">{run ? told(run) : call.state === 'running' ? 'Starting…' : 'Looking up the search…'}</small>
        {active && <span className="x-runc__p" aria-hidden="true">{progress(run).map(step => <i key={step.id} data-state={step.state}/>)}</span>}</div>
      <button type="button" className={'btn sm ' + (active ? 'ghost' : 'line')} data-act="x-go" onClick={() => go('explore', { t: topic.id })}>{active ? 'Watch' : 'Discuss in the topic'}</button>
    </div>}
  </div>;
}
function told(run: KbFunnelRun) {
  if (running(run)) {
    const now = progress(run).find(step => step.state === 'now');
    const figure = brief(run);
    return (now?.label ?? 'Searching') + (figure ? ' · ' + figure : '');
  }
  if (run.state === 'paused' && !enough(run)) {return 'The search is paused. It goes on in the topic.';}
  if (run.state === 'error') {return 'The search failed. It can be repeated in the topic.';}
  if (run.state === 'cancelled') {return 'The search was stopped.';}
  const { new: fresh, checked, on_topic: fit, undecided } = run.counters;
  if (!checked) {return 'The catalogues found nothing for these words.';}
  if (!fit) {return undecided ? 'None shown: the model could not judge ' + undecided + ' of ' + checked + ' papers' : 'None of ' + checked + ' papers answers the question';}
  return fresh ? fresh + (fresh === 1 ? ' new paper' : ' new papers') + ' of ' + checked + ' looked through' : 'Nothing new among ' + checked + ' papers';
}

const acted: Partial<Record<KbExploreCall['kind'], readonly [string, string]>> = { add: ['check', 'Added'], pin: ['pin', 'Pinned'], unpin: ['pin', 'Unpinned'], archive: ['archive', 'Archived'], restore: ['archive-restore', 'Brought back'] };
function Done({ call, allow }: Props) {
  if (call.kind === 'peek') {return <div className="x-act"><Icon name="eye"/><span>Looked once into your chat with the agent. Access is closed again.</span></div>;}
  const paper = call.paper?.title ?? 'the paper';
  if (call.state === 'waiting') {return <div className="x-act"><Icon name="book-open"/><span>To add «{paper}», SKAZ has to ask the paper catalogues.</span>
    <button type="button" className="btn line sm" data-act="x-allow" onClick={() => void allow('Add «' + paper + '» to Materials').then(yes => yes ? changeCall(call, 'run') : undefined).catch(report)}>Allow</button></div>;}
  const [icon, word] = acted[call.kind] ?? ['check', 'Done'];
  const what = call.kind === 'add' ? '«' + paper + '»' : '«' + call.topic_title + '»';
  if (call.state === 'failed') {return <div className="x-act"><Icon name="x"/><span>{what} · it did not work</span></div>;}
  if (call.state === 'running') {return <div className="x-act" role="status"><Icon name={icon}/><span>Adding {what} to Materials…</span></div>;}
  return <div className={'x-act' + (call.state === 'undone' ? ' x-act--off' : '')}><Icon name={call.state === 'undone' ? 'undo-2' : icon}/>
    <span>{word} {what}{call.kind === 'add' && ' to Materials'}{call.state === 'undone' && ' · undone'}</span>{call.can_undo && <Undo call={call}/>}</div>;
}

/** The agent has begun or stopped watching at the user's word. */
function Watched({ call, topics, allow, last }: Props) {
  const topic = topics.find(item => item.id === call.topic_id);
  const on = call.kind === 'watch';
  const undone = call.state === 'undone';
  return <div className="x-call" data-kind="watch"><div className={'x-act' + (undone ? ' x-act--off' : '')}><Icon name={undone ? 'undo-2' : on ? 'bell-ring' : 'bell'}/>
    <span>{on ? 'Watching' : 'Stopped watching'} «{call.topic_title}»{on && ' for new papers'}{undone && ' · undone'}</span>{call.can_undo && <Undo call={call}/>}</div>
    {last && on && !undone && topic?.watch && <div className="x-offer"><Watching topic={topic} allow={allow}/></div>}</div>;
}

/** What the user decided about many papers at once. */
function Sorted({ call }: Props) {
  if (!call.sorted) {return <></>;}
  const { to_keep: chosen, kept, failed, removed } = call.sorted;
  if (call.state === 'running') {return <div className="x-act" role="status"><Icon name="list-checks"/><span>Adding papers to Materials: {kept + failed} of {chosen}…</span></div>;}
  const missed = chosen - kept;
  const did = [kept && kept + ' to Materials', removed && removed + ' removed from the topic'].filter(Boolean).join(', ');
  return <div className={'x-act' + (call.state === 'undone' ? ' x-act--off' : '')}><Icon name={call.state === 'undone' ? 'undo-2' : 'list-checks'}/>
    <span>{did ? 'Sorted: ' + did : 'Nothing was added'}{missed > 0 && '. ' + missed + ' could not be added and still ' + (missed === 1 ? 'waits' : 'wait')}{call.state === 'undone' ? ' · undone' : removed > 0 && '. The dossier keeps a trace.'}</span>
    {call.can_undo && <Undo call={call}/>}</div>;
}

const views: Partial<Record<KbExploreCall['kind'], typeof Done>> = { ask: Asked, open: Opened, search: Started, watch: Watched, unwatch: Watched, sort: Sorted };
const watching = (call: KbExploreCall) => call.kind === 'watch' || call.kind === 'unwatch';
/** The steps of an agent, each under the message it was done for and above the agent's own words. */
export function callCards(calls: ReadonlyArray<KbExploreCall> | undefined, topics: ReadonlyArray<KbTopic>, allow: Allow, here?: ReadonlyArray<KbSearch>): Array<Card> {
  const latest = new Map((calls ?? []).filter(watching).map(call => [call.topic_id, call.id]));
  return (calls ?? []).filter(call => call.kind !== 'open' || call.text).map(call => {
    const View = views[call.kind] ?? Done;
    // Sorting is the user's own step. It answers no message.
    return { key: call.id, at: Date.parse(call.created_at), inside: call.kind !== 'sort', node: <View call={call} topics={topics} allow={allow} here={here} last={latest.get(call.topic_id) === call.id}/> };
  });
}

/** Papers the copies spoke about. The agent names them in its own words too, and there they open the same way. */
export function namedPapers(calls: ReadonlyArray<KbExploreCall> | undefined): PaperLinks {
  const topicOf = new Map<string, string>();
  const papers = (calls ?? []).flatMap(({ topic_id: topicId, answer }) => topicId && answer ? (answer.read ?? []).flatMap(({ paper }) => {
    if (topicOf.has(paper.work_id)) {return [];}
    topicOf.set(paper.work_id, topicId);
    return [{ work: { id: paper.work_id, title: paper.title } }];
  }) : []);
  return { names: paperNames(papers), open: id => { const topicId = topicOf.get(id); if (topicId) {openPaper(topicId, id);} } };
}

/** A message the main agent wrote for the specialist. It is not the user's words, so it does not look like them. */
export function HandNote({ topicId, note, text }: { topicId: string; note: KbTopicHandoff; text: string }) {
  const [draft, edit] = useState<string>();
  const [busy, wait] = useState(false);
  async function save() {
    const next = draft?.trim();
    if (!next || next === text) {edit(undefined); return;}
    wait(true);
    try {
      await correctNote(topicId, note, next);
      edit(undefined);
      askHere(next);
    } catch (error) { report(error); }
    finally { wait(false); }
  }
  return <div className="x-note" data-act="x-note"><Icon name="message-square-quote"/><div>
    <span className="x-lbl">From the agent</span>
    {draft === undefined ? <p>{text}</p> : <form onSubmit={event => { event.preventDefault(); void save(); }}>
      <textarea value={draft} maxLength={600} rows={2} aria-label="Note for the specialist" autoFocus onChange={event => edit(event.target.value)}
        onKeyDown={event => { if (event.key === 'Escape') {event.stopPropagation(); edit(undefined);} else if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {event.preventDefault(); void save();} }}/>
      <div className="x-btns"><button type="submit" className="btn fill sm" disabled={busy || !draft.trim()}>Save</button><button type="button" className="btn ghost sm" onClick={() => edit(undefined)}>Cancel</button></div></form>}
  </div>
  {draft === undefined && note.texts.at(-1) === text && <button type="button" className="ib sm" aria-label="Correct the note" data-tip="Correct the note" onClick={() => edit(text)}><Icon name="pencil"/></button>}</div>;
}
