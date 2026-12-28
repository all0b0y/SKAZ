import { readFileSync } from 'node:fs';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterAll, afterEach, beforeAll, expect, it, vi } from 'vitest';
import { invalidate, send, toast } from '../core';
import type { KbAxis, KbChartData, KbClipRect, KbFigure, KbMaterial } from '../types';
import { ask } from './Reader';
import Figure, { PageSelection } from './Figure';

vi.mock('../core', () => ({
  Icon: () => null, get: vi.fn(), send: vi.fn(), toast: vi.fn(), report: vi.fn(), invalidate: vi.fn(),
  Dialog: ({ children }: { children: ReactNode }) => <div role="dialog">{children}</div>,
  useData: (key:string) => key === 'settings:redraw'
    ? {data:{choice:{engine:'codex',model:'test-model',effort:null},reason:null}}
    : ({ data: { width: 400, height: 300, image: 'data:image/png;base64,AA==' } }),
}));
vi.mock('./Reader', () => ({ ask: vi.fn() }));
vi.mock('./data', () => ({ materialPath: (id: string) => '/kb/materials/' + id, copy: vi.fn() }));
vi.mock('./Clips', () => ({
  clamp: (v: number, min = 0, max = 1) => Math.min(max, Math.max(v, min)),
  rectStyle: () => ({}),
  Area: ({ redraw, space, rotation, flipX, flipY }: {
    redraw: (rect: KbClipRect) => (() => void) | undefined;
    space?: 'local' | 'screen';
    rotation?: number;
    flipX?: boolean;
    flipY?: boolean;
  }) => {
    const inspect = redraw({ x: 0, y: 0, w: .25, h: .25 });
    return <div data-area-space={space ?? 'local'} data-area-rot={String(rotation ?? 0)}
      data-area-fx={String(!!flipX)} data-area-fy={String(!!flipY)}>
      {inspect && <button type="button" onClick={inspect}>Redraw chart</button>}
    </div>;
  },
}));

const material: KbMaterial = {
  id: 'doc', title: 'Charts', kind: 'pdf', status: 'ready', folder_id: 'book', folder_name: 'Book',
  languages: [], created_at: '2026-01-01', fragment_count: 0, wiki_state: 'not_in_wiki',
  origin: null, fragments: [], correction_counts: { applied: 0, doubtful: 0 }, translation: null, excluded_count: 0,
  wiki: { state: 'not_in_wiki', note_page_id: null, concept_count: 0, job_id: null, error: null, error_code: null },
};
const clips = { rows: [], error: null, loading: false, add: vi.fn(), remove: vi.fn() };
const rect = { x: 0, y: 0, w: .9, h: .9 };
const caption = 'Fig. 1. Growth over time';
const figure: KbFigure = { id: 'fig-1-1', page: 1, source: 'vector', caption, rect, data: null, regions: [] };
const axis: KbAxis = { label: null, scale: 'linear', min: 0, max: 2, ticks: [] };
const data: KbChartData = {
  chart: 'bar', x: axis, y: axis, check: { passed: true, max_offset: 0, unit: 'pt', marks: 1 },
  series: [{ name: 'Series 1', points: [{ x: 1, y: 1, how: 'drawing', error: null }] }],
};
beforeAll(() => vi.stubGlobal('matchMedia', () => ({ matches: false, addEventListener: () => {} })));
afterAll(() => vi.unstubAllGlobals());
afterEach(() => { vi.resetAllMocks(); localStorage.clear(); });

it('keeps the controls in a visible row after the chart and preserves keyboard comparison', () => {
  const styles = readFileSync('paper/styles/r052.css', 'utf8');
  const { container } = render(<><style>{styles}</style>
    <Figure material={material} figure={{ ...figure, data }} clips={clips} pageText="" /></>);
  const bar = screen.getByRole('toolbar', { name: 'Figure' });
  expect(bar.previousElementSibling?.className).toBe('f52__pic');
  expect(getComputedStyle(bar).display).toBe('flex');
  expect(getComputedStyle(bar).position).not.toBe('absolute');
  expect(getComputedStyle(bar).opacity).not.toBe('0');
  fireEvent.click(screen.getByText('Redrawn'));
  expect(container.querySelector('.f52__r svg')?.getAttribute('data-points')).toBe('1');
  fireEvent.click(screen.getByText('Compare'));
  fireEvent.keyDown(screen.getByLabelText('Drag to compare'), { key: 'ArrowRight' });
  expect(container.querySelector('figure')?.style.getPropertyValue('--cut')).toBe('55%');
  expect(send).not.toHaveBeenCalled();
});

it('omits a repeated page caption and unsupported plot controls but keeps saving the original', () => {
  const { container } = render(<Figure material={material} figure={figure} clips={clips}
    pageText={'Context.\nFig.\u00a01. Growth over\ntime\nSource.'} />);
  expect(container.querySelector('figcaption')).toBeNull();
  expect(screen.queryByText('Redrawn')).toBeNull();
  expect(screen.queryByText('Compare')).toBeNull();
  expect(screen.queryByLabelText('The numbers')).toBeNull();
  expect(screen.queryByRole('button', { name: 'Drag to compare' })).toBeNull();
  fireEvent.click(screen.getByLabelText('Save this figure'));
  expect(clips.add).toHaveBeenCalledWith({ title: caption, orientation:{rotate:0,flipX:false,flipY:false}, target: { kind: 'figure', figure_id: figure.id } });
});

it('shows an unseen caption once without adding a source label', () => {
  const { container } = render(<Figure material={material} figure={figure} clips={clips} pageText="Different text" />);
  expect(container.querySelector('figcaption')?.textContent).toBe(caption);
});

it('does not drop a caption when the page refers to a different figure number', () => {
  const { container } = render(<Figure material={material} figure={{ ...figure, caption: 'Fig. 1' }} clips={clips}
    pageText="For another example see Fig. 10." />);
  expect(container.querySelector('figcaption')?.textContent).toBe('Fig. 1');
});

it('keeps a scan and its image regions available without internal source labels or duplicate text', () => {
  const scan: KbFigure = { ...figure, source: 'page', regions: [
    { kind: 'text', rect, label: null },
    { kind: 'picture', rect, label: null },
  ] };
  render(<Figure material={material} figure={scan} clips={clips} pageText="Page 1 duplicate prose" />);
  expect(screen.queryByText(/picture/i)).toBeNull();
  expect(screen.queryByText('Text found on this page')).toBeNull();
  expect(screen.queryByText('Page 1 duplicate prose')).toBeNull();
  expect(screen.queryByRole('button', { name: 'Read' })).toBeNull();
  expect(screen.getByText('Save')).toBeTruthy();
  expect(screen.queryByText('Redraw')).toBeNull();
});

it('renders a cropped table figure with Save only (no diagram redraw or chart numbers)', () => {
  const table: KbFigure = {
    ...figure,
    source: 'raster',
    regions: [{ kind: 'table', rect, label: null }],
  };
  render(<Figure material={material} figure={table} clips={clips} pageText="" />);
  expect(screen.queryByText('Redraw as a diagram')).toBeNull();
  expect(screen.queryByLabelText('The numbers')).toBeNull();
  expect(screen.getByLabelText('Save this figure')).toBeTruthy();
});

it('reads a classified chart only on demand and unlocks comparison when numbers arrive', async () => {
  const raster:KbFigure = { ...figure, source:'raster', regions:[{kind:'chart',rect,label:null}] };
  vi.mocked(send).mockResolvedValue({ ...raster, data });
  render(<Figure material={material} figure={raster} clips={clips} pageText="" />);
  expect(screen.getByText('Redrawn')).toBeTruthy();
  expect(screen.queryByText(/picture/i)).toBeNull();
  expect(send).not.toHaveBeenCalled();
  fireEvent.click(screen.getByLabelText('The numbers'));
  expect(document.querySelector('[data-extract]')).toBeTruthy();
  const detail = await screen.findByRole('dialog');
  expect(send).toHaveBeenCalledExactlyOnceWith('POST', '/kb/materials/doc/figures/fig-1-1/regions/0/read');
  expect(within(detail).getByText('Series 1', { selector: 'td' })).toBeTruthy();
  fireEvent.click(within(detail).getByLabelText('Close'));
  expect(screen.getByText('Redrawn')).toBeTruthy();
  expect(screen.getByText('Compare')).toBeTruthy();
});

it('supports a recognized chart region and keeps the original visible when measurement fails', async () => {
  const raster: KbFigure = { ...figure, source: 'raster', regions: [{ kind: 'chart', label: null, rect }] };
  vi.mocked(send).mockResolvedValue(raster);
  const { container } = render(<Figure material={material} figure={raster} clips={clips} pageText="" />);
  fireEvent.click(screen.getByText('Compare'));
  await waitFor(() => expect(toast).toHaveBeenCalledWith('No chart values could be verified in this area.'));
  expect(container.querySelector('figure')?.dataset.view).toBe('orig');
});

function view(value: KbFigure) {
  return <PageSelection m={material} page={1} figures={[value]} clips={clips} clear={vi.fn()} />;
}

it('offers area redraw only where the selected area overlaps a chart', () => {
  const { rerender } = render(view(figure));
  expect(screen.queryByText('Redraw chart')).toBeNull();
  rerender(view({ ...figure, data }));
  expect(screen.getByText('Redraw chart')).toBeTruthy();
  rerender(view({ ...figure, source: 'page', regions: [{ kind: 'chart', rect: { ...rect, x: .6 }, label: null }] }));
  expect(screen.queryByText('Redraw chart')).toBeNull();
  rerender(view({ ...figure, source: 'page', regions: [{ kind: 'chart', rect, label: null }] }));
  expect(screen.getByText('Redraw chart')).toBeTruthy();
});

const flow = {...figure,diagram_candidate:true};
const request = expect.objectContaining({
  choice:{engine:'codex',model:'test-model',effort:null},orientation:'0',operation:expect.any(String),retry:false,
});
const diagram = { variant:'a'.repeat(64),orientation:'0',model:'test-model',agent: 'Codex' as const, matched: 2, total: 2, reason: null,
  mermaid: 'flowchart LR\n  N1["Input"]\n  N2{"Ready"}\n  N1 --> N2' };
const renderImage = (value: KbFigure) =>
  <Figure material={material} figure={value} clips={clips} pageText="Input. Ready." />;

it('redraws a detected flowchart through the selected model only on click, using real Pele and verified labels', async () => {
  vi.mocked(send).mockResolvedValue(diagram);
  const { container } = render(renderImage({ ...flow, source: 'raster' }));
  expect(send).not.toHaveBeenCalled();
  const button = screen.getByRole('button', { name: 'Redraw as a diagram' });
  expect(button.closest('.f52__pic')).toBeNull();
  expect(screen.getByText(/to Codex/)).toBeTruthy();
  fireEvent.click(button);
  fireEvent.click(button);
  expect(send).toHaveBeenCalledExactlyOnceWith('POST', '/kb/materials/doc/figures/fig-1-1/diagram',request);
  expect(await screen.findByText('Redrawn by Codex · test-model · 2 of 2 labels')).toBeTruthy();
  expect(container.querySelector('svg.pele')?.textContent).toContain('Input');
  expect(screen.getByText(/Connections unverified/)).toBeTruthy();
  expect(screen.getByText('Discard redraw')).toBeTruthy();
  expect(screen.getByText('Redraw again')).toBeTruthy();
  expect(container.querySelector('.f52__o image')).toBeTruthy();
  expect(container.querySelectorAll('image')).toHaveLength(1);
  expect(screen.queryByText('Redraw as a diagram')).toBeNull();
  expect(invalidate).toHaveBeenCalledWith('materials:figures:doc', 'watch');
});

it('displays the saved diagram without a request and keeps the action off measured charts', async () => {
  const { rerender, container } = render(renderImage({ ...figure, diagram }));
  expect(await screen.findByText('Redrawn by Codex · test-model · 2 of 2 labels')).toBeTruthy();
  expect(screen.queryByText('Redraw as a diagram')).toBeNull();
  rerender(renderImage({ ...figure, data }));
  expect(screen.queryByText('Redraw as a diagram')).toBeNull();
  expect(container.querySelector('svg.pele')).toBeNull();
  rerender(renderImage({ ...figure, source: 'raster', regions: [{ kind: 'chart', label: null, rect }] }));
  expect(screen.queryByText('Redraw as a diagram')).toBeNull();
  expect(send).not.toHaveBeenCalled();
});

it('submits the original zero-based picture region, never a text, chart or table region', async () => {
  const scan: KbFigure = { ...figure, source: 'page', regions: [
    { kind: 'text', rect, label: null }, { kind: 'chart', rect, label: null }, { kind: 'table', rect, label: null },
    { kind: 'picture', rect, label: null, diagram_candidate:true }, { kind: 'picture', rect, label: null, diagram },
  ] };
  vi.mocked(send).mockResolvedValue({ ...diagram, reason: 'Not all labels are on this page.', mermaid: null });
  render(renderImage(scan));
  expect(await screen.findByText('Redrawn by Codex · test-model · 2 of 2 labels')).toBeTruthy();
  expect(send).not.toHaveBeenCalled();
  const button = screen.getByRole('button', { name: 'Redraw as a diagram' });
  expect(button.closest('.f52w__pg')).toBeNull();
  fireEvent.click(button);
  expect(send).toHaveBeenCalledExactlyOnceWith('POST', '/kb/materials/doc/figures/fig-1-1/regions/3/diagram',request);
  expect((await screen.findByRole('alert')).textContent).toBe('Not all labels are on this page.');
});

it.each([
  { ...diagram, matched: 1, reason: 'A label is missing.' },
  { ...diagram, matched: 1 },
  { ...diagram, total: 0, matched: 0 },
  { ...diagram, mermaid: 'flowchart LR\n  N1 -->' },
])('retains the original without showing unverified nodes or malformed source %#', async rejected => {
  vi.mocked(send).mockResolvedValue(rejected);
  const { container } = render(renderImage(flow));
  fireEvent.click(screen.getByText('Redraw as a diagram'));
  expect((await screen.findByRole('alert')).textContent).toBeTruthy();
  expect(container.querySelector('.f52__o image')).toBeTruthy();
  expect(container.querySelector('svg.pele, pre')).toBeNull();
  expect(screen.queryByText(/Redrawn by Codex/)).toBeNull();
  if (rejected.matched !== rejected.total || !rejected.total) {expect(invalidate).not.toHaveBeenCalled();}
});

it('uses the newly saved result if an earlier request was refused', async () => {
  vi.mocked(send).mockResolvedValue({ ...diagram, mermaid: null, reason: 'No labels.' });
  const { rerender } = render(renderImage(flow));
  fireEvent.click(screen.getByText('Redraw as a diagram'));
  expect(await screen.findByText('No labels.')).toBeTruthy();
  rerender(renderImage({ ...figure, diagram }));
  expect(screen.queryByText('Redraw as a diagram')).toBeNull();
  expect(await screen.findByText('Redrawn by Codex · test-model · 2 of 2 labels')).toBeTruthy();
  expect(send).toHaveBeenCalledOnce();
});

it('does not retry an unavailable Codex on its own', async () => {
  vi.mocked(send).mockRejectedValue(new Error('private diagnostic'));
  const { container } = render(renderImage(flow));
  fireEvent.click(screen.getByText('Redraw as a diagram'));
  expect((await screen.findByRole('alert')).textContent).not.toContain('private diagnostic');
  expect(container.querySelector('.f52__o image')).toBeTruthy();
  expect(send).toHaveBeenCalledOnce();
});

it('rotates, flips, persists, restores, and resets PDF figure orientation', () => {
  const { container, unmount } = render(<Figure material={material} figure={figure} clips={clips} pageText="" />);
  const svg = () => container.querySelector<SVGElement>('.f52__o svg');
  expect(svg()?.getAttribute('viewBox')).toBe('0 0 360 270');
  expect(screen.queryByLabelText('Reset orientation')).toBeNull();

  fireEvent.click(screen.getByLabelText('Rotate right'));
  expect(svg()?.getAttribute('viewBox')).toBe('0 0 270 360');
  expect(svg()?.getAttribute('data-transformed')).toBe('true');
  expect(svg()?.style.getPropertyValue('--f52-ar')).toBe('0.75');
  expect(svg()?.querySelector('g')?.getAttribute('transform')).toContain('rotate(90)');
  expect(screen.getByLabelText('Reset orientation').getAttribute('data-tip')).toContain('90°');

  fireEvent.click(screen.getByLabelText('Flip horizontal'));
  expect(screen.getByLabelText('Flip horizontal').getAttribute('aria-pressed')).toBe('true');
  expect(svg()?.querySelector('g')?.getAttribute('transform')).toContain('scale(-1 1)');

  unmount();
  const remounted = render(<Figure material={material} figure={figure} clips={clips} pageText="" />);
  const restoredSvg = remounted.container.querySelector<SVGElement>('.f52__o svg');
  expect(restoredSvg?.getAttribute('viewBox')).toBe('0 0 270 360');
  expect(restoredSvg?.querySelector('g')?.getAttribute('transform')).toContain('scale(-1 1) rotate(90)');
  expect(screen.getByLabelText('Flip horizontal').getAttribute('aria-pressed')).toBe('true');

  fireEvent.click(screen.getByLabelText('Rotate left'));
  // Det is -1 because flipX is active, so screen-space rotate-left increments angle 90 -> 180.
  expect(remounted.container.querySelector<SVGElement>('.f52__o svg')?.getAttribute('viewBox')).toBe('0 0 360 270');
  expect(remounted.container.querySelector('.f52__o svg g')?.getAttribute('transform')).toContain('rotate(180)');

  fireEvent.click(screen.getByLabelText('Reset orientation'));
  expect(remounted.container.querySelector<SVGElement>('.f52__o svg')?.getAttribute('viewBox')).toBe('0 0 360 270');
  expect(remounted.container.querySelector<SVGElement>('.f52__o svg')?.getAttribute('data-transformed')).toBeNull();
  expect(localStorage.getItem('paper.imageTransforms')).toBeNull();
});

it('switches a measured chart back to original view when rotating or flipping', () => {
  const { container } = render(<Figure material={material} figure={{ ...figure, data }} clips={clips} pageText="" />);
  fireEvent.click(screen.getByText('Compare'));
  expect(container.querySelector('figure')?.dataset.view).toBe('cmp');
  fireEvent.click(screen.getByLabelText('Rotate right'));
  expect(container.querySelector('figure')?.dataset.view).toBe('orig');
  expect(container.querySelector<SVGElement>('.f52__o svg')?.getAttribute('viewBox')).toBe('0 0 270 360');
});

it('transforms whole-page overlay boxes visually while saving the canonical rect', () => {
  const regionRect = { x: 0.1, y: 0.2, w: 0.4, h: 0.3 };
  const scan: KbFigure = {
    ...figure,
    source: 'page',
    regions: [{ kind: 'picture', rect: regionRect, label: 'Diagram' }],
  };
  const { container } = render(<Figure material={material} figure={scan} clips={clips} pageText="" />);
  expect(container.querySelector('.f52w__pg svg')?.getAttribute('viewBox')).toBe('0 0 400 300');
  fireEvent.click(screen.getByLabelText('Rotate right'));
  expect(container.querySelector('.f52w__pg svg')?.getAttribute('viewBox')).toBe('0 0 300 400');
  fireEvent.click(screen.getByText('Save'));
  expect(clips.add).toHaveBeenCalledWith({
    target: { kind: 'area', page: 1, slide: null, rect: regionRect },
    title: 'Diagram', orientation:{rotate:90,flipX:false,flipY:false},
  });
});

it('offers neither a chart nor a diagram for ordinary pictures while keeping orientation and save', () => {
  render(<Figure material={material} figure={{ ...figure, source: 'raster' }} clips={clips} pageText="" />);
  const bar = screen.getByRole('toolbar', { name: 'Figure' });
  const children = [...bar.children];
  const diagIdx = children.findIndex(el => el.classList.contains('f52__diagram'));
  const orientIdx = children.findIndex(el => el.classList.contains('f52__orient'));
  const sepIdx = children.findIndex(el => el.classList.contains('f52__sep'));
  const saveIdx = children.findIndex(el => el.getAttribute('aria-label') === 'Save this figure');
  expect(diagIdx).toBe(-1);
  expect(screen.queryByText("Redraw as a diagram")).toBeNull();
  expect(screen.queryByLabelText("The numbers")).toBeNull();
  expect(orientIdx).toBeGreaterThan(diagIdx);
  expect(sepIdx).toBeGreaterThan(orientIdx);
  expect(saveIdx).toBeGreaterThan(sepIdx);
});

it('shares orientation between whole-page scans and PageSelection using screen-space Area', () => {
  const scan: KbFigure = {
    ...figure,
    source: 'page',
    regions: [{ kind: 'picture', rect: { x: 0.1, y: 0.2, w: 0.4, h: 0.3 }, label: 'Scan fig' }],
  };
  const { unmount } = render(<Figure material={material} figure={scan} clips={clips} pageText="" />);
  fireEvent.click(screen.getByLabelText('Rotate right'));
  unmount();

  const { container } = render(
    <PageSelection m={material} page={1} figures={[scan]} clips={clips} clear={vi.fn()} />,
  );
  expect(container.querySelector('.f52-sel__stage svg')?.getAttribute('viewBox')).toBe('0 0 300 400');
  const area = container.querySelector('[data-area-space]');
  expect(area?.getAttribute('data-area-space')).toBe('screen');
  expect(area?.getAttribute('data-area-rot')).toBe('90');
});

it('keeps the second chart selected across rotation, reflection, Ask and Save',async()=>{
  const other = {x:.7,y:.7,w:.25,h:.25};
  const second = {x:.04,y:.04,w:.18,h:.18};
  const page:KbFigure = {...figure,source:'page', regions:[
    {kind:'chart',label:'First',rect:other}, {kind:'chart',label:'Second',rect:second},
  ]};
  vi.mocked(send).mockResolvedValue({...page,rect:second,caption:'Second',data});
  render(view(page));
  fireEvent.click(screen.getByLabelText('Rotate right'));
  fireEvent.click(screen.getByLabelText('Flip horizontal'));
  fireEvent.click(screen.getByText('Redraw chart'));
  const detail = await screen.findByRole('dialog');
  expect(send).toHaveBeenCalledExactlyOnceWith('POST','/kb/materials/doc/figures/fig-1-1/regions/1/read');
  fireEvent.click(within(detail).getByText('Ask about it'));
  const orientation={rotate:90,flipX:true,flipY:false};
  expect(ask).toHaveBeenCalledWith(material,expect.stringContaining('Series 1'),{
    kind:'area',figure_id:figure.id,page:1,region:1,rect:second,orientation,
  });
  fireEvent.click(within(detail).getByText('Save figure'));
  expect(clips.add).toHaveBeenCalledWith({orientation,title:'Second',
    target:{kind:'area',page:1,slide:null,rect:second}});
});

it('asks about a large chart with its caption and whole rows of numbers',async()=>{
  const points = Array.from({length:1000},(_,x)=>({x,y:x/2,how:'drawing' as const,error:null}));
  render(renderImage({...figure,data:{...data,series:[{name:'Series 1',points}]}}));
  fireEvent.click(screen.getByLabelText('The numbers'));
  fireEvent.click(await screen.findByText('Ask about it'));
  const lines = vi.mocked(ask).mock.calls[0]?.[1]?.split('\n') ?? [];
  expect(lines[0]).toBe(caption);
  expect(lines[1]).toBe('"Series","X","Y","How","Error"');
  const sent = lines.length-3;
  expect(sent).toBeLessThan(1000);
  expect(lines.at(-2)).toBe(`"Series 1","${sent-1}","${(sent-1)/2}","drawing",""`);
  expect(lines.at(-1)).toBe('… ' + (1000-sent) + ' more rows');
});

it('cancels a pending redraw and ignores the late result',async()=>{
  let finish:(value:typeof diagram)=>void=vi.fn();
  vi.mocked(send).mockImplementationOnce(()=>new Promise(resolve=>{finish=resolve;})).mockResolvedValue(true);
  render(renderImage(flow));
  fireEvent.click(screen.getByText('Redraw as a diagram'));
  const body = vi.mocked(send).mock.calls[0]?.[2];
  if (!body || typeof body !== 'object' || !('operation' in body)) {throw new Error('No operation');}
  fireEvent.click(screen.getByText('Cancel'));
  expect(send).toHaveBeenLastCalledWith('DELETE','/kb/materials/doc/figures/fig-1-1/requests/'+body.operation);
  finish(diagram);
  await waitFor(()=>expect(screen.queryByText('Discard redraw')).toBeNull());
  expect(invalidate).not.toHaveBeenCalled();
});

it('keeps table cells and units local and sends the exact table area on Ask',()=>{
  const cell = {rect, column:0, heading:'Cost (€)',unit:'€'};
  const table:KbFigure = {...figure,regions:[{kind:'table',rect,label:'Costs',
    cells:[{...cell,row:0,text:'Cost (€)'},{...cell,row:1,text:'720'}]}]};
  render(renderImage(table));
  fireEvent.click(screen.getByText('Costs'));
  expect(screen.getByRole('columnheader').textContent).toBe('Cost (€)');
  expect(screen.getByRole('cell').textContent).toBe('720');
  fireEvent.click(screen.getByText('Ask about table'));
  expect(ask).toHaveBeenCalledWith(material,'Cost (€)\n720',expect.objectContaining({kind:'area',region:0,rect}));
  expect(send).not.toHaveBeenCalled();
});
