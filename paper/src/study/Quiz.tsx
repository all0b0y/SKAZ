import { lazy, Suspense, useCallback, useEffect, useRef, useState } from 'react';
import { Icon, get, go, report, send } from '../core';
import { AnimalLoader } from '../shared/AnimalLoader';
import type { KbStudyAnswerIn, KbStudyPart, KbStudyQuestion, KbStudyResult } from '../types';
import { citeName, useReviewMode, useSessionKeys } from './Review';
import NewDeck from './NewDeck';
import { RETAKE_DAYS } from './retake';
import { MarkUnclear } from './Unclear';
import { chatFor, keepChat } from './besideTest';
import type { ChatState } from './TestChat';

import { KEY, LABEL as labels, word as summary } from './reference';

const TestChat = lazy(() => import('./TestChat'));

function verdict(q: KbStudyQuestion) {
  const r = q.response;
  if (!r?.checked) {return 'skipped';}
  if (r.status === 'almost' || r.score === .5) {return 'partly';}
  if (r.status === 'got' || r.score === 1) {return 'right';}
  return 'wrong';
}

function Results({block, fresh, jump, ask, close}: {
  block: KbStudyPart; fresh:boolean; jump: (i: number) => void; ask: (prompt: string) => void; close: () => void;
}) {
  const [creating, setCreating] = useState(false);
  if (!block.result) {return null;}
  const {correct, total, partly, mistakes} = block.result;
  const misses = block.questions.filter(q => verdict(q) !== 'right');
  return <div className="tst-res">
    <div className="tst-res__n"><b className="tnum">{correct}</b><span>of {total}</span></div>
    <div className="tst-res__dots" aria-hidden="true">{block.questions.map(q => <i key={q.id} data-v={verdict(q)}/>)}</div>
    <p className="tst-res__p">{partly ? (partly === 1 ? 'One open answer is' : partly + ' open answers are') + ' almost there, in the agent’s opinion. ' : ''}
      {fresh ? 'Retake in ' + RETAKE_DAYS + ' days' : 'Retake the test'} to see what stayed.</p>
    <ol className="tst-sum">{block.questions.map((q, i) =>
      <li key={q.id} data-v={verdict(q)}><i aria-hidden="true"/><button type="button" onClick={() => jump(i)}><span className="t">{q.question}</span><span className="m">{summary[verdict(q)]}</span></button></li>)}</ol>
    <div className="tst-res__acts">
      <button type="button" className="btn fill lg" data-act="tst-close" onClick={close}>Done</button>
      <button type="button" className="btn line lg" data-act="tst-cards" disabled={!mistakes} onClick={() => setCreating(true)}>Make cards from the misses</button>
      <button type="button" className="btn ghost lg" data-act="tst-ask" disabled={!misses.length} onClick={() => ask('Разбери мои ошибки в тесте «' + block.title + '».')}>Ask about the misses</button>
    </div>
    {creating && <NewDeck misses={{id:block.id, title:block.title}} onClose={() => setCreating(false)}/>}
  </div>;
}

function Evidence({q}: {q: KbStudyQuestion}) {
  const response = q.response;
  if (!response?.checked) {return null;}
  const cite = q.citations[0];
  return <>
    {q.type === 'short' && <p className="tst-said" data-v={verdict(q)}>{verdict(q) === 'right' ? 'Right.' : 'The source says «' + q.answers.join(', ') + '».'}</p>}
    {q.type === 'open' && <p className="tst-said" data-v={verdict(q)}>
      {summary[verdict(q)]}, in the agent’s opinion. {[response.review?.comment || response.comment || response.verdict, response.missing].filter(Boolean).join(' ')}
    </p>}
    {cite && <div className="tst-src"><span className="tst-src__k">From the source</span>
      {cite.quote && <blockquote>{cite.quote}</blockquote>}
      <button type="button" className="tst-cite" disabled={!cite.available} onClick={() => go('materials', {m: cite.material_id, seg: cite.seg, t: cite.start_ms ?? undefined})}>{citeName(cite)}</button>
    </div>}
  </>;
}

function currentQuestion(block:KbStudyPart,index:number) {
  const question = block.questions[index];
  if (!question) {throw new Error('Question unavailable.');}
  return question;
}

type Drafts = Record<string, KbStudyAnswerIn>;
type Props = {initial: KbStudyPart; chat?: string; close: () => void; onResult: (score: KbStudyResult) => void};

export default function Quiz({initial, chat:startedFrom, close, onResult}: Props) {
  useReviewMode();
  const [block, set] = useState(initial);
  const [index, setIndex] = useState(Math.max(0, Math.min(initial.position, initial.total - 1)));
  const [drafts, edit] = useState<Drafts>({});
  const [saving, save] = useState(false);
  const [finished, finish] = useState(false);
  const [pollError, setPollError] = useState(false);
  // The chat stands to the right of the test. Opened from a chat, the test starts beside it.
  const [chat, showChat] = useState<ChatState | undefined>(() => startedFrom ? {id:startedFrom, kept:true, focus:false} : undefined);
  const openChat = useCallback((id?: string) => {
    if (id) {keepChat(initial, id);}
    showChat({id, kept:false, focus:true});
  }, [initial]);
  const promptUsed = useCallback(() => showChat(old => old?.prompt ? {...old, prompt:undefined} : old), []);
  const closeChat = useCallback(() => showChat(undefined), []);
  const askBeside = (prompt?: string) => {
    // An open chat takes the words itself, so a draft in it is not lost.
    if (chat && prompt) {window.dispatchEvent(new CustomEvent('paper:prompt', {detail:{text:prompt}}));}
    else {showChat({id:chatFor(initial), kept:true, focus:true, prompt});}
  };
  const panel = useRef<HTMLDivElement>(null);
  const q = currentQuestion(block,index);
  const draft = drafts[q.id];
  const text = draft?.text ?? q.response?.text ?? '';
  const choices = draft?.choices ?? q.response?.choices ?? [];
  const checked = !!q.response?.checked;
  const checking = block.questions.some(item => item.response?.checking);
  const busy = saving || checking;
  const canCheck = q.type === 'choice' || q.type === 'multi' ? choices.length > 0 : !!text.trim();
  const last = index === block.questions.length - 1;
  const path = '/kb/study/' + block.id;
  const locked = useRef(false);
  const progress = useRef<HTMLDivElement>(null);
  useEffect(() => {
    panel.current?.scrollTo(0, 0);
    panel.current?.querySelector<HTMLElement>('.tst-in:enabled')?.focus();
    progress.current?.querySelector<HTMLElement>('[aria-current=step]')?.scrollIntoView?.({block:'nearest', inline:'nearest'});
  }, [index, finished]);
  // The backend returns an open answer immediately, then posts its judgement asynchronously.
  useEffect(() => {
    if (!checking || pollError) {return;}
    let cancelled = false;
    const id = setTimeout(() => {
      void get<KbStudyPart>(path).then(value => {
        if (!cancelled) {set(value);}
      }, (error:unknown) => {
        if (!cancelled) { setPollError(true); report(error); }
      });
    }, 1200);
    return () => { cancelled = true; clearTimeout(id); };
  }, [block, checking, pollError, path]);

  function jump(i: number) {
    if (busy || i < 0 || i >= block.questions.length) {return;}
    setIndex(i);
    finish(false);
  }
  function pick(id: string) {
    if (checked || busy || block.result) {return;}
    const next = q.type === 'choice' ? [id] : choices.includes(id) ? choices.filter(it => it !== id) : [...choices, id];
    edit({...drafts, [q.id]: {item_id:q.id, choices:next}});
  }
  async function submit(skip: boolean) {
    if (locked.current || busy || finished) {return;}
    const advance = checked || skip || !!block.result;
    if (advance && !last && !block.result) { jump(index + 1); return; }
    if (!advance && !canCheck) {return;}
    if (block.result) { finish(true); return; }
    locked.current = true;
    save(true);
    try {
      const action = advance ? '/finish' : q.type === 'open' ? '/check-open' : '/answer';
      const next = await send<KbStudyPart>('POST', path + action, advance ? undefined :
        {item_id: q.id, ...(choices.length ? { choices } : { text })});
      set(next);
      if (next.result) { onResult(next.result); finish(true); }
    } catch (error) { report(error); }
    finally { locked.current = false; save(false); }
  }
  useSessionKeys(e => {
    // Letters typed to the agent are not answers.
    if (document.activeElement?.closest('.tst-chat')) {return;}
    if (e.key === 'Escape') { e.preventDefault(); close(); return; }
    if (finished || busy) {return;}
    if (e.key === 'Enter' && document.activeElement?.closest('button:not(.tst-op)')) {return;}
    if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); void submit(false); return; }
    if (document.activeElement?.closest('input, textarea')) {return;}
    if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
      e.preventDefault(); jump(index + (e.key === 'ArrowLeft' ? -1 : 1)); return;
    }
    const selected = /^[a-l]$/i.test(e.key) ? e.key.toUpperCase().charCodeAt(0) - 65 : Number(e.key) - 1;
    const option = q.options[selected];
    if (option) { e.preventDefault(); pick(option.id); }
  });
  const immutable = checked || !!block.result;
  const field = {
    className:'tst-in', 'data-role':'tst-in', value:text, disabled:immutable || busy, 'aria-label':'Your answer',
    onChange: (e: React.ChangeEvent<HTMLInputElement | HTMLTextAreaElement>) => edit({...drafts, [q.id]: {item_id:q.id, text:e.target.value}}),
  };
  const results = finished && !!block.result;
  return <section className="rvw tst" data-chat={chat ? '' : undefined} tabIndex={-1} role="dialog" aria-modal="true" aria-label={'Test · ' + block.title}>
    <div className="rvw-top tst-top">
      <div className="tst-prog" role="group" aria-label="Questions" ref={progress}>
        {block.questions.map((item, i) => <button type="button" key={item.id} data-act="tst-go" data-i={i} aria-label={'Question ' + (i + 1)}
          aria-current={i === index && !finished ? 'step' : undefined} disabled={busy} onClick={() => jump(i)}
          data-s={item.response?.checked ? verdict(item) : i === index && !finished ? 'now' : drafts[item.id] ? 'answered' : ''}>{i + 1}</button>)}
      </div>
      <div className="tst-top__acts">
        {!chat && <button type="button" className="btn ghost sm" data-act="tst-chat" data-tip={checked || block.result ? 'Chat beside the test' : 'Chat beside the test · hints until you answer'}
          data-tip-pos="below" onClick={() => askBeside()}><Icon name="message-circle"/>Ask</button>}
        <button type="button" className="ib" data-act="tst-close" aria-label="Close test" data-tip="Esc" data-tip-pos="below" onClick={close}><Icon name="x"/></button>
      </div>
    </div>
    <div className="rvw-stage tst-stage" ref={panel}>
      {finished ? <Results block={block} fresh={!initial.result} jump={jump} ask={askBeside} close={close}/> : <>
        <article className="tst-card" key={q.id}>
          <small className="rvw-k">{labels[q.type]}</small><h2 className="tst-q">{q.question}</h2>
          {q.type === 'choice' || q.type === 'multi' ?
            <div className="tst-opts" role={q.type === 'choice' ? 'radiogroup' : 'group'} aria-label={labels[q.type]}>
              {q.options.map((option, i) => {
                const on = choices.includes(option.id);
                return <button type="button" className="tst-op" data-act="tst-pick" data-i={i} key={option.id} role={q.type === 'choice' ? 'radio' : 'checkbox'}
                  aria-checked={on} disabled={immutable || busy} onClick={() => pick(option.id)}
                  data-st={checked ? option.right ? 'right' : on ? 'wrong' : 'off' : on ? 'on' : ''}>
                  <kbd>{KEY(i)}</kbd><span className="t">{option.text}</span>
                  {checked && <small>{option.origin === 'agent' ? 'made up by the agent' : 'in the source'}</small>}
                </button>;
              })}
            </div> : q.type === 'short' ? <input {...field} maxLength={500} placeholder="Your answer"/> :
            <textarea {...field} className="tst-in tst-ta" maxLength={5000} placeholder="Answer in your own words"/>}
          <Evidence q={q}/>
          {q.response?.error && <p className="tst-said" role="alert">{q.response.error}</p>}
        </article>
        <div className="tst-acts">
          {pollError ? <button type="button" className="btn line lg" onClick={() => setPollError(false)}>Retry</button> :
            <button type="button" className="btn fill lg" disabled={busy || (!immutable && !canCheck)}
              data-act={immutable ? last || block.result ? 'tst-finish' : 'tst-next' : 'tst-check'} onClick={() => void submit(false)}>
              {immutable ? last || block.result ? 'See the result' : 'Next question' :
                q.type === 'open' ? busy ? <><AnimalLoader size="icon"/>The agent is reading your answer…</> : 'Ask the agent to check' : 'Check'}<kbd>↵</kbd>
            </button>}
          {!immutable && <button type="button" className="btn ghost" data-act="tst-skip" disabled={busy} onClick={() => void submit(true)}>Skip</button>}
          <MarkUnclear key={q.id} blockId={block.id} item={q} disabled={busy} onChange={unclear =>
            set(current => ({...current,questions:current.questions.map(row => row.id === q.id ? {...row,unclear} : row)}))}/>
        </div>
      </>}
    </div>
    {chat && <Suspense fallback={<aside className="tst-chat"><AnimalLoader size="panel" label="Opening chat…"/></aside>}>
      <TestChat block={block} index={index} results={results} chat={chat} open={openChat} used={promptUsed} close={closeChat}/>
    </Suspense>}
  </section>;
}
