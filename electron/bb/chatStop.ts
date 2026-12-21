import { count, record, text } from './capabilityValues';
import { readReceipt } from './chatReceipts';
import type { BbChatSdk } from './chatSdk';

/** Stop is thread-wide in BB. Never issue or repeat it on the strength of a
 * thread status alone. Match the latest root request, then its own turn. */
export async function readStopTarget(threads: BbChatSdk['threads'], threadId: string, requestId: string) {
  const events = await threads.events.list({ threadId, order:'desc', limit:100, types:[
    'client/turn/requested','turn/started','turn/input/accepted','turn/completed','system/thread/interrupted',
  ] });
  const root = events.filter(event => event.threadId === threadId && !event.parentToolCallId &&
    !record(event.data)?.parentToolCallId && count(event.seq) !== null).sort((a,b)=>(b.seq ?? 0) - (a.seq ?? 0));
  const requests = root.filter(event=>event.type === 'client/turn/requested');
  const latest = requests[0];
  const target = requests.find(event=>readReceipt(record(event.data)?.input) === requestId);
  if (!latest || !target) {return 'waiting';}
  if (target !== latest) {return 'superseded';}
  const nativeId = text(record(target.data)?.requestId);
  if (!nativeId) {return 'waiting';}
  const newer = root.slice(0,root.indexOf(target));
  const accepted = newer.find(event=>event.type === 'turn/input/accepted');
  if (accepted && record(accepted.data)?.clientRequestId !== nativeId) {return 'superseded';}
  const turn = accepted ?? newer.find(event=>event.type === 'turn/started' &&
    (record(event.data)?.clientRequestId === nativeId || record(event.data)?.requestId === nativeId));
  const turnId = turn?.scope?.kind === 'turn' ? turn.scope.turnId : undefined;
  if (turn && !turnId) {return 'waiting';}
  const after = turn ? newer.slice(0,newer.indexOf(turn)) : newer;
  if (turnId && after.some(event=>event.type === 'turn/completed' && event.scope?.kind === 'turn' &&
    event.scope.turnId === turnId)) {return 'finished';}
  if (after.some(event=>event.type === 'system/thread/interrupted' &&
    record(event.data)?.reason === 'manual-stop')) {return 'interrupted';}
  if (turnId) {return 'accepted';}
  // An active turn before this request may still belong to an earlier question.
  const previous = root.slice(root.indexOf(target)+1).find(event=>
    event.type === 'turn/started' || event.type === 'turn/input/accepted' || event.type === 'turn/completed');
  return previous && previous.type !== 'turn/completed' ? 'waiting' : 'starting';
}
