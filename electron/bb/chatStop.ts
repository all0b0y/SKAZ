import { count, record, text } from './capabilityValues';
import { readReceipt } from './chatReceipts';
import type { BbChatSdk } from './chatSdk';

/** BB stops a whole thread. A newer request may be steering the very same
 * turn, so match the hidden receipt to its native input and then its turn. */
export async function readStopTarget(threads: BbChatSdk['threads'], threadId: string, requestId: string) {
  const events = await threads.events.list({ threadId, order: 'desc', limit: 100, types: [
    'client/turn/requested', 'turn/started', 'turn/input/accepted', 'turn/completed', 'system/thread/interrupted',
  ] });
  const root = events.filter(event => event.threadId === threadId && !event.parentToolCallId &&
    !record(event.data)?.parentToolCallId && count(event.seq) !== null).sort((a,b) => (a.seq ?? 0) - (b.seq ?? 0));
  const target = root.findIndex(event => event.type === 'client/turn/requested' && readReceipt(record(event.data)?.input) === requestId);
  if (target < 0) {return 'missing';}
  const nativeId = text(record(root[target]?.data)?.requestId);
  if (!nativeId) {return 'waiting';}
  const later = root.slice(target + 1);
  const input = (event: typeof root[number]) => event.type === 'turn/started' || event.type === 'turn/input/accepted';
  const inputId = (event: typeof root[number]) => text(record(event.data)?.clientRequestId) ??
    (event.type === 'turn/started' ? text(record(event.data)?.requestId) : null);
  const owner = later.find(event => input(event) && inputId(event) === nativeId &&
    event.scope?.kind === 'turn' && event.scope.turnId);
  const turnId = owner?.scope?.turnId;
  if (turnId && later.some(event => event.type === 'turn/completed' && event.scope?.kind === 'turn' &&
    event.scope.turnId === turnId)) {return 'finished';}

  const after = owner ? later.slice(later.indexOf(owner) + 1) : later;
  if (after.some(event => input(event) && (event.scope?.kind !== 'turn' || !event.scope.turnId || event.scope.turnId !== turnId))) {
    return turnId ? 'superseded' : 'waiting';
  }
  if (after.some(event => event.type === 'system/thread/interrupted' && record(event.data)?.reason === 'manual-stop')) {
    return 'interrupted';
  }
  if (turnId) {
    // Until BB attaches a newer request to this turn it could belong to a
    // successor. In particular, a late acceptance cannot undo a newer start.
    const latestStart = later.slice().reverse().find(event => event.type === 'turn/started');
    if (latestStart && latestStart.scope?.turnId !== turnId) {return 'waiting';}
    const attached = new Set(later.filter(event => input(event) && event.scope?.kind === 'turn' &&
      event.scope.turnId === turnId).map(inputId));
    for (const event of later) {
      if (event.type !== 'client/turn/requested') {continue;}
      const id = text(record(event.data)?.requestId);
      if (!id || !attached.has(id)) {return 'waiting';}
    }
    return 'accepted';
  }

  // Before acceptance only the latest, unambiguous startup can be stopped.
  // An earlier active turn may still own the thread.
  if (later.length) {return 'waiting';}
  const previous = root.slice(0, target).reverse().find(event => input(event) ||
    event.type === 'turn/completed' || event.type === 'client/turn/requested');
  return previous && previous.type !== 'turn/completed' ? 'waiting' : 'starting';
}
