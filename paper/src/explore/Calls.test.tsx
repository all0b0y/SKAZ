import { render, screen } from '@testing-library/react';
import { Fragment } from 'react';
import { expect, it, vi } from 'vitest';
import type { KbCallRead, KbExploreCall } from '../types';
import { callCards } from './Calls';

vi.mock('../core', () => ({ go: vi.fn(), Icon: () => null, report: vi.fn(), toast: vi.fn(), get: vi.fn(), send: vi.fn(), invalidate: vi.fn(),
  useData: () => ({ data: undefined, reload: vi.fn() }) }));

const paper = (n: number, title: string) => ({ work_id: 'w' + n, title, url: null });
/** The answer of a copy that read these papers. */
function show(read: Array<KbCallRead>) {
  const call: KbExploreCall = { id: 'c1', chat_id: 'chat', kind: 'ask', state: 'done', topic_id: 'topic', topic_title: 'Sleep', text: 'Where does it stop?', in_a_row: 1,
    created_at: '2026-12-27T10:00:00Z', answer: { from_papers: [], conclusion: 'It stops at the last cup.', missing: '', read } };
  return render(<>{callCards([call], [], () => Promise.resolve(true)).map(card => <Fragment key={card.key}>{card.node}</Fragment>)}</>);
}

it('says which paper was read only in part, and does not call it an abstract', () => {
  show([{ paper: paper(1, 'A very long review'), full_text: false, part: true }, { paper: paper(2, 'A closed paper'), full_text: false, part: false },
    { paper: paper(3, 'A short letter'), full_text: true, part: false }]);
  expect(screen.getByText('Read only in part, the beginning and the end: «A very long review»')).toBeTruthy();
  expect(screen.getByText('Read only as an abstract: «A closed paper»')).toBeTruthy();
  expect(screen.queryByText(/A short letter/)).toBeNull();
});

it('shows an older answer, which knows nothing of parts, as before', () => {
  show([{ paper: paper(1, 'A closed paper'), full_text: false }]);
  expect(screen.getByText('Read only as an abstract: «A closed paper»')).toBeTruthy();
  expect(screen.queryByText(/in part/)).toBeNull();
});
