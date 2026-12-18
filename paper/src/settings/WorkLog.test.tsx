import { render, screen, within } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { desktop, get } from '../core';
import WorkLog from './WorkLog';

vi.mock('../core', () => ({desktop:{readTimings:vi.fn()}, get:vi.fn(), flushTimings:vi.fn()}));
afterEach(() => vi.resetAllMocks());

it('orders provider attempts and local actions without exposing any freeform fields', async () => {
  const entry = {at_ms:3000,elapsed_ms:6150,operation:'provider audio transcription',
    provider:'openrouter',outcome:'http_error',status:503,model:'omitted sample',detail:'omitted sample'};
  vi.mocked(desktop.readTimings).mockResolvedValue([{metric:'P08',ms:16,at:2000}]);
  vi.mocked(get).mockResolvedValue({entries:[entry,{...entry,at_ms:1e30},
    {...entry,at_ms:1000,operation:'omitted sample',provider:'omitted sample',outcome:'ok'}]});
  render(<WorkLog/>);
  const log = await screen.findByRole('table', {name:'Activity log'});
  expect(get).toHaveBeenCalledExactlyOnceWith('/logs',{limit:80});
  const rows = within(log).getAllByRole('row');
  expect(rows).toHaveLength(3);
  expect(rows[0]?.textContent).toContain('Transcription, OpenRouterFailed · 5036.2 s');
  expect(rows[1]?.textContent).toContain('Sending');
  expect(rows[2]?.textContent).toContain('Provider request');
  expect(log.textContent).not.toContain('omitted sample');
});

it('keeps local stages when the backend history is unavailable', async () => {
  vi.mocked(desktop.readTimings).mockResolvedValue([{metric:'P09',ms:12,at:2000}]);
  vi.mocked(get).mockRejectedValue(new Error('unavailable'));
  render(<WorkLog/>);
  expect(await screen.findByRole('alert')).toBeTruthy();
  expect(screen.getByText('Preparing context')).toBeTruthy();
});

it('omits unmapped internal timing stages instead of rendering undefined', async () => {
  vi.mocked(desktop.readTimings).mockResolvedValue([
    { metric: 'P33.codex', ms: 5, at: 3000 },
    { metric: 'P08.codex', ms: 10, at: 2000 },
  ]);
  vi.mocked(get).mockResolvedValue({ entries: [] });
  render(<WorkLog />);
  const log = await screen.findByRole('table', { name: 'Activity log' });
  const rows = within(log).getAllByRole('row');
  expect(rows).toHaveLength(1);
  expect(rows[0]?.textContent).toContain('Sending, Codex');
  expect(log.textContent).not.toContain('undefined');
});
