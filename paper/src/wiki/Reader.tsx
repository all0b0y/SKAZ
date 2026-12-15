import { lazy, Suspense, useEffect, useRef, useState } from 'react';
import { addMaterial, Dialog, get, go, Icon, invalidate, openReader, Popover, report, send, toast, useData, useRoute } from '../core';
import type { ReaderTarget } from '../shared/state';
import { $$, esc, ic } from '../reference/core';
import type { Material as CatalogMaterial, Page } from '../materials/catalog';
import { position } from '../chats/model';
import { openSource, removeMaterial, retryMaterial, useMaterialProgress } from '../materials/actions';
import { bytes } from '../materials/catalog';
import { halftone } from '../settings/halftone.js';
import type { KbDraftJob, KbFigures, KbMaterial, KbPage, KbPassage } from '../types';
import { copy, elementOf, materialLabel, materialPath, time } from './data';
import { storedDocument, useScanGap } from './ScanGap';

const WikiPage = lazy(() => import('./WikiPage'));
const Article = lazy(() => import('./Article'));
const Picture = lazy(() => import('./Picture'));
const Player = lazy(() => import('./Player'));

export type ReaderProps = ReaderTarget & { aside?: boolean; onClose: () => void };
export type ViewerProps = {
  material: KbMaterial; seg?: string; at?: number; autoplay?: boolean;
  back: () => void; progress: (percent: number) => void;
};

function CreateNote({ material, close }: { material: KbMaterial; close: () => void }) {
  const [title, setTitle] = useState(material.title);
  const [text, setText] = useState('');
  const [hasPassages] = useState(() => !!material.fragment_count || !!material.fragments.length);
  const [running, setRunning] = useState(hasPassages);
  const [saving, setSaving] = useState(false);
  const [notice, setNotice] = useState(hasPassages ? 'Writing the draft…' : 'No passages to draft from. You can write your own note.');
  const path = materialPath(material.id) + '/note-drafts';
  useEffect(() => {
    // DraftJobs reads indexed source passages only. A scan without passages can still have a handwritten note.
    if (!hasPassages) {return;}
    let active = true;
    let timer: number | undefined, jobPath: string | undefined;
    let disposed = false;
    const discard = () => {
      if (!jobPath || disposed) {return;}
      disposed = true;
      void send('DELETE', jobPath).catch(report);
    };
    const failed = (err: unknown) => {
      if (!active) {return;}
      setRunning(false); setNotice((err instanceof Error ? err.message : 'Draft unavailable.') + ' You can write your own note.');
    };
    const update = (job: KbDraftJob) => {
      const url = path + '/' + encodeURIComponent(job.id);
      jobPath = url;
      if (!active) {return discard();}
      if (job.state === 'running') {
        timer = window.setTimeout(() => { void get<KbDraftJob>(url).then(update, failed); }, 1000);
      } else if (job.draft) {
        setTitle(job.draft.title); setText(job.draft.body);
        setRunning(false); setNotice('Draft ready — edit it as you like');
      } else {failed(new Error(job.error || 'Draft unavailable.'));}
    };
    queueMicrotask(() => { if (active) {void send<KbDraftJob>('POST', path).then(update, failed);} });
    return () => { active = false; clearTimeout(timer); discard(); };
  }, [path, hasPassages]);
  async function save() {
    setSaving(true);
    try {
      const page = await send<KbPage>('POST', '/kb/wiki/notes', { sources: [material.id], title: title.trim(), body: text.trim() });
      invalidate('wiki'); invalidate('materials:paper:'); close();
      toast(`Saved as a note: «${page.title}»`, 'ok', { label: 'Open', onClick: () => go('wiki', { p: page.id }) });
    } catch (error) { report(error); setSaving(false); }
  }
  return <Dialog className="r51n" title="New note from this material" onClose={() => { if (!saving) {close();} }}>
    <p className="r51n__sub">{hasPassages && 'SKAZ drafts it from the whole text and your highlights. '}Nothing is saved until you press Save.</p>
    <div className="r51n__src"><Icon name="file-text" /><span>{material.title}</span></div>
    <label className="r51n__l"><span>Title</span><input className="r51n__t" value={title} readOnly={running} spellCheck={false} maxLength={250} onChange={e => setTitle(e.target.value)} /></label>
    <label className="r51n__l"><span>Note</span><textarea rows={9} className="r51n__b" value={text} readOnly={running} aria-busy={running} maxLength={100_000} onChange={e => setText(e.target.value)} /></label>
    <div className="dialog__foot"><span className="r51n__st" aria-live="polite">{notice}</span><span className="sp" />
      <button type="button" className="btn ghost" onClick={close} disabled={saving}>Discard</button>
      <button type="button" className="btn fill" disabled={running || saving || !title.trim() || !text.trim()} onClick={() => void save()}>Save note</button></div>
  </Dialog>;
}

export function ask(m: KbMaterial, quote?: string) {
  go('chats', { m: m.id, title: m.title, prompt: quote ? `«${quote}»\n` : undefined });
}

export function ReaderActions({ material }: Pick<ViewerProps, 'material'>) {
  const [writing, setWriting] = useState(false);
  return <>
    <button type="button" className="btn line sm r51-mk" onClick={() => setWriting(true)}>Create note</button>
    <button type="button" className="btn fill sm" onClick={() => ask(material)}>Ask</button>
    {writing && <CreateNote material={material} close={() => setWriting(false)} />}
  </>;
}

// r053-paper/src/js/reader.js infoHTML and rdr-pop. Use actual library
// filenames in the tree. The original size is not the stored card size.
function About({ m }: { m: KbMaterial }) {
  const [anchor, setAnchor] = useState<HTMLElement>();
  const origin = m.origin;
  const label = 'About this material';
  const hasPages = storedDocument(m);
  const original = origin?.file_name || origin?.url || (origin?.type === 'recording' ? 'Recording' : '—');
  const available = !!origin?.url || (!!origin?.file_name && (m.kind === 'audio' || m.kind === 'video'));
  return <>
    <button type="button" className="rdr-tb" data-act="rdr-pop" data-k="info" aria-label={label} data-tip={label}
      aria-expanded={!!anchor} onClick={e => setAnchor(anchor ? undefined : e.currentTarget)}><Icon name="info" /></button>
    {anchor && <Popover anchor={anchor} onClose={() => setAnchor(undefined)} align="end" className="rdr-pp rdr-pp--info" label={label}>
      <div className="rdr-info">
        <div className="rdr-info__h"><span>Kept in SKAZ</span><b className="tnum">{materialLabel[m.kind]}</b></div>
        <dl className="rdr-kept">
          <div><dt>Text</dt><dd>{m.fragment_count ? m.title + '.md' : 'No readable text'}</dd>
            <dd className="tnum">{m.fragment_count || ''}</dd></div>
          {hasPages && <div><dt>Pages</dt><dd>material.html</dd><dd /></div>}
          <div><dt>Original</dt><dd title={original}>{original}</dd><dd className="tnum">{origin?.size_bytes ? bytes(origin.size_bytes) : ''}</dd></div>
        </dl>
        <p className="rdr-where">{origin?.url || m.folder_name}</p>
        <pre className="rdr-tree">{[m.title + '/', '  ' + m.title + '.md', '  .skaz/material.json', hasPages && '  .skaz/material.html'].filter(Boolean).join('\n')}</pre>
        {available && <div className="rdr-info__acts"><button type="button" className="btn line sm" data-act="mt-open-source"
          onClick={() => {setAnchor(undefined); openSource(m);}}>Open the original</button></div>}
      </div>
    </Popover>}
  </>;
}

function Failed({ m, reload, onClose }: { m: KbMaterial; reload: () => void; onClose: () => void }) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => ref.current ? halftone(ref.current) : undefined, []);
  const figures = useData(storedDocument(m) ? 'materials:figures:' + m.id : null,
    () => get<KbFigures>(materialPath(m.id) + '/figures'));
  const { gap } = useScanGap(m, figures.data);
  return <div className="pg rdr-pg"><div className="rdr" data-kind={m.kind}>
    <nav className="rdr-bar" aria-label="Reader">
      <button type="button" className="rdr-back" onClick={onClose}><Icon name="arrow-left" /><span>All materials</span></button>
      <span className="rdr-bar__t">{m.title}</span><div className="rdr-bar__r"><About m={m} /><ReaderActions material={m} /></div>
    </nav>
    <article className="rdr-doc"><header className="rdr-head"><p className="rdr-kicker">{materialLabel[m.kind]}</p><h1 className="rdr-title">{m.title}</h1></header>
      <div className="rdr-failed">
        {!gap && <div ref={ref} className="rdr-failed__art" data-fx="halftone" aria-hidden="true" style={{position:'relative'}} />}
        <h2>SKAZ couldn’t read this {materialLabel[m.kind].toLowerCase()}</h2>
        {gap || <p>{figures.loading ? 'Checking the saved pages…' : m.failure_reason}</p>}
        {figures.error && <p role="alert">{figures.error.message} <button type="button" className="lnk" onClick={figures.reload}>Retry</button></p>}
        <div className="rdr-failed__acts"><button type="button" className="btn fill sm" onClick={() => retryMaterial(m, reload)}>Try again</button>
          <button type="button" className="btn line sm" onClick={() => addMaterial(m.folder_id)}>Add the file instead</button>
          <button type="button" className="btn ghost sm" onClick={() => removeMaterial(m, onClose)}>Remove</button></div>
      </div></article>
  </div></div>;
}

function Material({ id, seg, onClose }: ReaderProps) {
  const { p } = useRoute();
  const { data: m, error, reload, loading } = useData('materials:reader:' + id, () => get<KbMaterial>(materialPath(id)));
  const progress = useMaterialProgress(id);
  useEffect(() => {
    if (m?.status !== 'processing' || loading || error) {return;}
    const timer = window.setTimeout(reload, 3000);
    return () => clearTimeout(timer);
  }, [m, loading, error, reload]);
  if (error || !m) {return <div className="pg"><div className="pg-in">
    <button type="button" className="rdr-back" onClick={onClose}><Icon name="arrow-left" />All materials</button>
    {error && <p role="alert">{error.message} <button type="button" className="lnk" onClick={reload}>Retry</button></p>}
  </div></div>;}
  if (m.status === 'failed') {return <Failed m={m} onClose={onClose} reload={reload} />;}
  const props: ViewerProps = { material: m, seg, at: p.t ? Number(p.t) : undefined, back: onClose, progress };
  if (['video', 'audio', 'video_link', 'recording'].includes(m.kind)) {
    // Leaving the reader clears t. Session restore keeps only the material id.
    const autoplay = p.autoplay === '1' && Number.isFinite(props.at) && m.kind !== 'video_link';
    return <Player {...props} autoplay={autoplay} />;
  }
  if (m.kind === 'image' || /\.(pptx|key)$/i.test(m.origin?.file_name ?? '')) {return <Picture {...props} />;}
  return <Article {...props} />;
}

type Sources = NonNullable<ReaderTarget['citations']>;

// chat.js readerHTML, reader-step and ask-src. Only the original icons and escaped
// library values enter this template. Paragraph numbers stay distinct from source ordinals.
function SourcePreview({ sources, onClose }: { sources:Sources; onClose:()=>void }) {
  const {rows,index,chatId,answerId} = sources;
  const citation = rows[index];
  const id = citation?.material_id ?? '';
  const seg = citation?.seg;
  const root = useRef<HTMLDivElement>(null);
  const passage = useData(citation ? 'materials:preview:' + id + ':' + seg : null,
    () => get<KbPassage>(materialPath(id) + '/passage',{seg}));
  const meta = useData(citation ? 'materials:paper:info:' + id : null,
    () => get<Page<CatalogMaterial>>('/kb/paper/materials',{id,limit:1})).data?.items[0];
  const fragments = passage.data?.fragments ?? [];
  const hit = fragments.find(item => item.seg === seg);
  const quote = hit ? citation?.quote?.trim() || hit.text.trim() : '';
  const at = citation ? position(citation) : '';
  const title = passage.data?.title ?? citation?.material_title ?? '';
  const by = [meta?.by?.split(',')[0],meta?.year].filter(Boolean).join(', ');
  const n = index + 1;
  useEffect(() => {
    const active = $$<HTMLButtonElement>('.kb-cite[data-material]').filter(button =>
      !button.disabled && button.dataset.material === id && button.dataset.seg === String(seg) &&
      (!answerId || (button.dataset.answerId === answerId && button.dataset.src === String(n))));
    active.forEach(button => button.classList.add('is-active'));
    return () => {active.forEach(button => button.classList.remove('is-active'));};
  }, [answerId,id,seg,n]);
  useEffect(() => {
    root.current?.querySelector('.is-cited')?.scrollIntoView({block:'center'});
  }, [hit,by,index]);
  if (!citation) {return null;}
  function readerHTML() {
    const disabled = rows.length < 2 ? ' disabled' : '';
    const error = passage.error?.message ?? (passage.data && !hit ? 'Source unavailable' : '');
    return `<div class="as-head">
        <span class="where">${esc(title)} · ${esc(at)}</span>
        <button type="button" class="ib sm" data-act="reader-step" data-d="-1" data-tip="Previous source" data-tip-pos="below" aria-label="Previous source"${disabled}>${ic('chevron-left')}</button>
        <button type="button" class="ib sm" data-act="reader-step" data-d="1" data-tip="Next source" data-tip-pos="below" aria-label="Next source"${disabled}>${ic('chevron-right')}</button>
        <button type="button" class="ib sm" data-act="aside-close" data-tip="Close" data-tip-pos="below" aria-label="Close">${ic('x')}</button>
      </div>
      <div class="as-body">
        ${error ? `<p role="alert">${esc(error)}</p>` : ''}
        ${quote ? `<h2 class="rd-quote">«${esc(quote)}»</h2>` : ''}
        <div class="rd-meta"><span>Source <b>${n}</b> of ${rows.length}</span>${by ? `<span>${esc(by)}</span>` : ''}</div>
        <ol class="rd-tr">${fragments.map(f => {
          const label = f.start_ms !== null ? time(f.start_ms) : f.page ? 'p. ' + f.page : '¶ ' + f.seg;
          const mark = f === hit && quote ? f.text.indexOf(quote) : -1;
          const text = mark < 0 ? esc(f.text) : esc(f.text.slice(0,mark)) + '<mark>' + esc(quote) + '</mark>' + esc(f.text.slice(mark+quote.length));
          return `<li${f === hit ? ' class="is-cited"' : ''}><time>${esc(label)}</time><span>${text}</span></li>`;
        }).join('')}</ol>
        <div class="rd-react">
          <button type="button" class="chip sm" data-act="ask-src" data-src="${n}"${chatId && quote ? '' : ' disabled'}>${ic('message-square-quote')}Ask about this</button>
          <button type="button" class="chip sm" data-act="copy-quote" data-src="${n}"${quote ? '' : ' disabled'}>${ic('copy')}Copy quote</button>
          <button type="button" class="chip sm" data-act="go" data-to="materials" data-p="m=${esc(id)}">${ic('external-link')}Open material</button>
        </div>
      </div>`;
  }
  return <div ref={root} style={{display:'contents'}} dangerouslySetInnerHTML={{__html:readerHTML()}} onClick={e => {
    const button = elementOf(e.target)?.closest('button');
    if (!button || button.disabled) {return;}
    switch (button.dataset.act) {
      case undefined: return;
      case 'reader-step': {
        const next = (index + Number(button.dataset.d) + rows.length) % rows.length;
        const row = rows[next];
        if (row) {openReader('material',row.material_id,row.seg,{...sources,index:next});}
        break;
      }
      case 'aside-close': onClose(); break;
      case 'copy-quote': void copy(quote); break;
      case 'go': go('materials',{m:id,seg}); break;
      case 'ask-src': {
        if (!chatId || !quote) {return;}
        const accepted = !window.dispatchEvent(new CustomEvent('paper:attach',{cancelable:true,
          detail:{chatId,items:[{id,title}],quote:`«${quote}» (${at}): `}}));
        if (accepted) {onClose();} else {toast('The message field is unavailable.');}
        break;
      }
    }
  }} />;
}

function Preview({ id, seg, kind, onClose }: ReaderProps) {
  const ref = useRef<HTMLDivElement>(null);
  const n = Number(seg?.replace(/^seg-/, ''));
  const passage = kind === 'material' && Number.isSafeInteger(n) && n > 0;
  const { data, error } = useData<KbPage | KbPassage | KbMaterial>(`${kind === 'wiki' ? 'wiki' : 'materials'}:preview:${id}:${passage ? n : ''}`, () =>
    kind === 'wiki' ? get<KbPage>(`/kb/wiki/pages/${encodeURIComponent(id)}`) : passage
      ? get<KbPassage>(materialPath(id) + '/passage', { seg: n }) : get<KbMaterial>(materialPath(id)));
  useEffect(() => { ref.current?.querySelector('.is-cited')?.scrollIntoView({block: 'center'}); }, [data, seg]);
  const open = () => kind === 'wiki' ? go('wiki', { p: id, seg }) : go('materials', { m: id, seg });
  return <>
    <div className="as-head"><span className="where">{data?.title}</span>
      <button type="button" className="ib sm" aria-label={kind === 'wiki' ? 'Open page' : 'Open material'} onClick={open}><Icon name="external-link" /></button>
      <button type="button" className="ib sm" aria-label="Close" onClick={onClose}><Icon name="x" /></button></div>
    <div className="as-body" ref={ref}>{error && <p role="alert">{error.message}</p>}
      {data && ('blocks' in data ? <div className="wk-body t-read">{data.blocks.map(b => <p key={b.id} className={b.id === seg ? 'is-cited' : ''}>{b.text}</p>)}</div>
        : <ol className="rd-tr">{data.fragments.slice(0, 60).map(f => <li key={f.id} className={f.seg === n || f.id === seg ? 'is-cited' : ''}>
          <time>{typeof f.start_ms === 'number' ? time(f.start_ms) : f.page ? 'p. ' + f.page : '¶ ' + f.seg}</time><span>{f.text}</span></li>)}</ol>)}
      <div className="rd-react"><button type="button" className="chip sm" onClick={open}><Icon name="external-link" />{kind === 'wiki' ? 'Open page' : 'Open material'}</button></div>
    </div>
  </>;
}

export default function Reader(props: ReaderProps) {
  return <Suspense fallback={null}>{props.aside && props.citations ? <SourcePreview sources={props.citations} onClose={props.onClose} />
    : props.aside ? <Preview key={props.id} {...props} />
    : props.kind === 'wiki' ? <WikiPage key={props.id} {...props} /> : <Material key={props.id} {...props} />}</Suspense>;
}
