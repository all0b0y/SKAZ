import { act, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeAll, expect, it, vi } from 'vitest';
import type { KbMessagePart } from '../../api/kb/types.gen';
import { chatWorld } from '../test/fixtures';
import { renderKb } from '../test/renderKb';

const diagram: KbMessagePart = { type: 'text', text: 'Looking at 2024–2026\n\n```mermaid\nflowchart LR\n  A[Loss] --> \n```' };
const block: KbMessagePart = { type: 'answer_block', id: 'broken-table', state: 'broken', block: null,
  raw: 'private block', error: 'Invalid table', sources: [], hidden: 0, beside: false, link: null, markdown: null };

beforeAll(() => { vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null); });

async function openAnswer(clientManaged = false) {
  const world = chatWorld();
  const source = world.chats.find((row) => row.id === 'c1')!;
  source.client_managed = clientManaged;
  source.profile_mode = clientManaged ? 'skaz' : 'personal';
  source.messages.find((row) => row.role === 'assistant')!.parts = [diagram, block];
  const user = userEvent.setup();
  const result = renderKb({ world });
  await user.click(await within(screen.getByRole('region', { name: 'Chats' })).findByRole('button', { name: /Why is there a logarithm/ }));
  const article = await screen.findByRole('article', { name: 'Answer' });
  await within(article).findByRole('group', { name: 'Block that couldn’t be drawn' });
  await within(article).findByText(/Couldn’t draw this diagram:/);
  return { ...result, user, article, source };
}

it.each(['diagram', 'block'] as const)('a delayed %s repair never follows the user into a different chat or draft', async (kind) => {
  const { user, services, fake, article } = await openAnswer();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const original = services.settings.getState().loadWiki;
  let read: Promise<void> | undefined;
  const loadWiki = vi.fn(() => { read = gate.then(original); return read; });
  act(() => services.settings.setState((s) => ({ wiki: { ...s.wiki, value: null }, loadWiki })));
  const group = kind === 'diagram' ? within(article).getByRole('figure', { name: 'Diagram' })
    : within(article).getByRole('group', { name: 'Block that couldn’t be drawn' });
  await user.click(within(group).getByRole('button', { name: 'Ask the agent to fix' }));
  await waitFor(() => expect(loadWiki).toHaveBeenCalled());
  act(() => services.chats.getState().open(kind === 'block' ? null : 'c2'));
  await act(async () => { release(); await read; });
  expect(fake.calls.filter((c) => c.method === 'POST' && (c.path.endsWith('/messages') || c.path === '/kb/chats'))).toEqual([]);
});

it('an external client’s answer can be read but does not offer a desktop turn', async () => {
  const { article, fake } = await openAnswer(true);
  expect(within(article).queryByRole('button', { name: 'Ask the agent to fix' })).toBeNull();
  expect(within(article).getByText('Looking at 2024–2026')).toBeVisible();
  expect(within(article).queryByRole('button', { name: /Change the time window/ })).toBeNull();
  expect(fake.calls.some((c) => c.method === 'POST' && c.path.endsWith('/messages'))).toBe(false);
});

it.each(['diagram', 'block', 'window'] as const)('the %s action uses the personal answer’s connection, not a global default', async (kind) => {
  const { user, article, fake, source } = await openAnswer();
  if (kind === 'window') {
    await user.click(within(article).getByRole('button', { name: /Change the time window/ }));
    await user.click(await screen.findByRole('menuitem', { name: 'Any time' }));
  } else {
    const area = kind === 'diagram' ? within(article).getByRole('figure', { name: 'Diagram' })
      : within(article).getByRole('group', { name: 'Block that couldn’t be drawn' });
    await user.click(within(area).getByRole('button', { name: 'Ask the agent to fix' }));
  }
  const sends = () => fake.calls.filter((c) => c.method === 'POST' && c.path.endsWith('/messages'));
  await waitFor(() => expect(sends()).toHaveLength(1));
  expect(sends()[0]).toMatchObject({ path: '/kb/chats/c1/messages', body: { expected_target: {
    engine: source.engine, model: source.model, effort: source.effort, profile_mode: 'personal',
  } } });
  expect(fake.calls.some((c) => c.path.endsWith('/last-choice') || (c.path === '/kb/chats' && c.method === 'POST'))).toBe(false);
});
