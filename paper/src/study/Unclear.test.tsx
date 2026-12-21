import { act, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { get, go, report, send } from '../core';
import { MarkUnclear, Unclear } from './Unclear';

vi.mock('../core', () => ({
  get:vi.fn(), go:vi.fn(), send:vi.fn(), report:vi.fn(), invalidate:vi.fn(), Icon:() => null,
}));

afterEach(() => vi.resetAllMocks());

const item = {item_id:'c-1', title:'Garden cards', question:'Which plant?', kind:'card',
  marked_at:'2026-12-12T12:00:00Z', block_id:'st-garden', page_id:null};

it('replaces the loading status with an error and clears it after a successful retry', async () => {
  vi.mocked(get).mockRejectedValueOnce(new Error('Offline')).mockResolvedValueOnce({items:[]});
  render(<Unclear/>);
  expect(screen.getByRole('status').textContent).toContain('Loading unclear items');
  const retry = await screen.findByText('Retry');
  expect(screen.queryByRole('status')).toBeNull();
  fireEvent.click(retry);
  expect(screen.getByRole('status').textContent).toContain('Loading unclear items');
  expect(await screen.findByText('Nothing marked unclear.')).toBeTruthy();
  expect(screen.queryByText(/Loading unclear items/)).toBeNull();
});

it('shows a dated mark, opens a draft, and keeps the mark until the server confirms Clear now', async () => {
  vi.mocked(get).mockResolvedValueOnce({scope:'library',items:[item]});
  render(<Unclear/>);
  expect(await screen.findByText(/Garden cards · marked 12 Dec/)).toBeTruthy();
  expect(get).toHaveBeenCalledWith('/kb/study/unclear');
  fireEvent.click(screen.getByText('Ask the agent'));
  expect(go).toHaveBeenCalledWith('chats',expect.objectContaining({d:'st-garden',prompt:expect.stringContaining(item.question)}));
  expect(send).not.toHaveBeenCalled();
  const error = new Error('Busy');
  vi.mocked(send).mockRejectedValueOnce(error).mockResolvedValueOnce({scope:'library',items:[]});
  await act(async () => {fireEvent.click(screen.getByText('Clear now'));});
  expect(report).toHaveBeenCalledWith(error);
  expect(screen.getByText(item.question)).toBeTruthy();
  await act(async () => {fireEvent.click(screen.getByText('Clear now'));});
  expect(send).toHaveBeenLastCalledWith('POST','/kb/study/unclear/clear',{item_ids:['c-1']});
  expect(screen.getByText('Nothing marked unclear.')).toBeTruthy();
});

it('marks a question without submitting the draft or grading it', async () => {
  const update = vi.fn();
  vi.mocked(send).mockResolvedValueOnce({questions:[{id:'c-2',unclear:true}]});
  render(<MarkUnclear blockId="st-garden" item={{id:'c-2'}} disabled={false} onChange={update}/>);
  await act(async () => {fireEvent.click(screen.getByText('Unclear'));});
  expect(send).toHaveBeenCalledExactlyOnceWith('POST','/kb/study/st-garden/mark',{mark:'unclear',item_ids:['c-2']});
  expect(update).toHaveBeenCalledWith(true);
});
