import { AnimalLoader } from '../shared/AnimalLoader';
import { lazy, Suspense, useEffect, useRef, useState } from 'react';
import { addMaterial, Dialog, get, go, Icon, invalidate, Popover, report, send, toast, useData, useRoute } from '../core';
import type { ReaderTarget } from '../shared/state';
import { SourcePreview } from './SourcePreview';
import { Freshness } from './ReadingNotices';
import { openSource, removeMaterial, retryMaterial, useMaterialProgress, useMaterialPosition } from '../materials/actions';
import { bytes } from '../materials/catalog';
import { halftone } from '../settings/halftone.js';
import type { ImageTransform } from './imageTransform';
import type { KbAnchor, KbClipRect, KbDraftJob, KbFigures, KbMaterial, KbPage, KbPassage } from '../types';
import { materialLabel, materialPath, time } from './data';
import { storedDocument, useScanGap } from './ScanGap';

const WikiPage = lazy(() => import('./WikiPage'));
const Article = lazy(() => import('./Article'));
const Picture = lazy(() => import('./Picture'));
const Player = lazy(() => import('./Player'));

export type ReaderProps = ReaderTarget & { aside?: boolean; onClose: () => void };
export type ViewerProps = {
  material: KbMaterial; seg?: string; at?: number; autoplay?: boolean;
  position?: number | null; back: () => void; progress: (percent: number) => void;
};

export function CreateNote({ material, close }: { material: KbMaterial; close: () => void }) {
  const [title, setTitle] = useState(material.title);
  const [text, setText] = useState('');
  const [hasPassages] = useState(() => !!material.fragment_count || !!material.fragments.length);
  const [running, setRunning] = useState(false);
  const edited = useRef(false);
  const titleChanged = useRef(false);
  const [saving, setSaving] = useState(false);
  const [notice, setNotice] = useState(hasPassages ? '' : 'No passages to draft from. You can write your own note.');
  const path = materialPath(material.id) + '/note-drafts';
  useEffect(() => {
    // DraftJobs reads indexed source passages only. A scan without passages can still have a handwritten note.
    if (!hasPassages || !running) {return;}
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
        if (edited.current) {setRunning(false); setNotice('Your edits were kept.'); return;}
        if (!titleChanged.current) {setTitle(job.draft.title);}
        setText(job.draft.body);
        setRunning(false); setNotice('Draft ready — edit it as you like');
      } else {failed(new Error(job.error || 'Draft unavailable.'));}
    };
    queueMicrotask(() => { if (active) {void send<KbDraftJob>('POST', path).then(update, failed);} });
    return () => { active = false; clearTimeout(timer); discard(); };
  }, [path, hasPassages, running]);
  async function save() {
    setSaving(true);
    try {
      const page = await send<KbPage>('POST', '/kb/wiki/notes', { sources: [material.id], title: title.trim(), body: text.trim() });
      invalidate('wiki'); invalidate('materials:paper:'); close();
      toast(`Saved as a note: «${page.title}»`, 'ok', { label: 'Open', onClick: () => go('wiki', { p: page.id }) });
    } catch (error) { report(error); setSaving(false); }
  }
  return <Dialog className="r51n" title="New note from this material" onClose={() => { if (!saving) {close();} }}>
    <p className="r51n__sub">{hasPassages && 'Write your own note or request a draft based on this material. '}Nothing is saved until you press Save.</p>
    <div className="r51n__src"><Icon name="file-text" /><span>{material.title}</span></div>
    <label className="r51n__l"><span>Title</span><input className="r51n__t" value={title} readOnly={saving} spellCheck={false} maxLength={250} onChange={e => {titleChanged.current = true; setTitle(e.target.value);}} /></label>
    <label className="r51n__l"><span>Note</span><textarea rows={9} className="r51n__b" value={text} readOnly={saving} aria-busy={running} maxLength={100_000} onChange={e => {edited.current = true; setText(e.target.value); if (running) {setRunning(false); setNotice('Draft cancelled. Your edits were kept.');}}} /></label>
    {hasPassages && <button type="button" className="btn line sm" disabled={saving || (!running && !!text)}
      onClick={() => {
        edited.current = false;
        setNotice(running ? 'Draft cancelled.' : 'Writing the draft…');
        setRunning(!running);
      }}>{running ? 'Cancel draft' : 'Generate draft'}</button>}
    <div className="dialog__foot"><span className="r51n__st" aria-live="polite">{notice}</span><span className="sp" />
      <button type="button" className="btn ghost" onClick={close} disabled={saving}>Discard</button>
      <button type="button" className="btn fill" disabled={running || saving || !title.trim() || !text.trim()} onClick={() => void save()}>Save note</button></div>
  </Dialog>;
}

type Address = {
  kind:'area'|'figure'|'text'|'moment'|'slide'; page?:number; slide?:number;
  figure_id?:string; region?:number; orientation?:ImageTransform; rect?:KbClipRect;
  start_ms?:number; end_ms?:number; ranges?: Array<Omit<KbAnchor, 'quote'>>;
};

export function ask(m: KbMaterial, quote?: string, address?:Address) {
  const version = m.version;
  const box = address?.rect;
  const orient = address?.orientation;
  const where = [
    address?.slide ? 'Slide ' + address.slide : address?.page ? 'p. ' + address.page : '',
    address?.figure_id,
    address?.region !== undefined ? 'Region ' + (address.region + 1) : '',
    box && 'Area (x, y, w, h) ' + [box.x, box.y, box.w, box.h].map(v => +(v*100).toFixed(2) + '%').join(', '),
    orient?.rotate ? orient.rotate + '°' : '', orient?.flipX && 'flipped horizontally', orient?.flipY && 'flipped vertically',
  ].filter(Boolean).join(' · ');
  const message = [where, quote].filter(Boolean).join('\n');
  go('chats', {m:m.id, title:m.title, prompt:message ? '«' + message + '»\n' : undefined,
    readerAnchor: address && version ? JSON.stringify({...address, material_id:m.id, version}) : undefined});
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
      <Freshness id={m.id} />
      <div className="rdr-failed">
        {!gap && <div ref={ref} className="rdr-failed__art" data-fx="halftone" aria-hidden="true" style={{position:'relative'}} />}
        <h2>SKAZ couldn’t read this {materialLabel[m.kind].toLowerCase()}</h2>
        {gap || <p>{figures.loading ? <><AnimalLoader size="inline"/> Checking the saved pages…</> : m.failure_reason}</p>}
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
  const position = useMaterialPosition(id);
  useEffect(() => {
    if (m?.status !== 'processing' || loading || error) {return;}
    const timer = window.setTimeout(reload, 3000);
    return () => clearTimeout(timer);
  }, [m, loading, error, reload]);
  if (error || !m) {return <div className="pg"><div className="pg-in">
    <button type="button" className="rdr-back" onClick={onClose}><Icon name="arrow-left" />All materials</button>
    {error ? <p role="alert">{error.message} <button type="button" className="lnk" onClick={reload}>Retry</button></p>
      : <AnimalLoader size="panel" label="Loading material…"/>}
  </div></div>;}
  if (m.status === 'failed') {return <Failed m={m} onClose={onClose} reload={reload} />;}
  const props: ViewerProps = { material: m, seg, at: p.t ? Number(p.t) : undefined, back: onClose, progress, position };
  // SKAZ keeps no playable copy of audio: its transcript reads like an article, with timestamps.
  if (['video', 'video_link'].includes(m.kind)) {
    // Leaving the reader clears t. Session restore keeps only the material id.
    const autoplay = p.autoplay === '1' && Number.isFinite(props.at) && m.kind !== 'video_link';
    return <Player {...props} autoplay={autoplay} />;
  }
  if (m.kind === 'image' || /\.(pptx|key)$/i.test(m.origin?.file_name ?? '')) {return <Picture {...props} />;}
  return <Article {...props} />;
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
      {!data && !error && <AnimalLoader size="panel" label="Loading preview…"/>}
      {data && ('blocks' in data ? <div className="wk-body t-read">{data.blocks.map(b => <p key={b.id} className={b.id === seg ? 'is-cited' : ''}>{b.text}</p>)}</div>
        : <ol className="rd-tr">{data.fragments.slice(0, 60).map(f => <li key={f.id} className={f.seg === n || f.id === seg ? 'is-cited' : ''}>
          <time>{typeof f.start_ms === 'number' ? time(f.start_ms) : f.page ? 'p. ' + f.page : '¶ ' + f.seg}</time><span>{f.text}</span></li>)}</ol>)}
      <div className="rd-react"><button type="button" className="chip sm" onClick={open}><Icon name="external-link" />{kind === 'wiki' ? 'Open page' : 'Open material'}</button></div>
    </div>
  </>;
}

export default function Reader(props: ReaderProps) {
  return <Suspense fallback={<AnimalLoader size={props.aside ? "panel" : "page"}/>}>{props.aside && props.citations ? <SourcePreview sources={props.citations} onClose={props.onClose} />
    : props.aside ? <Preview key={props.id} {...props} />
    : props.kind === 'wiki' ? <WikiPage key={props.id} {...props} /> : <Material key={props.id} {...props} />}</Suspense>;
}
