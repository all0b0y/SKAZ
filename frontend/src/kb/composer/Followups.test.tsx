import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { expect, it, vi } from 'vitest';
import type { KbFollowup } from '../../api/kb/types.gen';
import { KbServicesProvider } from '../state/context';
import { createFakeBridge } from '../test/fakeBridge';
import { Followups } from './Followups';

it.each(['Send', 'Remove'] as const)('recovers the stopped chat’s queue with a read; only an explicit %s changes it', async (action) => {
  const user = userEvent.setup();
  const fake = createFakeBridge();
  const row: KbFollowup = { id: 'next-1', answer_id: 'answer-1', kind: 'next', text: 'Read the next page', state: 'held' };
  fake.requestMock
    .mockResolvedValueOnce({ ok: false, status: 503, detail: 'The library is busy.' })
    .mockResolvedValueOnce({ ok: true, status: 200, data: [row] });
  const clear = vi.fn();
  render(<KbServicesProvider bridge={fake.bridge}>
    <Followups chatId="c1" answer={null} draft="My unsent draft" plain clear={clear} active />
  </KbServicesProvider>);

  const problem = await screen.findByRole('alert');
  expect(problem).toHaveTextContent('The library is busy.');
  await user.click(within(problem).getByRole('button', { name: 'Reload queue' }));
  const item = await screen.findByRole('listitem');
  expect(item).toHaveTextContent(row.text);
  expect(item).toHaveTextContent('Not sent');
  expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  expect(fake.requestMock.mock.calls.map(([r]) => [r.method, r.path])).toEqual([
    ['GET', '/kb/chats/c1/followups'], ['GET', '/kb/chats/c1/followups'],
  ]);

  const settled: KbFollowup = { ...row, state: action === 'Send' ? 'sent' : 'removed' };
  fake.requestMock.mockResolvedValueOnce({ ok: true, status: 200, data: settled })
    .mockResolvedValueOnce({ ok: true, status: 200, data: action === 'Send' ? [settled] : [] });
  await user.click(within(item).getByRole('button', { name: action }));
  expect(fake.requestMock.mock.calls.flatMap(([r]) => r.method === 'POST' ? [r.path] : [])).toEqual([
    `/kb/chats/c1/followups/next-1/${action.toLowerCase()}`,
  ]);
  expect(clear).not.toHaveBeenCalled();
});
