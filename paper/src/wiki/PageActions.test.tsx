import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, expect, it, vi } from 'vitest';
import { get, go } from '../core';
import type { KbPageHistory } from '../types';
import { pagesChanged } from './Deleted';
import { History } from './PageActions';

vi.hoisted(() => {vi.stubGlobal('matchMedia', () => ({matches:false,addEventListener() {},removeEventListener() {}}))});
vi.mock('../core', async () => ({...await vi.importActual<object>('../core'), get:vi.fn(), go:vi.fn(),
  Dialog:({title,children}:{title:string;children:ReactNode}) => <div role="dialog" aria-label={title}>{children}</div>,
}));
afterEach(() => { cleanup(); vi.resetAllMocks(); });

it('names the material behind an agent’s change and opens it; the user’s own edit has none', async () => {
  const versions: KbPageHistory['versions'] = [
    {version:3, at:'2026-12-23T10:00:00Z', by:'user', summary:'Edited the page', added:['Mine.'], removed:[], materials:[]},
    {version:2, at:'2026-12-22T10:00:00Z', by:'agent', summary:'Updated the page', added:['New fact.'], removed:[], materials:[{id:'mat-2', title:'Textbook'}, {id:'mat-3', title:'Article'}]},
    {version:1, at:'2026-12-21T10:00:00Z', by:'agent', summary:'Page created', added:['Fact.'], removed:[], materials:[{id:'mat-1', title:'Lecture 8'}]},
  ];
  vi.mocked(get).mockResolvedValue({versions});
  const close = vi.fn();
  render(<History page={{id:'pg-1', title:'Entropy'}} close={close}/>);
  const rows = await screen.findAllByRole('option');
  expect(rows.map(row => /«.+?»/.exec(row.textContent ?? '')?.[0])).toEqual([undefined, '«Textbook»', '«Lecture 8»']);
  expect(screen.queryByText(/^From/)).toBeNull();
  fireEvent.click(rows[1]!);
  expect(screen.getByRole('button', {name:'«Article»'})).toBeTruthy();
  fireEvent.click(screen.getByRole('button', {name:'«Textbook»'}));
  expect(close).toHaveBeenCalledOnce();
  expect(go).toHaveBeenCalledExactlyOnceWith('materials', {m:'mat-2'});
});

it('tells the open graph that pages were deleted or brought back', () => {
  const changed = vi.fn();
  window.addEventListener('paper:wiki-changed', changed);
  pagesChanged();
  window.removeEventListener('paper:wiki-changed', changed);
  expect(changed).toHaveBeenCalledOnce();
});
