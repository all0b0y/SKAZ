import { bbList, get, invalidate, leaveLibrary, publishData, report, RequestError, send, toast } from '../core';
import type { KbKnownLibraries, KbLibrary } from '../types';
import { queued } from '../materials/queue';
import { recordingNow } from '../recording/now';
import { librarySwitch } from '../shared/library';

export const POLL_MS = 2000;
const pause = () => new Promise(resolve => { setTimeout(resolve, POLL_MS); });
export const folderName = (path: string) => path.split(/[\\/]/).filter(Boolean).at(-1) ?? path;

/** What has to end before another library is opened, in plain words. */
async function workHere() {
  const [server, chats] = await Promise.all([
    // `waiting`: the server finishes what runs and starts nothing that is queued.
    get<KbKnownLibraries>('/kb/library/known', { waiting: true }),
    // Answers run in BB. While it can't be reached, nothing is being answered.
    bbList({ limit: 50, offset: 0 }).then(page => page.chats, () => []),
  ]);
  const lines = [...server.working];
  const recording = recordingNow();
  if (recording) {
    const title = recording.title ? `Recording “${recording.title}”` : 'Recording';
    if (recording.paused) {lines.unshift(title + ' is paused');}
    else if (!lines.some(line => line.startsWith('Recording'))) {lines.unshift(title);}
  }
  const files = queued().filter(row => row.stage === 'waiting' || row.stage === 'saving').length;
  if (files) {lines.push(files === 1 ? 'Adding a file' : `Adding ${files} files`);}
  for (const chat of chats) {
    if (chat.waiting_for_user) {lines.push(`“${chat.title}” waits for your answer`);}
    else if (chat.state === 'answering') {lines.push(`Answering in “${chat.title}”`);}
  }
  return lines;
}

async function connect(path: string): Promise<KbLibrary | undefined> {
  for (let again = true; ; again = false) {
    try {
      return await send<KbLibrary>('POST', '/kb/library', { path });
    } catch (error) {
      if (!(error instanceof RequestError)) {throw error;}
      if (error.status === 409 && (await workHere()).length) {return undefined;}
      if (error.status || !again) {throw error;}
      // The request gave up, SKAZ did not: a big library is still being read. Then the same call is quick.
      do {await pause();} while ((await get<KbLibrary>('/kb/library')).indexing);
    }
  }
}

let turn = 0;
export function stayHere() {
  turn++;
  librarySwitch.set(null);
}
/** Waits for the work in the open library, closes its screens and opens the other one. */
export async function openAnother(path: string, name = folderName(path)) {
  const mine = ++turn;
  try {
    for (;;) {
      const working = await workHere();
      if (mine !== turn) {return;}
      if (working.length) {
        librarySwitch.set({ name, opening: false, working });
        await pause();
        if (mine !== turn) {return;}
        continue;
      }
      librarySwitch.set({ name, opening: true, working });
      const library = await connect(path);
      if (!library) {continue;}
      // Nothing of the last library is read or shown under the name of the new one.
      publishData('library', library);
      invalidate('', undefined, 'library');
      leaveLibrary();
      librarySwitch.set(null);
      if (library.state === 'ready') {toast('Opened ' + (library.name ?? name), 'ok');}
      return;
    }
  } catch (error) {
    if (mine !== turn) {return;}
    librarySwitch.set(null);
    invalidate('');
    report(error);
  }
}
