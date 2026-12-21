import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { invalidate } from '../core';
import { usePages } from './catalog';
import type { Page } from './catalog';
import { IntakeTray } from './Tray';
import type { Track } from './ingestion';

vi.mock('../core', async () => ({
  ...await import('../shared/network'), Icon: () => null, notifyResult: vi.fn(),
}));

type Row = {id: string};
const load = vi.fn<(after?: Row) => Promise<Page<Row>>>();

function Results({folder}: {folder: string}) {
  const {items, footer} = usePages('test:materials:' + folder, load, 'Loading materials…');
  return <>{items.map(row => <p key={row.id}>{row.id}</p>)}{footer}</>;
}

afterEach(() => {
  cleanup();
  invalidate('test:materials:');
  load.mockReset();
  vi.unstubAllGlobals();
});

it('shows a single loading status on each uncached folder and leaves a cached list readable', async () => {
  load.mockResolvedValueOnce({items:[{id:'One'}], more:false});
  const view = render(<Results folder="a"/>);
  expect(screen.getByRole('status').textContent).toContain('Loading materials…');
  await screen.findByText('One');
  expect(screen.queryByRole('status')).toBeNull();
  load.mockResolvedValueOnce({items:[{id:'Two'}], more:false});
  view.rerender(<Results folder="b"/>);
  expect(screen.getByRole('status').textContent).toContain('Loading materials…');
  await screen.findByText('Two');
  expect(screen.queryByRole('status')).toBeNull();
  load.mockResolvedValue({items:[{id:'One'}], more:false});
  view.rerender(<Results folder="a"/>);
  expect(screen.getByText('One')).toBeTruthy();
  expect(screen.queryByRole('status')).toBeNull();
});

it('keeps rows visible and shows progress only when the next page is actually requested', async () => {
  let visible: () => void;
  vi.stubGlobal('IntersectionObserver', class {
    constructor(callback: (entries: Array<{isIntersecting: boolean}>) => void) {
      visible = () => callback([{isIntersecting:true}]);
    }
    observe() {}
    disconnect() {}
  });
  let finish: (page: Page<Row>) => void;
  const next = new Promise<Page<Row>>(resolve => {finish = resolve;});
  load.mockResolvedValueOnce({items:[{id:'First'}], more:true}).mockReturnValueOnce(next);
  render(<Results folder="long"/>);
  await screen.findByText('First');
  expect(screen.queryByRole('status')).toBeNull();
  act(() => visible());
  expect(screen.getByText('First')).toBeTruthy();
  expect(screen.getByRole('status').textContent).toContain('Loading more…');
  expect(load).toHaveBeenLastCalledWith({id:'First'});
  await act(async () => {
    finish({items:[{id:'Next'}], more:false});
    await next;
  });
  expect(screen.getByText('Next')).toBeTruthy();
  expect(screen.queryByRole('status')).toBeNull();
});

function updateImport(key: string, stage: Track['stage'], progress: number) {
  window.dispatchEvent(new CustomEvent<Track>('paper:intake-status', {
    detail: {key, name:key, folder:'Test', stage, progress},
  }));
}

it('uses a single animation for a whole import and keeps the percentage through minimization', async () => {
  const {container} = render(<IntakeTray/>);
  updateImport('First','reading',20);
  updateImport('Second','reading',80);
  await screen.findByText('Reading 2 materials');
  expect(container.querySelectorAll('.animal-loader')).toHaveLength(1);
  fireEvent.click(screen.getByRole('button',{name:'Hide details'}));
  expect(screen.getByText('50%')).toBeTruthy();
  expect(container.querySelectorAll('.animal-loader')).toHaveLength(1);
  updateImport('First','done',100);
  updateImport('Second','done',100);
  await screen.findByText('2 materials added');
  expect(container.querySelector('.animal-loader')).toBeNull();
});

it('replaces loading with retry on error and stops loading when retry succeeds', async () => {
  load.mockRejectedValueOnce(new Error('Offline')).mockResolvedValueOnce({items:[{id:'Back'}], more:false});
  render(<Results folder="broken"/>);
  await screen.findByRole('alert');
  expect(screen.queryByRole('status')).toBeNull();
  fireEvent.click(screen.getByRole('button', {name:'Try again'}));
  expect(screen.getByRole('status').textContent).toContain('Loading materials…');
  await screen.findByText('Back');
  expect(screen.queryByRole('status')).toBeNull();
});
