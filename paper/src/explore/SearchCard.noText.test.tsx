import { render } from '@testing-library/react';
import { Fragment } from 'react';
import { expect, it, vi } from 'vitest';
import type { KbSearch } from '../types';
import { searchCards } from './SearchCard';

vi.mock('../core', () => ({ go: vi.fn(), get: vi.fn(), send: vi.fn(), invalidate: vi.fn(), report: vi.fn(), toast: vi.fn(), Icon: () => null,
  useData: () => ({ data: undefined, reload: vi.fn() }) }));
vi.mock('../shared/AnimalLoader', () => ({ AnimalLoader: () => null }));
vi.mock('./topics', () => ({ refreshTopics: vi.fn(), nextPapers: vi.fn(), dropCorrection: vi.fn() }));
vi.mock('./ChatPapers', () => ({ CheckActions: () => null }));

const search: KbSearch = {
  id: 'run', name: '', owner: 'explore', origin: { kind: 'search', note: '' }, area_id: null, query: 'Coffee', state: 'done', stage: 'ready', stop_reason: null,
  checkpoint_id: null, checkpoint_revision: null, found: 120, fit: 12, new: 5, no_text: 0, unseen: 0, created_at: '2026-12-27T10:00:00Z', updated_at: '2026-12-27T10:00:00Z',
};
const words = (changes: Partial<KbSearch>) => {
  const decide = { busy: new Set<string>(), add: vi.fn(), skip: vi.fn(), restore: vi.fn() };
  const view = render(<>{searchCards({ topicId: 'topic', searches: [{ ...search, ...changes }], items: [], decide, allow: () => Promise.resolve(true), open: vi.fn() })
    .map(card => <Fragment key={card.key}>{card.node}</Fragment>)}</>);
  const said = view.container.textContent ?? '';
  view.unmount();
  return said;
};

it('does not say that the library has it all when the texts could not be opened', () => {
  const said = words({ fit: 2, new: 0, no_text: 2 });
  expect(said).toContain('2 papers had no text to read.');
  expect(said).not.toContain('your library');
});

it('says both when some were known already and some had no text', () => {
  const said = words({ fit: 5, new: 0, no_text: 1 });
  expect(said).toContain('Nothing here that your library doesn’t have yet.');
  expect(said).toContain('1 paper had no text to read.');
});

it('tells about them beside the papers that were found, and is silent when there are none', () => {
  expect(words({ fit: 12, new: 5, no_text: 3 })).toContain('3 papers had no text to read.');
  expect(words({ fit: 12, new: 5, no_text: 0 })).not.toContain('no text');
});
