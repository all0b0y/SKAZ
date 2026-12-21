import { fireEvent, render, screen } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterAll, afterEach, beforeAll, expect, it, vi } from 'vitest';
import type { KbMaterial } from '../types';
import Picture from './Picture';

vi.mock('../core', () => ({
  Icon: () => null,
  get: vi.fn(),
  send: vi.fn(),
  toast: vi.fn(),
  report: vi.fn(),
  invalidate: vi.fn(),
  Dialog: ({ children }: { children: ReactNode }) => <div role="dialog">{children}</div>,
  useData: (key: string | null) => {
    if (key?.startsWith('reader:photo:')) {
      return { data: { format: 'image', content: 'AA==' }, error: null, loading: false };
    }
    if (key?.startsWith('reader:slides:')) {
      return {
        data: {
          slides: [
            { n: 1, title: 'Slide One', text: 'One', notes: '', image: 'data:image/png;base64,AA==' },
            { n: 2, title: 'Slide Two', text: 'Two', notes: '', image: 'data:image/png;base64,AA==' },
          ],
        },
        error: null,
        loading: false,
      };
    }
    if (key?.startsWith('reader:ocr:') || key?.startsWith('reader:regions:')) {
      return { data: { regions: [] }, error: null, loading: false };
    }
    return { data: { clips: [] }, error: null, loading: false };
  },
}));
vi.mock('./Reader', () => ({ ask: vi.fn() }));
vi.mock(import('./data'), async importOriginal => ({
  ...await importOriginal(),
  materialPath: (id: string) => '/kb/materials/' + id,
  copy: vi.fn(),
  time: () => '0:00',
}));
vi.mock('./MediaShell', () => ({
  MediaShell: ({ tools, children }: { tools: ReactNode; children: ReactNode }) => (
    <div>
      <div role="toolbar" aria-label="Media">{tools}</div>
      {children}
    </div>
  ),
}));
vi.mock('./Tools', () => ({ Tools: () => null }));
vi.mock('./ScanGap', () => ({ storedDocument: () => true }));
vi.mock('./Clips', () => ({
  Area: () => null,
  ClipCards: () => null,
  Crop: () => null,
  rectStyle: () => ({}),
  useClips: () => ({ rows: [], error: null, add: vi.fn(), remove: vi.fn() }),
}));

const imageMaterial: KbMaterial = {
  id: 'img-1',
  title: 'Scan photo',
  kind: 'image',
  status: 'ready',
  folder_id: 'book',
  folder_name: 'Book',
  languages: [],
  created_at: '2026-01-01',
  fragment_count: 0,
  wiki_state: 'not_in_wiki',
  origin: { type: 'file', url: null, file_name: 'scan.png' },
  fragments: [],
  correction_counts: { applied: 0, doubtful: 0 },
  translation: null,
  excluded_count: 0,
  wiki: { state: 'not_in_wiki', note_page_id: null, concept_count: 0, job_id: null, error: null, error_code: null },
};

beforeAll(() => {
  vi.stubGlobal('ResizeObserver', class {
    observe() {}
    disconnect() {}
  });
  Element.prototype.scrollIntoView = () => {};
});
afterAll(() => vi.unstubAllGlobals());
afterEach(() => {
  vi.resetAllMocks();
  localStorage.clear();
});

const photoWrapper = () => screen.getByAltText('Scan photo').parentElement;

it('persists rotate and flip orientation for standalone images across remounts', () => {
  const { unmount } = render(
    <Picture material={imageMaterial} seg={undefined} back={vi.fn()} progress={vi.fn()} />,
  );
  expect(photoWrapper()?.style.transform).toBe('');

  fireEvent.click(screen.getByLabelText('Rotate right'));
  fireEvent.click(screen.getByLabelText('Flip horizontal'));
  expect(screen.getByLabelText('Rotate right').getAttribute('data-tip-pos')).toBe('below');
  expect(photoWrapper()?.style.transform).toBe('scale(-1, 1) rotate(90deg)');

  unmount();
  render(<Picture material={imageMaterial} seg={undefined} back={vi.fn()} progress={vi.fn()} />);
  expect(photoWrapper()?.style.transform).toBe('scale(-1, 1) rotate(90deg)');
  expect(screen.getByLabelText('Flip horizontal').getAttribute('aria-pressed')).toBe('true');

  fireEvent.click(screen.getByLabelText('Reset orientation'));
  expect(photoWrapper()?.style.transform).toBe('');
  expect(localStorage.getItem('paper.imageTransforms')).toBeNull();
});

it('persists orientation per slide across slide switching and remounts', () => {
  const slideMaterial: KbMaterial = { ...imageMaterial, id: 'deck-1', kind: 'pdf' };
  const { container, unmount } = render(
    <Picture material={slideMaterial} seg={undefined} back={vi.fn()} progress={vi.fn()} />,
  );
  const stage = () => container.querySelector<HTMLElement>('.m52s__stage');
  expect(screen.getByLabelText('Rotate right').getAttribute('data-tip-pos')).toBe('below');
  fireEvent.click(screen.getByLabelText('Rotate right'));
  expect(stage()?.dataset.turned).toBe('true');
  expect(stage()?.style.transform).toBe('rotate(90deg)');

  // Thumbnail for slide 1 mirrors the transform live while slide 2 stays untouched.
  const thumbs = container.querySelectorAll<HTMLImageElement>('.m52s__mini img');
  expect(thumbs).toHaveLength(2);
  expect(thumbs[0]?.style.transform).toBe('rotate(90deg)');
  expect(thumbs[1]?.style.transform).toBe('');

  // Switching to slide 2 shows default orientation; switching back keeps slide 1 rotated.
  fireEvent.click(screen.getByLabelText('Slide 2: Slide Two'));
  expect(stage()?.dataset.turned).toBeUndefined();
  expect(stage()?.style.transform).toBe('');
  fireEvent.click(screen.getByLabelText('Slide 1: Slide One'));
  expect(stage()?.dataset.turned).toBe('true');
  expect(stage()?.style.transform).toBe('rotate(90deg)');

  unmount();
  const remounted = render(
    <Picture material={slideMaterial} seg={undefined} back={vi.fn()} progress={vi.fn()} />,
  );
  const restored = remounted.container.querySelector<HTMLElement>('.m52s__stage');
  expect(restored?.dataset.turned).toBe('true');
  expect(restored?.style.transform).toBe('rotate(90deg)');
});
