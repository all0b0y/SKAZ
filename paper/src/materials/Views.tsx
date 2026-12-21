import { isElement } from '../shared/dom';
import { memo, useMemo, useState } from 'react';
import type { HTMLAttributes, MutableRefObject } from 'react';
import { Icon, get, go, report, send, toast, useLook } from '../core';
import type { useFinder } from '../core';
import { PublicationPopover } from '../explore/Publication';
import { publicationDay } from '../explore/publicationDate';
import { Picker } from './Controls';
import { changed, modifyOne } from './actions';
import { STUDY_KIND, WIKI_KIND } from '../reference/core';
import { coverHTML, materialRow, paneHTML, tilt } from './reference';
import { catalogDate, catalog, kindOf, present, sizeOf, stageLabel, usePages } from './catalog';
import type { Material, Page } from './catalog';

function Status({item}: {item: Material}) {
  if (!item.issue && item.status === 'ready') {return null;}
  const tone = item.status === 'processing' ? 'accent' : item.status === 'failed' ? 'danger' : 'warn';
  const label = item.status === 'processing' ? 'Reading' + (item.progress === null ? '' : ' · ' + item.progress + '%') : stageLabel(item);
  return <span className="mst" data-tone={tone}><i aria-hidden="true"/>{label}</span>;
}

export type Finder = MutableRefObject<ReturnType<typeof useFinder>['row']>;
type RowProps = {item: Material; finder: Finder; picked: boolean; shelf: boolean};

// Keep events connected to the latest Finder selection without rebuilding all
// previously painted rows when only the highlighted row or last page changes.
export const Row = memo(function Row({item, finder, picked, shelf}: RowProps) {
  const id = item.id;
  const events = useMemo(() => {
    const row = () => finder.current(id);
    return {
      ...row(),
      onClick: e => row().onClick?.(e),
      onDoubleClick: e => row().onDoubleClick?.(e),
      onMouseDown: e => row().onMouseDown?.(e),
      onContextMenu: e => row().onContextMenu?.(e),
      onKeyDown: e => row().onKeyDown?.(e),
    } satisfies HTMLAttributes<HTMLElement>;
  }, [finder, id]);
  const m = present(item);
  const props = {...events, 'aria-selected': picked, 'data-id': id, draggable: true};
  if (shelf) {return <div className="m50s__it" role="listitem" data-id={id} aria-selected={picked}
    style={{contentVisibility: 'auto', containIntrinsicSize: 'auto 246px', overflowClipMargin: '24px'}}>
    <button type="button" className="m50s__b" data-act="m50-pick" {...props} aria-label={item.title}>
    <span style={{display:'contents'}} dangerouslySetInnerHTML={{__html: coverHTML(m)}}/>
    <span className="m50s__t">{item.title}</span>
    <span className="m50s__m">{item.status === 'ready' ? item.by?.split(',')[0] || item.source : <Status item={item}/>}</span>
    </button>
  </div>;}
  return <tr className="row mt-row" data-row-act="m50" {...props} aria-label={item.title}
    dangerouslySetInnerHTML={{__html: materialRow(m)}}/>;
});

export function Shelf({children}: {children: React.ReactNode}) {
  const full = useLook().motion === 'full';
  return <div className="m50-shelf"><div className="m50s" role="list"
    onPointerMove={full ? tilt : undefined}
    onPointerOut={e => {
      if (!isElement(e.target)) {return;}
      const button = e.target.closest('.m50s__b');
      const cover = button?.querySelector<HTMLElement>('.m50c');
      if (cover && !(isElement(e.relatedTarget) && button?.contains(e.relatedTarget))) {cover.style.transform = '';}
    }}>
    {children}
  </div></div>;
}

const refs = {...WIKI_KIND, ...STUDY_KIND};
type Reference = {id: string; title: string; kind: string};
const study = (r: Reference) => r.kind === 'deck' || r.kind === 'test';
function refRow(r: Reference) {
  const [icon, name] = refs[r.kind] ?? ['file-text','Page'];
  return <button type="button" key={r.id} className="ref" data-id={r.id} onClick={() => study(r) ? go('study', r.kind === 'test' ? {test: r.id} : {d: r.id}) : go('wiki', {p: r.id})}>
    <Icon name={icon ?? 'file-text'}/><span className="t">{r.title}</span><span className="m">{study(r) ? 'Study' : 'Wiki'} · {name}</span>
  </button>;
}

export function Inspector({item, onOpen}: {item: Material; onOpen: () => void}) {
  const {items, footer, loading, failed} = usePages<Reference>('materials:paper:refs:' + item.id,
    after => get<Page<Reference>>(catalog + '/' + encodeURIComponent(item.id) + '/refs', {after_id: after?.id, limit: 32}), 'Loading references…');
  const [anchor,setAnchor]=useState<HTMLElement>();
  const [retrying,setRetrying]=useState(false);
  async function retryWiki() {
    if (retrying) {return;}
    setRetrying(true);
    try {
      await send('POST','/kb/materials/'+encodeURIComponent(item.id)+'/ingest');
      changed();
      toast('Updating Wiki · '+item.title);
    } catch (error) {report(error);}
    finally {setRetrying(false);}
  }
  const pages = items.filter(row => !study(row));
  const decks = items.filter(study);
  return <div className="m50p__in" data-id={item.id}>
    <div style={{display: 'contents'}} onClick={event => {
      if (!isElement(event.target)) {return;}
      const act = event.target.closest<HTMLElement>('[data-act]')?.dataset.act;
      if (act === 'mt-open') {onOpen();}
      if (act === 'm50-ask') {go('chats', {m: item.id, title: item.title});}
      if (act === 'm50-cards') {go('study', {m: item.id});}
    }} dangerouslySetInnerHTML={{__html: paneHTML({...present(item), id: item.id})}}/>
    {(item.issue==='paused' || item.issue==='interrupted' || item.issue==='ingest_failed') &&
      <button type="button" className="btn line sm mt-retry" disabled={retrying}
        onClick={()=>void retryWiki()}>{item.issue==='paused' ? 'Resume Wiki' : 'Retry Wiki'}</button>}
    <dl className="m50p__dl">
      <div><dt>Kind</dt><dd>{kindOf(item)[1]} · {sizeOf(item)}</dd></div>
      <div><dt>Source</dt><dd style={{overflowWrap: 'anywhere'}}>{item.source || '—'}</dd></div>
      <div><dt>Published</dt><dd>
        <button type="button" className="d" aria-haspopup="dialog" aria-expanded={!!anchor}
          onClick={event=>setAnchor(anchor?undefined:event.currentTarget)}>{catalogDate(item)||'Set date'}</button>
        {anchor && <PublicationPopover materialId={item.id} title={item.title} createdAt={item.created_at}
          anchor={anchor} onClose={()=>setAnchor(undefined)}/>}
      </dd></div>
      <div><dt>Added</dt><dd>{publicationDay(item.created_at)}</dd></div>
      <div><dt>Folder</dt><dd><Picker label="Folder" selected={item.folder_id} caption={item.folder_name}
        onPick={(id, name) => void modifyOne(item, {folder_id: id}).then(() => toast(`Moved to «${name}»`)).catch(report)}/></dd></div>
    </dl>
    <h3 className="m50p__h">In the wiki</h3>
    {pages.length ? <div className="m50p__refs">{pages.map(refRow)}</div>
      : !loading && !failed && !item.wiki && <p className="t-meta">Not cited yet.</p>}
    {!!decks.length && <><h3 className="m50p__h">Study</h3><div className="m50p__refs">{decks.map(refRow)}</div></>}
    {footer}
  </div>;
}
