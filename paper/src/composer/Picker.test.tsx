import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import type { ReactNode } from 'react';
import type { BbProviderModel, BbProviderEngine } from '../types';
import type { Account, AccountList } from '../settings/accounts';
import { api, go, send, toast } from '../core';
import { Picker, usePicker } from './Picker';
import { accountProvider, modelName } from './models';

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
const switches: Record<string,boolean> = {};
interface Prefs {
  default:string; last_choices:Record<string,{model:string}>; providers:Record<string,boolean>;
  provider_models:Record<string,Array<string>>; models:Record<string,boolean>; hidden_agents:Array<string>;
  favorites:Array<{engine:string; model:string}>;
}
const prefs: Prefs = { default:'hermes', last_choices:{hermes:{model:'openrouter:kimi'}}, providers:switches,
  provider_models:{}, models:{}, hidden_agents:[], favorites:[] };

vi.mock('../core', () => ({
  api: { bbChat: vi.fn(async () => ({ kind: 'done' })) },
  Brand: () => null, Icon: () => null,
  Popover: ({children}: {children:ReactNode}) => <div>{children}</div>,
  go:vi.fn(), send:vi.fn(), report:vi.fn(), invalidate:vi.fn(), toast:vi.fn(),
  useData:(key:string) => ({data: key === 'agents:prefs' ? prefs : key === 'settings:accounts' ? accounts : key === 'agents:models:acp-opencode' ? [model('opencode/free')] :
    key === 'agents:statuses' ? ['acp-hermes-agent','acp-opencode','codex'].map(id => ({id, enabled:true, health:'ready'})) : catalog}),
}));
const close = vi.fn();
function Open() {
  const picker = usePicker(undefined,true);
  return <Picker picker={picker} anchor={document.body} close={close}/>;
}
afterEach(() => vi.clearAllMocks());

it('moves keyboard focus into the picker without writing the selection', () => {
  render(<Open/>);
  const agent = within(screen.getByRole('group',{name:'Agent'})).getByRole('button',{pressed:true});
  expect(document.activeElement).toBe(agent);
  expect(send).not.toHaveBeenCalled();
});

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
  expect(within(screen.getByRole('group',{name:'Agent'})).getAllByRole('button').map(b => b.getAttribute('data-id'))).toEqual(['codex','hermes','opencode']);
  await act(async () => {fireEvent.click(screen.getByRole('button',{name:'OpenCode'}));});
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

it.each<[BbProviderEngine,string,string,string]>([
  ['hermes','openai-codex:gpt-6.2-sol','ChatGPT or Codex Subscription · GPT-6.2 Sol','GPT-6.2 Sol'],
  ['hermes','openrouter:openai/gpt-6.2-sol','openrouter:openai/gpt-6.2-sol','openai/gpt-6.2-sol'],
  ['hermes','openrouter:openrouter/pareto-code','OpenRouter · openrouter/pareto-code','pareto-code'],
  ['hermes','openrouter:z-ai/glm-5','OpenRouter · z-ai/glm-5','z-ai/glm-5'],
  ['hermes','custom:lab:qwen3:14b','qwen3:14b','qwen3:14b'],
  ['opencode','opencode/gpt-6.2-sol','OpenCode / GPT-6.2 Sol','GPT-6.2 Sol'],
  ['hermes','openrouter:openai/gpt-6.2-sol','OpenRouter · openai/gpt-6.2-sol','openai/gpt-6.2-sol'],
  ['opencode','anthropic/claude-sonnet-5-5','Anthropic/Claude Sonnet 5.5','Claude Sonnet 5.5'],
  ['opencode','openrouter/moonshotai/kimi-k3','openrouter/moonshotai/kimi-k3','moonshotai/kimi-k3'],
  ['codex','gpt-6.2-sol','GPT-6.2 Sol','GPT-6.2 Sol'],
])('names a %s model without its provider', (engine,id,displayName,expected) => {
  expect(modelName(engine,{id,displayName})).toBe(expected);
});

it('switches a provider off next to the models, leaves its model, and undoes both', async () => {
  render(<Open/>);
  fireEvent.click(screen.getByRole('button',{name:/^Providers/}));
  const list = screen.getByRole('group',{name:'Providers'});
  expect(within(list).getAllByRole('switch').map(s => s.getAttribute('aria-label'))).toEqual(['Ollama','Main','DeepSeek','private']);
  await act(async () => {fireEvent.click(within(list).getByRole('switch',{name:'Main'}));});
  const off = {changes:[{kind:'provider',engine:'hermes',provider:'openrouter',value:false}],catalog:{hermes:catalog.map(m => m.id)}};
  expect(send).toHaveBeenCalledWith('PATCH','/kb/agents/prefs/models',off);
  expect(send).toHaveBeenCalledWith('PUT','/kb/chats/last-choice',{engine:'hermes',model:'ollama:qwen3:14b',effort:null});
  const [message,,undo] = vi.mocked(toast).mock.lastCall!;
  expect(message).toBe('Main is off · now using qwen3:14b');
  vi.mocked(send).mockClear();
  await act(async () => {await undo!.onClick();});
  expect(send).toHaveBeenCalledWith('PATCH','/kb/agents/prefs/models',{...off,changes:[{...off.changes[0],value:true}]});
  expect(send).toHaveBeenCalledWith('PUT','/kb/chats/last-choice',{engine:'hermes',model:'openrouter:kimi',effort:null});
});

it('keeps the last provider on and hides the models and the failures of the others', () => {
  Object.assign(switches,{'hermes::ollama':false,'hermes::deepseek':false,'hermes::custom:private':false});
  try {
    render(<Open/>);
    expect(screen.queryByRole('button',{name:'qwen3:14b'})).toBeNull();
    expect(screen.queryByRole('button',{name:/Key refused/})).toBeNull();
    fireEvent.click(screen.getByRole('button',{name:/Providers.*1 of 4 on/}));
    expect(screen.getByRole<HTMLButtonElement>('switch',{name:'Main'}).disabled).toBe(true);
    expect(screen.getByRole<HTMLButtonElement>('switch',{name:'Ollama'}).disabled).toBe(false);
  } finally {for (const key of Object.keys(switches)) {delete switches[key];}}
});

it('allows switching agent and model on an adoptable empty chat', async () => {
  const adoptableChat = {
    id: 'chat-empty', title: 'Empty', engine: 'hermes' as const, model: 'openrouter:kimi',
    effort: null, state: 'idle' as const, messages: [], pinned: false, unread: false,
    waiting_for_user: false, cursor: 0, updated_at: '2026-01-01T00:00:00.000Z',
    created_at: '2026-01-01T00:00:00.000Z', last_preview: '', recording_material_id: null, folder_ids: [],
  };
  function OpenAdoptable() {
    const picker = usePicker(adoptableChat, true, true);
    return <Picker picker={picker} anchor={document.body} close={close} />;
  }
  render(<OpenAdoptable />);
  const opencodeBtn = screen.getByRole('button', { name: 'OpenCode' });
  expect(opencodeBtn.getAttribute('aria-disabled')).toBeNull();
  await act(async () => { fireEvent.click(opencodeBtn); });
  expect(api.bbChat).toHaveBeenCalledWith({ op: 'configure', providerId:'acp-opencode', chatId: 'chat-empty', model: null, reasoning: null });
  expect(send).toHaveBeenCalledWith('PUT', '/kb/agents/prefs/default', { engine: 'opencode' });
});

it.each([
  ['the last chosen model when it has none yet', null, true, 'openrouter:kimi'],
  ['its own model when one was picked for it', 'ollama:qwen3:14b', true, 'ollama:qwen3:14b'],
  ['no other model once it has begun', null, false, 'none'],
])('opens a conversation that SKAZ made with %s', (_, own, adoptable, expected) => {
  const chat = {id:'chat-topic',engine:'hermes' as const,model:own,effort:null,title:'Topic',pinned:false,unread:false,
    created_at:'',updated_at:'',last_preview:'',state:'idle' as const,cursor:0,recording_material_id:null,folder_ids:[],messages:[]};
  function InTopic() {return <output>{usePicker(chat,false,adoptable).model ?? 'none'}</output>;}
  render(<InTopic/>);
  expect(screen.getByRole('status').textContent).toBe(expected);
});

it('stars a model from its row and unstars a favorite', async () => {
  render(<Open/>);
  await act(async () => {fireEvent.click(screen.getByRole('button',{name:'Add Kimi K3 to favorites'}));});
  expect(send).toHaveBeenCalledWith('PATCH','/kb/agents/prefs/models',{
    changes:[{kind:'favorite',engine:'hermes',model:'openrouter:kimi',value:true}],catalog:{hermes:catalog.map(m => m.id)},
  });
  vi.mocked(send).mockClear();
  prefs.favorites.push({engine:'hermes',model:'openrouter:kimi'});
  try {
    render(<Open/>);
    const star = screen.getAllByRole('button',{name:'Remove Kimi K3 from favorites'})[0]!;
    expect(star.getAttribute('aria-pressed')).toBe('true');
    await act(async () => {fireEvent.click(star);});
    expect(send).toHaveBeenCalledWith('PATCH','/kb/agents/prefs/models',expect.objectContaining({
      changes:[{kind:'favorite',engine:'hermes',model:'openrouter:kimi',value:false}],
    }));
  } finally {prefs.favorites.length = 0;}
});

it('lists favorites in one row that switches the agent and model', async () => {
  prefs.favorites.push({engine:'opencode',model:'opencode/free'},{engine:'hermes',model:'openrouter:kimi'});
  try {
    render(<Open/>);
    const row = screen.getByRole('group',{name:'Favorites'});
    expect(within(row).getAllByRole('button')).toHaveLength(2);
    await act(async () => {fireEvent.click(within(row).getAllByRole('button')[0]!);});
    expect(send).toHaveBeenCalledWith('PUT','/kb/chats/last-choice',{engine:'opencode',model:'opencode/free',effort:null});
    expect(close).toHaveBeenCalledOnce();
  } finally {prefs.favorites.length = 0;}
});

it('PR-01 previews a different recipient and never reconfigures the original thread on cancel', async () => {
  const chat = {id:'chat',engine:'opencode' as const,model:'opencode/free',effort:null,title:'Test',pinned:false,unread:false,
    created_at:'',updated_at:'',last_preview:'',state:'idle' as const,cursor:0,recording_material_id:null,folder_ids:[],messages:[]}
  vi.mocked(api.bbChat!).mockResolvedValueOnce({kind:'continuation',version:'v1',text:'Allowed turns'})
  function InChat() {return <Picker picker={usePicker(chat,true)} anchor={document.body} close={close}/>}
  render(<InChat/>)
  await act(async () => {fireEvent.click(screen.getByRole('button',{name:'Hermes'}))})
  expect(screen.getByText('Allowed turns')).toBeTruthy()
  expect(api.bbChat).toHaveBeenCalledWith({op:'previewContinuation',chatId:'chat'})
  fireEvent.click(screen.getByText('Cancel'))
  expect(api.bbChat).toHaveBeenCalledTimes(1)
  expect(send).not.toHaveBeenCalled()
  expect(screen.getByRole('button',{name:'OpenCode'}).getAttribute('aria-pressed')).toBe('true')
})

it('CH-13 uses the favorite model reasoning, never the previous model’s unsupported level', async () => {
  const target = {...model('ollama:second','Second'),reasoning:['low','medium'],defaultReasoning:'low'}
  catalog.push(target)
  const previous = prefs.last_choices.hermes!
  Object.assign(previous,{effort:'high'})
  prefs.favorites.push({engine:'hermes',model:target.id})
  try {
    render(<Open/>)
    const favorite = within(screen.getByRole('group',{name:'Favorites'})).getByRole('button')
    expect(favorite.textContent).toContain('Low')
    await act(async () => {fireEvent.click(favorite)})
    expect(send).toHaveBeenCalledWith('PUT','/kb/chats/last-choice',{engine:'hermes',model:target.id,effort:'low'})
    expect(screen.getByRole('radio',{name:'Low'}).getAttribute('aria-checked')).toBe('true')
  } finally {prefs.favorites.length=0;catalog.pop();prefs.last_choices.hermes={model:previous.model}}
})

it.each([
  ['codex','hermes'],['codex','opencode'],['hermes','codex'],
  ['hermes','opencode'],['opencode','codex'],['opencode','hermes'],
] as const)('PR-01 confirms the recipient and exact preview for %s to %s', async (from,to) => {
  const names = {codex:'Codex',hermes:'Hermes',opencode:'OpenCode'}
  const ids = {codex:'codex',hermes:'acp-hermes-agent',opencode:'acp-opencode'}
  const choices = {codex:'openrouter:kimi',hermes:'openrouter:kimi',opencode:'opencode/free'}
  const chat = {id:'owner',engine:from,model:choices[from],effort:null,title:'Test',pinned:false,unread:false,
    created_at:'',updated_at:'',last_preview:'',state:'idle' as const,cursor:0,recording_material_id:null,folder_ids:[],messages:[]}
  vi.mocked(api.bbChat!).mockResolvedValueOnce({kind:'continuation',version:'v4',text:'Allowed text'})
    .mockResolvedValueOnce({kind:'forked',chatId:'next'})
  const listener = vi.fn()
  window.addEventListener('paper:continuation',listener)
  try {
    function InChat() {return <Picker picker={usePicker(chat,true)} anchor={document.body} close={close}/>}
    render(<InChat/>)
    await act(async()=>{fireEvent.click(screen.getByRole('button',{name:names[to]}))})
    const row = document.querySelector<HTMLButtonElement>('[data-act="pk-model"][data-id="'+choices[to]+'"]')
    expect(row).toBeTruthy()
    fireEvent.click(row!)
    expect(api.bbChat).toHaveBeenCalledTimes(1)
    expect(screen.getByText('Allowed text')).toBeTruthy()
    await act(async()=>{fireEvent.click(screen.getByText('Continue with history'))})
    expect(api.bbChat).toHaveBeenCalledWith(expect.objectContaining({
      op:'continueWith',chatId:'owner',providerId:ids[to],model:choices[to],reasoning:null,version:'v4',includeHistory:true,
    }))
    expect(listener).toHaveBeenCalledOnce()
    expect(go).toHaveBeenCalledWith('chats',{c:'next'})
  } finally {window.removeEventListener('paper:continuation',listener)}
})

const names = () => within(screen.getByRole('group',{name:'Main'})).getAllByRole('button')
  .filter(b => b.getAttribute('data-act') === 'pk-model').map(b => b.textContent);
it('lists five models of a provider with the chosen one, and the rest on request', () => {
  const extra = Array.from({length:8},(_,i) => model('openrouter:m'+i,'Model '+i));
  const chosen = catalog[1]!;
  catalog.splice(1,1,...extra,chosen);
  try {
    render(<Open/>);
    expect(names()).toEqual(['Model 0','Model 1','Model 2','Model 3','Kimi K3']);
    // Another provider keeps its place in the list.
    expect(screen.getByRole('button',{name:'qwen3:14b'})).toBeTruthy();
    fireEvent.click(screen.getByRole('button',{name:'4 older'}));
    expect(names()).toHaveLength(9);
    expect(screen.queryByRole('button',{name:/older/})).toBeNull();
  } finally {catalog.splice(1,extra.length+1,chosen);}
});

it('does not hide a single model behind a button', () => {
  const extra = Array.from({length:5},(_,i) => model('openrouter:m'+i,'Model '+i));
  catalog.splice(2,0,...extra);
  try {
    render(<Open/>);
    expect(screen.getByRole('button',{name:'Model 4'})).toBeTruthy();
    expect(screen.queryByRole('button',{name:/older/})).toBeNull();
  } finally {catalog.splice(2,extra.length);}
});
