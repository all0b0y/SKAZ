import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import type { ReactNode } from 'react';
import type { KbFigures, KbMaterial, KbPage } from './types';
import { useData } from './core';
import Article from './wiki/Article';
import WikiPage from './wiki/WikiPage';
import Intake from './materials/Intake';
import { RemovalDialog } from './materials/Controls';
import { DeletePages } from './wiki/PageActions';
import { native } from './materials/ingestion';

vi.mock('./core', () => ({
  Dialog: ({ title, children }: { title: string; children: ReactNode }) => <div role="dialog" aria-label={title}>{children}</div>,
  Icon: () => null,
  Titlebar: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  Markdown: ({ text }: { text: string }) => <div>{text}</div>,
  Popover: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  RenameBar: () => null,
  get: vi.fn(),
  go: vi.fn(),
  invalidate: vi.fn(),
  openReader: vi.fn(),
  closeReader: vi.fn(),
  report: vi.fn(),
  send: vi.fn(),
  toast: vi.fn(),
  useData: vi.fn(),
  useRoute: () => ({ s: 'materials', p: {} }),
}));

vi.mock('./wiki/Annotations', () => ({
  AnnotationList: () => null,
  markedText: (f: { text: string }) => f.text,
  useAnnotations: () => ({
    tool: 'select', setTool: vi.fn(), color: 'yellow', setPalette: vi.fn(), palette: undefined,
    byFragment: new Map(), selection: vi.fn(), click: vi.fn(), saveArea: vi.fn(), overlays: null,
  }),
}));
vi.mock('./wiki/Clips', () => ({
  Area: () => null,
  ClipCards: () => null,
  useClips: () => ({ rows: [] }),
}));
vi.mock('./wiki/Tools', () => ({ Tools: () => null }));
vi.mock('./wiki/Reader', () => ({ ReaderActions: () => null }));
vi.mock('./wiki/ReadingNotices', () => ({
  Freshness: () => null,
  useRepeats: () => ({ summary: null, known: new Map(), hidden: () => false, fold: () => null, reveal: vi.fn() }),
}));
vi.mock('./wiki/ScanGap', () => ({ useScanGap: () => ({ first: undefined, gap: null }) }));
vi.mock('./wiki/data', () => ({
  materialLabel: { text: 'Article', pdf: 'PDF' },
  materialPath: (id: string) => '/kb/materials/' + id,
  useCatalog: () => ({ rows: [], loading: false, error: null, tail: { current: null } }),
  dateLabel: () => 'today',
  kinds: { concept: ['book-open', 'Concept', 'Concepts'] },
  pagePath: (id: string) => '/kb/wiki/' + id,
  time: () => '0:00',
  WIKI: '/kb/wiki',
}));
vi.mock('./materials/catalog', () => ({
  bytes: (n: number) => n + ' B',
  INBOX: 'inbox',
  useFolder: () => ({ id: 'inbox', name: 'Inbox' }),
  useDelayed: (v: string) => v,
  useFolders: () => ({ items: [], footer: null, loading: false }),
}));
vi.mock(import('./materials/ingestion'), async importOriginal => ({
  ...(await importOriginal()),
  duplicate: vi.fn(async () => undefined),
  embeddedChoices: vi.fn(async () => new Map()),
  importItems: vi.fn(async () => undefined),
  native: vi.fn(),
}));
vi.mock('./wiki/r053.js', () => ({
  PAPER_TOOLS: [],
  toolButtons: () => '',
  STATUS: { open: ['Open', 'warn'], disputed: ['Disputed', 'danger'] },
  diffParts: () => ({ pre: '', del: '', ins: '', post: '' }),
}));
vi.mock('./chats/citations', () => ({ groupCitations: () => [] }));
vi.mock('./chats/model', () => ({ chatTitle: (t: string) => t }));

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.resetAllMocks();
});

it('attaches data-fragment on table/math blocks and scrolls to initial seg only once', async () => {
  const scrollIntoView = vi.fn();
  Element.prototype.scrollIntoView = scrollIntoView;
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} });
  vi.stubGlobal('IntersectionObserver', class { observe() {} disconnect() {} });
  vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => { cb(0); return 1; });
  vi.stubGlobal('cancelAnimationFrame', vi.fn());

  let figData: KbFigures | undefined = undefined;
  vi.mocked(useData).mockImplementation((key: string | null) => {
    if (key?.startsWith('materials:figures:')) {return { data: figData, error: null, loading: false, reload: vi.fn() };}
    return { data: undefined, error: null, loading: false, reload: vi.fn() };
  });

  const material: KbMaterial = {
    id: 'mat-1', folder_id: 'inbox', title: 'Test PDF', kind: 'pdf', status: 'ready',
    languages: ['en'], wiki_state: 'not_in_wiki', folder_name: 'Inbox', origin: null,
    correction_counts: { applied: 0, doubtful: 0 }, translation: null,
    wiki: { state: 'not_in_wiki', note_page_id: null, concept_count: 0, job_id: null, error: null, error_code: null }, excluded_count: 0,
    fragment_count: 2, created_at: '2026-01-01T00:00:00Z',
    unreadable_pages: [],
    fragments: [
      {
        id: 'frag-tbl', seg: 1, page: 1, role: 'table', text: '| A | B |\n| --- | --- |\n| 1 | 2 |',
        start_ms: null, end_ms: null, speaker: null, index: null, level: null, original_text: null, corrections: [],
      },
      {
        id: 'frag-math', seg: 2, page: 1, role: 'paragraph', text: '$$E = mc^2$$',
        start_ms: null, end_ms: null, speaker: null, index: null, level: null, original_text: null, corrections: [],
      },
    ],
  };

  const { container, rerender } = render(<Article material={material} seg="frag-tbl" back={vi.fn()} progress={vi.fn()} />);
  expect(container.querySelector('[data-fragment="frag-tbl"]')).toBeTruthy();
  expect(container.querySelector('[data-fragment="frag-math"]')).toBeTruthy();
  const initialCalls = scrollIntoView.mock.calls.length;
  expect(initialCalls).toBe(1);

  figData = { figures: [{
    id: 'fig-1', page: 1, caption: 'Fig', rect: { x: 0, y: 0, w: 1, h: 1 },
    source: 'raster', regions: [], data: null,
  }] };
  rerender(<Article material={material} seg="frag-tbl" back={vi.fn()} progress={vi.fn()} />);
  expect(scrollIntoView).toHaveBeenCalledTimes(initialCalls);
});

function page(id: string, blockId: string): KbPage {
  return {
    id, title: 'Concept', kind: 'concept', original: null, aliases: [], folders: [],
    updated_at: '2026-01-01T00:00:00Z', language: 'en', folder_names: [], is_analysis_source_forbidden: false,
    sources: [], related: [], mentioned_in: [],
    blocks: [{ id: blockId, kind: 'from_source', owner: 'agent', text: 'Lead claim.', hash: 'h1', citations: [], section: null, marked: false }],
  };
}

it('gives WikiPage lead paragraph a data-block attribute and avoids duplicating a fixed first block', () => {
  vi.stubGlobal('IntersectionObserver', class { observe() {} disconnect() {} });
  const contextWithFix = {
    by: 'agent', disputed: [], chats: [], sources: [],
    fixes: [{ id: 'fx-1', block_id: 'b-lead', chat_id: 'c-1', message_id: 'm-1', title: 'Chat', replacement: 'Updated.', reason: 'Newer' }],
  };
  vi.mocked(useData).mockImplementation((key: string | null) => {
    if (key?.startsWith('wiki:page:')) {return { data: page('p-1', 'b-lead'), error: null, loading: false, reload: vi.fn() };}
    return { data: undefined, error: null, loading: false, reload: vi.fn() };
  });

  const { container, rerender } = render(<WikiPage id="p-1" kind="wiki" onClose={vi.fn()} />);
  expect(container.querySelector('p.wk-lead[data-block="b-lead"]')).toBeTruthy();

  vi.mocked(useData).mockImplementation((key: string | null) => {
    if (key?.startsWith('wiki:page:')) {return { data: page('p-1', 'b-lead'), error: null, loading: false, reload: vi.fn() };}
    return { data: contextWithFix, error: null, loading: false, reload: vi.fn() };
  });
  rerender(<WikiPage id="p-1" kind="wiki" onClose={vi.fn()} />);
  expect(container.querySelectorAll('[data-block="b-lead"]')).toHaveLength(1);
  expect(container.querySelector('p.wk-lead')).toBeNull();
});

it('blocks Intake Add until wiki settings load or error is resolved and offers Retry on settings error', async () => {
  vi.mocked(native).mockReturnValue({
    async chooseMaterialFiles() {
      return { accepted: [{
        selectionId: 'f1', path: '/fixtures/paper.pdf', name: 'paper.pdf', size: 100,
        ext: 'pdf', formatId: 'pdf', category: 'pdf', route: 'document',
        mimeType: 'application/pdf', source: 'picker', nativePreviewable: false,
      }], rejected: [] };
    },
    droppedMaterialFiles: vi.fn(),
    validateClipboardImage: vi.fn(),
    importSelection: vi.fn(),
    imagePreview: vi.fn(),
  });
  const reload = vi.fn();
  let error: Error | null = null;
  vi.mocked(useData).mockImplementation((key: string | null) =>
    key === 'settings:wiki:intake'
      ? { data: undefined, error, loading: !error, reload }
      : { data: undefined, error: null, loading: false, reload: vi.fn() });

  const { rerender } = render(<Intake onClose={vi.fn()} />);
  await act(async () => {
    fireEvent.click(screen.getByRole('button', { name: 'Choose files…' }));
  });
  await waitFor(() => expect(screen.getByText('Add to wiki after reading')).toBeTruthy());
  expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Add 1' }).disabled).toBe(true);
  expect(screen.getByRole<HTMLButtonElement>('switch', { name: 'Add to wiki after reading' }).disabled).toBe(true);

  error = new Error('Settings load failed');
  rerender(<Intake onClose={vi.fn()} />);
  expect(screen.getByRole('alert').textContent).toContain('Settings load failed');
  expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Add 1' }).disabled).toBe(true);
  fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
  expect(reload).toHaveBeenCalledOnce();

  // Explicit user toggle unblocks without falling back silently.
  fireEvent.click(screen.getByRole('switch', { name: 'Add to wiki after reading' }));
  expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Add 1' }).disabled).toBe(false);
});

it('shows Retry in delete-preview errors for RemovalDialog and DeletePages', () => {
  const reloadMat = vi.fn();
  const reloadPage = vi.fn();
  vi.mocked(useData).mockImplementation((key: string | null) => {
    if (key?.startsWith('materials:delete:')) {
      return { data: undefined, error: new Error('Preview failed'), loading: false, reload: reloadMat };
    }
    return { data: undefined, error: new Error('Wiki preview failed'), loading: false, reload: reloadPage };
  });

  render(<RemovalDialog removal={{ items: [{ id: 'm1', title: 'Paper' }], done: vi.fn() }} close={vi.fn()} />);
  fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
  expect(reloadMat).toHaveBeenCalledOnce();
  cleanup();

  render(<DeletePages ids={['p1']} close={vi.fn()} onDeleted={vi.fn()} />);
  fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
  expect(reloadPage).toHaveBeenCalledOnce();
});
