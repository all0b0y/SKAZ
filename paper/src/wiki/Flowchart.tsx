import { lazy, Suspense, useEffect, useId, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { go, invalidate, report, send } from '../core';
import { AnimalLoader } from '../shared/AnimalLoader';
import type { KbFigure, KbFigureDiagram } from '../types';
import { materialPath } from './data';
import type { ImageTransform } from './imageTransform';
import { useRedrawSettings } from './redraw';

const Diagram = lazy(async () => ({ default: (await import('../shared/diagram')).Diagram }));
const names = {codex:'Codex', opencode:'OpenCode', hermes:'Hermes'};
type Result = KbFigureDiagram;
type Candidate = { diagram_candidate?: boolean; diagram?: Result|null; diagrams?: Array<Result> };
export function hasFlowchart(item?:Candidate) {
  return !!(item?.diagram_candidate || item?.diagram || item?.diagrams?.length);
}
function present(result?: Result | null): result is Result {
  return !!result?.agent && !result.reason && Number.isSafeInteger(result.total)
    && result.total > 0 && result.matched === result.total && !!result.mermaid?.trim();
}
function originalOrientation(value?:string): ImageTransform {
  const angle = Number.parseInt(value || '0',10);
  return {rotate:angle === 90 || angle === 180 || angle === 270 ? angle : 0,
    flipX:!!value?.includes('x'), flipY:!!value?.includes('y')};
}

export function Flowchart({id, figure, region, transform, original}: {
  id:string; figure:KbFigure; region?:number; transform:ImageTransform; original:(orientation:ImageTransform)=>ReactNode;
}) {
  const area: Candidate = region === undefined ? figure : figure.regions[region] ?? {};
  const settings = useRedrawSettings(!!area.diagram_candidate);
  const choice = settings.data?.choice;
  const engine = choice && names[choice.engine];
  const description = useId();
  const base = materialPath(id) + '/figures/' + encodeURIComponent(figure.id);
  const path = base + (region === undefined ? '' : '/regions/' + region) + '/diagram';
  const orientation = String(transform.rotate) + (transform.flipX ? 'x' : '') + (transform.flipY ? 'y' : '');
  const key = [path, orientation, engine, choice?.model, choice?.effort].join('|');
  const [state, update] = useState<{key:string; result?:Result; error?:string; pending?:boolean}>();
  const [removed, remove] = useState<Array<string>>([]);
  const [selected, select] = useState<{key:string; variant?:string}>();
  const active = useRef<string | undefined>(undefined);
  const current = state?.key === key ? state : undefined;
  const pending = current?.pending;
  const variants = [current?.result,...(area.diagrams ?? []),area.diagram].filter(present)
    .filter((r,i,all) => !removed.includes(r.variant || '') && all.findIndex(v=>v.variant === r.variant) === i);
  const matched = variants.find(r => r.agent === engine && r.model === choice?.model
    && (r.effort ?? null) === (choice?.effort ?? null) && r.orientation === orientation);
  const result = variants.find(r => selected?.key === key && r.variant === selected.variant) || matched || variants[0];
  const reason = settings.data?.reason || settings.error?.message;
  const displayName = [engine,choice?.model,choice?.effort].filter(Boolean).join(' · ');
  const status = pending ? 'Redrawing with ' + displayName + '…' : reason || (!choice ?
    'Choose an image model to redraw diagrams.' : 'Sends only this crop and the text inside it to ' + displayName + '.');
  useEffect(() => {
    return () => {
      const operation = active.current;
      active.current = undefined;
      if (operation) {
        update(old=>old?.key === key ? undefined : old);
        void send('DELETE', base + '/requests/' + operation).catch(report);
      }
    };
  },[base,key]);
  async function draw() {
    if (!choice || reason || active.current || !area.diagram_candidate) {return;}
    const operation = crypto.randomUUID();
    active.current = operation;
    update({key,pending:true});
    try {
      const next = await send<Result>('POST',path,{choice,orientation,operation,retry:!!matched});
      if (active.current !== operation) {return;}
      if (present(next)) {
        select({key,variant:next.variant});
        remove(old => old.filter(v => v !== next.variant));
        update({key,result:next});
        invalidate('materials:figures:' + id, 'watch');
      } else {
        update({key,error:(next as Result).reason || 'The labels could not be confirmed in this crop.'});
      }
    } catch {
      if (active.current === operation) {update({key,error:'Could not redraw this diagram. Try again.'});}
    } finally {
      if (active.current === operation) {active.current = undefined;}
    }
  }
  function cancel() {
    const operation = active.current;
    active.current = undefined;
    update({key});
    if (operation) {void send('DELETE',base + '/requests/' + operation).catch(report);}
  }
  async function discard(item:Result) {
    try {
      await send('DELETE',base + '/diagrams/' + (region ?? -1) + '/' + (item.variant || 'legacy'));
      remove(old => [...old,item.variant || '']);
      select(undefined);
      invalidate('materials:figures:' + id, 'watch');
    } catch (error) {report(error);}
  }
  return <section>
    {area.diagram_candidate && <div className="f52__diagram">
      <button type="button" className="btn line sm" aria-describedby={description}
        disabled={!!pending || !!reason || !choice || settings.loading} onClick={() => void draw()}>
        {matched ? 'Redraw again' : 'Redraw as a diagram'}</button>
      <span id={description} className="t-meta" role="status">{pending && <AnimalLoader size="inline"/>}{status}</span>
      {pending ? <button type="button" className="btn ghost sm" onClick={cancel}>Cancel</button>
        : <button type="button" className="btn ghost sm" onClick={() => go('settings',{tab:'models',row:'redraw-model'})}>Redraw model</button>}
    </div>}
    {current?.error && <p className="t-meta" role="alert">{current.error}</p>}
    {result && <>
      <div className="f52__diagram">
        {variants.length > 1 && <select aria-label="Saved redraw" value={result.variant}
          onChange={e=>select({key,variant:e.currentTarget.value})}>
          {variants.map(r=><option key={r.variant} value={r.variant}>{[r.agent,r.model,r.effort,r.orientation].filter(Boolean).join(' · ')}</option>)}
        </select>}
        <span className="t-meta">{result.edges_verified && result.variant ? 'Labels and connections checked' :
          'Connections unverified. Compare with the original.'}</span>
        <button type="button" className="btn ghost sm" disabled={pending} onClick={()=>void discard(result)}>Discard redraw</button>
      </div>
      <div style={{display:'grid',gridTemplateColumns:'repeat(auto-fit,minmax(min(17rem,100%),1fr))', gap:'1rem',alignItems:'center'}}>
        {(region !== undefined || (result.orientation || '0') !== orientation) &&
          original(originalOrientation(result.orientation))}
        <Suspense fallback={<AnimalLoader size="panel"/>}><Diagram source={result.mermaid?.trim() ?? ''}
          pdfCaption={'Redrawn by ' + [result.agent,result.model,result.effort].filter(Boolean).join(' · ') +
            ' · ' + result.matched + ' of ' + result.total + ' labels'}/></Suspense>
      </div>
    </>}
  </section>;
}
