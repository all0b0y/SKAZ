import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import type { ChatState } from './TestChat';
import type { KbStudyPart } from '../types';
import { aboutTest, chatFor, keepChat } from './besideTest';
import Quiz from './Quiz';

type Panel = {index:number; results:boolean; chat:ChatState; open:(id?:string)=>void; used:()=>void; close:()=>void};
const beside = vi.hoisted(() => ({ props:undefined as Panel | undefined, keys:undefined as ((e:KeyboardEvent)=>void) | undefined }));
vi.mock('../core', () => ({ get:vi.fn(), go:vi.fn(), send:vi.fn(), report:vi.fn(), Icon:() => null }));
vi.mock('./Review', () => ({ citeName:() => '', useReviewMode:() => undefined,
  useSessionKeys:(handle:(e:KeyboardEvent)=>void) => { beside.keys = handle; } }));
vi.mock('./NewDeck', () => ({ default:() => null }));
vi.mock('./Unclear', () => ({ MarkUnclear:() => null }));
vi.mock('./TestChat', () => ({ default:(props:Panel) => {
  beside.props = props;
  return <aside className="tst-chat"><textarea aria-label="Message"/></aside>;
} }));

// jsdom has no element scrolling.
beforeAll(() => { Element.prototype.scrollTo = () => undefined; });
beforeEach(() => localStorage.clear());
afterEach(() => { cleanup(); beside.props = undefined; vi.clearAllMocks(); });

function test(id = 'st-1', made_in: KbStudyPart['made_in'] = null): KbStudyPart {
  const questions = Array.from({length:30}, (_, i) => ({
    id:'c-' + i, type:'choice' as const, question:'Question text ' + i, basis:'source' as const, answers:['a'],
    options:[{id:'o-a', text:'First', origin:'source' as const}, {id:'o-b', text:'Second', origin:'agent' as const}],
    citations:[], explanation:null, response:null,
  }));
  return {
    type:'study', id, kind:'test', title:'A very long test title that used to crowd the numbers', engine:null,
    origin:'show', mode:'all', place:'panel', position:0, side:'question', total:questions.length, cards:[], questions,
    groups:{new:0, learning:0, known:0, hard:0}, held_back:0, save:{status:'saved', path:'Study/Tests/x.md', page_id:'pg-' + id},
    result:null, chat_id:'chat-wiki-study', message_id:'msg-1', made_in,
  };
}
const show = (block = test(), chat?: string) => render(<Quiz initial={block} chat={chat} close={vi.fn()} onResult={vi.fn()}/>);
const panel = () => screen.findByLabelText('Message');
const press = (key: string) => act(() => beside.keys?.(new KeyboardEvent('keydown', {key, cancelable:true})));

it('keeps the header for the question numbers and leaves the title to the side list', () => {
  const {container} = show();
  const top = container.querySelector('.tst-top');
  expect(top?.textContent).not.toContain('A very long test title');
  expect(top?.querySelectorAll('[data-act=tst-go]')).toHaveLength(30);
  expect(screen.getByRole('dialog').getAttribute('aria-label')).toBe('Test · A very long test title that used to crowd the numbers');
});

it('opens the chat that made the test beside it and follows the open question', async () => {
  const {container} = show(test('st-made', {id:'chat-made', title:'Make me a test'}));
  expect(container.querySelector('.tst-chat')).toBeNull();
  fireEvent.click(screen.getByRole('button', {name:'Ask'}));
  await panel();
  expect(container.querySelector('.tst')?.hasAttribute('data-chat')).toBe(true);
  expect(beside.props).toMatchObject({index:0, results:false, chat:{id:'chat-made', kept:true, focus:true}});
  expect(screen.queryByRole('button', {name:'Ask'})).toBeNull();
  fireEvent.click(screen.getByRole('button', {name:'Question 4'}));
  expect(beside.props?.index).toBe(3);
  act(() => beside.props?.close());
  expect(container.querySelector('.tst-chat')).toBeNull();
});

it('comes back to the chat used for this test last, not to the one of another test', async () => {
  show(test('st-a', {id:'chat-made', title:''}));
  fireEvent.click(screen.getByRole('button', {name:'Ask'}));
  await panel();
  act(() => beside.props?.open('chat-new'));
  expect(beside.props?.chat).toMatchObject({id:'chat-new', kept:false});
  cleanup();
  show(test('st-b'));
  fireEvent.click(screen.getByRole('button', {name:'Ask'}));
  await panel();
  expect(beside.props?.chat.id).toBeUndefined();
  cleanup();
  show({...test('st-retake'), save:{status:'saved', path:'Study/Tests/x.md', page_id:'pg-st-a'}});
  fireEvent.click(screen.getByRole('button', {name:'Ask'}));
  await panel();
  expect(beside.props?.chat.id).toBe('chat-new');
});

it('starts beside the chat it was opened from and leaves the focus on the test', async () => {
  show(test('st-c'), 'chat-from');
  await panel();
  expect(beside.props?.chat).toEqual({id:'chat-from', kept:true, focus:false});
});

it('does not take letters typed to the agent as answers', async () => {
  show(test('st-d'), 'chat-from');
  const field = await panel();
  field.focus();
  press('b');
  expect(screen.getByRole('radio', {name:/Second/}).getAttribute('aria-checked')).toBe('false');
  field.blur();
  press('b');
  expect(screen.getByRole('radio', {name:/Second/}).getAttribute('aria-checked')).toBe('true');
});

it('asks about the misses in the chat beside the results', async () => {
  const done = test('st-e');
  const result = {correct:0, total:30, partly:0, mistakes:30, rows:[]};
  show({...done, result, questions:done.questions.map(q => ({...q, response:{...answered, choices:['o-b']}}))});
  press('Enter');
  fireEvent.click(await screen.findByRole('button', {name:'Ask about the misses'}));
  await panel();
  expect(beside.props).toMatchObject({results:true, chat:{prompt:expect.stringContaining('Разбери мои ошибки')}});
  const heard = vi.fn();
  window.addEventListener('paper:prompt', heard, {once:true});
  act(() => beside.props?.used());
  expect(beside.props?.chat.prompt).toBeUndefined();
  fireEvent.click(screen.getByRole('button', {name:'Ask about the misses'}));
  expect(heard).toHaveBeenCalledOnce();
});

it('tells the agent what is open: hints before the answer, everything after it', () => {
  const block = test('st-f');
  expect(aboutTest(block, 2, false)).toMatchObject({label:'Question 3', note:'hints until you answer', selection:{
    kind:'study', message_id:'msg-1', block_id:'st-f', items:[{id:'c-2', label:'Question 3'}], intent:'ask'}});
  const checked = {...block, questions:block.questions.map(q => ({...q, response:answered}))};
  expect(aboutTest(checked, 2, false).note).toBe('full explanation');
  const results = aboutTest(checked, 2, true);
  expect(results.selection).toBeUndefined();
  expect(results.studyId).toBe('st-f');
});

it('keeps the chosen chats only for the latest tests', () => {
  for (let i = 0; i < 70; i += 1) {keepChat(test('st-k' + i), 'chat-' + i);}
  expect(chatFor(test('st-k69'))).toBe('chat-69');
  expect(chatFor(test('st-k0'))).toBeUndefined();
});

const answered: NonNullable<KbStudyPart['questions'][number]['response']> = {
  checked:true, checking:false, choices:['o-a'], text:null, score:0, status:null, comment:null, verdict:null, missing:null,
  review:null, error:null, checked_by:null,
};
