import { act, fireEvent, render, screen } from '@testing-library/react';
import type { PropsWithChildren } from 'react';
import { afterEach, expect, it, vi } from 'vitest';
import { get, report } from '../core';
import Palette from './Palette';

vi.mock('../core',()=>({
  Dialog:({children}:PropsWithChildren)=><>{children}</>,
  get:vi.fn(), go:vi.fn(), mark:vi.fn(), report:vi.fn(), toast:vi.fn(),
}));

const scrollIntoView=HTMLElement.prototype.scrollIntoView;
const search=()=>screen.queryByRole('status',{name:'Searching the library'});
const tick=()=>act(async()=>{await vi.advanceTimersByTimeAsync(120);});

afterEach(()=>{
  vi.useRealTimers();
  vi.resetAllMocks();
  if(scrollIntoView){HTMLElement.prototype.scrollIntoView=scrollIntoView;}
  else {delete (HTMLElement.prototype as Partial<HTMLElement>).scrollIntoView;}
});

it('keeps the search indicator for the latest request and clears it on reset or failure',async()=>{
  vi.useFakeTimers();
  HTMLElement.prototype.scrollIntoView=vi.fn();
  const pending:Array<(result:unknown)=>void>=[];
  vi.mocked(get).mockImplementation(path=>path==='/kb/study/overview'
    ? Promise.resolve({due:0,estimated_minutes:0}) : new Promise(resolve=>{pending.push(resolve);}));
  render(<Palette onClose={()=>{}}/>);
  const input=screen.getByRole('textbox',{name:'Search'});
  const type=(value:string)=>fireEvent.input(input,{target:{value}});
  type('first');
  expect(search()).toBeNull();
  await tick();
  expect(search()?.querySelector('.animal-loader')).toBeTruthy();
  type('second');
  await tick();
  const empty={materials:[],wiki:[],chats:[],study:[],degraded:false,elapsed:10};
  await act(async()=>{pending[0]?.(empty);});
  expect(search()).toBeTruthy();
  type('');
  expect(search()).toBeNull();
  await act(async()=>{pending[1]?.(empty);});
  expect(search()).toBeNull();
  type('third');
  await tick();
  expect(search()).toBeTruthy();
  await act(async()=>{pending[2]?.(empty);});
  expect(search()).toBeNull();
  vi.mocked(get).mockRejectedValueOnce(new Error('Search failed'));
  type('retry');
  await tick();
  expect(report).toHaveBeenCalledOnce();
  expect(search()).toBeNull();
  expect(document.activeElement).toBe(input);
});
