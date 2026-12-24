import { AnimalLoader } from '../shared/AnimalLoader';
import { diffParts } from './r053.js';
import { useEffect, useMemo, useRef, useState } from 'react';
import { Dialog, get, go, Icon, invalidate, report, send, toast, useData } from '../core';
import { plural, STUDY_KIND } from '../reference/core';
import type { KbBlock, KbPage, KbPageDeletePreview, KbPageHistory, KbPageVersion } from '../types';
import { dateLabel, pagePath, WIKI } from './data';

export function DeletePages({ ids, close, onDeleted }: {
  ids: Array<string>; close: () => void; onDeleted: (ids: Array<string>) => void;
}) {
  const id = ids.length === 1 ? ids[0] : undefined;
  const [busy, setBusy] = useState(false);
  const preview = useData(id ? 'wiki:delete:' + id : null, () => get<KbPageDeletePreview>(pagePath(id ?? '') + '/delete-preview'));
  const info = preview.data;
  // wiki51.js w51d. The deletion plan identifies linking decks/tests, without card counts.
  const study = info?.linking_pages.flatMap(({page}) => page.kind === 'deck' || page.kind === 'test'
    ? [`${STUDY_KIND[page.kind]?.[1].toLowerCase() ?? page.kind} «${page.title}»`] : []) ?? [];
  const note = info?.page.kind === 'note';
  const noun = id ? note ? 'note' : 'page' : 'pages';
  const title = info ? '«' + info.page.title + '»' : id ? 'page' : ids.length + ' pages';
  async function remove() {
    setBusy(true);
    const removed: Array<string> = [];
    try {
      for (const item of ids) {
        await send('DELETE', pagePath(item));
        removed.push(item);
      }
      toast(title + ' deleted', 'ok');
    } catch (error) {
      report(removed.length ? 'Deleted ' + removed.length + ' of ' + ids.length + ' pages. ' +
        (error instanceof Error ? error.message : 'Deletion stopped.') : error);
    } finally {
      if (removed.length) {
        invalidate('wiki'); invalidate('materials'); invalidate('chats');
        if (study.length || !id) {invalidate('study');}
        onDeleted(removed);
      } else {setBusy(false);}
    }
  }
  return <Dialog title={`Delete ${title}?`} onClose={() => { if (!busy) {close();} }}>
    {preview.loading && <AnimalLoader size="panel" label="Loading details…"/>}
    {preview.error && <p role="alert">{preview.error.message}{' '}
      <button type="button" className="btn ghost sm" onClick={preview.reload}>Retry</button></p>}
    <p>{id ? `The ${noun} is deleted with its history.` : 'The pages and their notes and history are deleted.'} This can’t be undone.</p>
    <ul className="w51d">
      <li data-k="gone"><Icon name="trash-2" /><span><b>Deleted</b>{note ? 'Your note and its history' : id ? 'The page and its history' : 'The selected pages and their history'}
        {!note && !!info?.user_notes && <>, and <b className="w51d__em">your note on it</b></>}</span></li>
      {!!info?.linking_pages.length && <li data-k="links"><Icon name="link" /><span><b>Links removed</b>From {info.linking_pages.slice(0, 3).map(link => `«${link.page.title}»`).join(', ')}
        {info.linking_pages.length > 3 && ` and ${info.linking_pages.length - 3} more`}. Those pages stay.</span></li>}
      <li data-k="stay"><Icon name="library" /><span><b>Stays</b>{info ? plural(info.sources.length,'source','sources') : 'All sources'} in Materials{study.length > 0 && `, and ${study.join(', ')} in Study`}.</span></li>
    </ul>
    {!note && id && <p className="t-meta">The agent may write the page again if a new source asks for it. Your note would not come back.</p>}
    <div className="dialog__foot"><button type="button" className="btn ghost" autoFocus onClick={close} disabled={busy}>Cancel</button>
      <button type="button" className="btn danger" onClick={() => void remove()} disabled={busy || (!!id && !info)}>{busy && <AnimalLoader size="icon"/>}Delete {noun}</button></div>
  </Dialog>;
}

export const personal = (b: KbBlock) => b.kind === 'user_note' && b.owner === 'user';

export function PersonalNote({ page, editing, toggle }: { page: KbPage; editing: boolean; toggle: (open: boolean) => void }) {
  const note = page.kind === 'note';
  const label = note ? 'Your note' : 'My note';
  const notes = useMemo(() => page.blocks.filter(personal), [page.blocks]);
  const area = useRef<HTMLTextAreaElement>(null);
  const [busy, setBusy] = useState(false);
  const expected = useRef<Record<string, string>>();
  useEffect(() => {
    if (!editing) { expected.current = undefined; }
    else if (!expected.current) {
      expected.current = Object.fromEntries(notes.map(b => [b.id, b.hash]));
      const field = area.current;
      field?.focus({ preventScroll: true });
      field?.setSelectionRange(field.value.length, field.value.length);
      field?.scrollIntoView({ block: 'center' });
    }
  }, [editing, notes]);
  async function save() {
    if (busy || !area.current || !expected.current) {return;}
    setBusy(true);
    try {
      await send('PUT', WIKI + '/note', { page_id: page.id, expected: expected.current, body: area.current.value });
      invalidate('wiki'); toggle(false);
      toast('Note saved', 'ok');
    } catch (error) { report(error); }
    finally { setBusy(false); }
  }
  return <section className={`wk-sec w51-note${editing ? ' is-editing' : ''}`} data-id={page.id}>
    <div className="wk-sec__h"><h2>{label}</h2>
      {!editing && <button type="button" className="btn line sm" onClick={() => toggle(true)}><Icon name="pencil" />{notes.length ? 'Edit' : 'Write'}</button>}</div>
    {editing ? <><textarea ref={area} className="w51-note__ed" rows={5} aria-label={label} placeholder="What you want to remember about this page, in your words"
      defaultValue={notes.map(b => b.text).join('\n\n')} maxLength={100_000} readOnly={busy}
      onKeyDown={event => {
        if (event.key === 'Escape' || (event.key === 'Enter' && (event.ctrlKey || event.metaKey))) {
          event.preventDefault(); event.stopPropagation();
          if (busy) {return;}
          if (event.key === 'Escape') {toggle(false);} else {void save();}
        }
      }} />
      <div className="w51-note__a"><span className="t-meta">{note ? 'This note is yours. The agent only links to it.' : 'Your note is never changed by the agent.'}</span><span className="sp" />
        <button type="button" className="btn ghost sm" disabled={busy} onClick={() => toggle(false)}>Cancel</button>
        <button type="button" className="btn fill sm" disabled={busy} onClick={() => void save()}>{busy && <AnimalLoader size="icon"/>}Save</button></div></>
      : notes.length ? <><div className="w51-note__t">{notes.map(b => <p key={b.id} data-block={b.id} style={{ whiteSpace: 'pre-wrap' }}>{b.text}</p>)}</div>
        <p className="w51-note__m"><Icon name="user-round" />Yours · {note ? 'the agent only links to it' : 'the agent never changes it'} · edited {dateLabel(page.updated_at)}</p></>
        : <p className="w51-note__empty">No note yet. {!note && 'The page above is the agent’s. A note here is yours and stays as you wrote it.'}</p>}
  </section>;
}

function Diff({ change }: { change: KbPageVersion }) {
  const { pre, del, ins, post } = diffParts(change.removed.join('\n\n'), change.added.join('\n\n'));
  return <p className="w51h__diff">{pre}{del && <del>{del}</del>}{ins && <ins>{ins}</ins>}{post}</p>;
}

export function History({ page, close }: { page: Pick<KbPage, 'id' | 'title'>; close: () => void }) {
  const [filter, setFilter] = useState('all');
  const [selected, setSelected] = useState(0);
  const [busy, setBusy] = useState(false);
  const base = pagePath(page.id) + '/history';
  const { data, error, loading } = useData('wiki:history:' + page.id, () => get<KbPageHistory>(base));
  const all = data?.versions ?? [];
  const visible = all.filter(v => filter === 'all' || v.by === filter);
  const current = visible[selected];
  async function restore(version: number) {
    setBusy(true);
    try {
      await send('POST', `${base}/${version}/restore`);
      invalidate('wiki'); invalidate('materials:paper:'); close(); toast('Version restored', 'ok');
    } catch (error_) { report(error_); setBusy(false); }
  }
  return <Dialog hideTitle className="w51hw" title={`History of ${page.title}`} onClose={close}>
    <div className="w51h" data-id={page.id}>
      <header className="w51h__top"><div><h3>History</h3><p className="t-meta">{page.title} · {all.length} change{all.length === 1 ? '' : 's'}</p></div>
        <div className="seg set-seg" role="radiogroup" aria-label="Who changed it">
          {Object.entries({all: 'All', agent: 'Agent', user: 'You'}).map(([v, name]) =>
            <button type="button" key={v} role="radio" aria-checked={filter === v} onClick={() => { setFilter(v); setSelected(0); }}>{name}</button>)}
        </div><button type="button" className="ib" aria-label="Close" onClick={close}><Icon name="x" /></button></header>
      <div className="w51h__b">
        <ol className="w51h__list" role="listbox" aria-label="Versions">
          {visible.map((v, i) => <li key={v.version}><button type="button" role="option" aria-selected={v === current} onClick={() => setSelected(i)}>
            <span className="w51h__who" data-who={v.by === 'user' ? 'you' : 'agent'}>{v.by === 'user' ? 'You' : 'Agent'}</span>
            <span className="t"><b>{v.summary}</b><small>{[...v.materials.slice(0, 1).map(material => '«' + material.title + '»'), dateLabel(v.at)].join(' · ')}</small></span></button></li>)}
          {!visible.length && <li className="t-meta">{error?.message ?? (loading ? <AnimalLoader size="panel" label="Loading…"/> : 'Nothing here.')}</li>}
        </ol>
        <div className="w51h__v">{current && <>
          <div className="w51h__vh"><b>{current.summary}</b><small>{new Date(current.at).toLocaleString()} · by {current.by === 'user' ? 'you' : 'the agent'}</small></div>
          {!!current.materials.length && <p className="t-meta w51h__from">{'From '}{current.materials.map((material, i) => <span key={material.id}>{i > 0 && ', '}
            <button type="button" className="s51-link" onClick={() => { close(); go('materials', {m: material.id}); }}>«{material.title}»</button></span>)}</p>}
          <Diff change={current} />
          <p className="w51h__key"><span><del>removed</del></span><span><ins>added</ins></span></p>
          <div className="w51h__a">{current === all[0] ? <span className="t-meta">This is the current version.</span> :
            <button type="button" className="btn line sm" disabled={busy} onClick={() => void restore(current.version)}>{busy ? <AnimalLoader size="icon"/> : <Icon name="rotate-ccw" />}Restore this version</button>}</div>
        </>}</div>
      </div>
    </div>
  </Dialog>;
}
