import { act, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { expect, it, vi } from 'vitest';
import type { BbChatRequest, BbChatResponse } from '../../api/bbChat';
import type { BbCapabilityRequest, BbCapabilityResponse } from '../../api/bbCapabilities';
import { chatWorld } from '../test/fixtures';
import { renderKb } from '../test/renderKb';

it('[feature:chat.skills] [feature:chat.send] filters tools, toggles a managed skill, reads it and inserts its command in the draft', async () => {
  const world = chatWorld();
  const chat = world.chats.find((row) => row.id === 'c1')!;
  const user = userEvent.setup();
  const bbChat = async (request: BbChatRequest): Promise<BbChatResponse> => {
    if (request.op === 'list') { return { kind: 'list', chats: [chat], boundChatIds: [chat.id] }; }
    if (request.op === 'queue') { return { kind: 'queue', items: [] }; }
    return { kind: 'snapshot', source: 'bb', archived: false, older: null, chat };
  };
  let enabled = false;
  const bbCapability = vi.fn(async (request: BbCapabilityRequest): Promise<BbCapabilityResponse> => {
    if (request.op === 'skills.list') {
      return { kind: 'skills', skills: [
        { id: 'own', name: 'Humanizer', providers: [], scope: 'plugin', enabled,
          command: enabled ? '/humanizer' : null, description: 'Check style' },
        { id: 'extra', name: 'Review', providers: [], scope: 'provider-user', enabled: null,
          command: '/review', description: 'Read changes' },
      ] };
    }
    if (request.op === 'skills.get') { return { kind: 'skill', content: 'Read every sentence.' }; }
    if (request.op === 'skills.setEnabled') { enabled = request.enabled; return { kind: 'ok' }; }
    if (request.op === 'interactions.list') { return { kind: 'interactions', interactions: [] }; }
    return { kind: 'product', interactions: [] };
  });
  const { services: { chats } } = renderKb({ world, bridge: { bbChat, bbCapability } });
  act(() => { chats.getState().open('c1'); });
  await screen.findByRole('article', { name: 'Answer' });
  await user.click(await screen.findByRole('button', { name: 'Tools' }));
  const panel = within(await screen.findByRole('dialog', { name: 'Tools' }));
  expect(await panel.findByRole('switch', { name: 'Review' })).toBeDisabled();
  await user.type(panel.getByRole('textbox', { name: 'Find a tool' }), 'style');
  expect(panel.queryByRole('switch', { name: 'Review' })).toBeNull();
  await user.click(panel.getByRole('switch', { name: 'Humanizer' }));
  expect(bbCapability).toHaveBeenCalledWith({ op: 'skills.setEnabled', chatId: chat.id, skillId: 'own', enabled: true });
  await waitFor(() => expect(panel.getByRole('switch', { name: 'Humanizer' })).toBeChecked());
  await user.click(panel.getByRole('option', { name: /Humanizer/ }));
  expect(await screen.findByText('Read every sentence.')).toBeVisible();
  expect(bbCapability).toHaveBeenCalledWith({ op: 'skills.get', chatId: chat.id, skillId: 'own' });
  await user.click(screen.getByRole('button', { name: 'Back to tools' }));
  await user.click(panel.getByRole('option', { name: /Humanizer/ }));
  await user.click(screen.getByRole('button', { name: 'Use /humanizer' }));
  const editor = screen.getByRole('textbox', { name: 'Message' });
  expect(editor).toHaveTextContent('/humanizer');
  await user.clear(editor);
  await user.type(editor, '/rev');
  const options = within(await screen.findByRole('listbox', { name: 'Skill commands' }));
  expect(await options.findByRole('option', { name: /Review/ })).toBeVisible();
  await user.keyboard('{Enter}');
  expect(editor).toHaveTextContent('/review');
  expect(screen.queryByRole('listbox', { name: 'Skill commands' })).toBeNull();
});
