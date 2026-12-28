import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import { get, invalidate, send } from '../core';
import type { KbDecisions } from '../types';
import { Decisions, LocalDecisionFiles } from './Decisions';
import { choiceKey, modelChoices } from './modelChoices';
import type { Provider } from './providers';

vi.hoisted(() => {vi.stubGlobal('matchMedia', () => ({matches:false,addEventListener() {},removeEventListener() {}}))});
vi.mock('../core', async () => ({...await vi.importActual<object>('../core'), get:vi.fn(), send:vi.fn(),
  Popover:({children}:{children:ReactNode}) => <div>{children}</div>,
  Dialog:({title,children}:{title:string;children:ReactNode}) => <div role="dialog" aria-label={title}>{children}</div>,
}));

const model = (id: string, title: string, downloaded: boolean, size_bytes: number) =>
  ({id, title, summary: title + ' summary', license: 'Apache-2.0', url: 'https://example.org/' + id, size_bytes, downloaded});
const base: KbDecisions = {
  provider: 'off', cloud_consent: false, openrouter_key: false, cloud_model: 'typesafe/jev-1.13', agent: null,
  stats: {decided: 0, undecided: 0},
  local_models: [model('two', 'T-Decision 2B', false, 2_170_000_000), model('four', 'T-Decision 4B', false, 3_850_000_000)],
  local: {state: 'not_downloaded', progress: null, downloaded_bytes: 0, total_bytes: 2_170_000_000, reason: null, message: null, required_bytes: 2_170_000_000,
    model_id: 'two', model_title: 'T-Decision 2B', model_license: 'Apache-2.0', model_url: 'https://example.org/two', server_build: 'b1', server_license: 'MIT'},
};
const entry = {routeProviderId:null, provider:'openai', active:true, selected:false, visible:true, isDefault:false, defaultReasoning:null, reasoning:['low']};
const openai: Provider = {
  id:'openai', name:'OpenAI', local:false, custom:false, hidden:false, routes:new Map(), models:[{...entry, engine:'codex', id:'gpt-6-luna', displayName:'GPT-6 Luna'}],
};
const {groups, choices} = modelChoices([openai]);
const fallback = {engine:'codex', model:'gpt-6-luna', effort:'low'} as const;

let state: KbDecisions;
let works: boolean;
const originalScroll = Element.prototype.scrollIntoView;
beforeAll(() => {Element.prototype.scrollIntoView = vi.fn();});
afterAll(() => {Element.prototype.scrollIntoView = originalScroll;});
afterEach(() => { cleanup(); vi.resetAllMocks(); });
beforeEach(() => {
  state = structuredClone(base);
  works = true;
  invalidate('decisions');
  invalidate('settings:keys');
  vi.mocked(get).mockImplementation(async path => path === '/kb/decisions' ? structuredClone(state) :
    path === '/kb/settings/keys' ? {providers:[{id:'openrouter', configured:state.openrouter_key, valid:state.openrouter_key}]} :
    {models: [{id:'typesafe/jev-1.13', name:'Jev 1.13', price:0.042, context:32_000}, {id:'nvidia/free', name:'Nemotron', price:0, context:32_000}]});
  vi.mocked(send).mockImplementation(async (method, path, body, query) => {
    if (path === '/kb/decisions/test') {
      return {provider: state.provider, decided: works, answer: 'yes', probability: 0.98, reason: works ? null : 'Codex is not signed in.', elapsed_ms: 320};
    }
    if (method === 'DELETE') {
      state.local_models = state.local_models.map(item => item.id === query?.model ? {...item, downloaded: false} : item);
    } else if (path === '/kb/decisions/local/model') {
      const id = state.local_models.find(item => JSON.stringify(body) === JSON.stringify({model: item.id}))?.id ?? '';
      state.local.model_id = id;
      state.local.state = state.local_models.find(item => item.id === id)?.downloaded ? 'ready' : 'not_downloaded';
    } else {Object.assign(state, body);}
    return structuredClone(state);
  });
});
const sent = () => vi.mocked(send).mock.calls.map(([method, path, body, query]) => [method, path, ...[body, query].filter(Boolean)]);
const show = () => render(<Decisions groups={groups} choices={choices} fallback={fallback}/>);
async function pick(name: string) {
  const button = await screen.findByRole('radio', {name});
  await act(async () => { fireEvent.click(button); });
}

it('does not send a test to a placeholder agent when the old default needs replacing', async () => {
  render(<Decisions groups={groups} choices={choices} fallback={undefined}/>);
  const agent = await screen.findByRole('radio', {name:'Agent'});
  expect(agent.hasAttribute('disabled')).toBe(true);
  fireEvent.click(agent);
  expect(send).not.toHaveBeenCalled();
});

it('starts a subscription with the wiki model, checks it at once and says when it can’t answer', async () => {
  works = false;
  show();
  await pick('Agent');
  expect(await screen.findByText('Codex is not signed in.')).toBeTruthy();
  expect(sent()).toEqual([['PUT', '/kb/decisions/provider', {provider: 'subscription', agent: fallback}], ['POST', '/kb/decisions/test']]);
  works = true;
  fireEvent.click(await screen.findByLabelText('Decision model'));
  await act(async () => { fireEvent.click(screen.getByText('Codex · Default')); });
  expect(await screen.findByText('Works · 0.3 s')).toBeTruthy();
  expect(sent()[2]).toEqual(['PUT', '/kb/decisions/provider', {provider: 'subscription', agent: choices.get(choiceKey('codex'))}]);
});

it('asks before anything goes to OpenRouter, then offers its decision models with their prices', async () => {
  state.openrouter_key = true;
  show();
  await pick('OpenRouter');
  expect(send).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button', {name: 'Allow'}));
  await waitFor(() => expect(sent()[0]).toEqual(['PUT', '/kb/decisions/provider', {provider: 'openrouter_jev', cloud_consent: true}]));
  await waitFor(() => expect(screen.getByLabelText('Decision model').hasAttribute('disabled')).toBe(false));
  fireEvent.click(screen.getByLabelText('Decision model'));
  expect(screen.getByText('$0.042 per 1M tokens')).toBeTruthy();
  fireEvent.click(screen.getByText('Nemotron'));
  await waitFor(() => expect(sent()).toContainEqual(['PUT', '/kb/decisions/provider', {provider: 'openrouter_jev', cloud_model: 'nvidia/free'}]));
});

it('lets the user pick a local model before its download and does not check what isn’t there', async () => {
  show();
  await pick('This computer');
  const dialog = await screen.findByRole('dialog');
  fireEvent.click(within(dialog).getByLabelText('Decision model'));
  expect(screen.getByText('T-Decision 2B summary · 2.17 GB')).toBeTruthy();
  fireEvent.click(screen.getByText('T-Decision 4B'));
  await waitFor(() => expect(sent()).toEqual([['PUT', '/kb/decisions/local/model', {model: 'four'}]]));
  await waitFor(() => expect(screen.getByRole('button', {name: 'Use this computer'}).hasAttribute('disabled')).toBe(false));
  fireEvent.click(screen.getByRole('button', {name: 'Use this computer'}));
  await waitFor(() => expect(sent()).toHaveLength(2));
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  expect(sent()[1]).toEqual(['PUT', '/kb/decisions/provider', {provider: 'local'}]);
  expect(screen.queryByRole('button', {name: 'Check'})).toBeNull();
});

it('names the model beside its download, unless the list of models stands there', async () => {
  const { rerender } = render(<LocalDecisionFiles/>);
  expect(await screen.findByText('T-Decision 2B · Not downloaded · 2.17 GB')).toBeTruthy();
  expect(screen.getByRole('button', {name: 'Download'})).toBeTruthy();
  for (const [change, text] of [
    [{state: 'downloading', progress: 0.34}, 'T-Decision 2B · Downloading 34% · 2.17 GB'],
    [{state: 'failed', progress: null}, 'T-Decision 2B · Failed · 2.17 GB'],
    [{state: 'ready', progress: null}, 'T-Decision 2B · 2.17 GB'],
  ] as const) {
    Object.assign(state.local, change);
    invalidate('decisions');
    rerender(<LocalDecisionFiles/>);
    expect(await screen.findByText(text)).toBeTruthy();
  }
  cleanup();
  Object.assign(state, {provider: 'local'});
  Object.assign(state.local, {state: 'not_downloaded'});
  invalidate('decisions');
  show();
  expect(await screen.findByText('Not downloaded · 2.17 GB')).toBeTruthy();
});

it('removes one downloaded model by name and keeps the other', async () => {
  state.provider = 'local';
  state.local.state = 'ready';
  state.local_models = state.local_models.map(item => ({...item, downloaded: true}));
  render(<LocalDecisionFiles/>);
  fireEvent.click(await screen.findByRole('button', {name: 'Remove'}));
  fireEvent.click(screen.getByRole('button', {name: 'Remove T-Decision 4B'}));
  await waitFor(() => expect(sent()).toEqual([['DELETE', '/kb/decisions/local', {model: 'four'}]]));
  await waitFor(() => expect(screen.queryByRole('button', {name: 'Remove T-Decision 4B'})).toBeNull());
  expect(screen.getByRole('button', {name: 'Remove T-Decision 2B'})).toBeTruthy();
});
