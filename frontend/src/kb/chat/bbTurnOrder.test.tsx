import { act, cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import type { BbChatRequest, BbChatResponse } from '../../api/bbChat';
import type { BbCapabilityRequest, BbCapabilityResponse, BbNativeInteraction, BbProductInteraction } from '../../api/bbCapabilities';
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
  const approvalName = { name: 'Change a file?' };
  const loose = await screen.findByRole('group', approvalName);
  expect(loose).toHaveClass('perm', 'perm--act');
  expect(loose).toHaveTextContent('· asked between answers');
  expect(loose.closest('[role="log"]')).toHaveAccessibleName('Conversation');
  expect(screen.queryByRole('region', { name: 'Agent controls' })).toBeNull();

  chat = { ...chat, cursor: 2, messages: [question, { ...answer, parts: answer.parts.slice(0, 3) }] };
  await act(async () => { await services.chats.getState().load(chat.id); });
  const conversation = screen.getByRole('log', { name: 'Conversation' });
  const article = within(conversation).getByRole('article', { name: 'Answer' });
  expect(within(article).getByRole('group', approvalName)).not.toHaveTextContent('asked between answers');
  expect(screen.getAllByRole('group', approvalName)).toHaveLength(1);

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
  const request = within(article).getByRole('group', approvalName);
  expect(article.querySelector('[data-bb-tool-call="note"]')?.nextElementSibling).toBe(request);
  expect(screen.getAllByRole('group', approvalName)).toHaveLength(1);
  expect(within(request).getByRole('group', { name: 'Decision' })).toHaveClass('perm__acts');
  expect(within(request).getByRole('button', { name: 'Deny' })).toHaveAttribute('aria-keyshortcuts', 'N');
  fireEvent.keyDown(request, { key: 'Enter' });
  expect(pending).toBe(true);
  fireEvent.keyDown(request, { key: 'n' });
  await waitFor(() => expect(screen.queryByRole('group', approvalName)).toBeNull());
  const tag = await within(article).findByText('Denied');
  expect(tag).toHaveClass('call__tag');
  expect(tag.closest('[data-bb-tool-call]')).toHaveAttribute('data-bb-tool-call', 'note');
  expect(bbCapability).toHaveBeenCalledWith({ op: 'interactions.resolve', chatId: chat.id,
    interactionId: approval.id, decision: 'deny' });
});

it('uses the Paper search approval as soon as a native turn starts and while its answer catches up', async () => {
  const world = chatWorld();
  const known = world.chats.find(({ id }) => id === 'c1');
  const question = known?.messages.find(({ role }) => role === 'user');
  const baseline = known?.messages.find(({ role }) => role === 'assistant');
  if (!known || !question || !baseline) { throw new Error('Missing reply fixture'); }
  const answer: KbMessage = { ...baseline, id: 'bb-turn:research', engine: 'codex', state: 'streaming', parts: [] };
  let chat: KbChat = { ...known, id: 'native-research', engine: 'codex', state: 'answering', cursor: 1, messages: [question] };
  const query = '[api.openalex.org] spaced practice';
  let approval: BbProductInteraction & { kind: 'web_search' } = {
    id: 'search-approval', kind: 'web_search', title: 'Search a research index', detail: `Send directly to the index ${query}`,
    status: 'pending', effect: null, decisions: ['allow', 'allow_chat', 'deny'], undoable: false,
    webSearch: { query, engine: 'codex', science: true },
  };
  const bbCapability = vi.fn(async (request: BbCapabilityRequest): Promise<BbCapabilityResponse> => {
    if (request.op === 'interactions.list') { return { kind: 'interactions', interactions: [] }; }
    if (request.op === 'product.list') { return { kind: 'product', interactions: [approval] }; }
    if (request.op !== 'product.decide') { throw new Error('Unexpected capability'); }
    approval = { ...approval, status: 'allowed', effect: 'pending', decisions: [] };
    return { kind: 'ok' };
  });
  const bbChat = async (request: BbChatRequest): Promise<BbChatResponse> => {
    if (request.op === 'list') { return { kind: 'list', chats: [chat], boundChatIds: [chat.id] }; }
    if (request.op !== 'snapshot') { throw new Error('Unexpected chat request'); }
    return { kind: 'snapshot', source: 'bb', archived: false, older: null, chat };
  };
  const { services } = renderKb({ world, bridge: { bbChat, bbCapability } });
  await act(async () => { services.chats.getState().open(chat.id); });
  const label = { name: 'Codex wants to search a research index' };
  const fallback = await screen.findByRole('region', label);
  expect(fallback.closest('[role="log"]')).toHaveAccessibleName('Conversation');
  expect(within(fallback).getByLabelText('Search query')).toHaveTextContent(query);
  expect(fallback).toHaveTextContent('directly to the research index shown in brackets');
  expect(fallback).toHaveClass('perm');

  chat = { ...chat, cursor: 2, messages: [question, answer] };
  await act(async () => { await services.chats.getState().load(chat.id); });
  const conversation = screen.getByRole('log', { name: 'Conversation' });
  const article = within(conversation).getByRole('article', { name: 'Answer' });
  const card = await within(article).findByRole('region', label);
  expect(card.parentElement).toHaveClass('th__ask');
  expect(screen.getAllByRole('region', label)).toHaveLength(1);
  expect(within(article).getByText('Waiting for your decision')).toBeVisible();
  fireEvent.click(within(card).getByRole('button', { name: 'Allow once' }));
  await waitFor(() => expect(screen.queryByRole('region', label)).toBeNull());
  expect(await within(article).findByText('Searching a research index')).toBeVisible();
  expect(screen.getAllByText('Searching a research index')).toHaveLength(1);
  expect(bbCapability).toHaveBeenCalledWith({ op: 'product.decide', chatId: chat.id, interactionId: approval.id, decision: 'allow' });
});

async function openReply(bbCapability: NonNullable<KbBridge['bbCapability']>) {
  const world = chatWorld();
  const known = world.chats.find(({ id }) => id === 'c1')!;
  const baseline = known.messages.find(({ role }) => role === 'assistant')!;
  const chat: KbChat = { ...known, engine: 'codex', state: 'idle', cursor: 2, messages: [
    known.messages[0]!, {
      ...baseline, engine: 'codex', id: 'bb-turn:done', state: 'done',
      parts: [
        { type: 'tool', name: 'command', label: 'Ran a command', call_id: 'run', status: 'done' },
        { type: 'tool', name: 'file-change', label: 'Changed files', call_id: 'write', status: 'done' },
        { type: 'text', text: 'Ready.' },
      ],
    },
  ] };
  const bbChat = async (request: BbChatRequest): Promise<BbChatResponse> => {
    if (request.op === 'list') { return { kind: 'list', chats: [chat], boundChatIds: [chat.id] }; }
    if (request.op === 'queue') { return { kind: 'queue', items: [] }; }
    return { kind: 'snapshot', source: 'bb', archived: false, older: null, chat };
  };
  const { services } = renderKb({ world, bridge: { bbChat, bbCapability } });
  await act(async () => { services.chats.getState().open(chat.id); });
  return chat.id;
}

it('keeps an approved command on its exact step in the expanded, settled trace', async () => {
  const approval: BbNativeInteraction = { id: 'command', kind: 'approval', subject: 'command', detail: 'python count.py',
    note: '~/notes', reason: 'Count reviews', decisions: ['deny', 'allow_once'], messageId: 'bb-turn:done', itemId: 'run' };
  let pending = true;
  const bridge = vi.fn(async (request: BbCapabilityRequest): Promise<BbCapabilityResponse> => {
    if (request.op === 'interactions.list') { return { kind: 'interactions', interactions: pending ? [approval] : [] }; }
    if (request.op === 'interactions.resolve') { pending = false; return { kind: 'ok' }; }
    return { kind: 'product', interactions: [] };
  });
  const chatId = await openReply(bridge);
  const card = await screen.findByRole('group', { name: 'Run a command?' });
  expect(card.querySelector('.ap53__ps')).toHaveTextContent('$');
  expect(card.querySelector('.ap53__cmd')).toHaveTextContent('python count.py');
  expect(card.querySelector('.perm__note')).toHaveTextContent('in ~/notes');
  fireEvent.keyDown(card, { key: 'Enter' });
  await waitFor(() => expect(screen.queryByRole('group', { name: 'Run a command?' })).toBeNull());
  expect(bridge).toHaveBeenCalledWith({ op: 'interactions.resolve', chatId, interactionId: 'command', decision: 'allow_once' });
  expect(screen.queryByText('Allowed once')).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: /Worked.*2 steps/u }));
  const tag = screen.getByText('Allowed once');
  expect(tag.closest('.call')).toHaveTextContent('Ran a command');
  expect(tag.closest('.call')?.nextElementSibling).toHaveClass('call-sub');
  expect(tag.closest('.call')?.nextElementSibling?.querySelector('code')).toHaveTextContent('$ python count.py');
});

it.each([['allow_once', 'Allowed once'], ['deny', 'Denied']] as const)(
  'restores one %s tag on the exact work row after resetting the entire renderer', async (decision, label) => {
    const part: Extract<BbNativeInteraction, { kind: 'approval' }> = { id: 'approve-run', kind: 'approval',
      subject: 'command', detail: 'python count.py', reason: null, decisions: ['allow_once', 'deny'],
      messageId: 'bb-turn:done', itemId: 'run' };
    let recorded = false;
    const bridge = async (request: BbCapabilityRequest): Promise<BbCapabilityResponse> => {
      if (request.op === 'interactions.list') {
        return recorded ? { kind: 'interactions', interactions: [], resolved: [{ part: { ...part, decisions: [] }, decision }] }
          : { kind: 'interactions', interactions: [part] };
      }
      if (request.op === 'interactions.resolve') {
        recorded = request.decision === decision;
        return { kind: 'ok' };
      }
      return { kind: 'product', interactions: [] };
    };
    await openReply(bridge);
    const card = await screen.findByRole('group', { name: 'Run a command?' });
    fireEvent.keyDown(card, { key: decision === 'deny' ? 'n' : 'Enter' });
    await waitFor(() => expect(screen.queryByRole('group', { name: 'Run a command?' })).toBeNull());
    expect(recorded).toBe(true);
    cleanup();
    await openReply(bridge);
    fireEvent.click(await screen.findByRole('button', { name: /Worked.*2 steps/u }));
    expect((await screen.findByText(label)).closest('.call')).toHaveTextContent('Ran a command');
    expect(screen.getAllByText(label)).toHaveLength(1);
    expect(screen.queryByRole('group', { name: 'Decision' })).toBeNull();
  });

it('keeps an unknown command untagged and renders only visible standalone decisions after a restart', async () => {
  const plan: Extract<BbNativeInteraction, { kind: 'approval' }> = { id: 'plan', kind: 'approval',
    subject: 'plan', detail: 'Steps', reason: null, decisions: [], messageId: null, itemId: null };
  await openReply(async (request) => request.op === 'interactions.list'
    ? { kind: 'interactions', interactions: [], resolved: [
      { part: plan, decision: 'deny' },
      { part: { ...plan, id: 'hidden', messageId: 'bb-turn:older' }, decision: 'allow_once' },
    ] }
    : { kind: 'product', interactions: [] });
  expect((await screen.findByText('Denied')).closest('.ap53-done')).toHaveTextContent('Asked to approve the plan');
  expect(screen.queryByText('Allowed once')).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: /Worked.*2 steps/u }));
  expect(screen.getByText('Ran a command').closest('.call')?.querySelector('.call__tag')).toBeNull();
});

it('keeps the confirmed native answer when BB removes its pending question', async () => {
  const question: BbNativeInteraction = { id: 'topic', kind: 'question', messageId: 'bb-turn:done', itemId: null,
    questions: [{ id: 'scope', prompt: 'Which scope?', multiSelect: false, allowFreeText: false, required: true,
      options: [{ value: 'last', label: 'Latest notes' }, { value: 'all', label: 'All papers' }] }] };
  let pending = true;
  const bridge = vi.fn(async (request: BbCapabilityRequest): Promise<BbCapabilityResponse> => {
    if (request.op === 'interactions.list') { return { kind: 'interactions', interactions: pending ? [question] : [] }; }
    if (request.op === 'interactions.answer') { pending = false; return { kind: 'ok' }; }
    return { kind: 'product', interactions: [] };
  });
  const chatId = await openReply(bridge);
  const form = await screen.findByRole('form', { name: 'Agent question' });
  fireEvent.click(within(form).getByRole('button', { name: /Latest notes/u }));
  const row = await screen.findByRole('group', { name: 'Codex asked: Which scope?' });
  expect(row).toHaveClass('q53-done');
  expect(row).toHaveTextContent('You chose Latest notes');
  expect(bridge).toHaveBeenCalledWith({ op: 'interactions.answer', chatId, interactionId: 'topic',
    answers: [{ questionId: 'scope', selected: ['last'] }] });
});

it('shows loose product decisions, actual web links and the workspace action below the answer', async () => {
  let edit: BbProductInteraction & { kind: 'wiki_edit' } = {
    id: 'edit', kind: 'wiki_edit', title: 'Save notes?', detail: 'Review total',
    status: 'pending', effect: null, decisions: ['allow', 'allow_chat', 'deny'], undoable: false };
  const search: BbProductInteraction = { id: 'search', kind: 'web_search', title: 'Search the web', detail: 'FSRS',
    auto: true, webSearch: { query: 'FSRS', engine: 'codex', links: [{ title: 'Guide', url: 'https://example.org/', site: 'example.org' }] },
    status: 'allowed', effect: 'applied', decisions: [], undoable: false };
  const bridge = vi.fn(async (request: BbCapabilityRequest): Promise<BbCapabilityResponse> => {
    if (request.op === 'interactions.list') { return { kind: 'interactions', interactions: [] }; }
    if (request.op === 'product.decide') {
      edit = { ...edit, decisions: [], status: 'allowed', effect: 'applied', undoable: true };
      return { kind: 'ok' };
    }
    if (request.op === 'product.undo') {
      edit = { ...edit, status: 'undone', undoable: false };
      return { kind: 'ok' };
    }
    if (request.op === 'artifacts.save') { throw new Error('Internal error'); }
    return { kind: 'product', interactions: [edit, search] };
  });
  const chatId = await openReply(bridge);
  const log = within(screen.getByRole('log', { name: 'Conversation' }));
  const card = await log.findByRole('group', { name: 'Save notes?' });
  expect(card).toHaveTextContent('· asked between answers');
  expect(log.getByRole('article', { name: 'Answer' }).compareDocumentPosition(card) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  const links = log.getByRole('button', { name: 'Links' });
  expect(links.closest('.x-note')).toHaveTextContent('Searched the web for «FSRS» · 1 link · allowed in this chat');
  fireEvent.click(links);
  expect(log.getByRole('link', { name: 'Guide' })).toHaveAttribute('href', 'https://example.org/');
  fireEvent.click(within(card).getByRole('button', { name: 'Allow in this chat' }));
  expect(await log.findByText('Allowed in this chat')).toHaveClass('call__tag');
  expect(bridge).toHaveBeenCalledWith({ op: 'product.decide', chatId, interactionId: edit.id, decision: 'allow_chat' });
  fireEvent.click(log.getByRole('button', { name: 'Undo' }));
  expect(await log.findByText('Undone')).toHaveClass('call__note');
  const save = log.getByRole('button', { name: 'Save a copy…' });
  expect(save.closest('.x-note')?.querySelector('.x-note__k')).toHaveTextContent('Files');
  fireEvent.click(save);
  expect(bridge).toHaveBeenCalledWith({ op: 'artifacts.save', chatId });
  expect(await log.findByRole('alert')).toHaveTextContent('Could not complete this request. Try again.');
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
