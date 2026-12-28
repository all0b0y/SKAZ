import { act, cleanup, fireEvent, render, renderHook, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { BbChatRequest, BridgeRequest, KbKnownLibraries, KbLibrary } from '../types';
import type { Track } from '../materials/ingestion';

type Reply = { ok: true; status: number; data: KbKnownLibraries | KbLibrary } | { ok: false; status: number; detail: string };
const bridge = vi.hoisted(() => {
  const request = vi.fn<(args: BridgeRequest) => Promise<Reply>>();
  const bbChat = vi.fn<(args: BbChatRequest) => Promise<{ kind: 'list'; chats: Array<{ id: string; title: string; state: string }>; boundChatIds: Array<string>; total: number }>>();
  const choose = vi.fn<() => Promise<string | null>>();
  Object.assign(window, { skaz: { request, bbChat, chooseStorageRoot: choose }, skazPaper: {} });
  window.matchMedia = query => Object.assign(new EventTarget(), {
    matches: false, media: query, onchange: null, addListener() {}, removeListener() {},
  });
  Object.defineProperty(navigator, 'userActivation', { value: { hasBeenActive: false } });
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} });
  return { request, bbChat, choose };
});
const { invalidate, addMaterial, clearToast, go, useIntake, useNotice, useRoute } = await import('../core');
const { useLibrarySwitch } = await import('../shared/library');
const { setQueue } = await import('../materials/queue');
const { reportRecording } = await import('../recording/now');
const { POLL_MS } = await import('./switching');
const { Vault } = await import('./Vault');

const thesis = { library_id: 'a', root: '/Users/me/Documents/Thesis', name: 'Thesis', place: 'Documents', current: true, available: true };
const course = { library_id: 'b', root: '/Users/me/Study/Course/SKAZ', name: 'Course', place: 'Study', current: false, available: true };
const gone = { library_id: 'c', root: '/Volumes/Disk/Old', name: 'Old', place: 'Disk', current: false, available: false };
const opened = (item: { root: string; library_id: string; name: string }): KbLibrary =>
  ({ state: 'ready', name: item.name, root: item.root, library_id: item.library_id, suggested_root: '', reason: null, indexing: false });

let known: KbKnownLibraries;
let connect: () => Promise<Reply> | Reply;
// What the rest of the window sees.
const useSeen = () => ({ place: useRoute(), moving: useLibrarySwitch(), intake: useIntake(), notice: useNotice() });
let seen: { current: ReturnType<typeof useSeen> };
const posts = () => bridge.request.mock.calls.flatMap(([args]) => args.method === 'POST' ? [args] : []);

beforeEach(() => {
  known = { libraries: [thesis, course, gone], working: [] };
  connect = () => {
    known = { ...known, libraries: known.libraries.map(item => ({ ...item, current: item === course })) };
    return { ok: true, status: 200, data: opened(course) };
  };
  bridge.request.mockReset().mockImplementation(async (args: BridgeRequest): Promise<Reply> => {
    if (args.path === '/kb/library/known') {return { ok: true, status: 200, data: known };}
    if (args.method === 'POST' && args.path === '/kb/library') {return connect();}
    return { ok: true, status: 200, data: opened(known.libraries.find(item => item.current) ?? thesis) };
  });
  bridge.bbChat.mockReset().mockResolvedValue({ kind: 'list', chats: [], boundChatIds: [], total: 0 });
  bridge.choose.mockReset().mockResolvedValue(null);
  document.body.innerHTML = '<div class="kb-app"></div>';
  go('chats');
  invalidate('');
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  setQueue([]);
  reportRecording(undefined);
  clearToast();
});

const settle = () => act(async () => { for (let i = 0; i < 12; i++) {await Promise.resolve();} });
async function menu() {
  seen = renderHook(useSeen).result;
  render(<Vault ready open/>);
  await settle();
  fireEvent.click(screen.getByRole('button', { name: /Thesis/ }));
  await settle();
  return within(screen.getByRole('menu', { name: 'Library' }));
}
const tick = async () => { await act(async () => { await vi.advanceTimersByTimeAsync(POLL_MS); }); };

it('lists the libraries opened before, marks the open one and says where each is', async () => {
  const items = (await menu()).getAllByRole('menuitemradio');
  expect(items.map(item => item.querySelector('.t')?.firstChild?.textContent)).toEqual(['Thesis', 'Course', 'Old']);
  expect(items.map(item => item.getAttribute('aria-checked'))).toEqual(['true', 'false', 'false']);
  expect(items[1]!.textContent).toContain('Study');
  expect(items[2]!.getAttribute('aria-disabled')).toBe('true');
  expect(items[2]!.textContent).toContain('Not found');
  fireEvent.click(items[2]!);
  await settle();
  expect(posts()).toEqual([]);
});

it('opens a library in one click and leaves nothing of the last one on the screen', async () => {
  const items = await menu();
  act(() => { go('materials', { m: 'mat-of-thesis' }); addMaterial('folder-of-thesis'); });
  let answer!: (reply: Reply) => void;
  connect = () => new Promise(resolve => { answer = resolve; });
  fireEvent.click(items.getByRole('menuitemradio', { name: /Course/ }));
  await settle();
  // Every screen is closed while the other library is being read.
  expect(seen.current.moving).toMatchObject({ name: 'Course', opening: true });
  expect(screen.queryByRole('dialog')).toBeNull();
  expect(posts()).toMatchObject([{ path: '/kb/library', body: { path: course.root } }]);
  answer({ ok: true, status: 200, data: opened(course) });
  await settle();
  expect(seen.current.moving).toBeNull();
  expect(seen.current.place).toEqual({ s: 'materials', p: {} });
  expect(seen.current.intake).toBeNull();
  expect(screen.getByRole('button', { name: /Course/ })).toBeTruthy();
  expect(seen.current.notice?.message).toBe('Opened Course');
});

it('does nothing when the open library is chosen', async () => {
  fireEvent.click((await menu()).getByRole('menuitemradio', { name: /Thesis/ }));
  await settle();
  expect(posts()).toEqual([]);
  expect(screen.queryByRole('menu')).toBeNull();
});

it('names what is running, waits for it and then opens the library by itself', async () => {
  vi.useFakeTimers();
  known.working = ['Recording “Lecture 3”', 'Processing 2 materials'];
  bridge.bbChat.mockResolvedValue({ kind: 'list', boundChatIds: [], total: 2, chats: [
    { id: '1', title: 'Attention', state: 'answering' }, { id: '2', title: 'Quiet', state: 'idle' }] });
  fireEvent.click((await menu()).getByRole('menuitemradio', { name: /Course/ }));
  await settle();
  const dialog = screen.getByRole('dialog');
  expect([...dialog.querySelectorAll('li')].map(row => row.textContent)).toEqual(
    ['Recording “Lecture 3”', 'Processing 2 materials', 'Answering in “Attention”']);
  expect(seen.current.moving).toMatchObject({ opening: false });
  known = { ...known, working: [] };
  await tick();
  expect([...dialog.querySelectorAll('li')].map(row => row.textContent)).toEqual(['Answering in “Attention”']);
  expect(posts()).toEqual([]);
  bridge.bbChat.mockResolvedValue({ kind: 'list', chats: [], boundChatIds: [], total: 0 });
  await tick();
  await settle();
  expect(posts()).toHaveLength(1);
  expect(screen.queryByRole('dialog')).toBeNull();
  // While the user waits, the server is told so and starts nothing that is queued.
  const asked = bridge.request.mock.calls.filter(([args]) => args.path === '/kb/library/known').map(([args]) => args.query);
  expect(asked).toEqual([undefined, ...Array.from({ length: 3 }, () => ({ waiting: true }))]);
});

it('stays where it is when the user stops waiting', async () => {
  vi.useFakeTimers();
  known.working = ['Processing “Lecture”'];
  fireEvent.click((await menu()).getByRole('menuitemradio', { name: /Course/ }));
  await settle();
  fireEvent.click(screen.getByRole('button', { name: 'Stay here' }));
  known = { ...known, working: [] };
  await tick();
  await tick();
  expect(screen.queryByRole('dialog')).toBeNull();
  expect(posts()).toEqual([]);
  expect(seen.current.moving).toBeNull();
});

it('counts a paused recording and files that are still being sent, which only this window knows about', async () => {
  reportRecording({ title: 'Seminar', paused: true });
  setQueue([{ key: 'k', name: 'a.pdf', folder: 'Inbox', folderId: 'i', stage: 'saving' } satisfies Track]);
  fireEvent.click((await menu()).getByRole('menuitemradio', { name: /Course/ }));
  await settle();
  expect([...screen.getByRole('dialog').querySelectorAll('li')].map(row => row.textContent)).toEqual(
    ['Recording “Seminar” is paused', 'Adding a file']);
  expect(posts()).toEqual([]);
});

it('goes back to waiting when work starts at the last moment', async () => {
  vi.useFakeTimers();
  const items = await menu();
  connect = () => { known = { ...known, working: ['Processing “Lecture”'] }; return { ok: false, status: 409, detail: 'SKAZ is still working.' }; };
  fireEvent.click(items.getByRole('menuitemradio', { name: /Course/ }));
  await settle();
  expect(screen.getByRole('dialog').textContent).toContain('Processing “Lecture”');
  expect(seen.current.moving).toMatchObject({ opening: false });
  expect(seen.current.notice).toBeNull();
});

it('returns to the open library and tells why when the other one can not be opened', async () => {
  const items = await menu();
  act(() => go('wiki', { p: 'page' }));
  connect = () => ({ ok: false, status: 503, detail: 'The disk is full.' });
  fireEvent.click(items.getByRole('menuitemradio', { name: /Course/ }));
  await settle();
  expect(seen.current.moving).toBeNull();
  expect(seen.current.notice).toMatchObject({ tone: 'error', message: 'The disk is full.' });
  expect(seen.current.place).toEqual({ s: 'wiki', p: { p: 'page' } });
  expect(screen.getByRole('button', { name: /Thesis/ })).toBeTruthy();
});

it('keeps waiting for a big library after the request has given up', async () => {
  vi.useFakeTimers();
  const items = await menu();
  let reading = true;
  let attempts = 0;
  connect = () => {
    attempts++;
    return attempts === 1 ? { ok: false, status: 0, detail: 'The operation was aborted due to timeout' }
      : { ok: true, status: 200, data: opened(course) };
  };
  bridge.request.mockImplementation(async (args: BridgeRequest): Promise<Reply> => {
    if (args.path === '/kb/library/known') {return { ok: true, status: 200, data: known };}
    if (args.method === 'POST') {return connect();}
    return { ok: true, status: 200, data: { ...opened(course), state: reading ? 'unavailable' : 'ready', indexing: reading } };
  });
  fireEvent.click(items.getByRole('menuitemradio', { name: /Course/ }));
  await settle();
  await tick();
  expect(attempts).toBe(1);
  expect(seen.current.moving).toMatchObject({ opening: true });
  reading = false;
  await tick();
  await settle();
  expect(attempts).toBe(2);
  expect(seen.current.moving).toBeNull();
  expect(seen.current.notice?.tone).toBe('ok');
});

it('asks before it makes a library of a folder it has not seen, and not for a known one', async () => {
  bridge.choose.mockResolvedValue('/Users/me/Notes');
  fireEvent.click((await menu()).getByRole('menuitem', { name: 'Open another…' }));
  await settle();
  expect(screen.getByRole('dialog').textContent).toContain('/Users/me/Notes');
  expect(posts()).toEqual([]);
  fireEvent.click(screen.getByRole('button', { name: 'Open' }));
  await settle();
  expect(posts()).toMatchObject([{ body: { path: '/Users/me/Notes' } }]);
  cleanup();
  bridge.request.mockClear();
  known = { libraries: [thesis, course], working: [] };
  invalidate('');
  bridge.choose.mockResolvedValue('/Users/me/Study/Course');
  fireEvent.click((await menu()).getByRole('menuitem', { name: 'Open another…' }));
  await settle();
  expect(posts()).toMatchObject([{ body: { path: course.root } }]);
});
