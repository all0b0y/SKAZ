import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import type { ReactNode } from 'react';
import { get, go, invalidate, send, toast } from '../core';
import { accountState, activeAccount } from './accounts';
import { statusOf } from './providers';
import type { Account, AccountList } from './accounts';
import Agents from './Agents';

vi.mock('../core', async () => {
  const { useData, invalidate, publishData, RequestError } = await import('../shared/network');
  return { useData, invalidate, publishData, RequestError, get:vi.fn(), send:vi.fn(), report:vi.fn(), toast:vi.fn(),
    go:vi.fn(), useRoute:()=>({p:route}), Icon:()=>null, Brand:()=>null,
    Dialog:({children}:{children:ReactNode})=><div role="dialog">{children}</div> };
});
vi.mock('./AgentSetup',()=>({
  taskFor:(status?:{installedCli?:string})=> status?.installedCli==='blocked' ? 'enable':'manage',
  actionLabels:{manage:'Manage',enable:'Enable'}, AgentSetup:({engine}:{engine:string})=><div>Setup for {engine}</div>,
  AccountSignIn:({onSuccess}:{onSuccess:()=>void})=><button type="button" onClick={onSuccess}>Finish</button>,
}));
vi.mock('./providers',()=>({
  icon:(name:string)=>name,statusOf:vi.fn(),statusLabel:()=>'Unavailable',
  names:{codex:'Codex',hermes:'Hermes',opencode:'OpenCode'},
  useModels:()=>({
    providers:[{id:'openrouter',name:'OpenRouter',models:[
      {id:'openrouter:one',displayName:'First',engine:'hermes',provider:'openrouter',active:true,selected:true,visible:true},
      {id:'openrouter/two',displayName:'Second',engine:'opencode',provider:'openrouter',active:true,selected:true,visible:true},
    ]}],catalog:{hermes:['openrouter:one'],opencode:['openrouter/two']},
    statuses:{data:[]},prefs:{data:{providers:{}}},failures:[],loading:false,
  }),
}));

type SettingsRoute={agent?:string;account?:string};
let route:SettingsRoute={};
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
afterEach(()=>{ cleanup();invalidate('settings:'); vi.resetAllMocks(); route={}; });

const subscriptions:AccountList={
  agents:{codex:[],hermes:[],opencode:[]},accounts:[],
  providers:[
    {id:'openai',label:'OpenAI',kind:'key',agents:['codex','hermes','opencode']},
    ...Array.from({length:8},(_,n):AccountList['providers'][number]=>({
      id:'service'+n,label:'Service '+n,kind:'key',agents:['hermes','opencode'],
    })),
    ...initial.providers,
    {id:'copilot',label:'GitHub Copilot',kind:'signin',agents:['opencode']},
    {id:'nous',label:'Nous',kind:'signin',agents:['hermes']},
    {id:'soniox',label:'Soniox',kind:'key',agents:[]},
  ],
};

it('offers subscription sign-in on the first Accounts screen and asks which agent should use ChatGPT',async()=>{
  await start(subscriptions);
  const section=within(screen.getByRole('region',{name:'Subscriptions'}));
  expect(section.getByText(/without an API key/i)).toBeTruthy();
  expect(section.getByRole('button',{name:'GitHub Copilot'})).toBeTruthy();
  expect(section.getByRole('button',{name:'Nous'})).toBeTruthy();
  fireEvent.click(section.getByRole('button',{name:'ChatGPT'}));
  const choice=within(screen.getByRole('dialog'));
  expect(choice.getByRole('button',{name:'Sign in for Hermes'})).toBeTruthy();
  expect(choice.getByRole('button',{name:'Sign in for OpenCode'})).toBeTruthy();
  fireEvent.click(choice.getByRole('button',{name:'Sign in for Codex'}));
  expect(screen.queryByLabelText('Key')).toBeNull();
  expect(send).not.toHaveBeenCalled();
  vi.mocked(send).mockResolvedValue(subscriptions);
  fireEvent.click(screen.getByRole('button',{name:'Finish'}));
  await waitFor(()=>expect(send).toHaveBeenCalledExactlyOnceWith('POST','/kb/accounts',{
    provider:'chatgpt',kind:'signin',agents:['codex'],
  }));
});

it('always lists subscriptions outside the API key limit and separates local providers',async()=>{
  fireEvent.click(await start(subscriptions));
  const dialog=within(screen.getByRole('dialog'));
  const login=within(dialog.getByRole('region',{name:'Subscriptions'}));
  expect(login.getAllByRole('button').map(button=>button.textContent)).toEqual(['ChatGPT','GitHub Copilot','Nous']);
  expect(within(dialog.getByRole('region',{name:'Local models'})).getByRole('button',{name:'Ollama'})).toBeTruthy();
  const keys=within(dialog.getByRole('region',{name:'API keys'}));
  expect(keys.getByRole('button',{name:'OpenAI'})).toBeTruthy();
  expect(keys.queryByRole('button',{name:'OpenRouter'})).toBeNull();
  fireEvent.click(dialog.getByRole('button',{name:'All 10 API key providers'}));
  expect(keys.getByRole('button',{name:'OpenRouter'})).toBeTruthy();
  expect(dialog.queryByText('Soniox')).toBeNull();
  expect(send).not.toHaveBeenCalled();
});

it.each([['GitHub Copilot','copilot','opencode'],['Nous','nous','hermes']])(
  'uses the only supported agent for %s after confirmation',async(label,provider,agent)=>{
    await start(subscriptions);
    fireEvent.click(screen.getByRole('button',{name:label}));
    expect(screen.queryByLabelText('Key')).toBeNull();
    expect(send).not.toHaveBeenCalled();
    vi.mocked(send).mockResolvedValue(subscriptions);
    fireEvent.click(screen.getByRole('button',{name:'Finish'}));
    await waitFor(()=>expect(send).toHaveBeenCalledExactlyOnceWith('POST','/kb/accounts',{provider,kind:'signin',agents:[agent]}));
  },
);

it.each(['ChatGPT','CoDeX'])('searches for the subscription via %s and preserves the requested agent',async query=>{
  route={agent:'hermes',account:'add'};
  await start(subscriptions);
  const dialog=within(screen.getByRole('dialog'));
  expect(dialog.getByRole('button',{name:'Nous'})).toBeTruthy();
  expect(dialog.queryByRole('button',{name:'GitHub Copilot'})).toBeNull();
  const search=dialog.getByLabelText('Find a provider');
  fireEvent.change(search,{target:{value:'unknown provider'}});
  expect(dialog.getByText('No providers found.')).toBeTruthy();
  fireEvent.change(search,{target:{value:query}});
  expect(dialog.queryByRole('region',{name:'API keys'})).toBeNull();
  fireEvent.click(dialog.getByRole('button',{name:'ChatGPT'}));
  expect(send).not.toHaveBeenCalled();
  vi.mocked(send).mockResolvedValue(subscriptions);
  fireEvent.click(screen.getByRole('button',{name:'Finish'}));
  await waitFor(()=>expect(send).toHaveBeenCalledExactlyOnceWith('POST','/kb/accounts',{
    provider:'chatgpt',kind:'signin',agents:['hermes'],
  }));
});

it('shows removal impact without predicting a switch between providers', async()=>{
  await start();
  expect(screen.queryByText('Connect another provider')).toBeNull();
  expect(screen.queryByText('Pull a model')).toBeNull();
  expect(screen.queryByRole('checkbox',{name:'OpenRouter in Codex'})).toBeNull();
  fireEvent.click(screen.getByRole('button',{name:'More for OpenRouter'}));
  const detail=within(screen.getByRole('dialog'));
  expect(detail.getByText(/Hermes and OpenCode/)).toBeTruthy();
  expect(detail.queryByText(/Ollama/)).toBeNull();
  expect(send).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button',{name:'Close'}));
  vi.mocked(send).mockResolvedValue(initial);
  fireEvent.click(screen.getByRole('checkbox',{name:'OpenRouter in Hermes'}));
  await waitFor(()=>expect(send).toHaveBeenCalledWith('PUT','/kb/agents/hermes/accounts',{account_ids:['b']}));
});

it('can explicitly reapply the selected credential without changing another assignment', async()=>{
  const data={...initial,active:{hermes:{openrouter:key.id,ollama:local.id},opencode:{openrouter:key.id}}};
  vi.mocked(send).mockResolvedValue(data);
  await start({...data,problems:{hermes:'Check Hermes.'},route_problems:{hermes:{openrouter:'Check Hermes.'}}});
  fireEvent.click(screen.getByRole('button',{name:'More for OpenRouter'}));
  const dialog=within(screen.getByRole('dialog'));
  fireEvent.click(dialog.getByRole('button',{name:'Retry selection for Hermes'}));
  await waitFor(()=>expect(send).toHaveBeenCalledExactlyOnceWith('PUT','/kb/agents/hermes/accounts',{account_ids:['a','b'],select_id:'a'}));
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
  const who=within(screen.getByRole('group',{name:'Agents that use this account'}));
  expect(who.queryAllByRole('button',{pressed:true})).toHaveLength(0);
  fireEvent.click(who.getByRole('button',{name:'Hermes'}));
  fireEvent.click(who.getByRole('button',{name:'OpenCode'}));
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
  expect(await screen.findByText(/The key was refused/)).toBeTruthy();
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

it('never edits external accounts, even when an older snapshot contains one',async()=>{
  const external:Account={...key,external_agent:'hermes'};
  await start({...initial,accounts:[external],agents:{codex:[],hermes:['a'],opencode:[]}});
  expect(screen.getByText('Added in Hermes')).toBeTruthy();
  fireEvent.click(screen.getByRole('button',{name:'More for OpenRouter'}));
  const picker=within(screen.getByRole('dialog'));
  expect(picker.getByText(/connections were added in Hermes/)).toBeTruthy();
  expect(picker.queryByRole('button',{name:/Remove account|Sign out|Change|Replace|Check/})).toBeNull();
  expect(screen.queryByRole('button',{name:'Add key'})).toBeNull();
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
  fireEvent.click(form.getByRole('button',{name:'Hermes'}));
  fireEvent.click(form.getByText('Check and save'));
  await waitFor(()=>expect(send).toHaveBeenCalledExactlyOnceWith('POST','/kb/accounts',{
    label:'Ollama',provider:'ollama',kind:'local',base_url:'http://localhost:11435',agents:['hermes'],
  }));
});

const browser:Account={...key,provider:'chatgpt',kind:'signin',label:'ChatGPT',id:'login'};
const openAI:Account={...key,provider:'openai',label:'Project budget',id:'api'};
const codex:AccountList={
  ...initial,accounts:[browser,openAI], agents:{codex:['api','login'],hermes:[],opencode:['login']},
  active:{codex:{openai:'api'},opencode:{openai:'login'}},
  providers:[...initial.providers,{id:'openai',label:'OpenAI',kind:'key',agents:['codex','hermes','opencode']}],
};

it('respects an explicit unchecked result for just one agent and keeps aggregate status for old replies',async()=>{
  const mixed:Account={...browser,agent_states:{codex:'ok',opencode:'unchecked'}};
  expect(accountState(mixed,'opencode')).toBe('unchecked');
  expect(accountState(browser,'opencode')).toBe('ok');
  await start({...codex,accounts:[mixed,openAI]});
  expect(screen.queryByRole('img',{name:'ChatGPT in OpenCode'})).toBeNull();
  expect(screen.getByText(/OpenCode · Not verified/)).toBeTruthy();
});

it('uses the server choice, keeps a refused subscription selected and does not select a backup by itself',()=>{
  const data={...codex,accounts:[{...browser,state:'refused' as const},openAI],active:{codex:{openai:'login'}}};
  expect(activeAccount(data,'codex','chatgpt')?.id).toBe('login');
  expect(activeAccount(data,'codex','openai')?.state).toBe('refused');
  expect(activeAccount({...data,active:{}},'codex','openai')).toBeUndefined();
  expect(activeAccount(data,'hermes','openai')).toBeUndefined();
});

it('offers explicit selection after sign-in without claiming to have changed the source of payment',async()=>{
  const first={...codex,agents:{...codex.agents,codex:['api']}};
  await start(first);
  vi.mocked(send).mockResolvedValueOnce(codex).mockResolvedValueOnce({...codex,
    active:{codex:{openai:'login'}},agents:{...codex.agents,codex:['login','api']}});
  fireEvent.click(screen.getByRole('button',{name:'Sign in to ChatGPT for Codex'}));
  fireEvent.click(screen.getByText('Finish'));
  const dialog=within(await screen.findByRole('dialog'));
  expect(await dialog.findByText(/Project budget/)).toBeTruthy();
  expect(dialog.queryByText(/uses it now/)).toBeNull();
  expect(send).toHaveBeenCalledTimes(1);
  fireEvent.click(dialog.getByRole('button',{name:'Use ChatGPT for Codex'}));
  await waitFor(()=>expect(send).toHaveBeenLastCalledWith('PUT','/kb/agents/codex/accounts',{account_ids:['login','api']}));
  expect(await dialog.findByText(/Selected for Codex/)).toBeTruthy();
});

it('signs out of one named agent without removing the other login',async()=>{
  await start(codex);
  vi.mocked(send).mockResolvedValue({...codex,agents:{...codex.agents,opencode:[]}});
  fireEvent.click(screen.getByRole('button',{name:'More for ChatGPT'}));
  const detail=within(screen.getByRole('dialog'));
  fireEvent.click(detail.getByRole('button',{name:'Sign out of OpenCode'}));
  await waitFor(()=>expect(send).toHaveBeenCalledExactlyOnceWith('DELETE','/kb/agents/opencode/accounts/login'));
});

it('removes a sign-in as a whole, like any other account',async()=>{
  const alone={...codex,agents:{codex:['login'],hermes:[],opencode:['login']},accounts:[browser]};
  await start(alone);
  vi.mocked(send).mockResolvedValue({...alone,accounts:[],agents:{codex:[],hermes:[],opencode:[]}});
  fireEvent.click(screen.getByRole('button',{name:'More for ChatGPT'}));
  const detail=within(screen.getByRole('dialog'));
  expect(detail.getByText(/signs out in SKAZ’s folders of Codex and OpenCode/)).toBeTruthy();
  expect(detail.getByText(/Your own Codex and OpenCode stay signed in/)).toBeTruthy();
  fireEvent.click(detail.getByRole('button',{name:'Remove account'}));
  await waitFor(()=>expect(screen.queryByRole('button',{name:'More for ChatGPT'})).toBeNull());
  expect(send).toHaveBeenCalledExactlyOnceWith('DELETE','/kb/accounts/login');
});

it('removes what was added in the agent itself, and only from the SKAZ folder',async()=>{
  const outside:Account={...key,id:'external-hermes-openrouter',external_agent:'hermes',external_count:2};
  await start({...initial,accounts:[outside],agents:{codex:[],hermes:[outside.id],opencode:[]}});
  vi.mocked(send).mockResolvedValue({...initial,accounts:[],agents:{codex:[],hermes:[],opencode:[]}});
  fireEvent.click(screen.getByRole('button',{name:'More for OpenRouter'}));
  const detail=within(screen.getByRole('dialog'));
  expect(detail.getByText(/2 connections/)).toBeTruthy();
  expect(detail.getByText(/Your own Hermes keeps its accounts/)).toBeTruthy();
  expect(detail.queryByRole('button',{name:'Check now'})).toBeNull();
  fireEvent.click(detail.getByRole('button',{name:'Remove from Hermes'}));
  await waitFor(()=>expect(send).toHaveBeenCalledExactlyOnceWith('DELETE','/kb/accounts/external-hermes-openrouter'));
  await waitFor(()=>expect(screen.queryByRole('dialog')).toBeNull());
});

it('says in the open card why an account was not removed',async()=>{
  await start();
  vi.mocked(send).mockRejectedValue(new Error('Hermes could not update its accounts.'));
  fireEvent.click(screen.getByRole('button',{name:'More for OpenRouter'}));
  fireEvent.click(screen.getByText('Remove account'));
  const detail=within(screen.getByRole('dialog'));
  expect((await detail.findByRole('alert')).textContent).toBe('Hermes could not update its accounts.');
  fireEvent.click(detail.getByRole('button',{name:'Close'}));
  fireEvent.click(screen.getByRole('button',{name:'More for OpenRouter'}));
  expect(within(screen.getByRole('dialog')).queryByRole('alert')).toBeNull();
});

type Status=NonNullable<ReturnType<typeof statusOf>>;
const works:Status={id:'acp-hermes-agent',version:null,enabled:true,installedCli:'allowed',
  health:'ready',canInstall:false,canUpdate:false,canSignIn:false};
const unset:Status={...works,enabled:false,installedCli:'blocked',health:'detected'};
const failing={hermes:{openrouter:'Could not verify the selected Hermes connection.',ollama:'Has not been verified.'},
  opencode:{openrouter:'OpenCode is unavailable. Check the installation.',old:'This connection was disconnected in SKAZ.'}};

it('asks once to set up the agents instead of repeating a line for every account',async()=>{
  vi.mocked(statusOf).mockReturnValue(unset);
  await start({...initial,route_problems:failing,previous_shared:['hermes','opencode']});
  expect(screen.queryAllByRole('alert')).toHaveLength(0);
  const note=within(screen.getByRole('status'));
  expect(note.getByText('Set up Hermes and OpenCode to use the accounts you added. Your sign-ins and keys are kept.')).toBeTruthy();
  expect(screen.queryByText(/Not applied in/)).toBeNull();
  fireEvent.click(note.getByRole('button',{name:'Set up OpenCode'}));
  expect(within(screen.getByRole('dialog')).getByText('Setup for opencode')).toBeTruthy();
  expect(send).not.toHaveBeenCalled();
});

it('keeps a real problem in the row and card of its account, and forgets the disconnected ones',async()=>{
  vi.mocked(statusOf).mockReturnValue(works);
  await start({...initial,route_problems:failing});
  expect(screen.queryByRole('status')).toBeNull();
  expect(screen.queryAllByRole('alert')).toHaveLength(0);
  expect(screen.getByText('Not applied in Hermes and OpenCode')).toBeTruthy();
  expect(screen.queryByText(/disconnected in SKAZ/)).toBeNull();
  fireEvent.click(screen.getByRole('button',{name:'More for OpenRouter'}));
  expect(within(screen.getByRole('dialog')).getByText(failing.hermes.openrouter)).toBeTruthy();
});

it('does not send an agent to account settings for an account that is no longer there',async()=>{
  vi.mocked(statusOf).mockReturnValue(works);
  const problem='This connection was disconnected in SKAZ.';
  await start({...initial,agents:{codex:[],hermes:[],opencode:[]},accounts:[],
    problems:{hermes:problem},route_problems:{hermes:{openrouter:problem}}});
  expect(screen.queryByText('Check account settings')).toBeNull();
});

it('offers to sign in right in the row of an expired subscription',async()=>{
  const expired:Account={...browser,state:'refused',agent_states:{codex:'ok',opencode:'refused'}};
  await start({...codex,accounts:[expired,openAI]});
  vi.mocked(send).mockResolvedValue(codex);
  fireEvent.click(screen.getByRole('button',{name:'Sign in to ChatGPT again for OpenCode'}));
  fireEvent.click(screen.getByRole('button',{name:'Finish'}));
  await waitFor(()=>expect(send).toHaveBeenCalledExactlyOnceWith('POST','/kb/accounts',
    {provider:'chatgpt',kind:'signin',agents:['opencode']}));
});

it('selects a direct key without sharing it with any agent',async()=>{
  const next={...key,id:'new',label:'Wiki budget'};
  await start({...initial,accounts:[key,next],direct:{openrouter:'a'}});
  vi.mocked(send).mockResolvedValue({...initial,accounts:[key,next],direct:{openrouter:'new'}});
  fireEvent.click(screen.getByRole('button',{name:'Use Wiki budget for wiki decisions'}));
  await waitFor(()=>expect(send).toHaveBeenCalledExactlyOnceWith('PUT','/kb/accounts/new/direct'));
  expect(screen.getByRole('button',{name:'Use OpenRouter for wiki decisions'})).toBeTruthy();
});

it('opens the dedicated OpenAlex editor and does not offer generic key operations',async()=>{
  const saved={...key,id:'oa',label:'OpenAlex',provider:'openalex'};
  await start({...initial,accounts:[saved],providers:[{id:'openalex',label:'OpenAlex',kind:'key',agents:[]}],direct:{openalex:'oa'}});
  expect(screen.queryByRole('button',{name:'Check'})).toBeNull();
  fireEvent.click(screen.getByRole('button',{name:'Manage OpenAlex'}));
  expect(go).toHaveBeenCalledWith('settings',{tab:'search',row:'openalex-key'});
  expect(send).not.toHaveBeenCalled();
});

it('preselects only the requested agent after setup',async()=>{
  route={agent:'hermes',account:'add'};
  await start(initial);
  fireEvent.click(within(screen.getByRole('dialog')).getByText('OpenRouter'));
  const choices=within(screen.getByRole('group',{name:'Agents that use this account'}));
  expect(choices.getAllByRole('button',{pressed:true})).toHaveLength(1);
  expect(choices.getByRole('button',{name:'Hermes',pressed:true})).toBeTruthy();
});

it('shows a pending selection and allows switching to a working alternative or retrying it',async()=>{
  const mismatch={...codex,applied:{opencode:{openai:'login'}},route_problems:{codex:{openai:'Check Codex.'}}};
  await start(mismatch);
  const matrix=within(screen.getByRole('table'));
  expect(matrix.getByText('Not applied')).toBeTruthy();
  expect(matrix.getByRole('button',{name:'Use ChatGPT for Codex'})).toBeTruthy();
  fireEvent.click(screen.getByRole('button',{name:'More for Project budget'}));
  const detail=within(screen.getByRole('dialog'));
  expect(detail.queryByText(/Selected for Codex/)).toBeNull();
  expect(detail.getByText(/Requested for Codex/)).toBeTruthy();
  expect(detail.getByText('Check Codex.')).toBeTruthy();
  vi.mocked(send).mockResolvedValue({...codex,applied:codex.active});
  fireEvent.click(detail.getByRole('button',{name:'Retry selection for Codex'}));
  expect(await detail.findByText(/Selected for Codex/)).toBeTruthy();
  expect(send).toHaveBeenCalledExactlyOnceWith('PUT','/kb/agents/codex/accounts',{account_ids:['api','login'],select_id:'api'});
});

it('can stop using a sign-in in one agent without signing out or changing its other assignments',async()=>{
  await start(codex);
  vi.mocked(send).mockResolvedValue({...codex,agents:{...codex.agents,opencode:[]}});
  fireEvent.click(screen.getByRole('button',{name:'More for ChatGPT'}));
  const detail=within(screen.getByRole('dialog'));
  fireEvent.click(detail.getByRole('button',{name:'Stop using in OpenCode'}));
  await waitFor(()=>expect(send).toHaveBeenCalledExactlyOnceWith('DELETE','/kb/agents/opencode/accounts/login/assignment'));
  expect(screen.getByRole('img',{name:'ChatGPT in Codex'})).toBeTruthy();
});

it.each([true,false])('requires an independent choice for direct use of a new key (%s)',async direct=>{
  const secret=crypto.randomUUID();
  let valid=false;
  vi.mocked(send).mockImplementation(async (method,path,body)=>{
    valid=method==='POST' && path==='/kb/accounts' && !!body && typeof body==='object' && 'direct' in body &&
      body.direct===direct && 'agents' in body && Array.isArray(body.agents) && body.agents.join(',')==='hermes';
    return initial;
  });
  route={agent:'hermes',account:'add'};
  await start();
  fireEvent.click(within(screen.getByRole('dialog')).getByText('OpenRouter'));
  const choice=screen.getByRole('checkbox',{name:/wiki decisions/});
  expect(choice.getAttribute('aria-checked')).toBe('false');
  if (direct) {fireEvent.click(choice);}
  fireEvent.change(screen.getByLabelText('Key'),{target:{value:secret}});
  fireEvent.click(screen.getByText('Check and save'));
  await waitFor(()=>expect(valid).toBe(true));
});

it.each(['openrouter','openalex'])('distinguishes an unchecked direct %s key from a disconnected one',async provider=>{
  const saved={...key,provider,state:'unchecked' as const};
  await start({...initial,accounts:[saved],agents:{codex:[],hermes:[],opencode:[]},
    direct:{[provider]:key.id},direct_selected:{[provider]:key.id}});
  expect(screen.getByText('Selected · not verified')).toBeTruthy();
  expect(screen.queryByText('Selected · unavailable')).toBeNull();
  expect(send).not.toHaveBeenCalled();
});

it('can disconnect a refused direct key while keeping its agent assignments',async()=>{
  const data={...initial,accounts:[{...key,state:'refused' as const}],direct:{},direct_selected:{openrouter:key.id}};
  await start(data);
  expect(screen.getByText('Selected · unavailable')).toBeTruthy();
  vi.mocked(send).mockResolvedValue({...data,direct_selected:{}});
  fireEvent.click(screen.getByRole('button',{name:'Stop using OpenRouter for wiki decisions'}));
  await waitFor(()=>expect(send).toHaveBeenCalledExactlyOnceWith('DELETE','/kb/accounts/a/direct'));
  expect(screen.getByRole('checkbox',{name:'OpenRouter in Hermes',checked:true})).toBeTruthy();
});

it('does not lock removal of the only usable account when all alternatives are refused keys',async()=>{
  await start({...codex,agents:{...codex.agents,codex:['login','api']},active:{codex:{openai:'login'}},
    accounts:[browser,{...openAI,state:'refused'}]});
  fireEvent.click(screen.getByRole('button',{name:'More for ChatGPT'}));
  expect(screen.getByRole<HTMLButtonElement>('button',{name:'Sign out of Codex'}).disabled).toBe(false);
});

it('preserves the order of unrelated providers when switching two assigned keys',async()=>{
  const other={...key,id:'other',label:'Teaching'};
  const data={...initial,agents:{...initial.agents,hermes:['a','b','other']},
    accounts:[key,local,other],active:{hermes:{openrouter:'a',ollama:'b'}}};
  await start(data);
  vi.mocked(send).mockResolvedValue(data);
  fireEvent.click(screen.getByRole('button',{name:'Use Teaching for Hermes'}));
  await waitFor(()=>expect(send).toHaveBeenCalledExactlyOnceWith('PUT','/kb/agents/hermes/accounts',{account_ids:['other','b','a']}));
});

it('reports failures by agent and provider without saying an unavailable key works',async()=>{
  const data={...initial,active:{hermes:{openrouter:'a',ollama:'b'}},applied:{hermes:{}},
    problems:{hermes:'Key missing'},route_problems:{hermes:{openrouter:'Key missing',ollama:'Address changed'}}};
  await start(data);
  expect(screen.queryByText(/API key · works/)).toBeNull();
  expect(screen.getAllByText('Not applied in Hermes')).toHaveLength(2);
  for (const [account,reason] of [['OpenRouter','Key missing'],['Ollama','Address changed']]) {
    fireEvent.click(screen.getByRole('button',{name:'More for '+account}));
    expect(within(screen.getByRole('dialog')).getByText(reason!)).toBeTruthy();
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button',{name:'Close'}));
  }
});

it('asks for permission before opening sign-in for a blocked installed program',async()=>{
  vi.mocked(statusOf).mockReturnValue({id:'acp-hermes-agent',enabled:false,health:'detected',installedCli:'blocked',
    version:null,canInstall:true,canSignIn:false,canUpdate:false});
  await start(codex);
  fireEvent.click(screen.getByRole('button',{name:'Sign in to ChatGPT for Hermes'}));
  const dialog=within(screen.getByRole('dialog'));
  expect(dialog.getByText('Setup for hermes')).toBeTruthy();
  expect(dialog.queryByRole('button',{name:'Finish'})).toBeNull();
  fireEvent.click(dialog.getByRole('button',{name:'Close'}));
  expect(screen.queryByRole('dialog')).toBeNull();
  const setup=screen.getByRole('button',{name:'Set up Hermes'});
  expect(setup.getAttribute('aria-expanded')).toBe('false');
  fireEvent.click(setup);
  expect(setup.getAttribute('aria-expanded')).toBe('true');
  expect(screen.getByText('Setup for hermes')).toBeTruthy();
  expect(send).not.toHaveBeenCalled();
});

it('lets the user keep a ChatGPT subscription after adding a second source of payment',async()=>{
  const signedIn={...codex,accounts:[browser],agents:{...codex.agents,codex:['login']},
    active:{codex:{openai:'login'},opencode:{openai:'login'}}};
  const result={...codex,agents:{...codex.agents,codex:['login','api']},active:signedIn.active,applied:signedIn.active};
  vi.mocked(send).mockResolvedValue(result);
  route={agent:'codex',account:'add'};
  await start(signedIn);
  fireEvent.click(screen.getByRole('button',{name:'OpenAI'}));
  fireEvent.change(screen.getByLabelText('Key'),{target:{value:crypto.randomUUID()}});
  fireEvent.change(screen.getByLabelText('Name'),{target:{value:openAI.label}});
  fireEvent.click(screen.getByText('Check and save'));
  expect(await screen.findByText(/ChatGPT · subscription selected/)).toBeTruthy();
  expect(within(screen.getByRole('dialog')).getByRole('button',{name:'Use Project budget for Codex'})).toBeTruthy();
  fireEvent.click(screen.getByRole('button',{name:'Done'}));
  expect(send).toHaveBeenCalledTimes(1);
});

it('does not keep claiming a payment method after the selection request fails',async()=>{
  vi.mocked(send).mockResolvedValueOnce(codex).mockRejectedValueOnce(new Error('timeout'));
  await start({...codex,agents:{...codex.agents,codex:['api']}});
  fireEvent.click(screen.getByRole('button',{name:'Sign in to ChatGPT for Codex'}));
  fireEvent.click(screen.getByText('Finish'));
  const dialog=within(await screen.findByRole('dialog'));
  fireEvent.click(await dialog.findByRole('button',{name:'Use ChatGPT for Codex'}));
  expect((await dialog.findByRole('alert')).textContent).toContain('Could not confirm the selection.');
  expect(dialog.queryByText(/Selected for Codex|API key selected/)).toBeNull();
});
