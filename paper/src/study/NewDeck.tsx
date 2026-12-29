import { useEffect, useMemo, useRef, useState } from 'react';
import { api, Dialog, get, go, Icon, invalidate, report, toast, useData } from '../core';
import { AnimalLoader } from '../shared/AnimalLoader';
import type { KbDeckPreview, KbDeckRequest, KbJob, KbMaterial, KbMentions, KbPageRef, KbTestPlan, KbTestPlanView } from '../types';

import { MAT_KIND, STUDY_KIND, WIKI_KIND } from '../reference/core';
import { counts, kinds } from './reference';
import { readyPlan, TestPlan } from './TestPlan';

type Source = { id: string; title: string; kind: string; icon: string };
type Make = NonNullable<KbDeckRequest['make']>;
type Props = {
  onClose: () => void;
  pageId?: string;
  materialId?: string;
  /** Several pages already known to the caller. */
  pages?: ReadonlyArray<KbPageRef>;
  misses?: { id: string; title: string };
  make?: Make;
};
const makes: ReadonlyArray<[Make, string]> = [['deck', 'Cards'], ['test', 'Test']];

function fromPage(page: KbPageRef): Source {
  const [icon, kind] = WIKI_KIND[page.kind] ?? STUDY_KIND[page.kind] ?? ['book-open', page.kind];
  return { id: page.id, title: page.title, kind, icon };
}

async function sourceFor(id: string, page: boolean): Promise<Source> {
  if (page) {
    const [item] = await get<Array<KbPageRef>>('/kb/wiki/catalog', { ids: id, limit: 1 });
    if (!item) {throw new Error('That page is no longer available.');}
    return fromPage(item);
  }
  const source = await get<{items:Array<Pick<KbMaterial,'title' | 'kind'>>}>('/kb/paper/materials', {id, limit:1});
  if (!source.items[0]) {throw new Error('That material is no longer available.');}
  const {title,kind} = source.items[0];
  const [icon, label] = MAT_KIND[kind === 'recording' ? 'audio' : kind === 'video_link' ? 'link' : kind] ?? ['file-text','Material'];
  return { id, title, kind:label, icon };
}

async function preview(body: KbDeckRequest) {
  const reply = await api.request<KbDeckPreview>({method: 'POST', path: '/kb/study/decks/preview', body});
  if (!reply.ok) {throw new Error(reply.detail);}
  if (!reply.deckTag) {throw new Error('The preview could not be verified. Preview it again.');}
  return { ...reply.data, tag: reply.deckTag };
}

async function outline(body: KbDeckRequest) {
  const reply = await api.request<KbTestPlanView>({method: 'POST', path: '/kb/study/decks/plan', body});
  if (!reply.ok) {throw new Error(reply.detail);}
  return reply.data;
}

async function create(body: KbDeckRequest, deckTag: string) {
  const reply = await api.request<KbJob>({method: 'POST', path: '/kb/study/decks', deckTag, body});
  if (!reply.ok) {throw new Error(reply.detail);}
  let job = reply.data;
  const deadline = Date.now() + 60_000;
  while (job.state === 'running' || job.state === 'queued') {
    if (Date.now() > deadline) {throw new Error('Still saving. Check Study before trying again.');}
    await new Promise<void>(resolve => { setTimeout(resolve, 500); });
    job = await get<KbJob>('/kb/jobs/' + job.id);
  }
  if (job.state !== 'done') {throw new Error(job.error || 'It could not be saved.');}
  invalidate('study');
  invalidate('wiki');
  invalidate('materials:paper:');
  return { id: reply.deckPageId || job.material_id, cards: job.progress.blocks_written };
}

function useQuietValue<T>(value: T, ms: number) {
  const [quiet, setQuiet] = useState(value);
  useEffect(() => {
    if (quiet === value) {return;}
    const id = setTimeout(() => setQuiet(value), ms);
    return () => clearTimeout(id);
  }, [quiet, value, ms]);
  return quiet;
}

export default function NewDeck({ onClose, materialId, pageId, pages, misses, make: initialMake = 'deck' }: Props) {
  const [make, setMake] = useState<Make>(misses ? 'deck' : initialMake);
  const [wish, setWish] = useState('');
  const [instruction, setInstruction] = useState('');
  const test = make === 'test';
  const initialId = pageId || materialId;
  const initial = useData(initialId ? 'study:source:' + initialId : null, () => sourceFor(initialId ?? '', !!pageId));
  const [selected, setSelected] = useState<Array<Source> | undefined>(misses ? [{ ...misses, kind: 'Test', icon: 'list-checks' }] : pages?.map(fromPage));
  const sources = useMemo(() => selected ?? (initial.data ? [initial.data] : []), [initial.data, selected]);
  const [count, setCount] = useState<number | null>(misses ? null : 20);
  const [kind, setKind] = useState<KbDeckRequest['kind']>('qa');
  const [name, setName] = useState<string>();
  const [query, setQuery] = useState('');
  const [saving, setSaving] = useState(false);
  const input = useRef<HTMLInputElement>(null);
  const q = useQuietValue(query.trim(), 120);
  const matches = useData(!misses && q === query.trim() ? 'study:mentions:' + q : null,
    () => get<KbMentions>('/kb/paper/mentions', {q, limit: 12}));
  const suggestions = [
    ...(matches.data?.pages ?? []).filter(p => !['deck', 'test'].includes(p.kind)).map(fromPage),
    ...(matches.data?.materials ?? []).map(({id, title}) => ({ id, title, kind: 'Material', icon: 'file-text' })),
  ].filter(x => !sources.some(s => s.id === x.id)).slice(0, q ? 6 : 4);
  // The agent proposes how many questions a test needs; the user sets the number in its plan.
  const body = useMemo(() => ({ sources: sources.map(s => s.id), count: test ? null : count, kind: test ? 'qa' as const : kind, make, instruction: instruction || null }),
    [sources, count, kind, make, test, instruction]);
  // Renaming uses the same server preview. Only source, size, kind or the agent's wish regenerate it;
  // the wish counts once the field is left, not on every keystroke.
  const settled = useQuietValue(body, 500);
  const key = JSON.stringify(body);
  const ready = !!sources.length && settled === body;
  const cards = useData(ready && !test ? 'study:preview:' + key : null, () => preview(body));
  // A test shows what it will be about; its questions are written only after that, and stay unseen.
  const proposed = useData(ready && test ? 'study:plan:' + key : null, () => outline(body));
  const [edited, setEdited] = useState<{ key: string; plan: KbTestPlan }>();
  const plan = !test ? null : edited?.key === key ? edited.plan : proposed.data?.plan ?? null;
  const agreed = plan && readyPlan(plan);
  const shown = test ? proposed : cards;
  const [failed, setFailed] = useState<Error>();
  const open = useRef(true);
  useEffect(() => { open.current = true; return () => { open.current = false; }; }, []);
  const title = name ?? (misses ? misses.title + ' · Misses' : sources[0]?.title ?? '');
  const error = initial.error || matches.error || shown.error;
  function add(item: Source) {
    setSelected([...sources, item]);
    if (!title) {setName(item.title);}
    setQuery('');
    input.current?.focus();
  }
  async function save() {
    if (!shown.data || saving || shown.loading || (test && !agreed)) {return;}
    setSaving(true);
    setFailed(undefined);
    try {
      const request: KbDeckRequest = { ...body, plan: agreed, title: title.trim() || null };
      const tag = cards.data?.tag ?? (await preview(request)).tag;
      const result = await create(request, tag);
      // A test takes a while to write. The dialog may be closed by then; the result still reports itself.
      if (open.current) {onClose();}
      const id = result.id ?? undefined;
      // Questions that fail the check are left out, so a test can be shorter than its plan.
      const amount = agreed && result.cards < agreed.count ? result.cards + ' of ' + agreed.count : result.cards;
      toast('«' + (title.trim() || shown.data.title) + '» is ready · ' + amount + (test ? ' questions' : ' cards to check'), 'ok',
        id ? {label: 'Open', onClick: () => go('study', test ? {test: id} : {d: id})} : undefined);
    } catch (error_) {
      if (!test || !open.current) {report(error_);}
      if (test) {setFailed(error_ instanceof Error ? error_ : new Error(String(error_)));}
      setSaving(false);
      if (!test) {cards.reload();}
    }
  }
  return <Dialog custom className="w51ndw" title="New" onClose={() => { if (!saving || test) {onClose();} }}>
    <div className="w51nd">
      <header className="w51nd__h"><h3>{misses ? 'New deck' : 'New'}</h3><button type="button" className="ib" disabled={saving && !test} onClick={onClose} aria-label="Close"><Icon name="x"/></button></header>
      <div className="w51nd__b" style={{ maxHeight: 'calc(100vh - 190px)', overflow: 'auto' }}>
        <div className="w51nd__f">
          {!misses && <div className="seg set-seg w51nd__make" role="radiogroup" aria-label="What to make">{makes.map(([id, label]) =>
            <button type="button" key={id} role="radio" disabled={saving} data-act="w51-nd-make" data-v={id} aria-checked={make === id} onClick={() => setMake(id)}>
              <Icon name={id === 'test' ? 'list-checks' : 'layers'}/>{label}</button>)}</div>}
          <label className="w51nd__l" htmlFor="nd-source">Make it from</label>
          <div className="w51nd__src">
            {sources.map(item => <span className="w51nd__chip" key={item.id}>
              <Icon name={item.icon}/><span>{item.title}</span>
              {!misses && <button type="button" data-act="w51-nd-rm" data-id={item.id} aria-label={'Remove ' + item.title} disabled={saving} onClick={() => setSelected(sources.filter(x => x.id !== item.id))}><Icon name="x"/></button>}
            </span>)}
            {!misses && <label className="w51nd__q"><Icon name="at-sign"/>
              <input ref={input} data-role="nd-q" id="nd-source" autoFocus={!initialId} autoComplete="off" disabled={saving || initial.loading}
                placeholder={sources.length ? 'Add another page or material' : 'A wiki page, a note or a material'}
                aria-label="Add a source" value={query} maxLength={200} onChange={e => setQuery(e.target.value)}
                onKeyDown={event => {
                  if (event.nativeEvent.isComposing) {return;}
                  if (event.key === 'Enter' && suggestions[0]) { event.preventDefault(); add(suggestions[0]); }
                  if (event.key === 'Backspace' && !query) {setSelected(sources.slice(0, -1));}
                }}/>
            </label>}
          </div>
          {!misses && <div className="w51nd__sg" role="listbox" aria-label="Suggestions">
            {suggestions.map(item => <button type="button" key={item.id} role="option" data-act="w51-nd-add" data-id={item.id} aria-selected={false} disabled={saving} onClick={() => add(item)}>
              <Icon name={item.icon}/><span className="t">{item.title}</span><small>{item.kind}</small>
            </button>)}
            {!suggestions.length && matches.data && <p className="t-meta">Nothing matches.</p>}
          </div>}
          <label className="w51nd__l" htmlFor="nd-name">Name</label>
          <input data-role="nd-name" id="nd-name" className="w51nd__name" value={title} onChange={e => setName(e.target.value)}
            maxLength={200} disabled={saving} placeholder="Named after the first source" aria-label="Name"/>
          {!test && <div className="w51nd__row">
            <div><label className="w51nd__l">Cards</label>
              <div className="seg set-seg" role="radiogroup" aria-label="How many">{counts.map(([n, label]) =>
                <button type="button" key={label} role="radio" disabled={saving} data-act="w51-nd-n" data-v={n} aria-checked={count === (n || null)} onClick={() => setCount(n || null)}>{label}</button>)}</div>
            </div>
            <div><label className="w51nd__l">Kind</label>
              <div className="seg set-seg" role="radiogroup" aria-label="Kind">{kinds.map(([id, label]) =>
                <button type="button" key={id} role="radio" disabled={saving || (!!misses && id !== 'qa')} data-act="w51-nd-k" data-v={id} aria-checked={kind === id} onClick={() => setKind(id)}>{label}</button>)}</div>
            </div>
          </div>}
          {!misses && <>
            <label className="w51nd__l" htmlFor="nd-wish">For the agent <span className="t-meta">· optional</span></label>
            <textarea data-role="nd-wish" id="nd-wish" className="w51nd__name w51nd__wish" rows={2} maxLength={1000} disabled={saving}
              placeholder={test ? 'Harder questions, only about the definitions, no open answers…' : 'Focus on dates and definitions, short answers…'}
              value={wish} onChange={e => setWish(e.target.value)} onBlur={() => setInstruction(wish.trim())}
              onKeyDown={e => { if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) { e.preventDefault(); setInstruction(wish.trim()); } }}/>
            <span className="t-meta w51nd__hint">{wish.trim() !== instruction ? (test ? 'The plan' : 'The preview') + ' is redone when you leave the field.' : 'Your words go to the agent with the sources. It still writes only from them.'}</span>
          </>}
        </div>
        <aside className="w51nd__pv" aria-label={test ? 'Plan of the test' : 'Preview'}><div className="w51nd__pvh"><b>{test ? 'What it will be about' : 'Preview'}</b>
          <span className="t-meta">{!sources.length ? 'Choose a source' : test ? plan && 'Change anything' : 'A few of the cards'}</span></div>
          <div className={test ? undefined : 'w51nd__cards'} aria-live="polite">
            {error ? <p className="w51nd__none" role="alert">{error.message}
              <button type="button" className="btn ghost sm" onClick={(initial.error ? initial : matches.error ? matches : shown).reload}>Retry</button></p>
              : plan ? <TestPlan key={key} plan={plan} max={60} disabled={saving} onChange={next => setEdited({ key, plan: next })}/>
              : !test && cards.data ? cards.data.cards.map((card, i) => <div key={i} className="w51nd__c">
                <b>{card.front}</b><small>{card.back}</small>
              </div>)
              : sources.length || initial.loading ? <AnimalLoader size="panel" label={!sources.length ? 'Loading source…' : test ? 'Planning the test…' : 'Writing cards…'}/>
              : <p className="w51nd__none">{test ? 'The plan of the test appears here as soon as there is something to make it from.'
                : 'The cards appear here as soon as there is something to make them from.'}</p>}
          </div>
        </aside>
      </div>
      <footer className="dialog__foot w51nd__ft">
        {failed ? <span className="w51nd__err" role="alert">{failed.message}</span>
          : <span className="t-meta">{!test ? 'You check each card before it is kept.' : saving ? 'You can close this window. SKAZ will tell you when the test is ready.'
            : 'Every right answer is checked against its source.'}</span>}<span className="sp"/>
        <button type="button" className="btn ghost" disabled={saving && !test} onClick={onClose}>{saving && test ? 'Close' : 'Cancel'}</button>
        <button type="button" className="btn fill" data-act="w51-nd-go" disabled={saving || shown.loading || !!shown.error || (test ? !agreed : !cards.data?.cards.length)} onClick={() => void save()}>
          {saving ? <><AnimalLoader size="icon"/>{test ? 'Writing the test' : 'Writing cards'}</>
            : test ? plan ? 'Make ' + plan.count + (plan.count === 1 ? ' question' : ' questions') : 'Make the test'
            : 'Make ' + (count ? count + ' cards' : 'the cards')}
        </button>
      </footer>
    </div>
  </Dialog>;
}
