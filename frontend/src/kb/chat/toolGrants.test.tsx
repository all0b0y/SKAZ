import { act, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { expect, it, vi } from 'vitest';
import type { BbChatRequest, BbChatResponse } from '../../api/bbChat';
import type { BbCapabilityRequest, BbCapabilityResponse, BbResolvedApproval } from '../../api/bbCapabilities';
import { chatWorld } from '../test/fixtures';
import { renderKb } from '../test/renderKb';

async function openChat(failure?: 'clear' | 'grant') {
  const world = chatWorld();
  const chat = world.chats.find(row => row.id === 'c1')!;
  const user = userEvent.setup();
  const bbChat = async (request: BbChatRequest): Promise<BbChatResponse> => {
    if (request.op === 'list') { return { kind:'list', chats:[chat], boundChatIds:[chat.id] }; }
    if (request.op === 'queue') { return { kind:'queue', items:[] }; }
    return { kind:'snapshot', source:'bb', archived:false, older:null, chat };
  };
  const part: BbResolvedApproval['part'] = {
    kind:'approval', subject:'tool_use', id:'read', messageId:null, itemId:null,
    detail:'Search', reason:null, decisions:['allow_once','allow_chat','deny'],
  };
  let granted = false;
  let cleared = false;
  const bbCapability = vi.fn(async (request: BbCapabilityRequest): Promise<BbCapabilityResponse> => {
    if (request.op === 'interactions.list') {
      return granted ? { kind:'interactions', interactions:[], resolved:[{part:{...part, decisions:[]},decision:failure === 'grant' ? 'allow_once' : 'allow_chat'}] }
        : { kind:'interactions', interactions:[part] };
    }
    if (request.op === 'interactions.resolve') {
      granted = request.decision === 'allow_chat';
      return {kind:failure === 'grant' ? 'toolGrantFailed' : 'ok'};
    }
    if (request.op === 'toolGrants.list') {
      return {kind:'toolGrants', nativeCount:granted && !cleared ? 1 : 0, productCount:cleared ? 0 : 2};
    }
    if (request.op === 'toolGrants.clear') {
      if (failure === 'clear') {throw new Error('private error');}
      cleared = true;
      return {kind:'ok'};
    }
    return {kind:'product', interactions:[]};
  });
  const {services:{chats}} = renderKb({world,bridge:{bbChat,bbCapability}});
  await act(async () => {chats.getState().open('c1');});
  return {user, bbCapability, async permissions() {
    const main = await screen.findByRole('region',{name:'Chat'});
    await user.click(await within(main).findByRole('button',{name:/More for/}));
    await user.click(await screen.findByRole('menuitem',{name:'Tool permissions'}));
    return within(await screen.findByRole('dialog',{name:'Tool permissions'}));
  }};
}

it('records the chat decision, lists both kinds of grants and resets just this chat without rewriting its history',async()=>{
  const {user,bbCapability,permissions} = await openChat();
  await user.click(await screen.findByRole('button',{name:'Always allow in this chat'}));
  expect(bbCapability).toHaveBeenCalledWith({op:'interactions.resolve',chatId:'c1',interactionId:'read',decision:'allow_chat'});
  expect(await screen.findByText('Allowed in this chat')).toBeVisible();
  const panel = await permissions();
  expect(await panel.findByText('Agent · 1')).toBeVisible();
  expect(panel.getByText('SKAZ · 2')).toBeVisible();
  expect(bbCapability).not.toHaveBeenCalledWith(expect.objectContaining({op:'toolGrants.clear'}));
  await user.click(panel.getByRole('button',{name:'Reset permissions'}));
  expect(await panel.findByText('No saved tool permissions in this chat.')).toBeVisible();
  expect(panel.queryByRole('button',{name:'Reset permissions'})).toBeNull();
  expect(bbCapability.mock.calls.flatMap(([r])=>r.op==='toolGrants.clear'?[r]:[])).toEqual([{op:'toolGrants.clear',chatId:'c1'}]);
  await user.click(panel.getByRole('button',{name:'Done'}));
  await waitFor(()=>expect(screen.queryByRole('dialog',{name:'Tool permissions'})).toBeNull());
  expect(screen.getByText('Allowed in this chat')).toBeVisible();
});

it('rechecks the current chat after a reset failure and never displays internal error text',async()=>{
  const {user,permissions}=await openChat('clear');
  const panel=await permissions();
  await user.click(await panel.findByRole('button',{name:'Reset permissions'}));
  expect(await panel.findByRole('alert')).not.toHaveTextContent('private error');
  await user.click(panel.getByRole('button',{name:'Reload'}));
  expect(await panel.findByText('SKAZ · 2')).toBeVisible();
});

it('reports one-time access if the agent accepted but SKAZ could not store the grant', async () => {
  const {user,bbCapability} = await openChat('grant');
  await user.click(await screen.findByRole('button',{name:'Always allow in this chat'}));
  expect(await screen.findByText('Allowed once')).toBeVisible();
  expect(await screen.findByText('Allowed once. SKAZ could not save this permission for future requests.')).toBeVisible();
  await waitFor(()=>expect(screen.queryByRole('button',{name:'Always allow in this chat'})).toBeNull());
  expect(screen.queryByText('Allowed in this chat')).toBeNull();
  expect(bbCapability.mock.calls.filter(([r])=>r.op==='interactions.resolve')).toHaveLength(1);
});

it('shows the native grant in Russian in the chat and in its history', async () => {
  const previous = document.documentElement.lang;
  document.documentElement.lang = 'ru-RU';
  try {
    const {user} = await openChat();
    const grant = await screen.findByRole('button',{name:'Разрешить всегда в этом чате'});
    await waitFor(()=>expect(grant).toBeVisible());
    await user.click(grant);
    expect(await screen.findByText('Разрешено в этом чате')).toBeVisible();
  } finally {document.documentElement.lang = previous;}
});
