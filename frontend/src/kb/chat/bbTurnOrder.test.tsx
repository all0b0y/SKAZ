import { act, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import type { BbChatRequest, BbChatResponse } from '../../api/bbChat';
import type { BbCapabilityRequest, BbCapabilityResponse, BbNativeInteraction } from '../../api/bbCapabilities';
import type { KbChat, KbMessage } from '../../api/kb/types.gen';
import { createLiveAssistantText } from '../../../../electron/bb/chatLiveText';
import type { KbBridge } from '../state/context';
import { chatWorld } from '../test/fixtures';
import { renderKb } from '../test/renderKb';

it('keeps ordered text and tool chips in one answer and moves the sole native approval to its exact chip', async () => {
  const world = chatWorld();
  const known = world.chats.find(({ id }) => id === 'c1');
  const question = known?.messages.find(({ role }) => role === 'user');
  const baseline = known?.messages.find(({ role }) => role === 'assistant');
  if (!known || !question || !baseline) { throw new Error('Missing reply fixture'); }
  const answer: KbMessage = {
    ...baseline, id: 'bb-turn:turn-parent', engine: 'codex', state: 'streaming',
    parts: [
      { type: 'text', text: 'First explanation' },
      { type: 'tool', name: 'tool-call', label: 'Read source fragment', call_id: 'fragment', status: 'done' },
      { type: 'text', text: 'Second explanation' },
      { type: 'tool', name: 'file-change', label: 'Prepare note', call_id: 'note', status: 'running' },
      { type: 'tool', name: 'file-change', label: 'Same edit, second file', call_id: 'note', status: 'running' },
    ],
  };
  let chat: KbChat = { ...known, engine: 'codex', id: 'native-order', title: 'Native order',
    cursor: 1, state: 'answering', messages: [question] };
  const approval: BbNativeInteraction = { kind: 'approval', id: 'native-approval', subject: 'file_change',
    detail: 'a disposable note', reason: null, decisions: ['deny'], messageId: answer.id, itemId: 'note' };
  let pending = true;
  const bbCapability = vi.fn(async (request: BbCapabilityRequest): Promise<BbCapabilityResponse> => {
    if (request.op === 'interactions.list') { return { kind: 'interactions', interactions: pending ? [approval] : [] }; }
    if (request.op === 'product.list') { return { kind: 'product', interactions: [] }; }
    if (request.op !== 'interactions.resolve') { throw new Error('Unexpected capability'); }
    pending = false;
    return { kind: 'ok' };
  });
  const bbChat = async (request: BbChatRequest): Promise<BbChatResponse> => {
    if (request.op === 'list') { return { kind: 'list', chats: [chat], boundChatIds: [chat.id] }; }
    if (request.op !== 'snapshot') { throw new Error('Unexpected chat request'); }
    return { kind: 'snapshot', source: 'bb', archived: false, older: null, chat };
  };
  const { services } = renderKb({ world, bridge: { bbChat, bbCapability } });
  await act(async () => { services.chats.getState().open(chat.id); });
  const footer = await screen.findByRole('region', { name: 'Agent controls' });
  const approvalName = { name: 'Change file' };
  expect(await within(footer).findByRole('article', approvalName)).toBeVisible();

  chat = { ...chat, cursor: 2, messages: [question, { ...answer, parts: answer.parts.slice(0, 3) }] };
  await act(async () => { await services.chats.getState().load(chat.id); });
  const conversation = screen.getByRole('log', { name: 'Conversation' });
  const article = within(conversation).getByRole('article', { name: 'Answer' });
  expect(within(article).getByRole('article', approvalName)).toBeVisible();
  expect(within(footer).queryByRole('article', approvalName)).toBeNull();

  chat = { ...chat, cursor: 3, messages: [question, answer] };
  await act(async () => { await services.chats.getState().load(chat.id); });
  expect(article).toHaveAttribute('data-message-id', answer.id);
  expect(article.querySelectorAll('[data-bb-tool-call]')).toHaveLength(2);
  const labels = ['First explanation', 'Read source fragment', 'Second explanation', 'Prepare note'];
  const rows = labels.map((label) => within(article).getByText(label));
  for (const [i, node] of rows.entries()) {
    const next = rows[i + 1];
    if (next) { expect(node.compareDocumentPosition(next) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy(); }
  }
  const request = within(article).getByRole('article', approvalName);
  expect(article.querySelector('[data-bb-tool-call="note"]')?.nextElementSibling).toBe(request);
  expect(within(footer).queryByRole('article', approvalName)).toBeNull();
  fireEvent.click(within(request).getByRole('button', { name: 'Deny' }));
  await waitFor(() => expect(screen.queryByRole('article', approvalName)).toBeNull());
  expect(bbCapability).toHaveBeenCalledWith({ op: 'interactions.resolve', chatId: chat.id,
    interactionId: approval.id, decision: 'deny' });
});

it('renders two separate native prose updates in one active bubble before its settled snapshot', async () => {
  const world = chatWorld();
  const known = world.chats.find(({ id }) => id === 'c1');
  const question = known?.messages.find(({ role }) => role === 'user');
  if (!known || !question) { throw new Error('Missing turn fixture'); }
  let chat: KbChat = { ...known, id: 'live-prose', engine: 'opencode', title: 'Live prose',
    state: 'answering', cursor: 7, messages: [question] };
  let changed: Parameters<NonNullable<KbBridge['onBbChanged']>>[0] | undefined;
  const bbChat = async (request: BbChatRequest): Promise<BbChatResponse> => {
    if (request.op === 'list') { return { kind: 'list', chats: [chat], boundChatIds: [chat.id] }; }
    if (request.op !== 'snapshot') { throw new Error('Unexpected chat request'); }
    return { kind: 'snapshot', source: 'bb', archived: false, older: null, chat };
  };
  const { services } = renderKb({ world, bridge: { bbChat, onBbChanged(receive) { changed = receive; return () => {}; } } });
  await act(async () => { services.chats.getState().open(chat.id); });
  const region = screen.getByRole('log', { name: 'Conversation' });
  const raw = createLiveAssistantText('thread-test');
  const handle = (type: string, seq: number, data: unknown = {}) => raw.accept({ threadId: 'thread-test',
    scope: { kind: 'turn', turnId: 'foreground-turn' }, type, seq, data, createdAt: 18_000 + seq });
  handle('turn/started', 6);
  handle('item/started', 7, { item: { type: 'agentMessage', id: 'prose' } });
  handle('item/agentMessage/delta', 8, { itemId: 'prose', delta: 'First native words' });
  act(() => { changed?.(chat.id, raw.snapshot()); });
  const answer = within(region).getByRole('article', { name: 'Answer' });
  expect(answer).toHaveTextContent('First native words');
  expect(answer).toHaveAttribute('data-state', 'streaming');
  // A trailing line is absent from the SDK timeline until the item settles.
  await act(async () => { await services.chats.getState().load(chat.id); });
  expect(within(region).getByRole('article', { name: 'Answer' })).toBe(answer);
  expect(answer).toHaveTextContent('First native words');
  await new Promise<void>((resolve) => { setTimeout(resolve, 130); });
  handle('item/agentMessage/delta', 9, { itemId: 'prose', delta: ' then their continuation' });
  act(() => { changed?.(chat.id, raw.snapshot()); });
  expect(answer).toHaveTextContent('First native words then their continuation');
  expect(answer).toHaveAttribute('data-state', 'streaming');

  chat = { ...chat, state: 'idle', cursor: 11, messages: [question, {
    ...question, id: 'bb-turn:foreground-turn', seq: 8, role: 'assistant', state: 'done', input: null,
    parts: [{ type: 'text', text: 'First native words then their continuation' }],
  }] };
  act(() => { changed?.(chat.id); });
  await waitFor(() => expect(answer).toHaveAttribute('data-state', 'done'));
  act(() => { changed?.(chat.id, raw.snapshot()); });
  expect(within(region).getByRole('article', { name: 'Answer' })).toBe(answer);
  expect(answer).toHaveTextContent('First native words then their continuation');
});
