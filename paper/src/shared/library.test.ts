import { afterEach, beforeEach, expect, it, vi } from 'vitest';

// What the window remembers by itself (tabs, drafts, the open conversation) belongs to one library.
beforeEach(() => { localStorage.clear(); vi.resetModules(); });
afterEach(() => { localStorage.clear(); });

it('keeps the names already in use for the first library and gives each other one its own', async () => {
  const { libraryKey, setOpenLibrary } = await import('./library');
  expect(libraryKey('paper.openChatIds')).toBe('paper.openChatIds');
  setOpenLibrary('lib-1');
  expect(libraryKey('paper.openChatIds')).toBe('paper.openChatIds');
  setOpenLibrary('lib-2');
  expect(libraryKey('paper.openChatIds')).toBe('paper.openChatIds@lib-2');
  setOpenLibrary('lib-1');
  expect(libraryKey('paper.openChatIds')).toBe('paper.openChatIds');
});

it('knows after a restart whose names those were', async () => {
  const before = await import('./library');
  before.setOpenLibrary('lib-1');
  before.setOpenLibrary('lib-2');
  vi.resetModules();
  const after = await import('./library');
  after.setOpenLibrary('lib-2');
  expect(after.libraryKey('new')).toBe('new@lib-2');
  after.setOpenLibrary('lib-1');
  expect(after.libraryKey('new')).toBe('new');
});

it('tells the window when another library is open, not when the same one reopens', async () => {
  const { setOpenLibrary, subscribeLibrary } = await import('./library');
  const told = vi.fn();
  const off = subscribeLibrary(told);
  setOpenLibrary('lib-1');
  setOpenLibrary('lib-1');
  expect(told).toHaveBeenCalledTimes(1);
  setOpenLibrary('lib-2');
  expect(told).toHaveBeenCalledTimes(2);
  off();
});
