import { expect, it, vi } from 'vitest';
import { createChatActivity } from './chatActivity';

function channel() {
  const handlers = new Map<string, (data: unknown) => void>();
  const release = vi.fn();
  const client = { subscribe({event, callback}: {event:string; callback:(data:unknown)=>void}) {
    handlers.set(event, callback);
    return release;
  } };
  const session = {libraryId:'library', projectId:'project', hostId:'host', client};
  return {session, release, emit(id:string, metadata: unknown) {
    handlers.get('thread:changed')?.({id, metadata});
  }, reconnect() {handlers.get('realtime:connection')?.({state:'connected'});}};
}

it('tracks an idle snapshot through immediate navigation, reconnect and archive', async () => {
  vi.useFakeTimers();
  const first = channel();
  const notify = vi.fn();
  const activity = createChatActivity({getSession:()=>first.session, onSessionChanged:()=>()=>{}}, notify);
  const thread = {id:'one', projectId:'project', providerId:'codex', status:'idle'};
  const row = {library_id:'library',host_id:'host',project_id:'project',provider_id:'codex',thread_id:'one',chat_id:'public',archived_at_ms:null} as const;
  try {
    activity.observe(row, thread);
    first.reconnect();
    first.emit('one',{eventTypes:['item/agentMessage/delta']});
    await vi.advanceTimersByTimeAsync(150);
    expect(notify).not.toHaveBeenCalled();
    first.emit('one',{eventTypes:['client/turn/requested']});
    first.emit('one',{eventTypes:['turn/started']});
    await vi.advanceTimersByTimeAsync(150);
    expect(notify.mock.calls).toEqual([['public',undefined,['background']]]);
    first.reconnect();
    await vi.advanceTimersByTimeAsync(150);
    expect(notify).toHaveBeenCalledTimes(2);
    first.emit('one',{eventTypes:['turn/completed']});
    await vi.advanceTimersByTimeAsync(150);
    first.reconnect();
    await vi.advanceTimersByTimeAsync(150);
    expect(notify).toHaveBeenCalledTimes(3);
    first.emit('one',{eventTypes:['turn/started']});
    activity.observe({...row, archived_at_ms: 1}, thread);
    first.emit('one',{eventTypes:['turn/completed']});
    await vi.advanceTimersByTimeAsync(150);
    expect(notify).toHaveBeenCalledTimes(3);
  } finally {activity.stop();vi.useRealTimers();}
});

it('tells when an answer is over, but not while the agent works or waits for the user', async () => {
  vi.useFakeTimers();
  const native = channel();
  const settled = vi.fn();
  const activity = createChatActivity({getSession:()=>native.session, onSessionChanged:()=>()=>{}}, vi.fn(), settled);
  try {
    activity.observe({library_id:'library',host_id:'host',project_id:'project',provider_id:'acp-opencode',thread_id:'one',chat_id:'public',archived_at_ms:null},
      {id:'one', projectId:'project', providerId:'acp-opencode', status:'idle'});
    native.emit('one',{eventTypes:['turn/started']});
    await vi.advanceTimersByTimeAsync(150);
    native.emit('one',{eventTypes:['turn/completed'],hasPendingInteraction:true});
    await vi.advanceTimersByTimeAsync(150);
    expect(settled).not.toHaveBeenCalled();
    native.emit('one',{hasPendingInteraction:false});
    native.emit('one',{statusChange:{status:'idle'}});
    await vi.advanceTimersByTimeAsync(150);
    expect(settled.mock.calls).toEqual([['public']]);
  } finally {activity.stop();vi.useRealTimers();}
});

it('notifies only the known background chat once on completion, without relaying BB contents', async () => {
  vi.useFakeTimers();
  const first=channel(), second=channel();
  let current = first.session;
  const notify=vi.fn();
  let change:()=>void=vi.fn();
  const activity=createChatActivity({getSession:()=>current, onSessionChanged(fn) {change=fn;return ()=>{};}}, notify);
  const thread = {id:'one', projectId:'project', providerId:'codex', status:'active'};
  const row = {library_id:'library',host_id:'host',project_id:'project',provider_id:'codex',thread_id:'one',chat_id:'public',archived_at_ms:null} as const;
  try {
    activity.observe(row,thread);
    const complete={eventTypes:['turn/completed'],private:'secret'};
    first.emit('one',{eventTypes:['item/agentMessage/delta']});
    first.emit('one',{eventTypes:['item/started']});
    first.emit('foreign',complete);
    first.emit('one',{...complete,projectId:'other'});
    await vi.advanceTimersByTimeAsync(500);
    expect(notify).not.toHaveBeenCalled();
    first.emit('one',complete);
    first.emit('one',{statusChange:{status:'idle'}});
    await vi.advanceTimersByTimeAsync(500);
    expect(notify.mock.calls).toEqual([['public',undefined,['background']]]);
    notify.mockClear();
    first.emit('one',complete);
    current=second.session;
    change();
    first.emit('one',complete);
    second.emit('one',complete);
    await vi.advanceTimersByTimeAsync(500);
    expect(notify).not.toHaveBeenCalled();
    expect(first.release).toHaveBeenCalledTimes(2);
    activity.observe(row,thread);
    second.emit('one',{hasPendingInteraction:true});
    await vi.advanceTimersByTimeAsync(500);
    second.reconnect();
    await vi.advanceTimersByTimeAsync(500);
    expect(notify).toHaveBeenCalledTimes(2);
    second.emit('one',complete);
    activity.stop();
    await vi.advanceTimersByTimeAsync(500);
    expect(second.release).toHaveBeenCalledTimes(2);
    expect(notify).toHaveBeenCalledTimes(2);
  } finally {activity.stop();vi.useRealTimers();}
});
