import { useState } from 'react';
import type { KbPage, KbPageVersion } from '../../api/kb/types.gen';
import { errorText } from '../api/client';
import { plural, relativeTime } from '../document/text';
import { useLoad } from '../document/useLoad';
import { useServices } from '../state/context';
import { Banner, Button, IconButton, Modal, Segmented, Spinner } from '../ui';
import './history.css';

type Author = 'all' | KbPageVersion['by'];

function Difference({ change }: { change: KbPageVersion }) {
  const removed = change.removed.join('\n\n').split(/(\s+)/);
  const added = change.added.join('\n\n').split(/(\s+)/);
  const limit = Math.min(removed.length, added.length);
  let start = 0;
  let tail = 0;
  while (start < limit && removed[start] === added[start]) { start++; }
  while (tail < limit - start && removed.at(-1 - tail) === added.at(-1 - tail)) { tail++; }
  const before = removed.slice(start, removed.length - tail).join('');
  const after = added.slice(start, added.length - tail).join('');
  return <p className="w51h__diff">
    {added.slice(0, start).join('')}{before && <del>{before}</del>}{after && <ins>{after}</ins>}
    {tail > 0 && added.slice(-tail).join('')}
    {!before && !after && 'No text changed.'}
  </p>;
}

export function PageHistory({ page, close, onRestore }: {
  page: KbPage; close: () => void; onRestore: (next: KbPage) => void;
}) {
  const { client } = useServices();
  const [author, filter] = useState<Author>('all');
  const [version, select] = useState<number>();
  const [error, setError] = useState<string>();
  const [busy, setBusy] = useState(false);
  const { state, reload } = useLoad(page.id, () =>
    client.call('GET /kb/wiki/pages/{page_id}/history', { path: { page_id: page.id } }));
  const all = state.value?.versions ?? [];
  const rows = all.filter((v) => author === 'all' || author === v.by);
  const current = rows.find((v) => v.version === version) ?? rows[0];
  // The comparison always uses the actual predecessor, including when filtered by author.
  const previous = current && all[all.indexOf(current) + 1];
  const restore = async (target: number) => {
    setBusy(true);
    setError(undefined);
    try {
      const next = await client.call('POST /kb/wiki/pages/{page_id}/history/{version}/restore',
        { path: { page_id: page.id, version: target } });
      onRestore(next);
      close();
    } catch (error_) {
      setError(errorText(error_));
      setBusy(false);
    }
  };

  return <Modal title={`History of ${page.title}`} open bare className="kb-history" onClose={close}
    dismissOnEscape={!busy} dismissOnScrim={!busy}>
    <div className="w51h"><header className="w51h__top">
      <div><h3>History</h3><span>{page.title} · {plural(all.length, 'change')}</span></div>
      <Segmented<Author> label="Who changed it" value={author} disabled={busy}
        options={[{ value: 'all', label: 'All' }, { value: 'agent', label: 'Agent' }, { value: 'user', label: 'You' }]}
        onChange={(by) => { filter(by); select(undefined); setError(undefined); }} />
      <IconButton label="Close" icon="close" disabled={busy} onClick={close} />
    </header>
    {state.load === 'loading' && <Spinner label="Opening history" />}
    {state.load === 'error' && <Banner tone="error" title="Couldn’t load history"
      actions={<Button size="sm" onClick={reload}>Try again</Button>}>{state.error}</Banner>}
    {state.load === 'ready' && <div className="w51h__b">
      <div className="w51h__list" role="listbox" aria-label="Versions">
        {rows.map((v) => <button key={v.version} type="button" role="option" aria-selected={v === current}
          disabled={busy} onClick={() => { select(v.version); setError(undefined); }}>
          <small className="w51h__who" data-who={v.by === "user" ? "you" : "agent"}>{v.by === 'user' ? 'You' : 'Agent'}</small>
          <span className="t"><b>{v.summary}</b><time dateTime={v.at} title={new Date(v.at).toLocaleString()}>{relativeTime(v.at)}</time></span>
        </button>)}
        {!rows.length && <p>Nothing here.</p>}
      </div>
      {current && <section className="w51h__v" aria-label="Changes">
        <b>{current.summary}</b>
        <time dateTime={current.at}>{new Date(current.at).toLocaleString()} · {current.by === 'user' ? 'by you' : 'by the agent'}</time>
        <Difference change={current} />
        <div className="w51h__key"><del>removed</del><ins>added</ins></div>
        {current === all[0] && <p>This is the current version.</p>}
        {previous && <Button size="sm" busy={busy} variant="outline" icon="retry"
          onClick={() => void restore(previous.version)}>Restore the version before this</Button>}
        {error && <p role="alert">{error}</p>}
      </section>}
    </div>}
    </div>
  </Modal>;
}
