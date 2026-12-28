import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { fake } from './fakes'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { ReactNode } from 'react'
import type { BbChatSnapshot, BbProviderModel, BbProviderStatus } from '../types'
import type { BbProviderRequest } from '../../../frontend/src/api/bbProviders'

const bus = vi.hoisted(() => {
  const api = { request: vi.fn(), bbProvider: vi.fn(), bbChat: vi.fn() }
  vi.stubGlobal('skaz', api)
  return { api, open: vi.fn(), go: vi.fn(), report: vi.fn(), toast: vi.fn() }
})
vi.mock('../core', async () => ({
  ...await import('../shared/network'),
  Brand:() => null, Icon:() => null, report:bus.report, go:bus.go, toast:bus.toast,
  Popover:({children}:{children:ReactNode}) => <div>{children}</div>,
  Dialog:({children}:{children:ReactNode}) => <div role="dialog">{children}</div>,
}))
vi.mock('../chats/beside', () => ({
  useNewDraftKey: () => 'unused-draft', useOpenChat: () => bus.open,
}))

import { invalidate, publishData } from '../shared/network'
import { Picker, usePicker } from '../composer/Picker'
import { useCatalog } from '../settings/providers'
import { AgentSetup } from '../settings/AgentSetup'

const model = (id: string, settings: Partial<BbProviderModel> = {}): BbProviderModel => ({
  id, displayName: id.split('/').at(-1) ?? id, routeProviderId: null,
  isDefault: false, reasoning: ['low', 'high'], defaultReasoning: 'low', ...settings,
})
const defaultModel = model('opencode/free', { isDefault: true });
const ready: BbProviderStatus = { id: 'acp-opencode', health: 'ready', version: 'fixture',
  enabled: true, canSignIn: false, canInstall: false, canUpdate: false };
const details = (save: string | null) => ({
  default: 'opencode', last_choices: save ? { opencode: { model: save, effort: 'high' } } : {},
  providers: {}, provider_models: {}, models: {}, hidden_agents: [], favorites: [],
});
const chat = (id: string, modelId: string, effort = 'high') => fake<BbChatSnapshot>({
  id, title: 'Аудит', engine: 'opencode', model: modelId, effort, state: 'idle', messages: [],
  created_at: '2026-12-27T00:00:00Z', updated_at: '2026-12-27T00:00:00Z',
  last_preview: '', folder_ids: [], pinned: false, unread: false,
});

beforeEach(() => {
  bus.api.request.mockImplementation(async ({path}) => ({
    ok: true, data: path === '/kb/agents/prefs' ? details(null) :
      path === '/kb/accounts' ? { accounts: [], agents: { codex: [], hermes: [], opencode: [] }, providers: [] } : undefined,
  }));
  bus.api.bbProvider.mockImplementation(async ({action}:BbProviderRequest) => action === 'statuses'
    ? { ok: true, action, providers: [ready] }
    : { ok: true, action, models: [defaultModel] });
  bus.api.bbChat.mockResolvedValue({ kind: 'done' });
});
afterEach(() => {
  cleanup();
  invalidate('agents:');
  invalidate('settings:accounts');
  vi.clearAllMocks();
});

function Select({current, label}: {current?: BbChatSnapshot; label: string}) {
  const choice = usePicker(current, true);
  return <section aria-label={label}>
    <output>{choice.model ?? '-'} / {choice.effort ?? '-'} / {choice.verified ? 'verified' : 'waiting'}</output>
    <Picker picker={choice} anchor={document.body} close={() => {}} />
  </section>;
}

it('проверяет выбранную модель отдельно в двух чатах с особыми моделями одного агента', async () => {
  bus.api.bbProvider.mockImplementation(async (req: BbProviderRequest) => {
    if (req.action === 'statuses') { return { ok: true, action: req.action, providers: [ready] }; }
    if (req.action !== 'models') { throw new Error(req.action); }
    return { ok: true, action: req.action, models: [
      defaultModel, ...(req.selectedModel ? [model(req.selectedModel)] : []),
    ] };
  });
  const first = chat('A', 'openrouter/private-a');
  const second = chat('B', 'openrouter/private-b');
  render(<><Select current={first} label="А"/><Select current={second} label="B"/></>);
  await screen.findByText(first.model + ' / high / verified');
  expect(within(screen.getByRole('region', {name:'B'})).getByText(second.model + ' / high / verified')).toBeTruthy();
});

it('показывает совпадающие модель и effort и применяет их через configure', async () => {
  const low = model('opencode/Модель', { reasoning: ['low'], defaultReasoning: 'low' });
  bus.api.bbProvider.mockImplementation(async ({action}:BbProviderRequest) => action === 'statuses'
    ? { ok: true, action, providers: [ready] }
    : { ok: true, action, models: [defaultModel, low] });
  render(<Select current={chat('set-effort', defaultModel.id)} label="Параметры"/>);
  await screen.findByText(defaultModel.id + ' / high / verified');
  await act(async () => {fireEvent.click(screen.getByRole('button', {name: 'Модель'}));});
  expect(bus.api.bbChat).toHaveBeenCalledWith({op:'configure', chatId:'set-effort', providerId:'acp-opencode', model:low.id, reasoning:'low'});
  expect(await screen.findByText(low.id + ' / low / verified')).toBeTruthy();
});

function Catalog() {
  const value = useCatalog('opencode', ready, null, false);
  return <div><output>{value.error?.message ?? value.data?.[0]?.id ?? 'loading'}</output>
    <button type="button" onClick={value.reload}>Retry audit</button></div>;
}
it('повторяет неудачное чтение каталога и находит общедоступную модель', async () => {
  let loads = 0;
  bus.api.bbProvider.mockImplementation(async ({action}:BbProviderRequest) => {
    if (action === 'statuses') { return { ok:true, action, providers:[ready] }; }
    return ++loads === 1 ? {ok:false,error:'fixture disconnected'} : {ok:true,action,models:[defaultModel]};
  });
  render(<Catalog/>);
  await screen.findByText('OpenCode could not list its models.');
  fireEvent.click(screen.getByRole('button', {name:'Retry audit'}));
  expect(await screen.findByText(defaultModel.id)).toBeTruthy();
  expect(loads).toBe(2);
});

it('даёт способ обновить неподдерживаемую версию из карточки агента', async () => {
  bus.api.bbProvider.mockResolvedValue({ action:'statuses', ok:true,
    providers:[{...ready, health:'unsupported_version', version:'old', canUpdate:false}] });
  render(<AgentSetup engine="opencode"/>);
  expect(await screen.findByText('Update needed')).toBeTruthy();
  expect(screen.queryByRole('button',{name:/update/i}) ?? screen.queryByRole('link',{name:/update/i})).toBeTruthy();
});

it.each([
  ['opencode','acp-opencode','OpenCode'],
  ['hermes','acp-hermes-agent','Hermes Agent'],
  ['codex','codex','Codex'],
] as const)('сначала спрашивает об установленной программе %s и позволяет отозвать разрешение',async(engine,providerId,name)=>{
  let permitted=false;
  bus.api.bbProvider.mockImplementation(async (req:BbProviderRequest)=>{
    if (req.action==='setEnabled') {permitted=req.enabled;}
    if (req.action==='installStatus') {return {ok:true,action:req.action,install:{status:'idle'}};}
    return {ok:true,action:req.action,providers:[{...ready,id:providerId,enabled:permitted,
      installedCli:permitted?'allowed':'blocked',canInstall:!permitted}]};
  });
  render(<AgentSetup engine={engine}/>);
  const enable=await screen.findByRole('button',{name:'Use installed '+name});
  expect(screen.getByText(/separate sign-in/)).toBeTruthy();
  expect(screen.getByRole('button',{name:'Install for SKAZ'})).toBeTruthy();
  expect(bus.api.bbProvider.mock.calls).toEqual([[{action:'statuses'}],[{action:'installStatus',providerId}]]);
  fireEvent.click(enable);
  const stop=await screen.findByRole('button',{name:'Stop using installed '+name});
  expect(bus.api.bbProvider).toHaveBeenCalledWith({action:'setEnabled',providerId,enabled:true,installedCli:true});
  fireEvent.click(stop);
  expect(await screen.findByRole('button',{name:'Use installed '+name})).toBeTruthy();
  expect(bus.api.bbProvider).toHaveBeenCalledWith({action:'setEnabled',providerId,enabled:false});
});

it('устанавливает собственную программу SKAZ без разрешения системной',async()=>{
  bus.api.bbProvider.mockImplementation(async ({action}:BbProviderRequest)=>action==='statuses'
    ? {ok:true,action,providers:[{...ready,enabled:false,installedCli:'blocked',canInstall:true}]}
    : {ok:true,action,install:{status:action==='installStatus' ? 'idle' : 'running'}});
  render(<AgentSetup engine="opencode"/>);
  const install=await screen.findByRole('button',{name:'Install for SKAZ'});
  await act(async()=>{fireEvent.click(install);});
  expect(bus.api.bbProvider).toHaveBeenCalledWith({action:'install',providerId:ready.id,kind:'install'});
  expect(bus.api.bbProvider).not.toHaveBeenCalledWith(expect.objectContaining({action:'setEnabled'}));
});

it('открывает выбор подключения в первом запуске, пока раздел настроек ещё недоступен',async()=>{
  bus.api.bbProvider.mockResolvedValue({ok:true,action:'statuses',providers:[{...ready,canSignIn:true,health:'unauthenticated'}]});
  bus.api.request.mockImplementation(async()=>({ok:true,data:{providers:[
    {id:'openrouter',label:'OpenRouter',kind:'key',agents:['hermes','opencode']},
    {id:'nous',label:'Nous',kind:'signin',agents:['hermes']},
  ]}}));
  render(<AgentSetup engine="opencode" onboarding/>);
  fireEvent.click(await screen.findByRole('button',{name:'Add an account'}));
  fireEvent.click(await screen.findByRole('button',{name:'OpenRouter'}));
  const who=screen.getByRole('group',{name:'Agents that use this account'});
  expect(within(who).getByRole('button',{name:'OpenCode',pressed:true})).toBeTruthy();
  expect(within(who).getByRole('button',{name:'Hermes',pressed:false})).toBeTruthy();
  expect(bus.go).not.toHaveBeenCalled();
});

it('даёт явный выбор ChatGPT или ключа API прямо в настройке Codex',async()=>{
  bus.api.bbProvider.mockResolvedValue({ok:true,action:'statuses',providers:[{...ready,id:'codex',canSignIn:true,health:'unauthenticated'}]});
  bus.api.request.mockImplementation(async()=>({ok:true,data:{providers:[
    {id:'openai',label:'OpenAI',kind:'key',agents:['codex','hermes','opencode']},
  ]}}));
  render(<AgentSetup engine="codex" onboarding/>);
  expect(await screen.findByRole('button',{name:'Sign in with ChatGPT'})).toBeTruthy();
  fireEvent.click(screen.getByRole('button',{name:'Add OpenAI API key'}));
  expect(await screen.findByLabelText('Key')).toBeTruthy();
  const who=within(screen.getByRole('group',{name:'Agents that use this account'}));
  expect(who.getByRole('button',{name:'Codex',pressed:true})).toBeTruthy();
  expect(who.getAllByRole('button',{pressed:true})).toHaveLength(1);
  expect(bus.api.bbProvider).not.toHaveBeenCalledWith(expect.objectContaining({action:'startSignIn'}));
});

import { Continuation } from '../composer/Continuation';
import { blank, draftStore } from '../composer/drafts';

it('показывает согласованный текст, оставляет черновик локальным и переходит по одному подтверждению', async () => {
  const old = chat('draft-parent', defaultModel.id);
  const newId = 'draft-child';
  const label = 'История по-русски. English decision.';
  const version = 'a'.repeat(64);
  const draft = draftStore(old.id);
  draft.patch({current:{...blank,text:'Черновик остаётся у человека.'},focus:{mode:'agent'}});
  bus.api.bbChat.mockImplementation(async ({op}) => op === 'previewContinuation'
    ? {kind:'continuation',version,text:label}
    : {kind:'forked',chatId:newId});
  const close = vi.fn();
  const lock = vi.fn();
  render(<Continuation chat={old} choice={{engine:'hermes',model:'local:paper',effort:null}}
    verified busy={false} close={close} lock={lock} />);
  const exact = await screen.findByText(/Review the exact text/);
  fireEvent.click(exact);
  expect(screen.getByText(label)).toBeTruthy();
  fireEvent.click(screen.getByRole('button',{name:'Continue with history'}));
  await screen.findByText(label);
  await act(async () => {});
  expect(bus.api.bbChat).toHaveBeenLastCalledWith({
    op:'continueWith',chatId:old.id,requestId:expect.any(String),providerId:'acp-hermes-agent',
    model:'local:paper',reasoning:null,version,includeHistory:true,
  });
  expect(bus.open).toHaveBeenCalledExactlyOnceWith(newId);
  expect(draftStore(newId).read().recovered[0]?.text).toBe('Черновик остаётся у человека.');
  expect(draftStore(newId).read().focus).toBeUndefined();
  expect(lock.mock.calls).toEqual([[true],[false]]);
});

it('во время ответа даёт остановку и отмену, не вызывает предпросмотр и смену', async () => {
  const old = {...chat('busy-parent', defaultModel.id),state:'answering' as const};
  const stop = vi.fn();
  const close = vi.fn();
  render(<Continuation chat={old} choice={{engine:'hermes',model:'local:paper',effort:null}}
    verified busy onStop={stop} close={close} lock={vi.fn()} />);
  expect(screen.getByRole<HTMLButtonElement>('button',{name:'Continue without history'}).disabled).toBe(true);
  expect(screen.getByRole<HTMLButtonElement>('button',{name:'Continue with history'}).disabled).toBe(true);
  fireEvent.click(screen.getByRole('button',{name:'Stop answer'}));
  fireEvent.click(screen.getByRole('button',{name:'Cancel'}));
  expect(close).toHaveBeenCalledOnce();
  expect(stop).toHaveBeenCalledOnce();
  expect(bus.api.bbChat).not.toHaveBeenCalled();
});

it('открывает отдельный чат даже во время ответа и сохраняет старый новый черновик для восстановления', async () => {
  const old = {...chat('separate-parent', defaultModel.id),state:'answering' as const};
  const draft = draftStore('unused-draft');
  draft.patch({current:{...blank,text:'Уже начатый черновик'}, recovered:[], pending:undefined});
  render(<Continuation chat={old} choice={{engine:'hermes',model:'local:paper',effort:'low'}}
    verified busy close={vi.fn()} lock={vi.fn()} />);
  fireEvent.click(screen.getByRole('button',{name:'Start separate chat'}));
  await act(async () => {});
  expect(bus.api.bbChat).not.toHaveBeenCalled();
  expect(bus.open).toHaveBeenCalledExactlyOnceWith();
  expect(draft.read().current.text).toBe('');
  expect(draft.read().recovered[0]?.text).toBe('Уже начатый черновик');
  expect(draft.read().choice).toEqual({engine:'hermes',model:'local:paper',effort:'low'});
});

it('не заменяет черновик нового чата, если тот ещё ждёт подтверждения отправки', async () => {
  const old = chat('pending-separate-parent', defaultModel.id);
  const draft = draftStore('unused-draft');
  draft.patch({pending:{...blank,text:'Пока отправляется'},current:blank,recovered:[]});
  bus.api.bbChat.mockResolvedValue({kind:'continuation',version:'b'.repeat(64),text:'Preview'});
  render(<Continuation chat={old} choice={{engine:'codex',model:'fixture',effort:null}}
    verified busy={false} close={vi.fn()} lock={vi.fn()} />);
  fireEvent.click(screen.getByRole('button',{name:'Start separate chat'}));
  expect(await screen.findByText('Wait for your first message in New chat to finish.')).toBeTruthy();
  expect(draft.read().pending?.text).toBe('Пока отправляется');
  expect(bus.open).not.toHaveBeenCalled();
});


async function chooseOpenCode(saved: string, previous?: string | null) {
  const current = {
    ...chat('current-codex', 'gpt-x'), engine:'codex' as const,
    chainChoices: {opencode: previous === undefined ? undefined : {model:previous, effort:previous ? 'high' : null}},
  };
  bus.api.bbProvider.mockImplementation(async (req:BbProviderRequest) => req.action === 'statuses'
    ? {ok:true,action:req.action,providers:[ready,{...ready,id:'codex'}]}
    : {ok:true,action:req.action,models:req.action === 'models' && req.providerId === 'codex'
      ? [model('gpt-x')] : [defaultModel,model('openai/gpt-6.2-sol')]});
  bus.api.bbChat.mockImplementation(async ({op}) => op === 'previewContinuation'
    ? {kind:'continuation',version:'v',text:'Question'} : {kind:'forked',chatId:'next-opencode'});
  render(<Select current={current} label="switch"/>);
  await screen.findByText('gpt-x / high / verified');
  await act(async()=>{publishData('agents:prefs',details(saved))});
  await act(async()=>{fireEvent.click(screen.getByRole('button',{name:'OpenCode'}))});
  await screen.findByRole('button',{name:'free'});
}

it('при возврате к OpenCode использует модель и effort этого чата вместо устаревшего общего выбора', async () => {
  await chooseOpenCode('opencode/old-kimi','openai/gpt-6.2-sol');
  expect(screen.getByText('openai/gpt-6.2-sol / high / verified')).toBeTruthy();
  await act(async()=>{fireEvent.click(screen.getByRole('button',{name:'Continue without history'}))});
  expect(bus.api.bbChat).toHaveBeenLastCalledWith({op:'continueWith',chatId:'current-codex',requestId:expect.any(String),
    providerId:'acp-opencode',model:'openai/gpt-6.2-sol',reasoning:'high',includeHistory:false,version:'v'});
  expect(bus.api.request).not.toHaveBeenCalledWith(expect.objectContaining({method:'PUT'}));
});

it.each([null,'unavailable/model'])('при возврате к OpenCode не подменяет прежнюю модель %s другой', async previous => {
  await chooseOpenCode(defaultModel.id,previous);
  expect(screen.getByText((previous ?? '-') + ' / - / waiting')).toBeTruthy();
  const next = screen.getByRole<HTMLButtonElement>('button',{name:'Continue without history'});
  expect(next.disabled).toBe(true);
  await act(async()=>{fireEvent.click(screen.getByRole('button',{name:'free'}))});
  expect(next.disabled).toBe(false);
  expect(bus.api.bbChat).not.toHaveBeenCalledWith(expect.objectContaining({op:'continueWith'}));
});

it('при первом выборе OpenCode в этом чате предлагает общую настройку', async () => {
  await chooseOpenCode('openai/gpt-6.2-sol');
  expect(screen.getByText('openai/gpt-6.2-sol / high / verified')).toBeTruthy();
});

it('перенос между поставщиками OpenCode требует отдельной истории и явного выбора вложений', async () => {
  const file = {id:'file-' + 'd'.repeat(32),name:'Invoice.pdf'};
  bus.api.bbProvider.mockImplementation(async ({action}:BbProviderRequest) => action === 'statuses'
    ? { ok: true, action, providers: [ready] }
    : { ok: true, action, models: [defaultModel, model('openrouter/Other')] });
  bus.api.bbChat.mockImplementation(async ({op,sharedFiles}) => op === 'previewContinuation'
    ? {kind:'continuation', version:sharedFiles?.length ? 'files' : 'plain', text:'Question', files:[file]}
    : {kind:'forked',chatId:'new-id'});
  render(<Select current={chat('change-route', defaultModel.id)} label="switch"/>);
  fireEvent.click(await screen.findByRole('button', {name:'Other'}));
  const box = await screen.findByRole<HTMLInputElement>('checkbox',{name:'Invoice.pdf'});
  expect(box.checked).toBe(false);
  expect(bus.api.bbChat).not.toHaveBeenCalledWith(expect.objectContaining({op:'configure'}));
  await act(async () => {fireEvent.click(box)});
  await act(async () => {fireEvent.click(screen.getByRole('button',{name:'Continue with history'}))});
  expect(bus.api.bbChat).toHaveBeenLastCalledWith(expect.objectContaining({op:'continueWith',
    providerId:'acp-opencode',model:'openrouter/Other',includeHistory:true,sharedFiles:[file.id],version:'files'}));
});

it('требует подтверждения при смене моделей без известного поставщика', async () => {
  bus.api.bbProvider.mockImplementation(async ({action}:BbProviderRequest) => action === 'statuses'
    ? {ok:true,action,providers:[ready]} : {ok:true,action,models:[model('First'),model('Second')]});
  bus.api.bbChat.mockResolvedValue({kind:'continuation',version:'v',text:'Visible words'});
  render(<Select current={chat('unknown-route','First')} label="switch"/>);
  const next = await screen.findByRole('button',{name:'Second'});
  await act(async()=>{fireEvent.click(next)});
  expect(bus.api.bbChat).toHaveBeenCalledWith({op:'previewContinuation',chatId:'unknown-route'});
  expect(bus.api.bbChat).not.toHaveBeenCalledWith(expect.objectContaining({op:'configure'}));
});

it('не подменяет неизвестный маршрут существующего разговора моделью по умолчанию', async () => {
  const existing = {...chat('no-route',defaultModel.id),model:null};
  bus.api.bbChat.mockResolvedValue({kind:'continuation',version:'v',text:'Visible words'});
  render(<Select current={existing} label="switch"/>);
  const free = await screen.findByRole('button',{name:'free'});
  expect(screen.getByText('- / - / waiting')).toBeTruthy();
  await act(async()=>{fireEvent.click(free)});
  expect(bus.api.bbChat).toHaveBeenCalledWith({op:'previewContinuation',chatId:existing.id});
  expect(bus.api.bbChat).not.toHaveBeenCalledWith(expect.objectContaining({op:'configure'}));
});

const switchAccounts = (id:string, revision=id.repeat(32)) => ({revision,agents:{opencode:['a','b'],codex:[],hermes:[]},active:{opencode:{openrouter:id}},
  accounts:['a','b'].map(value=>({id:value,provider:'openrouter',label:'Work',kind:'key',state:'ok'})),providers:[]});

it('обновляет подключение при отказе переноса из-за устаревшего аккаунта', async () => {
  const file = {id:'file-'+'a'.repeat(32),name:'Report.pdf'};
  const getAccounts = vi.fn().mockReturnValueOnce(switchAccounts('a')).mockReturnValue(switchAccounts('b'));
  bus.api.request.mockImplementation(async ({path})=>({ok:true,data:path==='/kb/accounts' ? getAccounts() : details(null)}));
  bus.api.bbProvider.mockImplementation(async ({action}:BbProviderRequest) => action === 'statuses'
    ? {ok:true,action,providers:[ready]} : {ok:true,action,models:[defaultModel,model('openrouter/Next')]});
  bus.api.bbChat.mockImplementation(async ({op}) => op === 'previewContinuation'
    ? {kind:'continuation',version:'plain',text:'Question',files:[file]} : {kind:'error',code:'BB_ACCOUNT_CHANGED',message:'Review accounts.'});
  render(<Select current={chat('stale-account',defaultModel.id)} label="switch"/>);
  fireEvent.click(await screen.findByRole('button',{name:'Next'}));
  const box = await screen.findByRole<HTMLInputElement>('checkbox',{name:file.name});
  await act(async()=>{fireEvent.click(box)});
  expect(box.checked).toBe(true);
  await act(async()=>{fireEvent.click(screen.getByRole('button',{name:'Continue with history'}))});
  expect(bus.api.bbChat).toHaveBeenCalledWith(expect.objectContaining({op:'continueWith',
    accountRevision:'a'.repeat(32),sharedFiles:[file.id]}));
  expect(getAccounts).toHaveBeenCalledTimes(2);
  expect(bus.open).not.toHaveBeenCalled();
  expect(screen.getByRole<HTMLInputElement>('checkbox',{name:file.name}).checked).toBe(false);
  expect(screen.getByRole('alert').textContent).toContain('Review accounts.');
});

it.each(['аккаунта','ключа'])('сбрасывает согласие на файлы при смене %s и не переносит их без истории', async change => {
  const file = {id:'file-' + 'c'.repeat(32),name:'Course.pdf'};
  const updated = switchAccounts(change==='аккаунта' ? 'b' : 'a','b'.repeat(32));
  bus.api.request.mockImplementation(async ({path})=>({ok:true,data:path==='/kb/accounts' ? switchAccounts('a') : details(null)}));
  bus.api.bbProvider.mockImplementation(async ({action}:BbProviderRequest) => action === 'statuses'
    ? {ok:true,action,providers:[ready]} : {ok:true,action,models:[defaultModel,model('openrouter/Next')]});
  bus.api.bbChat.mockImplementation(async ({op,sharedFiles}) => op === 'previewContinuation'
    ? {kind:'continuation',version:sharedFiles?.length ? 'files' : 'plain',plainVersion:'plain',text:'Question',files:[file]}
    : {kind:'forked',chatId:'next-chat'});
  render(<Select current={chat('switch-customer', defaultModel.id)} label="switch"/>);
  fireEvent.click(await screen.findByRole('button',{name:'Next'}));
  const box = () => screen.getByRole<HTMLInputElement>('checkbox',{name:file.name});
  await screen.findByText(file.name);
  await act(async()=>{fireEvent.click(box())});
  expect(box().checked).toBe(true);
  await act(async()=>{publishData('settings:accounts',updated)});
  expect(box().checked).toBe(false);
  await act(async()=>{fireEvent.click(box())});
  await act(async()=>{fireEvent.click(screen.getByRole('button',{name:'Continue without history'}))});
  const last = bus.api.bbChat.mock.lastCall?.[0];
  expect(last).toMatchObject({op:'continueWith',includeHistory:false,version:'plain',accountRevision:'b'.repeat(32)});
  expect(last).not.toHaveProperty('sharedFiles');
});

it.each(['refused','unchecked','problem'] as const)('не подтверждает платный маршрут при %s', async state => {
  const current = chat('bad-payment', 'openai/gpt');
  const data = {accounts:[{id:'login',label:'Login',provider:'chatgpt',kind:'signin',state:'ok',
    agent_states:{opencode: state === 'problem' ? 'ok' : state}},
    {id:'reserve',label:'Reserve',provider:'openai',kind:'key',state:'ok'}],
    agents:{opencode:['login','reserve'],hermes:[],codex:[]},providers:[],active:{opencode:{openai:'login'}},
    problems:state === 'problem' ? {opencode:'Pending update'} : {}};
  bus.api.request.mockImplementation(async ({path})=>({ok:true,data:path === '/kb/accounts' ? data : details(null)}));
  bus.api.bbProvider.mockImplementation(async ({action}:BbProviderRequest) => action === 'statuses'
    ? { ok: true, action, providers: [ready] }
    : { ok: true, action, models: [defaultModel,model('openai/gpt'),model('ollama/local')] });
  render(<><Select current={current} label="bad"/><Select current={chat('local','ollama/local')} label="local"/></>);
  await screen.findByText('ollama/local / high / verified');
  expect(screen.getByText('openai/gpt / high / waiting')).toBeTruthy();
  expect(screen.queryByText('Reserve')).toBeNull();
});

it('разрешает независимого поставщика и останавливает отправку без выбранного платного подключения', async () => {
  const data = {accounts:[{id:'a',label:'Budget',provider:'openrouter',kind:'key',state:'ok'}],
    agents:{opencode:['a'],hermes:[],codex:[]},providers:[],active:{opencode:{openrouter:'a'}},
    problems:{opencode:'Pending'},route_problems:{opencode:{openai:'Pending'}}};
  bus.api.request.mockImplementation(async ({path})=>({ok:true,data:path === '/kb/accounts' ? data : details(null)}));
  bus.api.bbProvider.mockImplementation(async ({action}:BbProviderRequest) => action === 'statuses'
    ? { ok:true, action, providers:[ready] }
    : { ok:true, action, models:[model('openrouter/active'),model('anthropic/unknown')] });
  render(<><Select current={chat('a','openrouter/active')} label="ok"/><Select current={chat('b','anthropic/unknown')} label="unknown"/></>);
  await screen.findByText('openrouter/active / high / verified');
  expect(screen.getByText('anthropic/unknown / high / waiting')).toBeTruthy();
});

it('требует явного выбора при устаревшей настройке агента и запоминает выбор отображаемой замены', async () => {
  let choosing = true;
  bus.api.request.mockImplementation(async ({path,method})=>{
    if (method === 'PUT' && path === '/kb/agents/prefs/default') {choosing=false;}
    return {ok:true,data:path === '/kb/accounts' ? {agents:{opencode:[]},accounts:[],providers:[]}
      : {...details(null),requires_agent_choice:choosing}};
  });
  render(<Select label="new"/>);
  await screen.findByText('Choose a default agent before sending.');
  expect(choosing).toBe(true);
  await act(async()=>{fireEvent.click(screen.getByRole('button',{name:'OpenCode'}));});
  expect(choosing).toBe(false);
  expect(await screen.findByText('opencode/free / low / verified')).toBeTruthy();
});

it.each(['openai/gpt','opencode/free','ollama/local'])('останавливает %s при расхождении именно этого назначения',async id=>{
  const provider=id.startsWith('ollama/') ? 'ollama' : id.startsWith('openai/') ? 'openai' : 'opencode-zen';
  const connection={id:'pending',label:'Pending route',provider,kind:provider==='ollama'?'local':'key',state:'ok'};
  const data={accounts:[connection],agents:{opencode:[connection.id],hermes:[],codex:[]},providers:[],
    active:{opencode:{[provider]:connection.id}},applied:{opencode:{}},route_problems:{opencode:{[provider]:'Not applied yet.'}}};
  bus.api.request.mockImplementation(async ({path})=>({ok:true,data:path==='/kb/accounts'?data:details(null)}));
  bus.api.bbProvider.mockImplementation(async ({action}:BbProviderRequest)=>action==='statuses'
    ? {ok:true,action,providers:[ready]}:{ok:true,action,models:[model(id),model('lmstudio/local')]});
  render(<><Select current={chat('pending',id)} label="pending"/><Select current={chat('local','lmstudio/local')} label="local"/></>);
  await screen.findByText('lmstudio/local / high / verified');
  expect(screen.getByText(id+' / high / waiting')).toBeTruthy();
  expect(screen.getByText('Not applied yet.')).toBeTruthy();
  expect(screen.queryByText(/Pending route · API key/)).toBeNull();
});

it('не объявляет выбранную подписку активной без подтверждения профиля Codex',async()=>{
  const data={accounts:[{id:'login',label:'ChatGPT',provider:'chatgpt',kind:'signin',state:'ok'}],
    agents:{codex:['login'],hermes:[],opencode:[]},providers:[],active:{codex:{openai:'login'}},applied:{}};
  bus.api.request.mockImplementation(async ({path})=>({ok:true,data:path==='/kb/accounts'?data:details(null)}));
  bus.api.bbProvider.mockImplementation(async ({action}:BbProviderRequest)=>action==='statuses'
    ? {ok:true,action,providers:[{...ready,id:'codex'}]}:{ok:true,action,models:[model('gpt')]});
  render(<Select current={{...chat('pending','gpt'),engine:'codex'}} label="pending"/>);
  await screen.findByRole('button',{name:'gpt'});
  expect(screen.getByText('gpt / high / waiting')).toBeTruthy();
  expect(screen.queryByText(/ChatGPT · subscription/)).toBeNull();
  const fix=screen.getByRole('button',{name:'Check account'});
  fireEvent.click(fix);
  expect(bus.go).toHaveBeenCalledWith('settings',{tab:'ai',account:'login'});
});

it('не подтверждает бесплатную модель, пока не проверены отключённые подключения',async()=>{
  let finish!:()=>void;
  const pending=new Promise<void>(resolve=>{finish=resolve;});
  bus.api.request.mockImplementation(async ({path})=>{
    if (path!=='/kb/accounts') {return {ok:true,data:details(null)};}
    await pending;
    return {ok:true,data:{agents:{opencode:[],hermes:[],codex:[]},accounts:[],providers:[],active:{},applied:{},
      route_problems:{opencode:{'opencode-zen':'Disconnected in SKAZ.'}}}};
  });
  render(<Select current={chat('paused',defaultModel.id)} label="paused"/>);
  await screen.findByRole('button',{name:'free'});
  expect(screen.getByText('opencode/free / high / waiting')).toBeTruthy();
  await act(async()=>{finish();await pending;});
  expect(screen.getByText('Disconnected in SKAZ.')).toBeTruthy();
  expect(screen.getByText('opencode/free / high / waiting')).toBeTruthy();
});
