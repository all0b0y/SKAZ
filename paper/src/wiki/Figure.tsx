import { AnimalLoader } from '../shared/AnimalLoader';
import { wireWipe } from './r053.js';
import { Fragment, memo, useEffect, useId, useMemo, useRef, useState } from 'react';
import type { CSSProperties, ReactNode } from 'react';
import { Dialog, get, Icon, report, send, toast, useData } from '../core';
import type { KbAxis, KbChartData, KbClip, KbClipRect, KbFigure, KbFigures, KbMaterial, KbPageImage, KbTextRegions } from '../types';
import { Area, clamp, rectStyle } from './Clips';
import type { Clips } from './Clips';
import { copy, materialPath } from './data';
import {
  figureTransformKey,
  pageTransformKey,
  svgCropTransform,
  transformRect,
  useImageTransform,
} from './imageTransform';
import type { ImageTransform } from './imageTransform';
import { OrientationControls } from './OrientationControls';
import { ask } from './Reader';

export { OrientationControls };

import { Flowchart, hasFlowchart } from './Flowchart';

function useImage(id: string, page: number, width: number) {
  return useData(`reader:image:${id}:${page}:${width}`,
    () => get<KbPageImage>(materialPath(id) + '/pages/' + page, { width }));
}

export function PageCrop({ id, page, rect, full = false, transform }: {
  id: string; page: number; rect?: KbClipRect; full?: boolean; transform?: ImageTransform;
}) {
  const clipId = useId();
  const { data, error } = useImage(id, page, full ? 1250 : 360);
  if (!data) {return <div style={{ aspectRatio:'1.6' }} className="t-meta">
    {error?.message ?? (full ? <AnimalLoader size="panel" label="Loading…"/> : 'Loading…')}
  </div>;}
  const r = rect ?? { x: 0, y: 0, w: 1, h: 1 };
  const layout = svgCropTransform(data.width, data.height, r, transform);
  if (!layout.transformed) {
    return <svg className="f52-svg" viewBox={layout.viewBox}
      role="img" aria-label={'Original · p. ' + page}>
      <image width={data.width} height={data.height} href={data.image} />
    </svg>;
  }
  const svgStyle: CSSProperties & { '--f52-ar': string } = {
    '--f52-ar': String(layout.width / Math.max(1, layout.height)),
  };
  return <svg className="f52-svg" data-transformed="true" viewBox={layout.viewBox} style={svgStyle}
    role="img" aria-label={'Original · p. ' + page}>
    <defs>
      <clipPath id={clipId}>
        <rect x={layout.crop.x} y={layout.crop.y} width={layout.crop.w} height={layout.crop.h} />
      </clipPath>
    </defs>
    <g transform={layout.groupTransform}>
      <image width={data.width} height={data.height} href={data.image} clipPath={`url(#${clipId})`} />
    </g>
  </svg>;
}

function transform(axis: KbAxis, values: Array<number|string>, zero = false) {
  if (axis.scale === 'category' || values.some(v => typeof v === 'string')) {
    const order = new Map([...new Set([...axis.ticks.map(t => t.value), ...values])].map((v,i) => [v, i]));
    return (v: string|number) => ((order.get(v) ?? 0) + .5) / order.size;
  }
  const numbers = values.flatMap(value => {
    const x = Number(value);
    return Number.isFinite(x) && (axis.scale !== 'log' || x > 0) ? [x] : [];
  });
  const map = (v: number) => axis.scale === 'log' ? Math.log(Math.max(Number.EPSILON, v)) : v;
  if (zero && axis.scale !== 'log') {numbers.push(0);}
  const low = map(axis.min ?? numbers.reduce((a,b) => Math.min(a,b), numbers[0] ?? 0));
  const high = map(axis.max ?? numbers.reduce((a,b) => Math.max(a,b), numbers[0] ?? 1));
  return (v: number|string) => high === low ? .5 : clamp((map(Number(v)) - low) / (high - low));
}
// figs52.js fig2Redrawn / fig3Redrawn. Project real ticks and values to the original page bounds.
const Chart = memo(function Chart({ data, orientation }: { data: KbChartData; orientation:ImageTransform }) {
  const layout = svgCropTransform(600,320,{x:0,y:0,w:1,h:1},orientation);
  const points = data.series.flatMap(s => s.points);
  if (!points.length) {return null;}
  const x = transform(data.x, points.map(p => p.x));
  const y = transform(data.y, points.map(p => p.y), data.chart === 'bar');
  const X = (v: number|string) => 600 * x(v);
  const Y = (v: number|string) => 320 * (1 - y(v));
  const base = Y(data.y.ticks.at(-1)?.value ?? 0);
  const width = Math.min(42, 350 / points.length);
  return <svg className="f52-svg f52-ours" style={{ height:'100%', background:'var(--kb-pane)' }} viewBox={layout.viewBox} preserveAspectRatio="none" data-points={points.length} role="img" aria-label={data.chart}>
    <g transform={layout.groupTransform}>
    <rect className="f52-bg" width={600} height={320} />
    <g className="f52-grid">{data.y.ticks.map((t,i) =>
      <path key={i} d={`M${X(data.x.ticks[0]?.value ?? 0)} ${Y(t.value)}H600`} />)}</g>
    <g className="f52-ax">
      {data.y.ticks.map((t,i) =>
        <text key={i} x={Math.max(14,X(data.x.ticks[0]?.value ?? 0)-6)} y={clamp(Y(t.value)+3,10,310)} textAnchor="end">{t.label}</text>)}
      {data.x.ticks.map((t,i) => <text key={i} x={clamp(X(t.value),6,594)} y={Math.min(315, base+18)} textAnchor="middle">{t.label}</text>)}
      <text x={310} y={313} textAnchor="middle">{data.x.label}</text>
      <text transform="translate(14 150) rotate(-90)" textAnchor="middle">{data.y.label}</text>
    </g>
    <line className="f52-base" x1={X(data.x.ticks[0]?.value ?? 0)} x2={600} y1={base} y2={base} />
    {data.series.map((s,i) => {
      const color = i % 2 ? 'var(--kb-accent)' : 'var(--kb-muted-strong)';
      const keyX = 52 + i * 492 / data.series.length;
      return <g key={i} className={i % 2 ? 'f52-s2' : 'f52-s1'} fill={color}>
        <g className="f52-key">
          <circle className={i % 2 ? 'f52-k2' : 'f52-k1'} cx={keyX} cy={20} r={i % 2 ? 4.5 : 4} />
          <text x={keyX+12} y={24}>{s.name}</text>
        </g>
        {data.chart === 'line' && <polyline fill="none" stroke={color} strokeWidth={3} strokeLinecap="round" strokeDasharray="0 7"
          points={s.points.map(p => X(p.x) + ',' + Y(p.y)).join(' ')} />}
        {(data.chart !== 'line' || points.length < 200) && s.points.map((p,j) => data.chart === 'bar' ?
          <rect key={j} className={i || j ? 'f52-bar is-on' : 'f52-bar'} rx={3} x={X(p.x) + width * (i - data.series.length / 2)}
            width={width} y={Math.min(base,Y(p.y))} height={Math.abs(base - Y(p.y))}>
            <title>{s.name} · {p.x}: {p.y}</title>
          </rect> :
          <circle key={j} cx={X(p.x)} cy={Y(p.y)} r={points.length > 200 ? 1.5 : i % 2 ? 4.5 : 4}>
            <title>{s.name} · {p.x}: {p.y}</title>
          </circle>)}
      </g>;
    })}
    </g>
  </svg>;
});

type View = 'orig' | 'ours' | 'cmp';
type Props = { material: KbMaterial; figure: KbFigure; clips: Clips };
function chartAt(figure: KbFigure, area: KbClipRect = figure.rect) {
  return (checked(figure.data) && intersects(area, figure.rect)) ||
    figure.regions.some(region => region.kind === 'chart' && intersects(area, region.rect));
}

function captionText(value: string) {
  // Match whole words across line wraps, without treating "Fig. 1" as "Fig. 10".
  const text = value.normalize('NFKC').replaceAll('\u00ad', '').replaceAll(/(\p{L})[-‐]\s*\n\s*(?=\p{L})/gu, '$1')
    .replaceAll(/[\s.,:;!?()]+/gu, ' ').trim();
  return ' ' + text + ' ';
}

function Compare({ figure, id, big, lead, actions, extract, caption, orient: externalOrient }: {
  caption?: string;
  figure: KbFigure; id: string; big?: boolean; lead?: ReactNode; actions?: ReactNode; extract?: () => Promise<KbFigure | undefined>;
  orient?: ReturnType<typeof useImageTransform>;
}) {
  const localOrient = useImageTransform(externalOrient ? undefined : figureTransformKey(id, figure.id));
  const orient = externalOrient ?? localOrient;
  const [view, setView] = useState<View>(big && figure.data ? 'cmp' : 'orig');
  async function change(choice: View) {
    if (choice === 'orig' || checked(figure.data) || (await extract?.())?.data) {setView(choice);}
  }
  const tabs = chartAt(figure) && <div className={'seg f52__seg' + (big ? ' f52__seg--big' : '')}>
    {(['orig','ours','cmp'] as const).map((v,i) => <button type="button" key={v} onClick={() => void change(v)} aria-pressed={view === v}>{['Original','Redrawn','Compare'][i]}</button>)}
  </div>;
  const orientControls = <OrientationControls small state={orient} onChange={() => setView('orig')} />;
  const cut: CSSProperties & {'--cut':string} = {'--cut':'50%'};
  return <figure className={big ? 'f52 f52--big' : 'rdr-fig f52'} ref={wireWipe} data-f={figure.id} data-source={figure.source} data-view={view} style={cut}>
    <div className="f52__pic">
      <div className="f52__o"><PageCrop id={id} page={figure.page} rect={figure.rect} full transform={orient.transform} /></div>
      <div className="f52__r">{view !== 'orig' && figure.data && <Chart data={figure.data} orientation={orient.transform} />}</div>
      <button type="button" className="f52__wipe" hidden={view !== 'cmp'} aria-label="Drag to compare"><i /></button>
    </div>
    {big ? <div className="f52__bar f52__bar--big" role="toolbar" aria-label="Figure">{tabs}{orientControls}</div>
      : <><div className="f52__bar" role="toolbar" aria-label="Figure">{tabs}{lead}{orientControls}<span className="f52__sep" aria-hidden />{actions}</div>
        {caption && <figcaption>{caption}</figcaption>}</>}
  </figure>;
}

function DataTable({ data }: { data: KbChartData }) {
  const [limit, setLimit] = useState(50);
  const rows = useMemo(() => data.series.flatMap(s => s.points.map(p => ({ ...p, name:s.name }))), [data]);
  return <div className="f52d__data">
    {data.check.source_verified && <p className="t-meta">Values match the embedded source data.</p>}
    <p className="f52d__ok"><Icon name={data.check.passed ? 'check' : 'info'} /><span>
      {data.check.passed ? `${data.check.marks} marks checked · maximum offset ${Number(data.check.max_offset.toPrecision(3))} ${data.check.unit}` : 'The drawing could not be verified against the original.'}
    </span></p>
    <div className="tbl-wrap" onScroll={e => {
      const el = e.currentTarget;
      if (el.scrollTop + el.clientHeight > el.scrollHeight - 200 && limit < rows.length) {setLimit(limit + 50);}
    }} style={{ maxHeight:'40vh', overflow:'auto' }}>
      <table className="tbl f52d__tbl"><thead><tr><th>Series</th><th>{data.x.label || 'X'}</th><th className="num">{data.y.label || 'Y'}</th><th>How</th></tr></thead>
        <tbody>{rows.slice(0,limit).map((row, i) => <tr key={i}><td>{row.name}</td><td>{row.x}</td>
          <td className="num tnum">{row.y}{typeof row.error === 'number' && ' ± ' + row.error}</td><td className="f52d__how">{row.how}</td></tr>)}</tbody>
      </table>
    </div>
    <dl className="f52d__key"><div><dt>From the drawing</dt><dd>the chart’s own coordinates in the PDF</dd></div>
      <div><dt>Printed on the chart</dt><dd>the number written on it, used as written</dd></div>
      <div><dt>Measured</dt><dd>read from the chart. ± is how far off it can be</dd></div></dl>
  </div>;
}

// Keep a question readable. Send whole rows only and say how many were left out.
function numbers(data: KbChartData | null | undefined) {
  const text = data ? csv(data) : '';
  if (text.length <= 6000) {return text;}
  const end = text.lastIndexOf('\n',6000);
  return text.slice(0,end) + '\n… ' + (text.slice(end).split('\n').length-1) + ' more rows';
}

function csv(data: KbChartData) {
  const rows = [['Series',data.x.label || 'X', data.y.label || 'Y','How','Error'],
    ...data.series.flatMap(s => s.points.map(p => [s.name, p.x, p.y, p.how, p.error ?? '']))];
  return rows.map(row => row.map(c => {
    const value = typeof c === 'string' && /^[=\-+@\t\r]/.test(c) ? "'" + c : String(c);
    return '"' + value.replaceAll('"','""') + '"';
  }).join(',')).join('\n');
}


type Selection = { figure:KbFigure; region?:number };

function checked(data:KbChartData|null) {
  return !!data?.check.passed && data.series.some(s=>s.points.length > 0);
}

// Score in original page coordinates. A large parent rectangle must never eclipse a smaller, selected chart.
function selectChart(figures:Array<KbFigure>, area:KbClipRect) {
  let best:Selection|undefined;
  let score = 0;
  function consider(candidate:Selection, box:KbClipRect) {
    if (!intersects(area,box)) {return;}
    const intersection = (Math.min(area.x+area.w,box.x+box.w)-Math.max(area.x,box.x)) *
      (Math.min(area.y+area.h,box.y+box.h)-Math.max(area.y,box.y));
    const overlap = intersection / (area.w*area.h + box.w*box.h - intersection);
    if (overlap > score) {best=candidate; score=overlap;}
  }
  for (const figure of figures) {
    if (checked(figure.data)) {consider({figure},figure.rect);}
    figure.regions.forEach((r,region) => {
      if (r.kind === 'chart') {consider({figure,region},r.rect);}
    });
  }
  return best;
}

function useNumbers(m:KbMaterial, clips:Clips, orient:ReturnType<typeof useImageTransform>, slide?:number, measured?:(item:KbFigure)=>void) {
  const [selected, select] = useState<Selection>();
  const [reading, setReading] = useState<string>();
  const active = useRef<AbortController | undefined>(undefined);
  useEffect(()=>()=>{
    active.current?.abort();
    active.current = undefined;
  },[m.id,slide]);
  function cancel() {
    active.current?.abort();
    active.current = undefined;
    setReading(undefined);
  }
  async function show(figure:KbFigure, region?:number) {
    if (active.current) {return;}
    const request = new AbortController();
    active.current = request;
    setReading(figure.id);
    try {
      const item = await readFigure(m.id,figure,region);
      if (!request.signal.aborted && item && checked(item.data)) {select({figure:item,region}); measured?.(item);}
    } catch (error) {if (!request.signal.aborted) {report(error);}}
    finally {if (active.current === request) {active.current = undefined; setReading(undefined);}}
  }
  function redraw(figures:Array<KbFigure>,area:KbClipRect) {
    const target = selectChart(figures,area);
    if (!target || reading) {return;}
    return () => void show(target.figure,target.region);
  }
  return {show,redraw,reading,output:<>
    {reading && <p className="t-meta" data-extract={reading} role="status"><AnimalLoader size="inline"/> Reading figure…
      <button type="button" className="btn ghost sm" onClick={cancel}>Cancel</button></p>}
    {selected && <Numbers material={m} figure={selected.figure} region={selected.region} clips={clips}
      orient={orient} slide={slide} close={()=>select(undefined)} />}
  </>};
}

function saveFigure(m:KbMaterial,clips:Clips,f:KbFigure,orientation:ImageTransform,region?:number,slide?:number) {
  const target = region !== undefined || slide
    ? {kind:'area' as const,page:slide ? null : f.page,slide:slide ?? null,rect:f.rect}
    : {kind:'figure' as const,figure_id:f.id};
  return clips.add({target,title:(f.caption || 'Figure · ' + (slide ? 'Slide ' + slide : 'p. ' + f.page)).slice(0,240),
    orientation, version:m.version});
}

function Contents({material:m, figure:f, clips, orient, slide}:Props & {orient:ReturnType<typeof useImageTransform>; slide?:number}) {
  const flow = (region?:number) => <Flowchart key={region ?? -1} id={m.id} figure={f} transform={orient.transform}
    region={region} original={transform=><PageCrop id={m.id} page={f.page} rect={region === undefined ? f.rect : f.regions[region]?.rect ?? f.rect}
      full transform={transform}/>}/>;
  const whole = f.source !== 'page' && !chartAt(f) && !f.regions.some(r=>r.kind==='table') && hasFlowchart(f);
  return <>
    {whole && flow()}
    {f.regions.map((r,region) => {
      if (r.kind === 'picture' && !whole && hasFlowchart(r)) {
        return <section key={region}><b>{r.label || 'Image ' + (region+1)}</b>{flow(region)}</section>;
      }
      if (r.kind !== 'table' || !r.cells?.length) {return null;}
      const rows = new Map<number,typeof r.cells>();
      for (const cell of r.cells) {
        const row = rows.get(cell.row) ?? [];
        row.push(cell);
        rows.set(cell.row,row);
      }
      const body = [...rows].sort(([a],[b])=>a-b).map(([index,row])=>({
        index,cells:row.sort((a,b)=>a.column-b.column),
      }));
      const target = {...f,rect:r.rect,caption:r.label || 'Table ' + (region+1)};
      return <details key={region}>
        <summary>{target.caption}</summary>
        <div className="tbl-wrap" style={{overflow:'auto'}}>
          <table className="tbl"><tbody>{body.map(({index,cells})=><tr key={index}>
            {cells.map(c=>index === 0 ? <th key={c.column} scope="col">{c.text}</th> : <td key={c.column}>{c.text}</td>)}
          </tr>)}</tbody></table>
        </div>
        <button type="button" className="btn line sm" onClick={()=>ask(m,
          body.map(row=>row.cells.map(c=>c.text).join(' | ')).join('\n').slice(0,6000),
          {kind:'area',figure_id:f.id,page:slide ? undefined : f.page,slide,region,rect:r.rect,orientation:orient.transform})}>Ask about table</button>
        <button type="button" className="btn ghost sm" onClick={()=>void saveFigure(m,clips,target,orient.transform,region,slide)}>Save table</button>
      </details>;
    })}
  </>;
}

export function SlideFigures({m,slide,clips,orient}:{
  m:KbMaterial; slide:number; clips:Clips; orient:ReturnType<typeof useImageTransform>;
}) {
  const result = useData('materials:figures:' + m.id,()=>get<KbFigures>(materialPath(m.id) + '/figures'));
  const items = result.data?.figures?.filter(f=>f.page === slide) ?? [];
  const numbers = useNumbers(m,clips,orient,slide);
  return <>
    {items.map(f => <Fragment key={f.id}>
      {checked(f.data) ?
        <button type="button" className="btn line sm" disabled={!!numbers.reading} onClick={()=>void numbers.show(f)}>
          {f.caption || 'Chart ' + f.id.split('-').at(-1)} · The numbers</button> :
        f.regions.map((r,i)=>r.kind === 'chart' && <button key={i} type="button" className="btn line sm"
          disabled={!!numbers.reading} onClick={()=>void numbers.show(f,i)}>{r.label || 'Chart ' + (i+1)} · The numbers</button>)}
      <Contents material={m} figure={f} clips={clips} slide={slide} orient={orient}/>
    </Fragment>)}
    {numbers.output}
  </>;
}

export default function Figure({ material: m, figure, clips, pageText }: Props & { pageText: string }) {
  const [extracted, setExtracted] = useState<KbFigure>();
  const [showHits, setHits] = useState(true);
  const [loading,setLoading] = useState(false);
  const busy = useRef(false);
  const f = extracted ?? figure;
  const orient = useImageTransform(f.source === 'page' ? pageTransformKey(m.id, f.page) : figureTransformKey(m.id, f.id));
  const numbers = useNumbers(m,clips,orient,undefined, item=>{
    if (f.source !== 'page' && f.regions.length <= 1) {setExtracted(item);}
  });
  const title = f.caption || `Figure · p. ${f.page}`;
  const caption = f.caption && !captionText(pageText).includes(captionText(f.caption)) ? f.caption : undefined;
  async function extract() {
    if (checked(f.data)) {return f;}
    if (busy.current) {return;}
    busy.current = true; setLoading(true);
    try {
      const index = f.regions.findIndex(r=>r.kind==='chart');
      const result = await readFigure(m.id,f,index >= 0 ? index : undefined);
      if (result && checked(result.data)) {setExtracted(result);}
      return result;
    } catch (error) { report(error); }
    finally { busy.current = false; setLoading(false); }
  }
  const actions = <>
    {chartAt(f) && <button type="button" className="r50-ib sm" aria-label="The numbers"
      data-tip={f.data ? 'The numbers' : 'Read chart values'} disabled={!!numbers.reading || loading}
      onClick={() => void numbers.show(f, checked(f.data) ? undefined : f.regions.findIndex(r=>r.kind==='chart'))}><Icon name="table" /></button>}
    <button type="button" className="r50-ib sm" aria-label="Ask about this figure"
      onClick={()=>ask(m,f.caption || undefined,{kind:'figure',page:f.page,figure_id:f.id,rect:f.rect,orientation:orient.transform})}><Icon name="message-circle" /></button>
    <button type="button" className="r50-ib sm" aria-label="Save this figure"
      onClick={() => void saveFigure(m,clips,f,orient.transform)}><Icon name="bookmark-plus" /></button>
  </>;
  return <>
    {f.source !== 'page' ? <Compare figure={f} id={m.id} extract={extract} actions={actions} caption={caption} orient={orient} /> :
      <div className="f52w" data-hits={showHits ? 'on' : 'off'}>
        <div className="f52w__note"><Icon name="image" /><div><b>This page was kept as one image</b>
          <p>Save a region on its own, or select any area.</p></div>
          <div className="f52w__tools">
            <label className="f52w__sw"><input type="checkbox" checked={showHits} onChange={e => setHits(e.target.checked)} /> Show what was found</label>
            <OrientationControls small state={orient} />
          </div>
        </div>
        <div className="f52w__pg"><PageCrop id={m.id} page={f.page} full transform={orient.transform} />
          {showHits && f.regions.map(({ rect, kind, label }, i) => kind === 'text' ? null : (
            <div key={i} className="f52w__hit" data-k={kind} style={rectStyle(transformRect(rect, orient.transform))}>
              <span className="f52w__tag">{label || (kind === 'picture' ? 'Image ' + (i + 1) : kind)}
                <button type="button" onClick={() => void clips.add({orientation:orient.transform,version:m.version,target:{kind:'area', page:f.page, slide:null, rect}, title:(label || title).slice(0,240)})}>Save</button>
                {kind === 'chart' && <button type="button" disabled={!!numbers.reading} onClick={() => void numbers.show(f,i)}>Redraw</button>}</span>
            </div>
          ))}
        </div>
      </div>}
    {loading && <p className="t-meta" data-extract={f.id} role="status"><AnimalLoader size="inline"/> Reading figure…</p>}
    <Contents material={m} figure={f} clips={clips} orient={orient}/>
    {numbers.output}
  </>;
}

function Numbers({ material:m, figure:f, clips, close, orient, region, slide }: Props & {
  close:()=>void; orient:ReturnType<typeof useImageTransform>; region?:number; slide?:number;
}) {
  if (!f.data) {return null;}
  const title = f.caption || 'Figure';
  async function save() {
    if (await saveFigure(m,clips,f,orient.transform,region,slide)) {close();}
  }
  return <Dialog hideTitle title={title} className="f52dw" onClose={close}>
      <div className="f52d"><header className="f52d__h"><div><b>{title}</b><span>{m.title} · {slide ? 'Slide ' + slide : 'p. ' + f.page}</span></div>
        <button type="button" className="r50-ib" aria-label="Close" onClick={close}><Icon name="x" /></button></header>
        <div className="f52d__b"><div className="f52d__chart"><Compare big figure={f} id={m.id} orient={orient} />
</div><DataTable data={f.data} /></div>
        <footer className="f52d__f"><button type="button" className="btn ghost sm" onClick={() => { if (f.data) {void copy(csv(f.data));} }}><Icon name="copy" />Copy as table</button>
          <span className="sp" /><button type="button" className="btn line sm" onClick={() => ask(m, [f.caption,numbers(f.data)].filter(Boolean).join('\n'),
            {kind:region === undefined ? 'figure' : 'area',figure_id:f.id,page:slide ? undefined : f.page,slide,region,
             rect:f.rect, orientation:orient.transform})}>Ask about it</button>
          <button type="button" className="btn fill sm" autoFocus onClick={() => void save()}><Icon name="bookmark-plus" />Save figure</button></footer>
      </div>
    </Dialog>;
}

async function readFigure(id: string, figure: KbFigure,region?:number) {
  if (checked(figure.data) && region === undefined) {return figure;}
  const result = await send<KbFigure>('POST', materialPath(id) + '/figures/' + encodeURIComponent(figure.id) +
    (region === undefined ? '' : '/regions/' + region) + '/read');
  if (!checked(result.data)) {toast('No chart values could be verified in this area.'); return;}
  return result;
}

function intersects(a: KbClipRect, b: KbClipRect) {
  return a.x < b.x + b.w && a.x + a.w > b.x && a.y < b.y + b.h && a.y + a.h > b.y;
}

export function PageSelection({ m, page, figures, clips, focus, clear }: {
  m:KbMaterial; page:number; figures:Array<KbFigure>; clips:Clips; focus?:KbClip; clear:()=>void;
}) {
  const orient = useImageTransform(pageTransformKey(m.id, page));
  const regions = useData('reader:regions:' + m.id + ':' + page,
    () => get<KbTextRegions>(materialPath(m.id) + '/text-regions', {page,words:true}));
  const numbers = useNumbers(m,clips,orient);
  return <div className="f52-sel">
    {regions.data?.issue === 'language' && <p role="status" className="t-meta">A local recognition language is missing. Only recognized words are available.</p>}
    {regions.error && <p role="alert" className="t-meta">{regions.error.message} <button type="button" className="lnk" onClick={regions.reload}>Retry</button></p>}
    <div className="f52-sel__bar" role="toolbar" aria-label="Page orientation">
      <OrientationControls small state={orient} />
    </div>
    <div className="f52-sel__stage" style={{position:'relative'}} onPointerDownCapture={clear}>
      <PageCrop id={m.id} page={page} full transform={orient.transform} />
      {focus?.target.kind === 'area' && focus.target.page === page && (
        <div className="m52-area" style={rectStyle(transformRect(focus.target.rect, orient.transform))} />
      )}
      <Area material={m} clips={clips} page={page}
        rotation={orient.transform.rotate} flipX={orient.transform.flipX} flipY={orient.transform.flipY} space="screen"
        redraw={area=>numbers.redraw(figures,area)}
        text={r => regions.data?.regions.flatMap(hit => {
          const x = hit.rect.x + hit.rect.w/2, y = hit.rect.y + hit.rect.h/2;
          return x >= r.x && x <= r.x+r.w && y >= r.y && y <= r.y+r.h &&
            (typeof hit.confidence !== 'number' || hit.confidence >= .65) ? [hit.text] : [];
        }).join(' ') ?? ''} />
    </div>
    {numbers.output}
  </div>;
}
