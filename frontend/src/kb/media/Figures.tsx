import { useState } from 'react';
import type { KbAxis, KbChartData, KbFigure, KbFigures, KbMaterial, KbPageImage, KbPageRegion } from '../../api/kb/types.gen';
import { copyToClipboard } from '../../lib/clipboard';
import { errorText } from '../api/client';
import { useLoad } from '../document/useLoad';
import { useServices } from '../state/context';
import { Button, Modal } from '../ui';
import { useRegions } from './ClipArea';
import { useAskClip, useClips } from './useClips';
import './figures.css';

const provenance = { drawing: 'From the drawing', printed: 'Printed on the chart', measured: 'Measured' };
function location(value: string | number, axis: KbAxis) {
  const transform = axis.scale === 'log' ? Math.log : Number;
  const a = transform(axis.min ?? 0);
  const b = transform(axis.max ?? 1);
  return (transform(Number(value)) - a) / (b - a);
}

function Drawing({ data, width, height }: { data: KbChartData; width: number; height: number }) {
  const x = (v: number | string) => width * location(v, data.x);
  const y = (v: number | string) => height * (1 - location(v, data.y));
  const size = Math.max(2, Math.min(width, height) / 30);
  return <svg role="img" aria-label="Redrawn chart" viewBox={'0 0 ' + width + ' ' + height}>
    {data.y.ticks.map((tick) => <g key={tick.label}>
      <line x1={size * 2} x2={width} y1={y(tick.value)} y2={y(tick.value)} stroke="currentColor" opacity=".14" />
      <text y={y(tick.value)} fontSize={size} fill="currentColor">{tick.label}</text>
    </g>)}
    {data.x.ticks.map((tick) => <text key={tick.label} x={x(tick.value)} y={height - 1} textAnchor="middle"
      fill="currentColor" fontSize={size}>{tick.label}</text>)}
    {data.series.map((series, i) => <g key={i} opacity={i % 2 ? .6 : 1}>
      {data.chart === 'line' && <polyline fill="none" stroke="currentColor" strokeWidth={size / 7}
        strokeDasharray={i % 2 ? '4 3' : undefined} points={series.points.map((p) => [x(p.x), y(p.y)].join(',')).join(' ')} />}
      {series.points.map((p, j) => data.chart === 'bar'
        ? <line key={j} stroke="currentColor" strokeWidth={size} x1={x(p.x)} x2={x(p.x)} y1={y(p.y)}
            y2={y(data.y.ticks.at(-1)?.value ?? 0)} />
        : <circle key={j} cx={x(p.x)} cy={y(p.y)} r={size / 3} fill="currentColor"><title>{series.name} · {p.y}</title></circle>)}
    </g>)}
  </svg>;
}

type FigureProps = { material: KbMaterial; image: KbPageImage };

function checked(source: KbFigure['source'], data: KbFigure['data']) {
  const check = data?.check;
  const vector = source === 'vector';
  return check?.passed && check.marks > 0 && check.max_offset >= 0 &&
    check.unit === (vector ? 'pt' : 'px') && check.max_offset <= (vector ? .5 : 2);
}

function FigureDialog({ material, image, figure, close }: FigureProps & { figure: KbFigure; close: () => void }) {
  const { client, ui } = useServices();
  const ask = useAskClip(material);
  const clips = useClips(material.id);
  const saved = clips.items.find((c) => c.target.kind === 'figure' && c.target.figure_id === figure.id);
  const [data, show] = useState(figure.data);
  const passed = checked(figure.source, data);
  const [view, setView] = useState<'Original' | 'Redrawn' | 'Compare'>(passed ? 'Compare' : 'Original');
  const [position, move] = useState(50);
  const [busy, reading] = useState(false);
  const [message, report] = useState('');
  const [hits, toggle] = useState(true);
  const [region, select] = useState<KbPageRegion>();
  const text = useRegions(material.id, Boolean(region), figure.page);
  const area = figure.rect;
  const title = figure.caption || (figure.source === 'page' ? 'Page ' + figure.page : 'Figure ' + figure.id.split('-').at(-1));
  const width = area.w * image.width;
  const height = area.h * image.height;
  const check = data?.check;
  const vector = figure.source === 'vector';
  const table = data?.series.flatMap(({ name, points }) => points.map((p) => [
    name, String(p.x), String(p.y), provenance[p.how] + (p.error === null || p.error === undefined ? '' : ' ± ' + Number(p.error.toPrecision(3))),
  ])) ?? [];
  const headers = ['Series', data?.x.label || 'X', data?.y.label || 'Y', 'How SKAZ knows'];
  const tsv = [headers, ...table].map((row) => row.join('\t')).join('\n');
  async function read() {
    reading(true);
    report('');
    try {
      const result = await client.call('POST /kb/materials/{material_id}/figures/{figure_id}/read',
        { path: { material_id: material.id, figure_id: figure.id } });
      show(result.data);
      if (!result.data) { report('Couldn’t match the marks to labelled axes. The original is still available.'); }
      setView(checked(figure.source, result.data) ? 'Compare' : 'Original');
    } catch (error) { report(errorText(error)); }
    finally { reading(false); }
  }
  const bounds = region?.rect;
  return <Modal open title={title} onClose={close} className="kb-figure-dialog f52--big">
    <div className="kb-figure__body"><div>
      <p className="kb-muted">{material.title} · p. {figure.page}</p>
      <div className="kb-figure__crop f52" style={{ aspectRatio: String(width / height) }}>
        <img src={image.image} alt={title} style={{ width: 100 / area.w + '%', height: 100 / area.h + '%',
          left: -100 * area.x / area.w + '%', top: -100 * area.y / area.h + '%' }} />
        {hits && view === 'Original' && figure.regions.map(({ rect: r }, i) =>
          <span key={i} style={{ left: r.x * 100 + '%', top: r.y * 100 + '%', width: r.w * 100 + '%', height: r.h * 100 + '%' }} />)}
        {passed && data && view !== 'Original' && <div className="kb-figure__drawing"
          style={{ clipPath: 'inset(0 0 0 ' + (view === 'Compare' ? position : 0) + '%)' }}>
          <Drawing data={data} width={width} height={height} />
        </div>}
        {passed && view === 'Compare' && <div className="f52__wipe" style={{left:position+'%'}}><i /></div>}
        {passed && view === 'Compare' && <input className="paper-wipe" aria-label="Compare position" type="range" value={position}
          onChange={e => move(e.currentTarget.valueAsNumber)} />}
      </div>
      {passed && <div className="seg f52__seg f52__seg--big" role="group" aria-label="Figure view">
        {(['Original','Redrawn','Compare'] as const).map(label => <button key={label} aria-pressed={view === label}
          onClick={() => setView(label)}>{label}</button>)}
      </div>}
      {figure.source === 'page' && <label><input type="checkbox" checked={hits} onChange={() => toggle(!hits)} /> Show what was found</label>}
    </div><div>
      {check && (check.marks > 0
        ? <p>{passed ? 'Checked' : 'Draft · check failed'} · {check.marks} marks · largest difference {Number(check.max_offset.toPrecision(3))} {check.unit}</p>
        : <p>Draft · overlay not verified</p>)}
      {data && <table><thead><tr>{headers.map((h, i) => <th key={i}>{h}</th>)}</tr></thead>
        <tbody>{table.map((row, index) => <tr key={index}>{row.map((cell, i) => <td key={i}>{cell}</td>)}</tr>)}</tbody>
      </table>}
      {!data && (vector ? <p>Couldn’t match the drawing to labelled axes.</p> :
        <Button busy={busy} disabled={busy} onClick={() => void read()}>Redraw chart</Button>)}
      {message && <p role="status">{message}</p>}
      {hits && figure.regions.map((hit, i) => <div key={i} className="kb-area__tools">{hit.label || hit.kind}
        {hit.kind === 'text' ? <Button size="sm" onClick={() => select(hit)}>Read</Button> :
          <Button size="sm" disabled={clips.busy} onClick={() => void clips.save({ title: title + ' · ' + hit.kind,
            target: { kind: 'area', rect: hit.rect, page: figure.page, slide: null } })}>Save</Button>}
      </div>)}
      {bounds && <p>{text.state.load === 'loading' ? 'Reading…' : text.state.load === 'error' ? text.state.error :
        text.state.value.regions.filter(({ rect: r }) => r.x + r.w / 2 >= bounds.x && r.x + r.w / 2 <= bounds.x + bounds.w
          && r.y + r.h / 2 >= bounds.y && r.y + r.h / 2 <= bounds.y + bounds.h).map((r) => r.text).join(' ') || 'No text found.'}</p>}
    </div></div>
    <footer className="kb-area__tools">
      {data && <Button onClick={() => void copyToClipboard(tsv).then((ok) => ui.getState().showToast({ text: ok ? 'Copied' : 'Couldn’t copy the table.' }))}>Copy as table</Button>}
      <Button onClick={() => { close(); ask(data ? title + '\n' + (passed ? '' : 'Unchecked draft\n') + tsv : title, undefined, 'Page ' + figure.page); }}>Ask about it</Button>
      <Button variant="fill" disabled={clips.busy} onClick={() => saved ? void clips.remove(saved) :
        void clips.save({ title, target: { kind: 'figure', figure_id: figure.id } })}>{saved ? 'Remove saved figure' : 'Save figure'}</Button>
    </footer>
  </Modal>;
}

export function Figures({ material, image, load }: FigureProps & { load: () => Promise<KbFigures> }) {
  const [selected, select] = useState<KbFigure>();
  const { state, reload } = useLoad(material.id + '/' + (material.origin?.sha256 ?? ''), load);
  if (state.load === 'error') { return <p role="alert">{state.error} <Button onClick={reload}>Try again</Button></p>; }
  return <div className="kb-area__tools">
    {state.value?.figures.filter((f) => f.page === image.page).map((f, i) =>
      <Button key={f.id} size="sm" onClick={() => select(f)}>{f.caption || (f.source === 'page' ? 'What’s on this page' : 'Figure ' + (i + 1))}</Button>)}
    {selected?.page === image.page && <FigureDialog figure={selected} material={material} image={image} close={() => select(undefined)} />}
  </div>;
}
