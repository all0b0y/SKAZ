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
    if (key?.startsWith('reader:ocr:')) {
      return { data: { regions: [] }, error: null, loading: false };
    }
    return { data: { clips: [] }, error: null, loading: false };
  },
}));
vi.mock('./Reader', () => ({ ask: vi.fn() }));
vi.mock('./data', () => ({
  elementOf: (t: EventTarget | null) => (t instanceof Element ? t : null),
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
  origin: { file_name: 'scan.png' } as KbMaterial['origin'],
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
});
afterAll(() => vi.unstubAllGlobals());
afterEach(() => {
  vi.resetAllMocks();
  localStorage.clear();
});

it('persists rotate and flip orientation for standalone images across remounts', () => {
  const { unmount } = render(
    <Picture material={imageMaterial} seg={undefined} back={vi.fn()} progress={vi.fn()} />,
  );
  const wrapper = () => screen.getByAltText('Scan photo').parentElement;
  expect(wrapper()?.style.transform).toBe('');

  fireEvent.click(screen.getByLabelText('Rotate right'));
  fireEvent.click(screen.getByLabelText('Flip horizontal'));
  expect(wrapper()?.style.transform).toBe('scale(-1, 1) rotate(90deg)');

  unmount();
  render(<Picture material={imageMaterial} seg={undefined} back={vi.fn()} progress={vi.fn()} />);
  expect(wrapper()?.style.transform).toBe('scale(-1, 1) rotate(90deg)');
  expect(screen.getByLabelText('Flip horizontal').getAttribute('aria-pressed')).toBe('true');

  fireEvent.click(screen.getByLabelText('Reset orientation'));
  expect(wrapper()?.style.transform).toBe('');
  expect(localStorage.getItem('paper.imageTransforms')).toBeNull();
});
