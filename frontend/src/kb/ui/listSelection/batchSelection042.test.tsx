import { act, fireEvent, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { expect, it, vi } from 'vitest';
import { createFakeBridge } from '../../test/fakeBridge';
import { chatWorld } from '../../test/fixtures';
import { renderKb } from '../../test/renderKb';

async function openChatList() {
  const fake = createFakeBridge(chatWorld());
  const view = renderKb({ bridge: fake.bridge, prefs: { motion: 'off' } });
  const side = within(screen.getByRole('region', { name: 'Chats' }));
  const first = await side.findByRole('button', { name: /Entropy across folders/ });
  const second = side.getByRole('button', { name: /Transformer paper review/ });
  return { fake, view, side, first, second };
}

it('keeps the normal Chats header and exposes direct actions only after selecting rows', async () => {
  const { side, first, second } = await openChatList();
  expect(side.queryByRole('button', { name: 'Select' })).toBeNull();
  expect(side.getByRole('button', { name: 'New chat' })).toBeVisible();
  expect(side.queryByRole('toolbar', { name: 'Selection actions' })).toBeNull();
  fireEvent.keyDown(first, { key: ' ' });
  fireEvent.keyDown(second, { key: ' ' });
  const bar = side.getByRole('toolbar', { name: 'Selection actions' });
  expect(bar).toHaveTextContent('2 selected');
  const toolbar = within(bar);
  for (const name of ['Pin', 'Export .md', 'Delete', 'Done']) {
    expect(toolbar.getByRole('button', { name })).toBeVisible();
  }
  expect(side.getByRole('heading', { name: 'Chats' })).toBeVisible();
  expect(side.getByRole('button', { name: 'New chat' })).toBeVisible();
  await userEvent.click(toolbar.getByRole('button', { name: 'Done' }));
  expect(side.queryByRole('toolbar')).toBeNull();
});

it('offers Undo immediately after batch Delete and restores the list without a delete request', async () => {
  const { fake, side, first, second } = await openChatList();
  fireEvent.keyDown(first, { key: ' ' });
  fireEvent.keyDown(second, { key: ' ' });
  const bar = within(side.getByRole('toolbar'));
  await userEvent.click(bar.getByRole('button', { name: 'Delete' }));
  const undo = await screen.findByRole('button', { name: 'Undo' });
  expect(screen.queryByRole('dialog')).toBeNull();
  expect(side.queryByRole('button', { name: /Entropy across folders/ })).toBeNull();
  expect(fake.calls.filter(c => c.method === 'DELETE')).toHaveLength(0);
  await userEvent.click(undo);
  expect(await side.findByRole('button', { name: /Entropy across folders/ })).toBeVisible();
  expect(side.getByRole('button', { name: /Transformer paper review/ })).toBeVisible();
  expect(fake.calls.filter(c => c.method === 'DELETE')).toHaveLength(0);
});

it.each(['expiry', 'Undo', 'page close', 'app quit'] as const)('waits the full six seconds and respects %s', async mode => {
  const { fake, side, first } = await openChatList();
  fireEvent.keyDown(first, { key: ' ' });
  vi.useFakeTimers();
  try {
    fireEvent.keyDown(first, { key: 'Backspace', metaKey: true });
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(side.queryByRole('button', { name: /Entropy across folders/ })).toBeNull();
    await act(async () => vi.advanceTimersByTimeAsync(5999));
    const deleted = () => fake.calls.filter(call => call.method === 'DELETE' && call.path === '/kb/chats/c5');
    expect(deleted()).toHaveLength(0);
    if (mode === 'Undo') { fireEvent.click(screen.getByRole('button', { name: 'Undo' })); }
    if (mode === 'page close') { fireEvent(window, new Event('pagehide')); }
    if (mode === 'app quit') { await act(async () => { await fake.prepareQuit(); }); }
    await act(async () => vi.advanceTimersByTimeAsync(1000));
    expect(deleted()).toHaveLength(mode === 'expiry' ? 1 : 0);
    if (mode !== 'expiry') { expect(side.getByRole('button', { name: /Entropy across folders/ })).toBeVisible(); }
  } finally { vi.useRealTimers(); }
});

it('selects by a completed hold or the explicit context command and tabs to the actions', async () => {
  const { first, side } = await openChatList();
  fireEvent.contextMenu(first);
  expect(side.queryByRole('toolbar')).toBeNull();
  fireEvent.click(screen.getByRole('menuitem', { name: 'Select' }));
  expect(side.getByRole('toolbar', { name: 'Selection actions' })).toBeVisible();
  first.focus();
  await userEvent.keyboard('{Tab}');
  expect(side.getByRole('button', { name: 'Pin' })).toHaveFocus();
  await userEvent.keyboard('{Escape}');
  expect(first).toHaveFocus();
  vi.useFakeTimers();
  try {
    fireEvent.pointerDown(first, { pointerId: 7, button: 0, isPrimary: true, clientX: 24, clientY: 28 });
    await act(async () => vi.advanceTimersByTimeAsync(329));
    expect(side.queryByRole('toolbar')).toBeNull();
    await act(async () => vi.advanceTimersByTimeAsync(1));
    expect(side.getByRole('toolbar', { name: 'Selection actions' })).toBeVisible();
    fireEvent.pointerUp(first, { pointerId: 7 });
    fireEvent.click(first, { detail: 1 });
    expect(side.getByRole('toolbar')).toHaveTextContent('1 selected');
  } finally { vi.useRealTimers(); }
});

it('keeps already-staged rows recoverable together when another batch is deleted', async () => {
  const { fake, side, first, second } = await openChatList();
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
  try {
    fireEvent.keyDown(first, { key: ' ' });
    fireEvent.keyDown(first, { key: 'Delete', ctrlKey: true });
    await act(async () => vi.advanceTimersByTimeAsync(5000));
    fireEvent.keyDown(second, { key: ' ' });
    fireEvent.keyDown(second, { key: 'Delete', ctrlKey: true });
    expect(screen.getByTestId('toast')).toHaveTextContent('2 chats deleted');
    await act(async () => vi.advanceTimersByTimeAsync(5000));
    fireEvent.click(screen.getByRole('button', { name: 'Undo' }));
    expect(side.getByRole('button', { name: /Entropy across folders/ })).toBeVisible();
    expect(side.getByRole('button', { name: /Transformer paper review/ })).toBeVisible();
    await act(async () => vi.advanceTimersByTimeAsync(6000));
    expect(fake.calls.filter(call => call.method === 'DELETE')).toHaveLength(0);
  } finally { vi.useRealTimers(); }
});

it('dismisses the banner without committing early and honours page close until the deadline', async () => {
  const { fake, first, side } = await openChatList();
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
  try {
    fireEvent.keyDown(first, { key: ' ' });
    fireEvent.keyDown(first, { key: 'Delete', ctrlKey: true });
    fireEvent.click(within(screen.getByTestId('toast')).getByRole('button', { name: 'Dismiss' }));
    await act(async () => vi.advanceTimersByTimeAsync(5999));
    expect(fake.calls.filter(call => call.method === 'DELETE')).toHaveLength(0);
    fireEvent(window, new Event('pagehide'));
    await act(async () => vi.advanceTimersByTimeAsync(2000));
    expect(side.getByRole('button', { name: /Entropy across folders/ })).toBeVisible();
    expect(fake.calls.filter(call => call.method === 'DELETE')).toHaveLength(0);
  } finally { vi.useRealTimers(); }
});

it('offers folder moves only for materials and applies the chosen material folder', async () => {
  const { fake, side, first, second } = await openChatList();
  const user = userEvent.setup();
  const folders = fake.world.chats.map(chat => [...chat.folder_ids]);
  fireEvent.keyDown(first, { key: ' ' });
  fireEvent.keyDown(second, { key: ' ' });
  const bar = within(side.getByRole('toolbar'));
  expect(bar.queryByRole('button', { name: /move/i })).toBeNull();
  await user.click(bar.getByRole('button', { name: 'More actions' }));
  const overflow = within(screen.getByRole('menu', { name: 'Actions' }));
  expect(overflow.queryByRole('menuitem', { name: /move/i })).toBeNull();
  expect(overflow.getByRole('menuitem', { name: 'Mark as read' })).toBeVisible();
  await user.keyboard('{Escape}');
  await user.click(within(screen.getByRole('navigation', { name: 'Sections' })).getByRole('button', { name: 'Materials' }));
  const materials = within(await screen.findByRole('region', { name: 'Materials' }));
  const recent = within(await materials.findByRole('grid', { name: 'Recent' }));
  fireEvent.keyDown(recent.getByRole('button', { name: /Pasted text/ }), { key: ' ' });
  const materialBar = within(materials.getByRole('toolbar'));
  await user.click(materialBar.getByRole('button', { name: 'Move to…' }));
  await user.click(await screen.findByRole('menuitem', { name: /^Physics/ }));
  expect(await screen.findByText('Moved 1 material to «Physics»')).toBeVisible();
  expect(fake.calls.filter(c => c.method === 'PATCH').map(c => [c.path, c.body])).toEqual([
    ['/kb/materials/m3', { folder_id: 'phys' }],
  ]);
  expect(fake.world.chats.map(chat => chat.folder_ids)).toEqual(folders);
});

it('discards an unconfirmed learning-count choice when the deletion preview is cancelled', async () => {
  const { fake, first, side } = await openChatList();
  const user = userEvent.setup();
  fireEvent.keyDown(first, { key: ' ' });
  const bar = within(side.getByRole('toolbar'));
  await user.click(bar.getByRole('button', { name: 'More actions' }));
  await user.click(screen.getByRole('menuitem', { name: 'Deletion details…' }));
  const detail = within(screen.getByRole('dialog', { name: 'Delete 1 chat?' }));
  const counts = detail.getByRole('checkbox', { name: 'Keep anonymous learning counts in Me' });
  expect(counts).toBeChecked();
  await user.click(counts);
  await user.click(detail.getByRole('button', { name: 'Cancel' }));
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
  try {
    fireEvent.click(bar.getByRole('button', { name: 'Delete' }));
    await act(async () => vi.advanceTimersByTimeAsync(6000));
    expect(fake.calls.find(c => c.method === 'DELETE' && c.path === '/kb/chats/c5')?.query)
      .toEqual({ keep_experience: true });
  } finally { vi.useRealTimers(); }
});
