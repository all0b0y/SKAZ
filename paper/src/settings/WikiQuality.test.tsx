import { cleanup, render, screen } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, expect, it, vi } from 'vitest';
import { get, invalidate } from '../core';
import { WikiQuality } from './WikiQuality';

vi.hoisted(() => {vi.stubGlobal('matchMedia', () => ({matches:false,addEventListener() {},removeEventListener() {}}))});
vi.mock('../core', async () => ({...await vi.importActual<object>('../core'), get:vi.fn(),
  Dialog:({title,children}:{title:string;children:ReactNode}) => <div role="dialog" aria-label={title}>{children}</div>,
}));
afterEach(() => { cleanup(); vi.resetAllMocks(); invalidate('wiki:quality'); invalidate('decisions'); });

const counts = {statements_checked:0, statements_unsupported:0, concepts_joined:0, concepts_not_explained:0,
  concepts:0, concepts_one_statement:0, concepts_edited:0, concepts_deleted:0};
const answer = (quality: typeof counts, stats: {decided:number; undecided:number}) =>
  vi.mocked(get).mockImplementation(async path => path === '/kb/decisions' ? {stats} : quality);

it('shows what the checks left out and what the user corrected', async () => {
  answer({...counts, statements_checked:1240, statements_unsupported:31, concepts_joined:12, concepts_not_explained:9,
    concepts:310, concepts_one_statement:84, concepts_edited:5, concepts_deleted:2}, {decided:350, undecided:425});
  render(<WikiQuality close={() => {}}/>);
  expect(await screen.findByText('1,240 · 31 left out')).toBeTruthy();
  expect(screen.getByText('12 joined · 9 only named')).toBeTruthy();
  expect(screen.getByText('84 of 310')).toBeTruthy();
  expect(screen.getByText('5 edited · 2 deleted')).toBeTruthy();
  expect(await screen.findByText('350 of 775 answered')).toBeTruthy();
});

it('says so when nothing was measured, instead of showing a perfect zero', async () => {
  answer(counts, {decided:0, undecided:0});
  render(<WikiQuality close={() => {}}/>);
  expect(await screen.findByText('Nothing checked yet')).toBeTruthy();
  expect(await screen.findByText('Not asked yet')).toBeTruthy();
});
