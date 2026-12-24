import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { get, go, invalidate, send } from '../core';
import { RequestError } from '../shared/network';
import Me from './Me';

vi.mock('../core',async () => {
  const { useData, invalidate } = await import('../shared/network');
  return { useData, invalidate, get:vi.fn(), send:vi.fn(), go:vi.fn(), report:vi.fn(), toast:vi.fn(), Icon:()=>null,
    formatDate:(value:Date)=>value.toISOString().slice(0,10) };
});

const memory = {enabled:true, episodes:4, waiting:1, problem:null, agent:null,
  facts:[{id:7,kind:'fact',text:'Живёт в Казани.',was:'Живёт в Туле.',said_at:'2026-10-05T10:00:00Z',ends_on:null,
    quote:'теперь живу в Казани',chat_id:'chat-b',chat_title:'Переезд',chats:2}],
  nights:[{id:3,at:'2026-10-06T01:00:00Z',undone:false,changes:[{change:'erased',text:'Купил хлеб.'}]}]};
const original = {id:'entry',revision:4,area:'chat',status:'ready',text:'КЕДР-504',kind:'instruction'};
async function start() {
  vi.stubGlobal('IntersectionObserver',class {
    constructor(private readonly onShow: (items:Array<{isIntersecting:boolean}>) => void) {}
    observe() {this.onShow([{isIntersecting:true}]);}
    disconnect() {}
  });
  vi.mocked(get).mockImplementation(async path => {
    if (path === '/kb/me') {return {revision:9,status:'ready',enabled:true,chat:true,study:false};}
    if (path === '/kb/me/entries') {return {entries:[original],next_offset:null};}
    if (path === '/kb/settings/chat-history') {return {enabled:true};}
    if (path === '/kb/memory') {return memory;}
    return {...original, text:'Current version',revision:12};
  });
  render(<Me/>);
  fireEvent.click(await screen.findByText(original.text));
}
afterEach(()=>{cleanup(); invalidate('settings:');vi.resetAllMocks();vi.unstubAllGlobals();});

it('sends the entry version and keeps the draft across a genuine conflict', async()=>{
  vi.mocked(send).mockRejectedValueOnce(new RequestError('Me changed',409));
  await start();
  fireEvent.click(screen.getByText('Edit'));
  const edit=screen.getByLabelText('Edit entry');
  fireEvent.change(edit,{target:{value:'ЯСЕНЬ-281'}});
  fireEvent.click(screen.getByText('Save'));
  expect((await screen.findByRole('alert')).textContent).toContain('Current version');
  expect(screen.getByDisplayValue('ЯСЕНЬ-281')).toBe(edit);
  expect(send).toHaveBeenCalledWith('PATCH','/kb/me/entries/entry',{text:'ЯСЕНЬ-281',expected_revision:4});
  fireEvent.click(screen.getByText('Save'));
  await waitFor(()=>expect(send).toHaveBeenLastCalledWith('PATCH','/kb/me/entries/entry',
    {text:'ЯСЕНЬ-281',expected_revision:12}));
});

it('forgets the exact entry and explains the provider history boundary', async()=>{
  await start();
  fireEvent.click(screen.getByText('Forget…'));
  expect(screen.getByText(/Start a new chat/)).toBeTruthy();
  fireEvent.click(screen.getByText('Forget'));
  await waitFor(()=>expect(send).toHaveBeenCalledWith('DELETE','/kb/me/entries/entry',undefined,
    {expected_revision:4}));
});

it('turns the search over earlier chats off without touching Me', async()=>{
  vi.stubGlobal('IntersectionObserver',class {observe() {/* nothing to show */} disconnect() {/* nothing to stop */}});
  vi.mocked(get).mockImplementation(async path => path === '/kb/settings/chat-history' ? {enabled:true}
    : path === '/kb/memory' ? memory : path === '/kb/me' ? {revision:9,status:'ready',enabled:false,chat:true,study:false} : {entries:[],next_offset:null});
  render(<Me/>);
  const control=await screen.findByRole('switch',{name:'Search earlier chats'});
  await waitFor(()=>expect(control.getAttribute('aria-checked')).toBe('true'));
  fireEvent.click(control);
  await waitFor(()=>expect(send).toHaveBeenCalledExactlyOnceWith('PUT','/kb/settings/chat-history',{enabled:false}));
});

it('shows what was noted from chats with its proof, forgets it and undoes a night', async()=>{
  await start();
  expect(screen.getByText('4 chats read · 1 waiting')).toBeTruthy();
  fireEvent.click(await screen.findByText('Живёт в Казани.'));
  expect(screen.getByText('You said: “теперь живу в Казани”')).toBeTruthy();
  expect(screen.getByText('Before: Живёт в Туле.')).toBeTruthy();
  fireEvent.click(screen.getByText('Open chat'));
  expect(go).toHaveBeenCalledWith('chats',{c:'chat-b'});
  fireEvent.click(screen.getByText('Forget'));
  await waitFor(()=>expect(send).toHaveBeenCalledWith('DELETE','/kb/memory/facts/7'));
  fireEvent.click(screen.getByText('2026-10-06'));
  expect(screen.getByText('Купил хлеб.')).toBeTruthy();
  fireEvent.click(screen.getByText('Undo'));
  await waitFor(()=>expect(send).toHaveBeenLastCalledWith('POST','/kb/memory/nights/3/undo'));
});

it('turns the memory off by its own switch', async()=>{
  await start();
  const control=screen.getByRole('switch',{name:'Remember from chats'});
  await waitFor(()=>expect(control.getAttribute('aria-checked')).toBe('true'));
  fireEvent.click(control);
  await waitFor(()=>expect(send).toHaveBeenCalledExactlyOnceWith('PATCH','/kb/memory',{enabled:false}));
});
