import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { KbDeckRequest, KbJob } from '../../api/kb/types.gen';
import { errorText, KbApiError } from '../api/client';
import { plural } from '../document/text';
import { useLoad } from '../document/useLoad';
import { useServices } from '../state/context';
import { Button, IconButton, Modal, Segmented, Spinner } from '../ui';
import { studyApi } from './api';
import './newDeck.css';

interface Source { id: string; title: string }
type Amount = '10' | '20' | 'auto';

function useSettled(value: string) {
  const [settled, set] = useState(value);
  useEffect(() => {
    const timer = window.setTimeout(() => set(value), 200);
    return () => window.clearTimeout(timer);
  }, [value]);
  return settled;
}

export function NewDeck({ initial = [], onClose, misses = false }: {
  initial?: Array<Source>; onClose: () => void; misses?: boolean;
}) {
  const { client, library, ui } = useServices();
  const [sources, setSources] = useState(initial);
  const [name, setName] = useState(initial[0]?.title ?? '');
  const [query, setQuery] = useState('');
  const [amount, setAmount] = useState<Amount>(misses ? 'auto' : '20');
  const [kind, setKind] = useState<KbDeckRequest['kind']>('qa');
  const [error, setError] = useState('');
  const [stale, setStale] = useState(false);
  const [sending, setSending] = useState(false);
  const [job, setJob] = useState<Awaited<ReturnType<typeof studyApi.create>>>();
  const input = useRef<HTMLInputElement>(null);
  const close = useRef(onClose);
  useLayoutEffect(() => { close.current = onClose; }, [onClose]);
  const search = query.trim().replace(/^@/, '');
  const q = useSettled(search);
  const mentions = useLoad(misses ? null : q, () => client.call('GET /kb/mentions', { query: { q, limit: 12 } }));
  const data = mentions.state.value;
  const suggestions = data && q === search ? [
    ...data.pages.filter((p) => p.kind !== 'deck' && p.kind !== 'test'),
    ...data.materials.map((m) => ({ ...m, kind: 'material' })),
  ].filter((p) => !sources.some((s) => p.id === s.id)).slice(0, search ? 6 : 4) : [];
  // The name is only used when saving. Keep the reviewed cards in place while editing it.
  const body: KbDeckRequest = {
    sources: sources.map((s) => s.id), count: amount === 'auto' ? null : Number(amount), kind,
  };
  const request = JSON.stringify(body);
  const settled = useSettled(request);
  const key = sources.length > 0 && request === settled ? request : null;
  const preview = useLoad(key, () => studyApi.preview(client, body));
  const [previousRequest, remember] = useState(request);
  if (previousRequest !== request) {
    remember(request);
    setStale(false);
    setError('');
  }
  const plan = key && preview.state.load === 'ready' ? preview.state.value : null;
  const busy = sending || Boolean(job);
  const add = (source: Source) => {
    setSources([...sources, source]);
    if (!name.trim()) { setName(source.title); }
    setQuery('');
    input.current?.focus();
  };
  const remove = (source: Source) => {
    const remaining = sources.filter((s) => s.id !== source.id);
    setSources(remaining);
    if (source.id === sources[0]?.id && name === source.title) { setName(remaining[0]?.title ?? ''); }
    input.current?.focus();
  };

  const save = async () => {
    if (!plan || busy || stale) { return; }
    setSending(true);
    setError('');
    try { setJob(await studyApi.create(client, { ...body, title: name.trim() || null }, plan.deckTag)); }
    catch (error_) {
      setStale(error_ instanceof KbApiError && (error_.status === 409 || error_.status === 412));
      setError(errorText(error_));
    }
    finally { setSending(false); }
  };

  useEffect(() => {
    if (!job) { return; }
    let live = true;
    let timer: number | undefined;
    const follow = async (status: KbJob) => {
      try {
        if (status.state === 'done') {
          void library.getState().loadContent();
          if (live) {
            close.current();
            if (job.deckPageId) { ui.getState().openDocument({ type: 'page', id: job.deckPageId }); }
          }
        } else if (status.state === 'running' || status.state === 'queued') {
          const poll = async () => {
            try {
              const next = await client.call('GET /kb/jobs/{job_id}', { path: { job_id: status.id } });
              if (live) { void follow(next); }
            } catch (error_) {
              if (live) { setError(errorText(error_)); setJob(undefined); }
            }
          };
          timer = window.setTimeout(() => void poll(), 500);
        } else {
          setError(status.error ?? status.label);
          setJob(undefined);
        }
      } catch (error_) {
        if (live) { setError(errorText(error_)); setJob(undefined); }
      }
    };
    void follow(job.data);
    return () => { live = false; window.clearTimeout(timer); };
  }, [client, job, library, ui]);

  return <Modal open title="New deck" className="kb-newdeck" initialFocusRef={input}
    onClose={onClose} dismissOnScrim={!busy} dismissOnEscape={!busy}>
    <div className="kb-newdeck__body">
      <fieldset disabled={busy} className="kb-newdeck__fields">
        {misses ? <p>Missed questions from {initial[0]?.title}</p> : <>
        <label htmlFor="deck-source">Make it from</label>
        <div className="kb-newdeck__sources">
          {sources.map((s) => <span key={s.id}>{s.title}
            <IconButton label={'Remove ' + s.title} size="sm" icon="close" onClick={() => remove(s)} />
          </span>)}
          <label>@<input ref={input} id="deck-source" aria-label="Add a source" value={query} autoComplete="off"
            placeholder={sources.length ? 'Add another page or material' : 'A wiki page, a note or a material'}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && suggestions[0]) { e.preventDefault(); add(suggestions[0]); }
              const last = sources.at(-1);
              if (e.key === 'Backspace' && !query && last) { remove(last); }
            }} /></label>
        </div>
        <div role="listbox" aria-label="Suggestions">
          {suggestions.map((s) => <button key={s.id} type="button" role="option" aria-selected={false} onClick={() => add(s)}>
            <span>{s.title}</span><small>{s.kind}</small>
          </button>)}
          {mentions.state.load === 'error' && <p role="alert">{mentions.state.error}</p>}
          {suggestions.length === 0 && data && search === q && <p>Nothing matches.</p>}
        </div>
        </>}
        <label htmlFor="deck-name">Name</label>
        <input id="deck-name" aria-label="Deck name" maxLength={200} placeholder="Named after the first source"
          value={name} onChange={(e) => setName(e.target.value)} />
        {!misses && <>
        <b>Cards</b>
        <Segmented<Amount> label="How many" value={amount} onChange={setAmount} options={[
          { value: '10', label: '10' }, { value: '20', label: '20' }, { value: 'auto', label: 'As many as it needs' },
        ]} />
        <b>Kind</b>
        <Segmented<KbDeckRequest['kind']> label="Kind" value={kind} onChange={setKind} options={[
          { value: 'qa', label: 'Question' }, { value: 'cloze', label: 'Fill the gap' }, { value: 'mix', label: 'Both' },
        ]} />
        </>}
      </fieldset>
      <aside aria-label="Preview">
        <header><b>Preview</b><span>{plan ? plural(plan.cards.length, 'card') : sources.length ? 'Reading sources' : 'Choose a source'}</span></header>
        {!sources.length ? <p>The cards appear here as soon as there is something to make them from.</p>
          : key && preview.state.load === 'error' ? <div role="alert">{preview.state.error}
            <Button size="sm" onClick={preview.reload}>Try again</Button></div>
            : !plan ? <Spinner label="Preparing cards" />
              : plan.cards.map((card, i) => <article key={i}>
                <b>{card.front}</b><p>{card.back}</p><small>{sources.find((s) => s.id === card.source)?.title}</small>
              </article>)}
      </aside>
    </div>
    <footer>
      {error ? <span role="alert">{error} {stale && <Button size="sm" onClick={() => {
        setStale(false); setError(''); preview.reload();
      }}>Refresh preview</Button>}</span> : <span>You check each card before it is kept.</span>}
      <Button variant="quiet" onClick={onClose}>{busy ? 'Close' : 'Cancel'}</Button>
      <Button variant="fill" busy={busy} disabled={!plan?.cards.length || busy || stale} onClick={() => void save()}>
        {busy ? 'Writing cards' : 'Make ' + (plan ? plural(plan.cards.length, 'card') : amount === 'auto' ? 'the cards' : amount + ' cards')}
      </Button>
    </footer>
  </Modal>;
}
