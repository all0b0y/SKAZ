import { readFileSync } from 'node:fs';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, expect, it, vi } from 'vitest';
import { send, toast } from '../core';
import type { KbAxis, KbChartData, KbClipRect, KbFigure, KbMaterial } from '../types';
import Figure, { PageSelection } from './Figure';

vi.mock('../core', () => ({
  Icon: () => null, get: vi.fn(), send: vi.fn(), toast: vi.fn(), report: vi.fn(),
  Dialog: ({ children }: { children: ReactNode }) => <div role="dialog">{children}</div>,
  useData: () => ({ data: { width: 400, height: 300, image: 'data:image/png;base64,AA==' } }),
}));
vi.mock('./Reader', () => ({ ask: vi.fn() }));
vi.mock('./data', () => ({ materialPath: (id: string) => '/kb/materials/' + id, copy: vi.fn() }));
vi.mock('./Clips', () => ({
  clamp: (v: number, min = 0, max = 1) => Math.min(max, Math.max(v, min)),
  rectStyle: () => ({}),
  Area: ({ redraw }: { redraw: (rect: KbClipRect) => (() => void) | undefined }) => {
    const inspect = redraw({ x: 0, y: 0, w: .25, h: .25 });
    return inspect && <button type="button" onClick={inspect}>Redraw chart</button>;
  },
}));

const material: KbMaterial = {
  id: 'doc', title: 'Charts', kind: 'pdf', status: 'ready', folder_id: 'book', folder_name: 'Book',
  languages: [], created_at: '2026-01-01', fragment_count: 0, wiki_state: 'not_in_wiki',
  origin: null, fragments: [], correction_counts: { applied: 0, doubtful: 0 }, translation: null, excluded_count: 0,
  wiki: { state: 'not_in_wiki', note_page_id: null, concept_count: 0, job_id: null, error: null, error_code: null },
};
const clips = { rows: [], error: null, add: vi.fn(), remove: vi.fn() };
const rect = { x: 0, y: 0, w: .9, h: .9 };
const caption = 'Fig. 1. Growth over time';
const figure: KbFigure = { id: 'fig-1-1', page: 1, source: 'vector', caption, rect, data: null, regions: [] };
const axis: KbAxis = { label: null, scale: 'linear', min: 0, max: 2, ticks: [] };
const data: KbChartData = {
  chart: 'bar', x: axis, y: axis, check: { passed: true, max_offset: 0, unit: 'pt', marks: 1 },
  series: [{ name: 'Series 1', points: [{ x: 1, y: 1, how: 'drawing', error: null }] }],
};
afterEach(() => vi.resetAllMocks());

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
  expect(clips.add).toHaveBeenCalledWith({ title: caption, target: { kind: 'figure', figure_id: figure.id } });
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

it('keeps a scan and its image regions available without internal source labels', () => {
  const scan: KbFigure = { ...figure, source: 'page', regions: [{ kind: 'picture', rect, label: null }] };
  render(<Figure material={material} figure={scan} clips={clips} pageText="Page 1" />);
  expect(screen.queryByText(/picture/i)).toBeNull();
  expect(screen.getByText('Save')).toBeTruthy();
  expect(screen.queryByText('Redraw')).toBeNull();
});

it('reads an unclassified raster only on demand and unlocks comparison when numbers arrive', async () => {
  const raster = { ...figure, source: 'raster' as const };
  vi.mocked(send).mockResolvedValue({ ...raster, data });
  render(<Figure material={material} figure={raster} clips={clips} pageText="" />);
  expect(screen.queryByText('Redrawn')).toBeNull();
  expect(screen.queryByText(/picture/i)).toBeNull();
  expect(send).not.toHaveBeenCalled();
  fireEvent.click(screen.getByLabelText('The numbers'));
  expect(document.querySelector('[data-extract]')).toBeTruthy();
  const detail = await screen.findByRole('dialog');
  expect(send).toHaveBeenCalledExactlyOnceWith('POST', '/kb/materials/doc/figures/fig-1-1/read');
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
  await waitFor(() => expect(toast).toHaveBeenCalledWith('No chart values could be read from this figure.'));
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
