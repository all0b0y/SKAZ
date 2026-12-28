import type { Timing, TurnTiming } from '../../../electron/paperContract';

// Durations are relative. No route, title, prompt, identifier or error text crosses this boundary.
let buffer: Array<Timing> = [];
let timer = 0;
export function flushTimings() {
  clearTimeout(timer);
  timer = 0;
  if (buffer.length) {window.skazPaper?.timings(buffer);}
  buffer = [];
}
export function mark(metric: string, ms: number, turn?: TurnTiming) {
  if (!Number.isFinite(ms) || ms < 0 || !/^(?:P[0-9]{2}a?(?:\.(?:codex|hermes|opencode|claude))?|read|write|shell|ready)$/.test(metric)) {return;}
  buffer.push({metric, ms: Math.round(ms * 100) / 100, ...(turn && {turn})});
  if (buffer.length === 64) {flushTimings();}
  else if (!timer) {timer = window.setTimeout(flushTimings, 2500);}
}
window.addEventListener('pagehide', flushTimings);
