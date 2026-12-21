import { fireEvent, render, screen } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, expect, it, vi } from 'vitest';
import type { KbMaterial } from '../types';
import { Area, ClipCards, Crop } from './Clips';
import type { Clips } from './Clips';

vi.mock('../core', () => ({
  Icon: () => null,
  get: vi.fn(),
  send: vi.fn(),
  toast: vi.fn(),
  report: vi.fn(),
  invalidate: vi.fn(),
  useData: () => ({ data: { clips: [] }, error: null }),
  Popover: ({ children }: { children: ReactNode }) => <div role="dialog">{children}</div>,
}));
vi.mock('./Reader', () => ({ ask: vi.fn() }));
vi.mock('./data', () => ({
  elementOf: (t: EventTarget | null) => (t instanceof Element ? t : null),
  materialPath: (id: string) => '/kb/materials/' + id,
  copy: vi.fn(),
  time: () => '0:00',
}));

const material: KbMaterial = {
  id: 'doc-1', title: 'Doc', kind: 'pdf', status: 'ready', folder_id: 'f', folder_name: 'F',
  languages: [], created_at: '2026-01-01', fragment_count: 0, wiki_state: 'not_in_wiki',
  origin: null, fragments: [], correction_counts: { applied: 0, doubtful: 0 }, translation: null, excluded_count: 0,
  wiki: { state: 'not_in_wiki', note_page_id: null, concept_count: 0, job_id: null, error: null, error_code: null },
};

afterEach(() => vi.resetAllMocks());

function drag(overlay: HTMLElement, x0: number, y0: number, x1: number, y1: number) {
  Object.defineProperty(overlay, 'getBoundingClientRect', {
    configurable: true,
    value: () => ({ left: 0, top: 0, width: 100, height: 100, right: 100, bottom: 100, x: 0, y: 0 }),
  });
  Object.defineProperty(overlay, 'setPointerCapture', { configurable: true, value: () => {} });
  Object.defineProperty(overlay, 'hasPointerCapture', { configurable: true, value: () => true });
  Object.defineProperty(overlay, 'releasePointerCapture', { configurable: true, value: () => {} });
  fireEvent.pointerDown(overlay, { button: 0, pointerId: 1, clientX: x0, clientY: y0 });
  fireEvent.pointerMove(overlay, { pointerId: 1, clientX: x1, clientY: y1 });
  const box = overlay.querySelector('.m52-area') as HTMLElement | null;
  if (box) {
    Object.defineProperty(box, 'offsetWidth', { configurable: true, value: 40 });
    Object.defineProperty(box, 'offsetHeight', { configurable: true, value: 30 });
  }
  fireEvent.pointerUp(overlay, { pointerId: 1, clientX: x1, clientY: y1 });
  return box;
}

it('waits for the reader fragments before offering the empty state', () => {
  const clips: Clips = { rows: [], error: null, loading: true, add: vi.fn(), remove: vi.fn() };
  const view = render(<ClipCards clips={clips} show={vi.fn()} empty="No fragments yet"/>);
  expect(screen.getByRole('status').textContent).toContain('Loading fragments…');
  expect(screen.queryByText('No fragments yet')).toBeNull();
  view.rerender(<ClipCards clips={{...clips, loading:false}} show={vi.fn()} empty="No fragments yet"/>);
  expect(screen.queryByRole('status')).toBeNull();
  expect(screen.getByText('No fragments yet')).toBeTruthy();
});

it('draws Area in screen space while saving canonical coordinates under rotation and flip', () => {
  const add = vi.fn().mockResolvedValue(true);
  const clips: Clips = { rows: [], error: null, loading: false, add, remove: vi.fn() };
  const { container } = render(
    <Area material={material} clips={clips} page={1} rotation={90} flipX space="screen" text={() => 'Selected text'} />,
  );
  const overlay = container.firstElementChild as HTMLElement;
  const box = drag(overlay, 10, 20, 50, 40);
  expect(box).toBeTruthy();
  // Screen box follows the pointer directly (10%..50%, 20%..40%).
  expect(Number.parseFloat(box!.style.left)).toBeCloseTo(10, 5);
  expect(Number.parseFloat(box!.style.top)).toBeCloseTo(20, 5);
  expect(Number.parseFloat(box!.style.width)).toBeCloseTo(40, 5);
  expect(Number.parseFloat(box!.style.height)).toBeCloseTo(20, 5);

  fireEvent.click(screen.getByText('Save fragment'));
  expect(add).toHaveBeenCalledOnce();
  const saved = add.mock.calls[0]?.[0].target.rect as { x: number; y: number; w: number; h: number };
  // Screen (10,20)-(50,40) with flipX -> (90,20)-(50,40), then invert rotate(90): [y, 1-x] -> (20,10)-(40,50).
  expect(saved.x).toBeCloseTo(0.2, 5);
  expect(saved.y).toBeCloseTo(0.1, 5);
  expect(saved.w).toBeCloseTo(0.2, 5);
  expect(saved.h).toBeCloseTo(0.4, 5);
});

it('renders Crop as a transformed SVG once natural image dimensions load', () => {
  const { container } = render(
    <Crop image="data:image/png;base64,AA==" rect={{ x: 0.1, y: 0.2, w: 0.5, h: 0.25 }}
      transform={{ rotate: 90, flipX: false, flipY: false }} />,
  );
  const img = container.querySelector('img') as HTMLImageElement;
  expect(img).toBeTruthy();
  Object.defineProperty(img, 'naturalWidth', { configurable: true, value: 400 });
  Object.defineProperty(img, 'naturalHeight', { configurable: true, value: 200 });
  fireEvent.load(img);
  const svg = container.querySelector('svg');
  expect(svg?.getAttribute('viewBox')).toBe('0 0 50 200');
  expect(svg?.querySelector('g')?.getAttribute('transform')).toContain('rotate(90)');
});
