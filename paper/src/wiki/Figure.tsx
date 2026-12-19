import { wireWipe } from './r053.js';
import { lazy, memo, Suspense, useId, useMemo, useRef, useState } from 'react';
import type { CSSProperties, ReactNode } from 'react';
import { Dialog, get, Icon, invalidate, report, send, toast, useData } from '../core';
import type { KbAxis, KbChartData, KbClip, KbClipRect, KbFigure, KbFigureDiagram, KbMaterial, KbPageImage, KbTextRegions } from '../types';
import { Area, clamp, rectStyle } from './Clips';
import type { Clips } from './Clips';
import { copy, materialPath } from './data';
import {
  figureTransformKey,
  svgCropTransform,
  transformRect,
  useImageTransform,
} from './imageTransform';
import type { ImageTransform } from './imageTransform';
import { ask } from './Reader';

const Diagram = lazy(async () => ({ default: (await import('../shared/diagram')).Diagram }));

function useImage(id: string, page: number, width: number) {
  return useData(`reader:image:${id}:${page}:${width}`,
    () => get<KbPageImage>(materialPath(id) + '/pages/' + page, { width }));
}

export function PageCrop({ id, page, rect, full = false, transform }: {
  id: string; page: number; rect?: KbClipRect; full?: boolean; transform?: ImageTransform;
}) {
  const clipId = useId();
  const { data, error } = useImage(id, page, full ? 1250 : 360);
  if (!data) {return <div style={{ aspectRatio:'1.6' }} className="t-meta">{error?.message ?? 'Loading…'}</div>;}
  const r = rect ?? { x: 0, y: 0, w: 1, h: 1 };
  const layout = svgCropTransform(data.width, data.height, r, transform);
  if (!layout.transformed) {
    return <svg className="f52-svg" viewBox={layout.viewBox}
      role="img" aria-label={'Original · p. ' + page}>
      <image width={data.width} height={data.height} href={data.image} />
    </svg>;
  }
  return <svg className="f52-svg" data-transformed="true" viewBox={layout.viewBox}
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

export function OrientationControls({ state, small = false, disabled = false, onChange }: {
  state: ReturnType<typeof useImageTransform>;
  small?: boolean;
  disabled?: boolean;
  onChange?: () => void;
}) {
  const cls = small ? 'r50-ib sm' : 'r50-ib';
  const run = (fn: () => void) => () => { fn(); onChange?.(); };
  return <span className="f52__orient">
    <button type="button" className={cls} aria-label="Rotate left" data-tip="Rotate left" disabled={disabled} onClick={run(state.rotateLeft)}><Icon name="rotate-ccw" /></button>
    <button type="button" className={cls} aria-label="Rotate right" data-tip="Rotate right" disabled={disabled} onClick={run(state.rotateRight)}><Icon name="rotate-cw" /></button>
    <button type="button" className={cls} aria-label="Flip horizontal" data-tip="Flip horizontal" aria-pressed={state.transform.flipX} disabled={disabled} onClick={run(state.flipX)}><Icon name="flip-horizontal-2" /></button>
    <button type="button" className={cls} aria-label="Flip vertical" data-tip="Flip vertical" aria-pressed={state.transform.flipY} disabled={disabled} onClick={run(state.flipY)}><Icon name="flip-vertical-2" /></button>
    {state.isTransformed && <button type="button" className={cls} aria-label="Reset orientation" data-tip="Reset orientation" disabled={disabled} onClick={run(state.reset)}><Icon name="undo-2" /></button>}
  </span>;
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
const Chart = memo(function Chart({ data }: { data: KbChartData }) {
  const points = data.series.flatMap(s => s.points);
  if (!points.length) {return null;}
  const x = transform(data.x, points.map(p => p.x));
  const y = transform(data.y, points.map(p => p.y), data.chart === 'bar');
  const X = (v: number|string) => 600 * x(v);
  const Y = (v: number|string) => 320 * (1 - y(v));
  const base = Y(data.y.ticks.at(-1)?.value ?? 0);
  const width = Math.min(42, 350 / points.length);
  return <svg className="f52-svg f52-ours" style={{ height:'100%', background:'var(--kb-pane)' }} viewBox="0 0 600 320" preserveAspectRatio="none" data-points={points.length} role="img" aria-label={data.chart}>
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
  </svg>;
});

type View = 'orig' | 'ours' | 'cmp';
type Props = { material: KbMaterial; figure: KbFigure; clips: Clips };
function chartAt(figure: KbFigure, area: KbClipRect = figure.rect) {
  return (!!figure.data && intersects(area, figure.rect)) ||
    figure.regions.some(region => region.kind === 'chart' && intersects(area, region.rect));
}

function captionText(value: string) {
  // Match whole words across line wraps, without treating "Fig. 1" as "Fig. 10".
  const text = value.normalize('NFKC').replaceAll('\u00ad', '').replaceAll(/(\p{L})[-‐]\s*\n\s*(?=\p{L})/gu, '$1')
    .replaceAll(/[\s.,:;!?()]+/gu, ' ').trim();
  return ' ' + text + ' ';
}

function Compare({ figure, id, big, actions, extract, caption, orient: externalOrient }: {
  caption?: string;
  figure: KbFigure; id: string; big?: boolean; actions?: ReactNode; extract?: () => Promise<KbFigure | undefined>;
  orient?: ReturnType<typeof useImageTransform>;
}) {
  const localOrient = useImageTransform(externalOrient ? undefined : figureTransformKey(id, figure.id));
  const orient = externalOrient ?? localOrient;
  const [view, setView] = useState<View>(big && figure.data ? 'cmp' : 'orig');
  async function change(choice: View) {
    if (choice === 'orig' || figure.data || (await extract?.())?.data) {setView(choice);}
  }
  const tabs = chartAt(figure) && <div className={'seg f52__seg' + (big ? ' f52__seg--big' : '')}>
    {(['orig','ours','cmp'] as const).map((v,i) => <button type="button" key={v} onClick={() => void change(v)} aria-pressed={view === v}>{['Original','Redrawn','Compare'][i]}</button>)}
  </div>;
  const orientControls = <OrientationControls small state={orient} onChange={() => setView('orig')} />;
  const cut: CSSProperties & {'--cut':string} = {'--cut':'50%'};
  return <figure className={big ? 'f52 f52--big' : 'rdr-fig f52'} ref={wireWipe} data-f={figure.id} data-source={figure.source} data-view={view} style={cut}>
    <div className="f52__pic">
      <div className="f52__o"><PageCrop id={id} page={figure.page} rect={figure.rect} full transform={view === 'orig' ? orient.transform : undefined} /></div>
      <div className="f52__r">{view !== 'orig' && figure.data && <Chart data={figure.data} />}</div>
      <button type="button" className="f52__wipe" hidden={view !== 'cmp'} aria-label="Drag to compare"><i /></button>
    </div>
    {big ? <div className="f52__bar f52__bar--big" role="toolbar" aria-label="Figure">{tabs}{orientControls}</div>
      : <><div className="f52__bar" role="toolbar" aria-label="Figure">{tabs}{orientControls}{actions}</div>
        {caption && <figcaption>{caption}</figcaption>}</>}
  </figure>;
}

function DataTable({ data }: { data: KbChartData }) {
  const [limit, setLimit] = useState(50);
  const rows = useMemo(() => data.series.flatMap(s => s.points.map(p => ({ ...p, name:s.name }))), [data]);
  return <div className="f52d__data">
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

function csv(data: KbChartData) {
  const rows = [['Series',data.x.label || 'X', data.y.label || 'Y','How','Error'],
    ...data.series.flatMap(s => s.points.map(p => [s.name, p.x, p.y, p.how, p.error ?? '']))];
  return rows.map(row => row.map(c => {
    const value = typeof c === 'string' && /^[=\-+@\t\r]/.test(c) ? "'" + c : String(c);
    return '"' + value.replaceAll('"','""') + '"';
  }).join(',')).join('\n');
}

function verifiedSource(result?: KbFigureDiagram | null) {
  if (result?.agent !== 'Codex' || result.reason || !Number.isSafeInteger(result.total)
    || result.total <= 0 || result.matched !== result.total) {return;}
  return result.mermaid?.trim() || undefined;
}

function useFigureDiagram(id: string, figure: KbFigure, region?: number) {
  const description = useId();
  const path = materialPath(id) + '/figures/' + encodeURIComponent(figure.id) +
    (region === undefined ? '' : '/regions/' + region) + '/diagram';
  const cached = region === undefined ? figure.diagram : figure.regions[region]?.diagram;
  const [request, setRequest] = useState<{ path: string; result?: KbFigureDiagram; failed?: boolean }>();
  const current = request?.path === path ? request : undefined;
  const pending = current && !current.result && !current.failed;
  const result = verifiedSource(cached) ? cached : current?.result ?? cached;
  const source = verifiedSource(result);
  const issue = current?.failed ? 'Codex could not redraw this diagram. Try again.' :
    result && !source ? result.reason || 'Not all diagram labels were found on this page.' : null;
  // Only this explicit click may send the selected image and page text to the agent.
  async function draw() {
    if (pending || source) {return;}
    setRequest({ path });
    try {
      const next = await send<KbFigureDiagram>('POST', path);
      setRequest(old => old?.path === path ? { path, result: next } : old);
      if (verifiedSource(next)) {invalidate('materials:figures:' + id, 'watch');}
    } catch {
      setRequest(old => old?.path === path ? { path, failed: true } : old);
    }
  }
  return {
    control: !source && <div className="f52__diagram">
      <button type="button" className="btn line sm" aria-describedby={description} disabled={pending}
        onClick={() => void draw()}>Redraw as a diagram</button>
      <span id={description} className="t-meta" role="status">
        {pending ? 'Redrawing with Codex…' : 'Sends this image and the page text to Codex.'}
      </span>
    </div>,
    output: source && result
      ? <Suspense fallback={null}><Diagram source={source}
          pdfCaption={`Redrawn by Codex · ${result.matched} of ${result.total} labels found on the page`} /></Suspense>
      : issue && <p role="alert" className="t-meta">{issue}</p>,
  };
}

function RegionDiagram({ id, figure, region }: { id: string; figure: KbFigure; region: number }) {
  const diagram = useFigureDiagram(id, figure, region);
  return <section>
    <div className="f52__diagram"><b>{figure.regions[region]?.label || 'Image ' + (region + 1)}</b>{diagram.control}</div>
    {diagram.output}
  </section>;
}

export default function Figure({ material: m, figure, clips, pageText }: Props & { pageText: string }) {
  const [extracted, setExtracted] = useState<KbFigure>();
  const [open, setOpen] = useState(false);
  const [showHits, setHits] = useState(true);
  const [loading,setLoading] = useState(false);
  const busy = useRef(false);
  const f = extracted ?? figure;
  const orient = useImageTransform(figureTransformKey(m.id, f.id));
  const diagram = useFigureDiagram(m.id, f);
  const isTable = f.regions.some(region => region.kind === 'table') && !chartAt(f);
  const diagramEligible = f.source !== 'page' && !chartAt(f) && !isTable;
  const title = f.caption || `Figure · p. ${f.page}`;
  const caption = f.caption && !captionText(pageText).includes(captionText(f.caption)) ? f.caption : undefined;
  async function extract() {
    if (f.data) {return f;}
    if (busy.current) {return;}
    busy.current = true; setLoading(true);
    try {
      const result = await readFigure(m.id, f);
      setExtracted(result);
      return result;
    } catch (error) { report(error); }
    finally { busy.current = false; setLoading(false); }
  }
  const showData = async () => { if ((await extract())?.data) {setOpen(true);} };
  const save = async () => { if (await clips.add({target:{kind:'figure', figure_id:f.id}, title:title.slice(0,240)})) {setOpen(false);} };
  const actions = <>
    {diagramEligible && diagram.control}
    {/* A raster is measured only on a manual read. The initial list has no chart data or regions for it. */}
    {((f.source === 'raster' && !isTable) || chartAt(f)) && <button type="button" className="r50-ib sm" aria-label="The numbers"
      data-tip={f.data ? 'The numbers' : 'Read chart values'} disabled={loading} onClick={() => void showData()}><Icon name="table" /></button>}
    <button type="button" className="r50-ib sm" aria-label="Save this figure" onClick={() => void save()}><Icon name="bookmark-plus" /></button>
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
                <button type="button" onClick={() => void clips.add({target:{kind:'area', page:f.page, slide:null, rect}, title:(label || title).slice(0,240)})}>Save</button>
                {kind === 'chart' && <button type="button" onClick={() => void showData()}>Redraw</button>}</span>
            </div>
          ))}
        </div>
        {f.regions.map((region, i) => region.kind === 'picture' &&
          <RegionDiagram key={i} id={m.id} figure={f} region={i} />)}
      </div>}
    {loading && <p className="t-meta" data-extract={f.id} role="status">Reading figure…</p>}
    {diagramEligible && diagram.output}
    {open && <Numbers material={m} figure={f} clips={clips} close={()=>setOpen(false)} />}
  </>;
}

function Numbers({ material:m, figure:f, clips, close }: Props & {close:()=>void}) {
  if (!f.data) {return null;}
  const title = f.caption || `Figure · p. ${f.page}`;
  async function save() {
    if (await clips.add({target:{kind:'figure', figure_id:f.id}, title:title.slice(0,240)})) {close();}
  }
  return <Dialog hideTitle title={title} className="f52dw" onClose={close}>
      <div className="f52d"><header className="f52d__h"><div><b>{title}</b><span>{m.title} · p. {f.page}</span></div>
        <button type="button" className="r50-ib" aria-label="Close" onClick={close}><Icon name="x" /></button></header>
        <div className="f52d__b"><div className="f52d__chart"><Compare big figure={f} id={m.id} />
          <p className="f52d__src">{f.source} · p. {f.page}</p></div><DataTable data={f.data} /></div>
        <footer className="f52d__f"><button type="button" className="btn ghost sm" onClick={() => { if (f.data) {void copy(csv(f.data));} }}><Icon name="copy" />Copy as table</button>
          <span className="sp" /><button type="button" className="btn line sm" onClick={() => ask(m, `${title} (p. ${f.page})`)}>Ask about it</button>
          <button type="button" className="btn fill sm" autoFocus onClick={() => void save()}><Icon name="bookmark-plus" />Save figure</button></footer>
      </div>
    </Dialog>;
}

async function readFigure(id: string, figure: KbFigure) {
  if (figure.data) {return figure;}
  const result = await send<KbFigure>('POST', materialPath(id) + '/figures/' + encodeURIComponent(figure.id) + '/read');
  if (!result.data) {toast('No chart values could be read from this figure.');}
  return result;
}

function intersects(a: KbClipRect, b: KbClipRect) {
  return a.x < b.x + b.w && a.x + a.w > b.x && a.y < b.y + b.h && a.y + a.h > b.y;
}

// figs52.js areaMenu resolves the first chart under the rectangle. Use the persisted page
// coordinates so the same selection continues to work after zoom or a reader layout change.
export function PageSelection({ m, page, figures, clips, focus, clear }: {
  m:KbMaterial; page:number; figures:Array<KbFigure>; clips:Clips; focus?:KbClip; clear:()=>void;
}) {
  const regions = useData('reader:regions:' + m.id + ':' + page,
    () => get<KbTextRegions>(materialPath(m.id) + '/text-regions', {page}));
  const [selected, select] = useState<KbFigure>();
  const [reading, setReading] = useState<string>();
  function redraw(area:KbClipRect) {
    if (reading) {return;}
    const chart = figures.find(f => chartAt(f, area));
    if (!chart) {return;}
    return () => {
      if (chart.data) {select(chart); return;}
      setReading(chart.id);
      void readFigure(m.id, chart).then(select,report).finally(()=>setReading(undefined));
    };
  }
  return <div style={{position:'relative'}} onPointerDownCapture={clear}>
    <PageCrop id={m.id} page={page} full />
    {focus?.target.kind === 'area' && focus.target.page === page && <div className="m52-area" style={rectStyle(focus.target.rect)} />}
    <Area material={m} clips={clips} page={page} redraw={redraw}
      text={r => regions.data?.regions.flatMap(hit => intersects(hit.rect,r) ? [hit.text] : []).join(' ') ?? ''} />
    {reading && <p className="t-meta" style={{position:'absolute', top:0}} data-extract={reading} role="status">Reading figure…</p>}
    {selected?.data && <Numbers material={m} figure={selected} clips={clips} close={()=>select(undefined)} />}
  </div>;
}
