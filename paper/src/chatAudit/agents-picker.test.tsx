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
}))
vi.mock('../chats/beside', () => ({
  useNewDraftKey: () => 'unused-draft', useOpenChat: () => bus.open,
}))

import { invalidate } from '../shared/network'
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
  const low = model('openrouter/Модель', { reasoning: ['low'], defaultReasoning: 'low' });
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
