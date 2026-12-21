import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { get, invalidate, send } from '../core';
import { RequestError } from '../shared/network';
import Me from './Me';

vi.mock('../core',async () => {
  const { useData, invalidate } = await import('../shared/network');
  return { useData, invalidate, get:vi.fn(), send:vi.fn(), report:vi.fn(), toast:vi.fn(), Icon:()=>null };
});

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
