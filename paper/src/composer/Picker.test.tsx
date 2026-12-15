import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import type { ReactNode } from 'react';
import type { BbProviderModel, BbProviderEngine } from '../types';
import type { Account, AccountList } from '../settings/accounts';
import { go, send } from '../core';
import { Picker, usePicker } from './Picker';
import { accountProvider } from './models';

const model = (id:string, displayName = id): BbProviderModel => ({
  id, displayName, routeProviderId:null, isDefault:false, reasoning:[], defaultReasoning:null,
});
const account = (id:string, provider:string, label:string, state:Account['state'] = 'ok'): Account => ({
  id, provider, label, state, kind:'key', base_url:null, key_last4:null, checked_at:null, external_agent:null,
});
const accounts: AccountList = {
  agents:{hermes:['first', 'second', 'third', 'broken'],codex:[],opencode:[]},
  accounts:[account('broken','deepseek','DeepSeek','refused'),account('third','ollama','Ollama'),
    account('second','openrouter','Spare'),account('first','openrouter','Main')],
  providers:[],
};
const catalog = [
  model('ollama:qwen3:14b','qwen3:14b'),model('openrouter:kimi','Kimi K3'),
  model('deepseek:chat','DeepSeek Chat'),model('custom:private:other','Other model'),
];
const prefs = { default:'hermes', last_choices:{hermes:{model:'openrouter:kimi'}}, providers:{},
  provider_models:{}, models:{}, hidden_agents:[], favorites:[] };

vi.mock('../core', () => ({
  Brand: () => null, Icon: () => null,
  Popover: ({children}: {children:ReactNode}) => <div>{children}</div>,
  go:vi.fn(), send:vi.fn(), report:vi.fn(), invalidate:vi.fn(),
  useData:(key:string) => ({data: key === 'agents:prefs' ? prefs : key === 'settings:accounts' ? accounts :
    key === 'agents:statuses' ? ['acp-hermes-agent','acp-opencode','codex'].map(id => ({id, enabled:true, health:'ready'})) : catalog}),
}));
const close = vi.fn();
function Open() {
  const picker = usePicker(undefined,true);
  return <Picker picker={picker} anchor={document.body} close={close}/>;
}
afterEach(() => vi.clearAllMocks());

it.each<[BbProviderEngine,string,string | null,string]>([
  ['codex','gpt',null,'openai'],
  ['hermes','openai-codex:gpt',null,'chatgpt'],
  ['hermes','qwen3:14b','ollama','ollama'],
  ['hermes','openrouter:kimi','acp-hermes-agent','openrouter'],
  ['hermes','openai-api:gpt',null,'openai'],
  ['hermes','kimi-coding:kimi',null,'moonshot'],
  ['opencode','github-copilot/gpt',null,'copilot'],
  ['opencode','opencode/kimi',null,'opencode-zen'],
  ['opencode','google/model',null,'gemini'],
  ['opencode','fireworks-ai/model',null,'fireworks'],
])('maps %s provider routes for %s to accounts', (engine, id, routeProviderId, expected) => {
  expect(accountProvider(engine,{...model(id), routeProviderId})).toBe(expected);
});

it('groups catalog entries by assigned account priority and keeps unsupported routes available', async () => {
  render(<Open/>);
  const primary = screen.getByRole('group',{name:'Main'});
  expect(within(primary).getByRole('button',{name:'Kimi K3'}).getAttribute('aria-pressed')).toBe('true');
  expect(screen.getAllByRole('button',{name:'Kimi K3'})).toHaveLength(1);
  expect(within(screen.getByRole('group',{name:'Model'})).getAllByRole('group')[0]).toBe(primary);
  expect(screen.queryByText('DeepSeek Chat')).toBeNull();
  expect(screen.getByText('Other model')).toBeTruthy();
  await act(async () => {
    fireEvent.click(within(screen.getByRole('group',{name:'Ollama'})).getByRole('button',{name:'qwen3:14b'}));
  });
  expect(send).toHaveBeenCalledWith('PUT','/kb/chats/last-choice', {
    engine:'hermes',model:'ollama:qwen3:14b',effort:null,
  });
});

it('links a refused account directly to its settings, with the agent and add-account actions available', async () => {
  render(<Open/>);
  fireEvent.click(screen.getByRole('button',{name:/DeepSeek.*Key refused.*Fix/}));
  expect(close).toHaveBeenCalledOnce();
  expect(go).toHaveBeenCalledWith('settings',{tab:'ai',account:'broken'});
  fireEvent.click(screen.getByRole('button',{name:'Add an account'}));
  expect(go).toHaveBeenCalledWith('settings',{tab:'ai',account:'add'});
  expect(send).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button',{name:'Change agent'}));
  await act(async () => {fireEvent.click(screen.getByRole('button',{name:'OpenCode'}));});
  expect(screen.getByRole('button',{name:'Change agent'})).toBeTruthy();
  expect(screen.getByRole('group',{name:'Model'}).getAttribute('data-agent')).toBe('opencode');
  expect(send).toHaveBeenCalledWith('PUT','/kb/agents/prefs/default',{engine:'opencode'});
});

it('keeps a usable fallback for a refused account on the same provider', () => {
  accounts.accounts.push(account('fallback','deepseek','Backup'));
  accounts.agents.hermes.push('fallback');
  try {
    render(<Open/>);
    const group = screen.getByRole('group',{name:'Backup'});
    expect(within(group).getByRole('button',{name:'DeepSeek Chat'})).toBeTruthy();
    expect(screen.getAllByRole('button',{name:'DeepSeek Chat'})).toHaveLength(1);
    expect(screen.getByRole('button',{name:/DeepSeek.*Key refused.*Fix/})).toBeTruthy();
  } finally {
    accounts.accounts.pop();
    accounts.agents.hermes.pop();
  }
});
