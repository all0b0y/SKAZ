import { act, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { expect, it } from 'vitest';
import type { KbFailure, KbMessage } from '../../api/kb/types.gen';
import { NEW_CHAT_DRAFT } from './attachmentDrafts041/draft';
import { finishAnswer } from '../test/fakeKb';
import { chatWorld } from '../test/fixtures';
import { renderKb } from '../test/renderKb';

const refusal: KbFailure = {
  kind: 'incompatible', code: 'HERMES_FALLBACK_POLICY_UNAVAILABLE', retry_at: null,
  message: 'This version of Hermes can’t exclude disabled providers. Your request wasn’t sent.',
};

const chatA = 'c1';
const chatB = 'c3';
const draftAttachment = {
  key: 'kept-document', name: 'Test lecture', source: 'existing', state: 'ready',
  materialId: 'm-l5', materialReady: true, error: null, inWiki: true,
} as const;

function policyWorld() {
  const world = chatWorld();
  world.hold = true;
  world.agents.default = 'hermes';
  Object.assign(world.agents.agents.find((a) => a.id === 'hermes')!, {
    installed: true, signed_in: true, state: 'ready', reason: null, action: null,
  });
  Object.assign(world.chats.find((c) => c.id === chatA)!, { engine: 'hermes', model: null, effort: null });
  return world;
}

async function chooseCodex(user: ReturnType<typeof userEvent.setup>) {
  const picker = within(await screen.findByRole('menu', { name: 'Agent and model' }));
  const agents = within(picker.getByRole('group', { name: 'Agent' }));
  await user.click(agents.getByRole('button', { name: 'Codex' }));
  const models = within(picker.getByRole('group', { name: 'Model' }));
  expect(await models.findByRole('button', { name: 'GPT-5.6-luna', pressed: true })).toBeVisible();
  await user.keyboard('{Escape}');
}

it.each(['events', 'snapshot'] as const)('keeps only the owning draft on a Hermes refusal read from %s', async (source) => {
  const user = userEvent.setup();
  const { fake, services } = renderKb({ world: policyWorld() });
  const existing = source === 'events';
  const key = existing ? 'c1' : NEW_CHAT_DRAFT;
  if (existing) {
    await user.click(await within(await screen.findByRole('region', { name: 'Chats' }))
      .findByRole('button', { name: /Why is there a logarithm/ }));
  }
  const composer = within(await screen.findByTestId('composer'));
  const editor = composer.getByRole('textbox', { name: 'Message' });
  await user.click(editor);
  await user.keyboard('  Keep this exactly  {Shift>}{Enter}{/Shift}Second line  ');
  const before = editor.innerHTML;
  act(() => services.composer.getState().attachmentDrafts.getState().update(key, () => [draftAttachment]));
  const posts = () => fake.calls.filter((c) => c.method === 'POST' && c.path.endsWith('/messages'));
  const ingests = () => fake.calls.filter((c) => c.method === 'POST' && c.path.endsWith('/ingest'));
  await user.click(composer.getByRole('button', { name: 'Send' }));
  await waitFor(() => expect(posts()).toHaveLength(1));
  const id = posts()[0]!.path.split('/')[3]!;
  const chat = fake.world.chats.find((c) => c.id === id)!;
  const pending = chat.messages.at(-1)!;
  expect(pending).toMatchObject({ state: 'streaming', engine: 'hermes', failure: null });
  await waitFor(() => expect(composer.queryByText('Test lecture')).not.toBeInTheDocument());
  expect(ingests()).toHaveLength(0);

  if (existing) {
    await user.click(within(screen.getByRole('region', { name: 'Chats' })).getByRole('button', { name: /Compare regularisation/ }));
    await user.click(composer.getByRole('textbox', { name: 'Message' }));
    await user.keyboard('Unrelated draft');
  }
  const failed = { ...pending, state: 'failed' as const, failure: refusal };
  await act(async () => {
    chat.messages[chat.messages.length - 1] = failed;
    chat.state = 'idle';
    chat.cursor++;
    if (existing) {
      fake.world.chatEvents[id]!.push({ seq: chat.cursor, type: 'state', message_id: failed.id, message: failed });
    } else {
      // Exercise recovery from the canonical snapshot rather than an event carrying the failure.
      await services.chats.getState().load(id);
    }
  });
  if (existing) {
    await waitFor(() => expect(services.chats.getState().chats[id]?.chat?.messages.at(-1)?.state).toBe('failed'), { timeout: 5000 });
    expect(composer.getByRole('textbox', { name: 'Message' })).toHaveTextContent('Unrelated draft');
    await user.click(within(screen.getByRole('region', { name: 'Chats' })).getByRole('button', { name: /Why is there a logarithm/ }));
  }
  expect(await composer.findByRole('alert', {}, { timeout: 5000 })).toHaveTextContent(refusal.message);
  expect(composer.getByRole('textbox', { name: 'Message' }).innerHTML).toBe(before);
  expect(composer.getByText('Test lecture')).toBeVisible();
  expect(screen.queryByRole('button', { name: 'Resume' })).not.toBeInTheDocument();
  expect(screen.getByTestId('agent-picker')).toHaveAccessibleName(/Hermes/i);
  expect(posts()).toHaveLength(1);
  expect(ingests()).toHaveLength(0);
  expect(fake.calls.filter((c) => c.method === 'PATCH' && c.path === `/kb/chats/${id}`)).toHaveLength(0);

  await user.click(composer.getByRole('button', { name: 'Choose another agent' }));
  await chooseCodex(user);
  await waitFor(() => expect(screen.getByTestId('agent-picker')).toHaveAccessibleName(/GPT-5.6-luna/));
  expect(composer.getByRole('textbox', { name: 'Message' }).innerHTML).toBe(before);
  expect(posts()).toHaveLength(1);
  await user.click(composer.getByRole('button', { name: 'Send' }));
  await waitFor(() => expect(posts()).toHaveLength(2));
  const payload = { text: '  Keep this exactly  \nSecond line  ', mentions: [], quotes: [], attachments: ['m-l5'], context: {} };
  expect(posts()[0]!.body).toMatchObject({ ...payload, expected_target: { engine: 'hermes' } });
  expect(posts()[1]!.body).toMatchObject({ ...payload, expected_target: { engine: 'codex', model: 'gpt-5.6-luna' } });
  const accepted = chat.messages.at(-1)!;
  expect(accepted).toMatchObject({ engine: 'codex' });
  await act(async () => { finishAnswer(fake.world, id); });
  await waitFor(() => expect(composer.getByRole('textbox', { name: 'Message' }).innerHTML).toBe(''));
  expect(posts()).toHaveLength(2);
}, 12_000);

const field = () => within(screen.getByTestId('composer'));
const editor = () => field().getByRole('textbox', { name: 'Message' });

async function openDraft() {
  const user = userEvent.setup();
  const { fake, services } = renderKb({ world: policyWorld() });
  const open = async (label: RegExp) => user.click(await within(await screen.findByRole('region', { name: 'Chats' }))
    .findByRole('button', { name: label }));
  await open(/Why is there a logarithm/);
  await user.click(editor());
  await user.keyboard('First question');
  const original = editor().innerHTML;
  const drafts = services.composer.getState().attachmentDrafts.getState();
  act(() => drafts.update(chatA, () => [draftAttachment]));
  const posts = () => fake.calls.filter(({ method, path }) => method === 'POST' && path.endsWith('/messages'));
  const chat = fake.world.chats.find((c) => c.id === chatA)!;
  const project = (id: string, chatId: string = chatA) =>
    services.chats.getState().chats[chatId]?.chat?.messages.find((m) => m.id === id);
  const send = async () => {
    await user.click(field().getByRole('button', { name: 'Send' }));
    await waitFor(() => expect(posts()).toHaveLength(1));
    const pending = chat.messages.at(-1)!;
    await waitFor(() => expect(project(pending.id)).toMatchObject({ state: 'streaming', engine: 'hermes', failure: null }));
    return pending;
  };
  const update = (message: KbMessage, state: 'done' | 'failed', through: 'events' | 'snapshot') => act(async () => {
    const next: KbMessage = { ...message, state, failure: state === 'failed' ? refusal : null,
      parts: state === 'done' ? [{ type: 'text', text: 'Allowed reply.' }] : [] };
    chat.messages[chat.messages.findIndex((m) => m.id === message.id)] = next;
    chat.cursor++;
    chat.state = chat.messages.some((m) => m.state === 'streaming') ? 'answering' : 'idle';
    if (through === 'events') {
      fake.world.chatEvents[chatA]!.push({ seq: chat.cursor, type: 'state', message_id: next.id, message: next });
    } else {
      await services.chats.getState().load(chatA);
    }
  });
  return { fake, services, user, open, field, editor, original, posts, drafts, chat, project, send, update };
}

function gate() {
  let open: (() => void) | undefined;
  const promise = new Promise<void>((resolve) => { open = resolve; });
  return { promise, release: () => { open?.(); } };
}

it.each([
  ['done', 'old first'], ['failed', 'old first'], ['done', 'outcome first'], ['failed', 'outcome first'],
] as const)('uses only the accepted answer for %s when the delayed GET is %s', async (state, order) => {
  const { fake, services, field, editor, original, project, posts, send, update } = await openDraft();
  const captured = gate();
  const release = gate();
  const request = fake.requestMock.getMockImplementation()!;
  let holdNext = true;
  fake.requestMock.mockImplementation(async (req) => {
    const hold = holdNext && req.method === 'GET' && req.path === `/kb/chats/${chatA}`;
    if (hold) { holdNext = false; }
    const reply = await request(req);
    if (!hold) { return reply; }
    const old = structuredClone(reply);
    captured.release();
    await release.promise;
    return old;
  });
  const started = { loading: Promise.resolve() };
  await act(async () => {
    started.loading = services.chats.getState().load(chatA);
    await captured.promise;
  });
  const deliverOld = () => act(async () => { release.release(); await started.loading; });
  try {
    const pending = await send();
    if (order === 'old first') {
      await deliverOld();
      expect(field().queryByRole('alert')).not.toBeInTheDocument();
      expect(project(pending.id)?.state).toBe('streaming');
      expect(editor()).toBeEmptyDOMElement();
    }
    // Do not send a terminal event. The in-order reconciliation is a newer canonical read.
    await update(pending, state, 'snapshot');
    if (order === 'outcome first') { await deliverOld(); }
    expect(project(pending.id)?.state).toBe(state);
    if (state === 'failed') {
      expect(await field().findByRole('alert')).toHaveTextContent(refusal.message);
      expect(field().getByRole('button', { name: 'Choose another agent' })).toBeEnabled();
      expect(editor().innerHTML).toBe(original);
      expect(field().getByText('Test lecture')).toBeVisible();
    } else {
      await waitFor(() => expect(field().queryByText('Test lecture')).not.toBeInTheDocument());
      expect(field().queryByRole('alert')).not.toBeInTheDocument();
      expect(editor()).toBeEmptyDOMElement();
    }
    expect(posts()).toHaveLength(1);
  } finally {
    await deliverOld();
  }
}, 12_000);

it.each(['done', 'failed'] as const)('accepts NEXT during streaming and handles late %s only in the owning tab', async (state) => {
  const { user, editor, field, open, send, update, chat, posts, project, drafts } = await openDraft();
  const later = { ...draftAttachment, key: 'next-document', name: 'Next reference', materialId: 'm1' };
  const pending = await send();
  const old = chat.messages.find((m) => m.id === 'c1-a1')!;
  await update(old, 'failed', 'events');
  await waitFor(() => expect(project(old.id)?.state).toBe('failed'), { timeout: 5000 });
  expect(project(pending.id)?.state).toBe('streaming');
  expect(field().queryByRole('alert')).not.toBeInTheDocument();

  await user.click(editor());
  await user.keyboard('NEXT{Enter}');
  expect(editor()).toHaveTextContent('NEXT');
  expect(editor()).not.toHaveAttribute('aria-readonly', 'true');
  expect(posts()).toHaveLength(1);
  expect(field().queryByText('Test lecture')).not.toBeInTheDocument();
  act(() => drafts.update(chatA, (items) => [...items, later]));
  expect(field().getByText('Next reference')).toBeVisible();

  await open(/Compare regularisation/);
  await user.click(editor());
  await user.keyboard('Only in B');
  await update(pending, state, 'events');
  await waitFor(() => expect(project(pending.id)?.state).toBe(state), { timeout: 5000 });
  expect(editor()).toHaveTextContent('Only in B');
  expect(field().queryByRole('alert')).not.toBeInTheDocument();
  expect(posts()).toHaveLength(1);
  await open(/Why is there a logarithm/);

  expect(field().getByText('Next reference')).toBeVisible();
  if (state === 'failed') {
    expect(await field().findByRole('alert')).toHaveTextContent(refusal.message);
    expect(field().getByText('Test lecture')).toBeVisible();
    expect(editor()).toHaveTextContent(/First question\s*NEXT/);
    await user.click(field().getByRole('button', { name: 'Choose another agent' }));
    await chooseCodex(user);
    await waitFor(() => expect(screen.getByTestId('agent-picker')).toHaveAccessibleName(/GPT-5.6-luna/));
    expect(posts()).toHaveLength(1);
    await user.click(field().getByRole('button', { name: 'Send' }));
    await waitFor(() => expect(posts()).toHaveLength(2));
    expect(posts().map(({ path }) => path)).toEqual([`/kb/chats/${chatA}/messages`, `/kb/chats/${chatA}/messages`]);
    expect(posts()[0]?.body).toMatchObject({ text: 'First question', attachments: ['m-l5'] });
    expect(posts()[1]?.body).toMatchObject({ text: 'First question\nNEXT', attachments: ['m-l5', 'm1'], expected_target: { engine: 'codex' } });
  } else {
    expect(editor().innerHTML).toBe('NEXT');
    expect(field().queryByText('Test lecture')).not.toBeInTheDocument();
    expect(field().queryByRole('alert')).not.toBeInTheDocument();
    expect(posts()).toHaveLength(1);
  }
  await open(/Compare regularisation/);
  expect(editor()).toHaveTextContent('Only in B');
  expect(drafts.getDraft(chatB).attachments).toEqual([]);
}, 12_000);
