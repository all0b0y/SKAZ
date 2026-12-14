import { flushSync } from 'react-dom';

const sections = ['chats', 'materials', 'wiki', 'explore', 'study', 'notifications', 'settings'];
export function direction(from: string, to: string) {
  return from === to ? 'swap' : sections.indexOf(to) > sections.indexOf(from) ? 'down' : 'up';
}

let running: ViewTransition | undefined;

export function transition(update: () => void, type = 'swap') {
  const root = document.documentElement;
  if (document.querySelector<HTMLElement>('.kb-app')?.dataset.motion !== 'full' || window.matchMedia?.('(prefers-reduced-motion: reduce)').matches ||
      typeof document.startViewTransition !== 'function' || document.hidden || running) {
    update();
    return Promise.resolve();
  }
  root.dataset.vt = type;
  let vt: ViewTransition;
  try {
    vt = document.startViewTransition(() => flushSync(update));
  } catch {
    delete root.dataset.vt;
    update();
    return Promise.resolve();
  }
  running = vt;
  const done = () => {
    if (running === vt) { running = undefined; delete root.dataset.vt; }
  };
  void vt.finished.then(done, done);
  return vt.updateCallbackDone;
}
