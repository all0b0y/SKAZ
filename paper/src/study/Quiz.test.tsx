import { fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeAll, expect, it, vi } from 'vitest';
import { go } from '../core';
import type { KbStudyPart } from '../types';
import Quiz from './Quiz';

vi.mock('../core', () => ({ get:vi.fn(), go:vi.fn(), send:vi.fn(), report:vi.fn(), Icon:() => null }));
vi.mock('../chats/model', () => ({ chatTitle:(title:string) => title }));
vi.mock('./Review', () => ({ ask:vi.fn(), citeName:() => '', useReviewMode:() => undefined, useSessionKeys:() => undefined }));
vi.mock('./NewDeck', () => ({ default:() => null }));
vi.mock('./Unclear', () => ({ MarkUnclear:() => null }));

// jsdom has no element scrolling.
beforeAll(() => { Element.prototype.scrollTo = () => undefined; });
afterEach(() => vi.resetAllMocks());

function test(madeIn: KbStudyPart['made_in']): KbStudyPart {
  const questions = Array.from({length:30}, (_, i) => ({
    id:'c-' + i, type:'short' as const, question:'Question text ' + i, basis:'source' as const, options:[], answers:['a'],
    citations:[], explanation:null, response:null,
  }));
  return {
    type:'study', id:'st-1', kind:'test', title:'A very long test title that used to crowd the numbers', engine:null,
    origin:'show', mode:'all', place:'panel', position:0, side:'question', total:questions.length, cards:[], questions,
    groups:{new:0, learning:0, known:0, hard:0}, held_back:0, save:{status:'saved', path:'Study/Tests/x.md', page_id:'pg-1'},
    result:null, chat_id:'chat-wiki-study', message_id:'msg-1', made_in:madeIn,
  };
}

it('keeps the header for the question numbers and leaves the title to the side list', () => {
  const {container} = render(<Quiz initial={test(null)} close={vi.fn()} onResult={vi.fn()}/>);
  const top = container.querySelector('.tst-top');
  expect(top?.textContent).not.toContain('A very long test title');
  expect(top?.querySelectorAll('[data-act=tst-go]')).toHaveLength(30);
  expect(screen.getByRole('dialog').getAttribute('aria-label')).toBe('Test · A very long test title that used to crowd the numbers');
  expect(screen.queryByText('Go to chat')).toBeNull();
});

it('goes back to the chat that made the test', () => {
  const close = vi.fn();
  render(<Quiz initial={test({id:'chat-made', title:'Make me a test'})} close={close} onResult={vi.fn()}/>);
  fireEvent.click(screen.getByText('Go to chat'));
  expect(close).toHaveBeenCalledOnce();
  expect(go).toHaveBeenCalledWith('chats', {c:'chat-made'});
});
