import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { get, invalidate, send } from '../core';
import Defaults from './Defaults';
import Desktop from './Desktop';

vi.hoisted(() => {vi.stubGlobal('matchMedia', () => ({matches:false,addEventListener() {},removeEventListener() {}}))});
vi.mock('../core', async () => ({...await vi.importActual<object>('../core'), api:{}, get:vi.fn(), send:vi.fn()}));
vi.mock('./providers', async () => ({
  ...await vi.importActual<object>('./providers'),
  useModels:()=>({providers:[],failures:[],prefs:{data:{default:'codex',requires_agent_choice:true,last_choices:{}}}}),
}));
vi.mock('./RedrawPicker',()=>({RedrawPicker:()=>null}));
vi.mock('./WorkLog',()=>({default:()=>null}));
vi.mock('./halftone',()=>({halftone:vi.fn()}));

afterEach(()=>{ cleanup(); invalidate('settings:'); vi.resetAllMocks(); });

it('leaves every choice open until an unsupported default is replaced explicitly', async()=>{
  vi.mocked(get).mockResolvedValue(undefined);
  render(<Defaults/>);
  const select = within(screen.getByRole('radiogroup',{name:'Default agent'}));
  expect(select.queryByRole('radio',{checked:true})).toBeNull();
  expect(screen.getByRole('alert').textContent).toContain('Choose a default agent');
  expect(send).not.toHaveBeenCalled();
  fireEvent.click(select.getByRole('radio',{name:'Codex'}));
  await waitFor(()=>expect(send).toHaveBeenCalledWith('PUT','/kb/agents/prefs/default',{engine:'codex'}));
});

it('shows each destination and how agent keys are kept without requiring a hover', async()=>{
  vi.mocked(get).mockResolvedValue({flows:[
    {where:'The agent and model selected in this chat',what:'Shared attachments',when:'When you ask in a chat',enabled:true},
    {where:'Codex · OpenAI (API key)',what:'Wiki material',when:'During wiki jobs',enabled:true},
    {where:'This Mac (account storage)',what:'Encrypted file and working copies',when:'When you assign a key',enabled:true},
  ]});
  render(<Desktop tab="privacy"/>);
  expect(await screen.findByText('The agent and model selected in this chat')).toBeTruthy();
  expect(screen.getByText('Codex · OpenAI (API key)')).toBeTruthy();
  expect(screen.getByText('Encrypted file and working copies')).toBeTruthy();
  const row = screen.getByText('Wiki material').closest('tr');
  expect(row?.textContent).toContain('Codex');
  expect(row?.textContent).not.toContain('Shared attachments');
});
