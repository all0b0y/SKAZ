import { useEffect, useRef, useState } from 'react';
import { Popover, get, invalidate, send, useRoute } from '../core';
import { AnimalLoader } from '../shared/AnimalLoader';
import type { KbEndpoints, KbPublicationDate } from '../types';
import { publicationDay, publicationEvidence, publicationLabel, publicationPath, publicationYear } from './publicationDate';
import './publication.css';

type Update = KbEndpoints['PUT /kb/materials/{material_id}/publication' | 'PUT /kb/explore/findings/{finding_id}/publication'];
type Read = KbEndpoints['GET /kb/materials/{material_id}/publication'];
export type PublicationChange = {materialId?:string; findingId?:string; publication:KbPublicationDate};
declare global {
  interface WindowEventMap {
    'paper:publication': CustomEvent<PublicationChange>;
  }
}

type Work = {materialId?:string; findingId?:string; title:string; createdAt:string; publication?:KbPublicationDate};
type Options = Work & {anchor:HTMLElement; onClose:()=>void};

export function Publication({year,...work}: Work & {year?:number|null}) {
  const [anchor, set] = useState<HTMLElement|null>(null);
  const {label,note} = work.publication ? publicationLabel(work.publication) : {label:year ?? 'No date',note:''};
  return <>
    <button type="button" className="d" aria-haspopup="dialog" aria-expanded={!!anchor}
      onClick={event => {event.stopPropagation(); set(anchor ? null : event.currentTarget);}}>
      {label}{note && <small>{note}</small>}
    </button>
    {anchor && <PublicationPopover {...work} anchor={anchor} onClose={()=>set(null)}/>}
  </>;
}

export function PublicationPopover(props: Options) {
  const {anchor,title,onClose,materialId,findingId} = props;
  const path = publicationPath(materialId,findingId);
  return <Popover anchor={anchor} label="Publication date" className="x54-set" onClose={onClose}>
    <b style={{fontSize:15}}>{title}</b>
    {path && <Editor key={path} {...props} path={path}/>}
  </Popover>;
}

function Editor({publication,materialId,findingId,path,createdAt,onClose}: Options & {path:string}) {
  const {s} = useRoute();
  const [loaded, set] = useState<KbPublicationDate>();
  const [tries, retry] = useState(0);
  const [error, fail] = useState('');
  const [editing, edit] = useState(false);
  const [input, type] = useState('');
  const [busy, save] = useState(false);
  const active = useRef(true);
  const value = publication ?? loaded;
  const year = publicationYear(input);

  // Materials rows carry the year only. Read the saved evidence on demand.
  useEffect(() => {
    active.current = true;
    let current = true;
    if (!publication && materialId) {
      void get<Read['response']>(path).then(
        result => {if (current) {set(result.publication);}},
        () => {if (current) {fail('Could not load the publication date.');}},
      );
    }
    return () => {current = active.current = false;};
  },[path,materialId,publication,tries]);

  async function update(body:Update['body']) {
    if (busy) {return;}
    save(true);
    fail('');
    try {
      const next = await send<Update['response']>('PUT',path,body);
      window.dispatchEvent(new CustomEvent<PublicationChange>('paper:publication',
        {detail:{materialId,findingId,publication:next}}));
      if (materialId) {invalidate('materials:explore:radar:');}
      if (materialId && (s !== 'materials' || !active.current)) {
        invalidate('materials:paper:list:');
        invalidate('materials:paper:focus:' + materialId);
      }
      if (active.current) {onClose();}
    } catch (error_) {
      fail(error_ instanceof Error ? error_.message : 'Could not save the publication date.');
      save(false);
    }
  }

  if (!value) {return error ? <p role="alert">{error} <button type="button" className="btn sm"
    onClick={()=>{fail('');retry(n=>n+1);}}>Retry</button></p> : <AnimalLoader size="panel" label="Loading publication date…"/>;}
  const {published,from} = publicationLabel(value);
  const evidence = publicationEvidence(value,!!materialId);
  return <>
    <ul>
      {!evidence ? <>
        <li><span>Published</span><small>{published}</small></li>
        <li><span>Where from</span><small>{from}</small></li>
      </> : <>
        <li><span>In the file</span><small>{evidence.file}</small></li>
        <li><span>In the text</span><small>{evidence.text}</small></li>
        <li><span>Open catalogues</span><small>—</small></li>
      </>}
      <li><span>Added to SKAZ</span><small>{publicationDay(createdAt)}</small></li>
    </ul>
    {!evidence && !editing ? <button type="button" className="btn sm"
      onClick={()=>{type(value.year?.toString() ?? ''); edit(true);}}>Change</button> : <>
      <form style={{display:'flex',gap:8,alignItems:'center'}} onSubmit={event=>{
        event.preventDefault();
        if (year) {void update({year});}
      }}>
        <span className="field line" style={{flex:1}}>
          <input placeholder="Year, e.g. 2014" aria-label="Year" inputMode="numeric" autoFocus
            required disabled={busy} value={input} onChange={event=>type(event.currentTarget.value)}/>
        </span>
        <button type="submit" className="btn fill" disabled={busy || !year}>Save</button>
      </form>
      <button type="button" className="b54-more" style={{marginTop:12}} disabled={busy}
        onClick={()=>void update({none:true})}>It has no date, stop asking</button>
      {error && <p role="alert">{error}</p>}
    </>}
  </>;
}
