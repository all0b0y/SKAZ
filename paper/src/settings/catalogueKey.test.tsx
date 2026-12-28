import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { get, invalidate, RequestError, send } from '../core';
import type { KbScienceSettings } from '../types';
import { CatalogueKey } from './options';

vi.hoisted(() => {vi.stubGlobal('matchMedia', () => ({matches:false,addEventListener() {},removeEventListener() {}}))});
vi.mock('../core', async () => ({...await vi.importActual<object>('../core'), get:vi.fn(), send:vi.fn()}));

const known = 'invented-key';
let state: KbScienceSettings;
beforeEach(() => {
  state = {enabled:true, consent_at:null, openalex_key_configured:false, openalex_key_works:null, full_text_hint_dismissed:false};
  invalidate('settings:science');
  vi.mocked(get).mockImplementation(() => Promise.resolve(structuredClone(state)));
  vi.mocked(send).mockImplementation((_method, _path, body) => {
    const key = body && typeof body === 'object' && 'key' in body ? body.key : undefined;
    if (key && key !== known) {return Promise.reject(new RequestError('invalid_request', 422));}
    state = {...state, openalex_key_configured:!!key, openalex_key_works:key ? true : null};
    return Promise.resolve(structuredClone(state));
  });
});
afterEach(() => { cleanup(); vi.resetAllMocks(); });

const type = async (key: string) => {
  const input = await screen.findByLabelText<HTMLInputElement>('OpenAlex key');
  fireEvent.input(input, {target:{value:key}});
  await act(async()=>{fireEvent.click(screen.getByText('Check'));});
  return input;
};

it('refuses a key OpenAlex does not know, and keeps nothing of it on the screen', async () => {
  const view = render(<CatalogueKey/>);
  expect((await screen.findByText('Get a free key')).getAttribute('href')).toBe('https://openalex.org/settings/api-key');
  const input = await type('mistyped-key');
  expect((await screen.findByRole('alert')).textContent).toBe('OpenAlex does not know this key. It was not saved.');
  expect(view.container.innerHTML).not.toContain('mistyped-key');
  expect(input.value).toBe('');
});

it('saves a key that works and takes it away again', async () => {
  render(<CatalogueKey/>);
  await type(known);
  expect(await screen.findByText('Works')).toBeTruthy();
  expect(send).toHaveBeenLastCalledWith('PUT', '/kb/settings/science/openalex-key', {key:known});
  expect(screen.queryByText('Get a free key')).toBeNull();
  await act(async()=>{fireEvent.click(screen.getByText('Remove'));});
  await waitFor(() => expect(screen.getByLabelText('OpenAlex key')).toBeTruthy());
  expect(send).toHaveBeenLastCalledWith('PUT', '/kb/settings/science/openalex-key', {key:''});
});

it('distinguishes an offline save from a successful check',async()=>{
  state={...state,openalex_key_configured:true,openalex_key_works:null};
  render(<CatalogueKey/>);
  expect(await screen.findByText('Saved · not verified')).toBeTruthy();
  expect(screen.queryByText('Works')).toBeNull();
});

it('preserves the confirmed key when OpenAlex cannot verify a replacement',async()=>{
  state={...state,openalex_key_configured:true,openalex_key_works:true};
  vi.mocked(send).mockRejectedValueOnce(new RequestError('unavailable',502));
  render(<CatalogueKey/>);
  fireEvent.click(await screen.findByText('Change'));
  const input=await type('candidate');
  expect((await screen.findByRole('alert')).textContent).toContain('Your previous key is unchanged.');
  expect(input.value).toBe('');
  fireEvent.click(screen.getByRole('button',{name:'Cancel'}));
  expect(screen.getByText('Works')).toBeTruthy();
  expect(send).toHaveBeenCalledTimes(1);
});
