import { atom } from './atom';

/** The library whose data is on the screen. None while it is being opened or can't be read. */
const open = atom<string | null>(null);
export const openLibrary = open.get;
export const useOpenLibrary = open.use;
export const subscribeLibrary = open.subscribe;

// What the window remembered before there could be several libraries belongs to the first one.
const firstKey = 'paper.firstLibrary';
let first: string | null = null;
function firstLibrary() {
  try { first ??= localStorage.getItem(firstKey); } catch { /* Known for this window. */ }
  return first;
}
export function setOpenLibrary(id: string | null) {
  if (id === open.get()) {return;}
  if (id && !firstLibrary()) {
    first = id;
    try { localStorage.setItem(firstKey, id); } catch { /* Known for this window. */ }
  }
  open.set(id);
}
/** The name under which the window keeps something of the open library: tabs, a draft, a conversation. */
export function libraryKey(name: string) {
  const id = open.get();
  return !id || id === firstLibrary() ? name : name + '@' + id;
}

/** Another library is being opened. `working` is what it waits for; every screen is closed while `opening`. */
export type LibrarySwitch = { name: string; opening: boolean; working: ReadonlyArray<string> };
export const librarySwitch = atom<LibrarySwitch | null>(null);
export const useLibrarySwitch = librarySwitch.use;
