import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterAll, afterEach, beforeAll, expect, it, vi } from 'vitest';
import { get, publishData, send } from '../core';
import { RedrawPicker } from './RedrawPicker';
import type { Provider } from './providers';

vi.mock('../core', () => ({
  get:vi.fn(), send:vi.fn(), report:vi.fn(), publishData:vi.fn(),
  Popover:({children}:{children:ReactNode}) => <div>{children}</div>,
}));
vi.mock('./providers', () => ({
  engineNames:['codex','opencode','hermes'],
  names:{codex:'Codex', opencode:'OpenCode', hermes:'Hermes'},
}));

const entry = {
  active:true, visible:true, selected:true, isDefault:false, routeProviderId:'openai',
  provider:'openai', defaultReasoning:null, reasoning:['default','high','max'],
};
const providers: Array<Provider> = [{
  id:'openai', name:'OpenAI', local:false, custom:false, hidden:false, routes:new Map(),
  models:[
    {...entry, engine:'opencode', id:'openai/photo', displayName:'Photo'},
    {...entry, engine:'opencode', id:'openai/plain', displayName:'Text only'},
    {...entry, engine:'codex', id:'other', displayName:'Other'},
  ],
}];

const originalScroll = Element.prototype.scrollIntoView;
beforeAll(() => {Element.prototype.scrollIntoView = vi.fn();});
afterAll(() => {Element.prototype.scrollIntoView = originalScroll;});
afterEach(() => { cleanup(); vi.resetAllMocks(); });

it('checks only the manually selected agent, limits choices and saves default as no override', async () => {
  vi.mocked(get).mockResolvedValue({'openai/photo':['high']});
  const saved = {choice:{engine:'opencode',model:'openai/photo',effort:null},reason:null};
  vi.mocked(send).mockResolvedValue(saved);
  render(<RedrawPicker providers={providers} settings={{choice:null,reason:null}}/>);
  expect(get).not.toHaveBeenCalled();
  fireEvent.click(screen.getByLabelText('Redraw agent'));
  fireEvent.click(screen.getByText('OpenCode'));
  const models = await screen.findByLabelText('Redraw model');
  await waitFor(() => expect(models.hasAttribute('disabled')).toBe(false));
  expect(get).toHaveBeenCalledExactlyOnceWith('/kb/settings/redraw/models/opencode');
  fireEvent.click(models);
  expect(screen.queryByText(/Text only|Other|Photo · max/)).toBeNull();
  expect(screen.getByText('Photo · high')).toBeTruthy();
  fireEvent.click(screen.getByText('Photo · default'));
  await waitFor(() => expect(publishData).toHaveBeenCalledExactlyOnceWith('settings:redraw',saved));
  expect(send).toHaveBeenCalledExactlyOnceWith('PUT','/kb/settings/redraw',saved.choice);
});

it('leaves the prior selection intact when the chosen adapter has no visual transport', async () => {
  vi.mocked(get).mockResolvedValue({});
  render(<RedrawPicker providers={providers} settings={{choice:{engine:'codex',model:'other'},reason:null}}/>);
  expect(get).not.toHaveBeenCalled();
  fireEvent.click(screen.getByLabelText('Redraw agent'));
  fireEvent.click(screen.getByText('OpenCode'));
  expect(await screen.findByText(/No visible models/)).toBeTruthy();
  expect(screen.getByLabelText('Redraw model').hasAttribute('disabled')).toBe(true);
  expect(send).not.toHaveBeenCalled();
  expect(publishData).not.toHaveBeenCalled();
});
