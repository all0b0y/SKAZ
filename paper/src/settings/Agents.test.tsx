import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import type { ReactNode } from 'react';
import { get, invalidate, send, toast } from '../core';
import type { Account, AccountList } from './accounts';
import Agents from './Agents';

vi.mock('../core', async () => {
  const { useData, invalidate, publishData, RequestError } = await import('../shared/network');
  return { useData, invalidate, publishData, RequestError, get:vi.fn(), send:vi.fn(), report:vi.fn(), toast:vi.fn(),
    useRoute:()=>({p:{}}), Icon:()=>null, Brand:()=>null,
    Dialog:({children}:{children:ReactNode})=><div role="dialog">{children}</div> };
});
vi.mock('./AgentSetup',()=>({
  taskFor:()=> 'manage', actionLabels:{manage:'Manage'}, AgentSetup:()=>null,
  AccountSignIn:({onSuccess}:{onSuccess:()=>void})=><button type="button" onClick={onSuccess}>Finish</button>,
}));
vi.mock('./providers',()=>({
  icon:(name:string)=>name,statusOf:()=>undefined,statusLabel:()=>'Unavailable',
  names:{codex:'Codex',hermes:'Hermes',opencode:'OpenCode'},
  useModels:()=>({
    providers:[{id:'openrouter',name:'OpenRouter',models:[
      {id:'openrouter:one',displayName:'First',engine:'hermes',provider:'openrouter',active:true,selected:true,visible:true},
      {id:'openrouter/two',displayName:'Second',engine:'opencode',provider:'openrouter',active:true,selected:true,visible:true},
    ]}],catalog:{hermes:['openrouter:one'],opencode:['openrouter/two']},
    statuses:{data:[]},prefs:{data:{providers:{}}},failures:[],loading:false,
  }),
}));

const key:Account = {id:'a',provider:'openrouter',kind:'key',label:'OpenRouter',key_last4:null,
  checked_at:null,state:'ok',base_url:null,external_agent:null};
const local:Account = {...key,id:'b',provider:'ollama',kind:'local',label:'Ollama',base_url:'http://localhost:11434'};
const initial:AccountList = {
  agents:{codex:[],hermes:['a','b'],opencode:['a']},accounts:[key,local],providers:[
    {id:'openrouter',label:'OpenRouter',kind:'key',agents:['hermes','opencode']},
    {id:'ollama',label:'Ollama',kind:'local',agents:['hermes','opencode']},
    {id:'chatgpt',label:'ChatGPT',kind:'signin',agents:['codex','hermes','opencode']},
  ],
};

function start(list = initial) {
  vi.mocked(get).mockImplementation(async path=>path==='/kb/accounts'?list:{auto:false});
  render(<Agents/>);
  return screen.findByText('Add an account');
}
afterEach(()=>{ cleanup();invalidate('settings:'); vi.resetAllMocks(); });

it('keeps fallback order, shows the impact before removing, and never sends secrets in the matrix', async()=>{
  await start();
  expect(screen.queryByText('Connect another provider')).toBeNull();
  expect(screen.queryByText('Pull a model')).toBeNull();
  expect(screen.queryByRole('checkbox',{name:'OpenRouter in Codex'})).toBeNull();
  fireEvent.click(screen.getByRole('button',{name:'More for OpenRouter'}));
  expect(screen.getByText('The key is deleted here and in Hermes and OpenCode. Hermes will switch to Ollama. OpenCode will have no account.')).toBeTruthy();
  expect(send).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button',{name:'Close'}));
  vi.mocked(send).mockResolvedValue(initial);
  fireEvent.click(screen.getByRole('checkbox',{name:'OpenRouter in Hermes'}));
  await waitFor(()=>expect(send).toHaveBeenCalledWith('PUT','/kb/agents/hermes/accounts',{account_ids:['b']}));
});

it('checks a single key for two agents and keeps rejected input out of errors', async()=>{
  const secret=crypto.randomUUID();
  let correct=false;
  vi.mocked(send).mockImplementation(async (method,path,body)=>{
    correct=method==='POST' && path==='/kb/accounts' && !!body && typeof body==='object' &&
      'key' in body && body.key===secret && 'agents' in body && Array.isArray(body.agents) && body.agents.join(',')==='hermes,opencode';
    throw new Error('Rejected ' + secret);
  });
  fireEvent.click(await start());
  fireEvent.click(within(screen.getByRole('dialog')).getByText('OpenRouter'));
  const field=screen.getByLabelText('Key');
  expect(field.getAttribute('type')).toBe('password');
  fireEvent.change(field,{target:{value:secret}});
  fireEvent.click(screen.getByText('Check and save'));
  expect((await screen.findByRole('alert')).textContent?.includes(secret)).toBe(false);
  expect(correct).toBe(true);
});

it('sends a browser sign-in only for the requested agent after success',async()=>{
  const account:Account={...key,id:'c',label:'ChatGPT',kind:'signin',provider:'chatgpt'};
  vi.mocked(send).mockResolvedValue(initial);
  await start({...initial,accounts:[account],agents:{codex:['c'],hermes:[],opencode:[]}});
  fireEvent.click(screen.getByRole('button',{name:'Sign in to ChatGPT for Hermes'}));
  expect(send).not.toHaveBeenCalled();
  fireEvent.click(screen.getByText('Finish'));
  await waitFor(()=>expect(send).toHaveBeenCalledWith('POST','/kb/accounts',{provider:'chatgpt',kind:'signin',agents:['hermes']}));
});


it('refreshes the in-use account from the check result without re-reading unrelated accounts', async()=>{
  const refused={...key,state:'refused'};
  vi.mocked(send).mockResolvedValue({...initial,accounts:[refused,local]});
  await start();
  fireEvent.click(screen.getAllByRole('button',{name:'Check'})[0]!);
  expect(await screen.findByText('The key was refused. Nothing is sent to it.')).toBeTruthy();
  expect(vi.mocked(get).mock.calls.filter(([path])=>path==='/kb/accounts')).toHaveLength(1);
  expect(send).toHaveBeenCalledExactlyOnceWith('POST','/kb/accounts/a/check');
});

it('shows an unchecked sign-in instead of reporting success',async()=>{
  const account:Account={...key,id:'c',label:'ChatGPT',kind:'signin',provider:'chatgpt'};
  vi.mocked(send).mockResolvedValue({...initial,accounts:[{...account,state:'unchecked'}]});
  await start({...initial,accounts:[account],agents:{codex:['c'],hermes:[],opencode:[]}});
  fireEvent.click(screen.getByRole('button',{name:'Check'}));
  await waitFor(()=>expect(toast).toHaveBeenCalledWith('Could not verify this sign-in. Sign in again to confirm it.', 'info'));
});

it('removes a key only through its own account action and leaves other providers intact',async()=>{
  vi.mocked(send).mockResolvedValue({...initial,accounts:[local],agents:{hermes:['b'],opencode:[],codex:[]}});
  await start();
  fireEvent.click(screen.getByRole('button',{name:'More for OpenRouter'}));
  fireEvent.click(screen.getByText('Remove account'));
  await waitFor(()=>expect(screen.queryByRole('button',{name:'More for OpenRouter'})).toBeNull());
  expect(screen.getByRole('button',{name:'More for Ollama'})).toBeTruthy();
  expect(send).toHaveBeenCalledExactlyOnceWith('DELETE','/kb/accounts/a');
});

it('edits the selected provider key once, without sending a fresh list of agents',async()=>{
  const secret=crypto.randomUUID();
  let replaced=false;
  vi.mocked(send).mockImplementation(async (method,path,body)=>{
    replaced=method==='PATCH' && path==='/kb/accounts/a' && !!body && typeof body==='object' &&
      'key' in body && body.key===secret && !('agents' in body);
    return initial;
  });
  await start({...initial,accounts:[{...key,state:'refused'}]});
  fireEvent.click(screen.getByRole('button',{name:'Replace key'}));
  const field=screen.getByLabelText('Key');
  expect(field.getAttribute('value')).toBeFalsy();
  fireEvent.change(field,{target:{value:secret}});
  fireEvent.click(screen.getByText('Check and save'));
  await waitFor(()=>expect(screen.queryByRole('dialog')).toBeNull());
  expect(replaced).toBe(true);
  expect(document.body.textContent?.includes(secret)).toBe(false);
});

it('never tries to move an external credential through the account matrix',async()=>{
  const external:Account={...key,external_agent:'hermes'};
  await start({...initial,accounts:[external],agents:{codex:[],hermes:['a'],opencode:[]}});
  expect(screen.getByText('Added in Hermes')).toBeTruthy();
  fireEvent.click(screen.getByRole('button',{name:'Add key'}));
  const picker=within(screen.getByRole('dialog'));
  expect(picker.getByRole('button',{name:'Hermes'}).getAttribute('aria-pressed')).toBe('false');
  expect(picker.getByRole('button',{name:'OpenCode'}).getAttribute('aria-pressed')).toBe('true');
  expect(send).not.toHaveBeenCalled();
});

it('changes only the selected agent’s model without changing another agent using the same provider',async()=>{
  vi.mocked(send).mockResolvedValue(undefined);
  await start();
  fireEvent.click(screen.getAllByRole('button',{name:'Models'})[1]!);
  const dialog=within(screen.getByRole('dialog'));
  fireEvent.click(dialog.getByText('OpenRouter'));
  expect(dialog.queryByText('Second')).toBeNull();
  fireEvent.click(dialog.getByRole('switch',{name:'First in the picker'}));
  await waitFor(()=>expect(send).toHaveBeenCalledExactlyOnceWith('PATCH','/kb/agents/prefs/models',{
    changes:[{kind:'model',engine:'hermes',model:'openrouter:one',value:false}],
    catalog:{hermes:['openrouter:one'],opencode:['openrouter/two']},
  }));
});

it('keeps an account change when a previous background read completes later',async()=>{
  await start();
  let finish: (data:AccountList)=>void;
  const previous=new Promise<AccountList>(resolve=>{finish=resolve;});
  vi.mocked(get).mockReturnValueOnce(previous);
  act(()=>invalidate('settings:accounts'));
  vi.mocked(send).mockResolvedValue({...initial,agents:{...initial.agents,hermes:['b']}});
  const button=screen.getByRole('checkbox',{name:'OpenRouter in Hermes'});
  fireEvent.click(button);
  await waitFor(()=>expect(button.getAttribute('aria-checked')).toBe('false'));
  await act(async()=>{finish(initial);await previous;});
  expect(button.getAttribute('aria-checked')).toBe('false');
});

it('passes just the name, address and selected agent for a local service',async()=>{
  vi.mocked(send).mockResolvedValue(initial);
  fireEvent.click(await start());
  fireEvent.click(within(screen.getByRole('dialog')).getByText('Ollama'));
  const form=within(screen.getByRole('dialog'));
  expect(form.queryByLabelText('Key')).toBeNull();
  fireEvent.change(form.getByLabelText('Address'),{target:{value:'http://localhost:11435'}});
  fireEvent.click(form.getByRole('button',{name:'OpenCode'}));
  fireEvent.click(form.getByText('Check and save'));
  await waitFor(()=>expect(send).toHaveBeenCalledExactlyOnceWith('POST','/kb/accounts',{
    label:'Ollama',provider:'ollama',kind:'local',base_url:'http://localhost:11435',agents:['hermes'],
  }));
});
